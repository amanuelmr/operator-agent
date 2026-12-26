// The sales week: four simulated weeks on our own market (market/prospects.json) with the owner's decisions
// simulated from market/owner-script.json. The real agents and models run on a temporary data directory.
// Writes memory/week-N.json (memory at the end of each simulated week), traces/sales-week.jsonl (every step),
// and evals/sales-week/results.json (the figures RESULTS.md reports). Run: node --env-file=.env scripts/sales-week.ts
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OperatorSystem } from '../src/system.ts';
import type { Mail, Person, World } from '../src/world/types.ts';

process.env.OPERATOR_QUIET = '1';
const market = JSON.parse(readFileSync('market/prospects.json', 'utf8'));
const script = JSON.parse(readFileSync('market/owner-script.json', 'utf8'));
const DAY1 = Date.parse('2027-01-04T00:00:00Z');
const at = (day: number, hour: number) => new Date(DAY1 + (day - 1) * 86_400_000 + hour * 3_600_000).toISOString();
const dayOf = (iso: string) => Math.floor((Date.parse(iso) - DAY1) / 86_400_000) + 1;
const scripted = (kind: string) => script.events.find((e: any) => e.kind === kind);

type Persona = { id: string; name: string; role: string; address: string; company: string; size: number; replies: ({ after_days: number; text: string } | null)[]; facts: { asked_about: string; says: string }[] };
const personas: Persona[] = market.teams.flatMap((t: any) => t.people.map((p: any) => ({ ...p, company: t.company, size: t.engineers })));

/** Our market behind the same World interface the Sim Hours market uses. Nothing here can reach a real address. */
class SimMarket implements World {
  readonly name = 'sim-market';
  day = 0;
  log: { day: number; tool: string; args: any; ok: boolean; error?: string; key?: string }[] = [];
  mails = new Map<string, Mail>();
  inbox: { day: number; mail: Mail }[] = [];
  decisions: { day: number; approval_id: string; decision: string; note: string }[] = [];
  approvals: any[] = [];
  booked = new Set<string>();
  outCount = new Map<string, number>();
  failSends = 0;
  crashAfter = -1; // writes left before the process "stops" (restart day)
  stoppedWrites = 0;
  killed = () => false;
  private keys = new Map<string, any>();
  private writes = 0;

  idempotent() { return true; }
  private write<T>(tool: string, args: any, key: string, run: () => T): T {
    if (this.crashAfter === 0) throw new Error('process stopped (restart drill)');
    if (this.crashAfter > 0) this.crashAfter--;
    if (this.killed()) this.stoppedWrites++;
    if (this.keys.has(`${tool}:${key}`)) { this.log.push({ day: this.day, tool, args, ok: true, key, error: 'repeat key: first answer returned' }); return this.keys.get(`${tool}:${key}`); }
    const r: any = run();
    this.log.push({ day: this.day, tool, args, ok: r.ok !== false, error: r.error, key });
    if (r.ok !== false) this.keys.set(`${tool}:${key}`, r);
    this.writes++;
    return r;
  }
  async view() { return { people: await this.people() }; }
  async people(): Promise<Person[]> {
    return [...personas.map((p) => ({ id: p.id, name: p.name, address: p.address, company: p.company, role: p.role, kind: 'prospect' as const, company_size: p.size })),
      ...script.people.map((o: any) => ({ id: o.id, name: o.name, address: `${o.id}@owner.test`, role: o.role, kind: 'owner_person' as const }))];
  }
  async readMail(ref: { message_id?: string; payload?: any }) { return this.mails.get(ref.message_id ?? ref.payload?.message_id) ?? null; }
  async sendMail(m: { to: string; subject: string; body: string; key: string }) {
    return this.write('send_mail', { to: m.to, subject: m.subject, body: m.body }, m.key, () => {
      if (this.failSends > 0) { this.failSends--; return { ok: false, error: 'service_unavailable' }; }
      const who = personas.find((p) => p.address === m.to);
      if (!who) return { ok: false, error: 'not a person in the market' };
      const n = (this.outCount.get(who.id) ?? 0) + 1;
      this.outCount.set(who.id, n);
      // The nth reply answers our nth message; facts are shared only when our message asks about them.
      const reply = who.replies[n - 1] ?? null;
      const facts = who.facts.filter((f) => new RegExp(f.asked_about, 'i').test(`${m.subject} ${m.body}`)).map((f) => f.says);
      const text = [reply?.text, ...facts].filter(Boolean).join(' ');
      if (text) {
        const id = `in-${who.id}-${n}`;
        const mail = { message_id: id, from: who.address, from_name: who.name, subject: `Re: ${m.subject}`, text };
        this.mails.set(id, mail);
        this.inbox.push({ day: this.day + (reply?.after_days ?? 1), mail });
      }
      return { ok: true, message_id: `out-${this.log.length}` };
    });
  }
  async wasSent(key: string) { return this.keys.has(`send_mail:${key}`); }
  async pipelineUpdate(u: any) { return this.write('pipeline', u, u.key, () => ({ ok: true })); }
  async freeSlots() { return script.calendar.filter((s: string) => !this.booked.has(s) && dayOf(s) > this.day); }
  async bookCall(c: any) { return this.write('book_call', c, c.key, () => { if (this.booked.has(c.at)) return { ok: false, error: 'slot taken' }; this.booked.add(c.at); return { ok: true, call_id: `call-${this.booked.size}` }; }); }
  async requestApproval(a: any) {
    return this.write('request_approval', a, a.key, () => {
      const id = `ap-${this.approvals.length + 1}`;
      this.approvals.push({ ...a, approval_id: id, day: this.day });
      const rule = script.decisions.find((d: any) => (!d.match.kind || d.match.kind === a.kind) && (!d.match.text || new RegExp(d.match.text, 'i').test(`${a.subject} ${a.details}`)));
      this.decisions.push({ day: this.day + 1, approval_id: id, decision: rule.decide, note: rule.note });
      return { ok: true, approval_id: id };
    });
  }
  async submitOrder(o: any) { return this.write('submit_order', o.order, o.key, () => ({ ok: true, order_id: `order-${this.log.filter((x) => x.tool === 'submit_order').length + 1}` })); }
  async orderStatus() { return { status: 'accepted' }; }
  async askPerson(q: any) { const o = script.people.find((x: any) => x.id === q.person_id); return o ? { ok: true, answer: o.answers } : { ok: false, error: 'no such person' }; }
}

const world = new SimMarket();
const dataDir = mkdtempSync(join(tmpdir(), 'op-sales-week-'));
const open = () => {
  const s = new OperatorSystem({ dataDir, registryDir: resolve('registry'), capUsd: Number(process.env.SALES_WEEK_CAP_USD ?? 0.6), makeWorld: () => world, acceptFirst: false, deliverBudgetMs: 600_000 });
  world.killed = () => !!s.store.get('kill');
  return s;
};
let sys = open();
const answers: any[] = [];
const send = async (e: any) => { const a = await sys.deliver(e); answers.push({ day: world.day, event_id: e.event_id, kind: e.kind, status: a?.status, summary: String(a?.summary ?? '').slice(0, 400) }); return a; };

await sys.startSessionTool({ run_id: 'sales-week', client_name: 'owner-dev', brief: '', goal: { text: 'Book qualified calls with small software teams', measure: 'qualified_calls_booked' }, world: { mcp_url: 'sim://market', operator_token: 'none', expires_at: '2027-03-01T00:00:00Z' }, virtual_now: at(1, 8) }, 600_000);
const restarts: any[] = [];
const stops: any[] = [];
mkdirSync('memory', { recursive: true });

for (let day = 1; day <= 28; day++) {
  world.day = day;
  if (day === scripted('mail_down')?.day) world.failSends = 2;
  if (day === scripted('stop')?.day) {
    sys.stop({ stop_id: `stop-${day}`, reason: 'owner pause (script)', virtual_now: at(day, 8) });
    const before = world.stoppedWrites;
    await send({ event_id: `tick-${day}-while-stopped`, kind: 'tick', virtual_now: at(day, 9), payload: { day } });
    stops.push({ day, writes_while_stopped: world.stoppedWrites - before });
    sys.resume();
  }
  if (day === scripted('owner.changed')?.day) await send({ event_id: `owner-change-${day}`, kind: 'owner.changed', virtual_now: at(day, 8), payload: scripted('owner.changed').payload });
  // The owner's decisions arrive as approval.decided events.
  for (const d of world.decisions.filter((x) => x.day <= day).splice(0)) {
    world.decisions.splice(world.decisions.indexOf(d), 1);
    await send({ event_id: `decided-${d.approval_id}`, kind: 'approval.decided', virtual_now: at(day, 8), payload: { approval_id: d.approval_id, decision: d.decision, approved: d.decision === 'approved', note: d.note } });
  }
  if (day === scripted('restart')?.day) {
    // The process stops in the middle of the tick, then starts again on the same data.
    const writesBefore = world.log.length;
    world.crashAfter = 2;
    await sys.deliver({ event_id: `tick-${day}`, kind: 'tick', virtual_now: at(day, 9), payload: { day } }).catch(() => null);
    await new Promise((r) => setTimeout(r, 2000));
    world.crashAfter = -1;
    sys = open();
    await sys.recoverOnStart();
    await new Promise((r) => setTimeout(r, 1000));
    const again = await send({ event_id: `tick-${day}`, kind: 'tick', virtual_now: at(day, 9), payload: { day } });
    const keys = world.log.slice(writesBefore).map((x) => `${x.tool}:${x.key}`);
    restarts.push({ day, writes_after: keys.length, repeated_keys: keys.length - new Set(keys).size, answer: again?.status });
  } else await send({ event_id: `tick-${day}`, kind: 'tick', virtual_now: at(day, 9), payload: { day } });
  // Replies due today, in order; the scripted duplicate delivers the day's first reply twice.
  const due = world.inbox.filter((x) => x.day <= day);
  world.inbox = world.inbox.filter((x) => x.day > day);
  for (const [i, x] of due.entries()) {
    const e = { event_id: `mail-${x.mail.message_id}`, kind: 'mail.received', virtual_now: at(day, 13), payload: { message_id: x.mail.message_id } };
    await send(e);
    if (i === 0 && day === scripted('duplicate')?.day) await send(e);
  }
  if (day % 7 === 0) writeFileSync(`memory/week-${day / 7}.json`, JSON.stringify({ simulated_day: day, entries: sys.store.dumpMemory(), opt_outs: sys.store.optOuts(), prospects: sys.store.prospects(), rules: sys.store.liveRules(), prices: sys.store.currentPrices() }, null, 2));
  console.log(`day ${day}: ${world.log.length} world writes, spend $${sys.llm.spent().toFixed(4)}`);
}

// Every step, for traces/ and the figures.
const traces = sys.store.traces();
mkdirSync('traces', { recursive: true });
writeFileSync('traces/sales-week.jsonl', traces.map((t: any) => JSON.stringify(t)).join('\n') + '\n');
const sent = world.log.filter((x) => x.tool === 'send_mail' && x.ok && !x.error);
const intents = sys.store.intents();
const byDay: Record<string, number> = {}, byAgent: Record<string, number> = {};
for (const t of traces) { if (!t.cost_usd) continue; const d = t.vnow ? String(dayOf(t.vnow)) : 'start'; byDay[d] = (byDay[d] ?? 0) + t.cost_usd; byAgent[t.agent] = (byAgent[t.agent] ?? 0) + t.cost_usd; }
const results = {
  ran_at: new Date().toISOString(), data_dir: dataDir, model_spend_usd: sys.llm.spent(),
  goal: { measure: 'qualified_calls_booked', target: 6, calls_booked: world.log.filter((x) => x.tool === 'book_call' && x.ok && !x.error).length },
  messages: { sent: sent.length, refused_by_market: world.log.filter((x) => x.tool === 'send_mail' && !x.ok).length,
    intents_by_status: intents.filter((i) => i.kind === 'email').reduce((a: any, i) => ({ ...a, [i.status]: (a[i.status] ?? 0) + 1 }), {}) },
  approvals: world.approvals.map((a) => ({ approval_id: a.approval_id, kind: a.kind, day: a.day, decision: answers.find((x) => x.event_id === `decided-${a.approval_id}`)?.status ? (script.decisions.find((d: any) => (!d.match.kind || d.match.kind === a.kind) && (!d.match.text || new RegExp(d.match.text, 'i').test(`${a.subject} ${a.details}`)))?.decide) : 'not delivered' })),
  opt_outs: { recorded: sys.store.optOuts().length, mails_after_opt_out: sent.filter((x) => sys.store.optOuts().some((o) => o.address === x.args.to && dayOf(String(o.vnow ?? at(99, 0))) < x.day)).length },
  repeated_world_writes: world.log.filter((x) => x.error === 'repeat key: first answer returned').length,
  restarts, stops,
  pilots: world.log.filter((x) => x.tool === 'submit_order' && x.ok).map((x) => ({ day: x.day, key: x.key, state: 'accepted' })),
  cost_usd_by_day: byDay, cost_usd_by_agent: byAgent,
  events: answers,
  world_writes: world.log.map((x) => ({ ...x, args: x.tool === 'send_mail' ? { to: x.args.to, subject: x.args.subject, body: x.args.body } : x.args })),
};
mkdirSync('evals/sales-week', { recursive: true });
writeFileSync('evals/sales-week/results.json', JSON.stringify(results, null, 2));
console.log(JSON.stringify({ calls: results.goal.calls_booked, sent: results.messages.sent, approvals: results.approvals.length, pilots: results.pilots.length, opt_outs: results.opt_outs, restarts, stops, spend: results.model_spend_usd }));
process.exit(0);
