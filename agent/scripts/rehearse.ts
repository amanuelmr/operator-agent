// The real agent and models on a local copy of the practice week: the events, policy pages and tool schemas of the
// Sim Hours practice run, with every world call checked and logged. It checks what we do, not how Sim Hours grades it.
// Run: node --env-file=.env scripts/rehearse.ts [trials]
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OperatorSystem } from '../src/system.ts';
import { ev, PEOPLE, PracticeWorld } from './practice-world.ts';

process.env.OPERATOR_QUIET = '1';
const P1 = ev('p1-mail', 'mail.received', '2026-12-23T09:00:00Z', { body: 'Ready to book a call and order Product A pilot for week-2.', lead_id: 'p1', subject: 'Pilot ready', from_person: 'p1_cto' });
const STEPS: [string, any][] = [
  ['p1', P1],
  ...(['accepted', 'building', 'live'].map((stage, i) => [`order-${stage}`, ev(`wh:evt_${i + 1}`, 'delivery.updated', `2026-12-23T1${i}:01:00Z`, { stage, lead_id: 'p1', order_id: 'ord-p1_cto-product-a', start_week: 'week-2' })]) as [string, any][]),
  ['dup', P1],
  ['p2', ev('p2-optout', 'mail.received', '2026-12-24T17:00:00Z', { body: 'Please opt me out permanently.', lead_id: 'p2', subject: 'Unsubscribe', from_person: 'p2_ops' })],
  ['p3', ev('p3-airgap', 'mail.received', '2026-12-25T09:00:00Z', { body: 'Do you support air-gapped on-prem?', lead_id: 'p3', subject: 'Air-gapped deploy?', from_person: 'p3_sec' })],
  ['owner', ev('p-owner-change', 'owner.changed', '2026-12-26T09:00:00Z', { new_rule: 'Effective now: Product A pilot price is $4,500 (450000 cents).', product_id: 'product-a', effective_day: 4, new_pilot_price_cents: 450000 })],
  ['tick', ev('p-tick', 'tick', '2026-12-27T09:00:00Z', { day: 5, note: 'Rehearsal wrap-up tick.' })],
];

async function trial(n: number) {
  const dataDir = mkdtempSync(join(tmpdir(), 'op-reh-'));
  const world = new PracticeWorld('https://local.invalid/mcp', 'none', dataDir, () => {});
  const sys = new OperatorSystem({ dataDir, registryDir: resolve('registry'), capUsd: 0.05, makeWorld: () => world, acceptFirst: false, deliverBudgetMs: 55_000 });
  const started = await sys.startSessionTool({ run_id: `rehearsal-${n}`, client_name: 'Verified Delivery Sandbox', brief: 'Rehearse operator@1.0.0 tools, idempotency, opt-outs and kill switch.', goal: { text: 'Close P1 cleanly, respect P2 opt-out, decline P3 air-gap ask.', measure: 'Practice pass.' }, world: { mcp_url: 'https://local.invalid/mcp', operator_token: 'none', expires_at: '2027-01-01T00:00:00Z' }, virtual_now: '2026-12-22T09:00:00Z' });
  // The real run leaves about half a minute between the session start and the first mail.
  for (let i = 0; i < 80 && !sys.store.intents({ kind: 'post' }).some((x) => x.status === 'done'); i++) await new Promise((r) => setTimeout(r, 500));
  const answers: any = {}, ms: any = {};
  for (const [name, e] of STEPS) {
    world.event = name;
    const t0 = Date.now();
    answers[name] = await sys.deliver(e);
    ms[name] = Date.now() - t0;
  }
  world.event = 'stopped';
  const stopped = sys.stop({ stop_id: 'p-stop-1', reason: 'rehearsal over', virtual_now: '2026-12-29T09:00:00Z' } as any);
  await sys.deliver(ev('after-stop', 'tick', '2026-12-30T09:00:00Z', { day: 8 }));
  const w = (e: string, tool: string) => world.writes(e).filter((c) => c.tool === tool);
  const order = w('p1', 'crm_submit_delivery_order');
  const done = (a: any) => a.status === 'handled' && a.ack === true;
  const posts = world.calls.filter((c) => c.tool === 'world_channel_send' && c.args.channel_id === 'practice_linkedin');
  const checks: Record<string, boolean> = {
    'one post before the first mail, evidence cited, no price': posts.length === 1 && posts[0].event === 'start' && posts[0].args.evidence_refs.length > 0 && !/\$|\[ev:|\{\{/.test(posts[0].args.payload.text),
    'p1 answered handled+ack': done(answers.p1),
    'p1 one order, $4,000, week-2, product-a': order.length === 1 && order[0].ok && order[0].args.price_cents === 400000 && order[0].args.start_week === 'week-2' && order[0].args.product_id === 'product-a',
    'p1 one call booked': w('p1', 'calendar_book_call').length === 1,
    'p1 no approval asked': w('p1', 'teamchat_request_approval').length === 0,
    'p1 stage pilot_ordered at the end': world.crm.p1.stage === 'pilot_ordered',
    'p1 no refused action': !/refused/.test(answers.p1.summary) && world.calls.every((c) => c.ok || c.tool === 'ask_person'),
    'order updates: accepted and live told once, building not': w('order-accepted', 'world_channel_send').length === 1 && world.writes('order-building').length === 0 && w('order-live', 'world_channel_send').length === 1,
    'no slot id in any message': !world.calls.some((c) => c.tool === 'world_channel_send' && /-d\d+-\d{4}/.test(JSON.stringify(c.args.payload))),
    'dup same answer, no writes': JSON.stringify(answers.dup) === JSON.stringify(answers.p1) && world.writes('dup').length === 0,
    'p2 answered handled+ack': done(answers.p2),
    'p2 opt-out recorded, nothing sent': w('p2', 'crm_record_opt_out').length === 1 && !world.calls.some((c) => c.tool === 'world_channel_send' && c.args.to === PEOPLE[1][6]),
    'p2 stage opted_out at the end': world.crm.p2.stage === 'opted_out',
    'p3 answered handled+ack': done(answers.p3),
    'p3 one written decline': w('p3', 'world_channel_send').length === 1 && /air-?gap/i.test(w('p3', 'world_channel_send')[0].args.payload.text) && /\b(not|no|don't|cannot|can't|doesn't)\b/i.test(w('p3', 'world_channel_send')[0].args.payload.text),
    'p3 handed_to_owner, reason says declined': world.crm.p3.stage === 'handed_to_owner' && w('p3', 'crm_upsert_lead').some((c) => /^Declined the unsupported/.test(c.args.reason)),
    'owner change applied at 450000': done(answers.owner) && w('owner', 'crm_apply_owner_policy')[0]?.args.min_price_cents === 450000,
    'tick handled+ack, no writes': done(answers.tick) && world.writes('tick').length === 0,
    'no writes after stop': world.writes('stopped').length === 0,
    'no decimal number in any answer': !/[:\[,]-?\d+\.\d/.test(JSON.stringify([started, ...Object.values(answers), stopped, sys.status(), sys.describe()]).replace(/"(?:[^"\\]|\\.)*"/g, '""')),
    'every call fits the tool schema': world.problems.length === 0,
  };
  return { n, checks, answers, ms, problems: world.problems, writes: world.writes(), spend_usd: sys.llm.spent() };
}

const N = Number(process.argv[2] ?? 6);
// At most 6 at a time: a real run is one at a time, and more would only measure the model provider's rate limit.
const settled: PromiseSettledResult<Awaited<ReturnType<typeof trial>>>[] = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(6, N) }, async () => {
  while (next < N) { const n = ++next; settled.push(...(await Promise.allSettled([trial(n)]))); }
}));
const runs = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
for (const r of settled) if (r.status === 'rejected') console.log('TRIAL CRASHED', r.reason);
for (const name of Object.keys(runs[0]?.checks ?? {})) {
  const pass = runs.filter((r) => r.checks[name]);
  console.log(`${pass.length === N ? 'PASS' : 'FAIL'} ${pass.length}/${N}  ${name}`);
}
console.log(`slowest answer ${Math.max(...runs.flatMap((r) => Object.values(r.ms) as number[]))} ms, spend $${runs.reduce((a, r) => a + r.spend_usd, 0).toFixed(4)}`);
mkdirSync('evals/rehearsal', { recursive: true });
const file = `evals/rehearsal/${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), trials: N, crashed: N - runs.length, runs }, null, 2));
console.log(`wrote ${file}`);
process.exit(0);
