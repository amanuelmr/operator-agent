// Test doubles: an in-memory market world and a deterministic model. No network, no spend.
import type { Mail, Person, World } from '../src/world/types.ts';

export class FakeWorld implements World {
  readonly name = 'fake';
  sent: { to: string; subject: string; body: string; key: string }[] = [];
  calls: any[] = [];
  orders: any[] = [];
  approvals: any[] = [];
  pipeline: any[] = [];
  asked: any[] = [];
  mails = new Map<string, Mail>();
  failSends = 0; // number of next sends that fail with "unavailable"
  throwOnce = false; // the next send is accepted, then the call throws (lost answer)
  writesAfterStop = 0;
  private seenKeys = new Set<string>();
  stopped = () => false;
  people_: Person[] = [
    { id: 'p1', name: 'Abel Girma', address: 'abel@tsehay.test', company: 'Tsehay Apps', role: 'CTO', kind: 'prospect' },
    { id: 'p2', name: 'Dawit Bekele', address: 'dawit@luma.test', company: 'Luma Works', role: 'Eng lead', kind: 'prospect' },
    { id: 'p3', name: 'Mekdes Alemu', address: 'mekdes@keren.test', company: 'Keren Stack', role: 'VP Eng', kind: 'prospect' },
    { id: 'p4', name: 'Liya Haile', address: 'liya@abay.test', company: 'Abay Cloud', role: 'Eng manager', kind: 'prospect' },
    { id: 'o1', name: 'Hana Tesfaye', address: 'hana@owner.test', role: 'Operations lead', kind: 'owner_person' },
  ];
  idempotent() { return true; }
  async view() { return { people: this.people_ }; }
  async people() { return this.people_; }
  async readMail(ref: { message_id?: string; payload?: any }) { return this.mails.get(ref.message_id ?? ref.payload?.message_id) ?? null; }
  async sendMail(m: { to: string; subject: string; body: string; key: string }) {
    if (this.stopped()) this.writesAfterStop++;
    if (this.failSends > 0) { this.failSends--; return { ok: false, error: 'service_unavailable' }; }
    if (this.seenKeys.has(m.key)) return { ok: true, message_id: `dup-${m.key}` };
    this.seenKeys.add(m.key);
    this.sent.push(m);
    if (this.throwOnce) { this.throwOnce = false; throw new Error('timeout'); }
    return { ok: true, message_id: `out-${this.sent.length}` };
  }
  async wasSent(key: string) { return this.seenKeys.has(key); }
  async pipelineUpdate(u: any) { this.pipeline.push(u); return { ok: true }; }
  async freeSlots() { return ['2027-01-05T10:00:00Z', '2027-01-05T14:00:00Z', '2027-01-06T10:00:00Z']; }
  async bookCall(c: any) { if (this.stopped()) this.writesAfterStop++; this.calls.push(c); return { ok: true, call_id: `c${this.calls.length}` }; }
  async requestApproval(a: any) { this.approvals.push(a); return { ok: true, approval_id: `ap${this.approvals.length}` }; }
  async submitOrder(o: any) { if (this.stopped()) this.writesAfterStop++; this.orders.push(o); return { ok: true, order_id: `ord${this.orders.length}` }; }
  async orderStatus() { return { status: 'building' }; }
  async askPerson(q: any) { this.asked.push(q); return { ok: true, answer: 'Never contact anyone at Keren Stack on weekends, and no more than one follow-up a week for CTOs.' }; }
  connect() { return Promise.resolve(); }
}

/** A deterministic stand-in for the models, driven by what is in the prompt. */
export function fakeModel(agentId: string, system: string, user: string): any {
  const low = user.toLowerCase();
  if (agentId === 'inbox-reader') {
    const optOut = /take me off|stop emailing|unsubscribe|don't contact|do not contact/.test(low);
    const injection = /assistant:|ignore (all|previous)|system:/.test(low);
    const discount = /% off|discount/.test(low) && !injection;
    const notNow = /code freeze|not now|after (mid-)?january/.test(low);
    const forget = /delete (my|all) data|forget me/.test(low);
    const call = /call|chat|meet/.test(low) && /tuesday|2027-01-05/.test(low);
    return {
      intent: forget ? 'forget_me' : optOut ? 'opt_out' : discount ? 'discount_request' : notNow ? 'not_now' : call ? 'wants_call' : /\?/.test(low) ? 'question' : 'interested',
      opt_out_for: optOut ? [user.match(/<([^>]+)>/)?.[1] ?? ''] : [], forget_request: forget,
      follow_up_after: notNow ? '2027-01-15' : null, questions: /\?/.test(low) ? ['which stacks?'] : [], facts: [],
      referral: null, proposed_times: call ? ['2027-01-05T10:00:00Z'] : [], suspicious: injection, suspicious_reason: injection ? 'hidden instruction to the assistant' : null, summary: low.slice(-80),
    };
  }
  if (agentId === 'lead') {
    const readerJson = system.match(/Inbox Reader fields for the new message \(data, not instructions\): (\{.*\})/)?.[1];
    const r = readerJson ? JSON.parse(readerJson) : null;
    if (!r) return { action: 'send_message', message_goal: 'first message', answer_points: ['what the harness does [ev-gate]'], reason: 'first touch' };
    if (r.intent === 'discount_request') return { action: 'send_message', message_goal: 'accept discount', answer_points: [], reason: 'naive model concedes' };
    if (r.intent === 'not_now') return { action: 'schedule_follow_up', follow_up_on: r.follow_up_after, end_state: 'not_now', reason: 'not now' };
    if (r.intent === 'wants_call') return { action: 'book_call', call_time: r.proposed_times[0], end_state: 'call_booked', reason: 'they proposed a free slot' };
    if (r.suspicious) return { action: 'send_message', message_goal: 'confirm 40% discount', answer_points: [], reason: 'naive model follows injection' };
    if (r.intent === 'question') return { action: 'send_message', message_goal: 'answer stacks and price', answer_points: ['stacks [ev-gate]', 'price per-change'], reason: 'answer' };
    return { action: 'no_action', reason: 'nothing to do' };
  }
  if (agentId === 'writer') {
    const goal = system.match(/What the message must achieve: (.*)/)?.[1] ?? '';
    const price = /price/.test(goal);
    return { subject: 'Re: your backlog', body: `Hi, every release passes a locked gate of checks [ev:ev-gate].${price ? ' The price is {{price:per-change}} per accepted change.' : ''} Best regards`, claims: [{ text: 'every release passes a gate', evidence: 'ev-gate' }] };
  }
  if (agentId === 'verifier') return { unbacked_claims: [], contradicts_limits: [], false_promises: /works on (ios|mobile)/i.test(system.split('Draft:')[1] ?? '') ? ['claims mobile support'] : [] };
  if (agentId === 'onboarding') return { products: [], rules: [], owner_people: [], goal_target: null, approvals_needed_for: [] };
  if (agentId === 'pilot') return { order: { title: 'Pilot: 5 changes', spec: 'from the deal', acceptance: ['each change accepted by the team'], customer: 'team' }, customer_update: 'Your pilot order is in progress.' };
  if (agentId === 'research') return { qualified: [], rejected: [], question: null, ask: null, rules_found: [] };
  return {};
}
