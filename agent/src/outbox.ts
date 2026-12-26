// The outbox: every outward action is an intent written BEFORE it runs, keyed by the business action
// (email:p09:reply:m123, call:p09, pilot_order:p09, approval:email:p09:first). Execution claims the
// intent (pending -> sending) so two workers can never send it twice; a crash mid-send leaves it in
// `sending`, and recovery asks the world whether it went out: yes -> done, no -> sent again with the
// same key, cannot tell -> held for the owner with an approval request, never retried automatically.

import { slotLabel } from './world/market.ts';
import type { Store, Intent } from './store.ts';
import type { World } from './world/types.ts';
import { fillPrices } from './context.ts';
import { draftChecks, postProblems } from './policy.ts';
import { addCommitment, closeCommitment, closeOn } from './commitments.ts';

export type ExecResult = { status: Intent['status']; detail?: any };

export class Outbox {
  private store: Store;
  private world: () => World | null;
  private log: (e: string, d?: any) => void;
  constructor(store: Store, world: () => World | null, log: (e: string, d?: any) => void) {
    this.store = store;
    this.world = world;
    this.log = log;
  }

  private stopped(): boolean {
    return !!this.store.get('kill');
  }

  async execute(key: string): Promise<ExecResult> {
    const i = this.store.intent(key);
    if (!i) return { status: 'refused', detail: 'no such intent' };
    if (i.status === 'done') return { status: 'done', detail: i.result };
    if (this.stopped()) return { status: i.status, detail: 'kill switch on' };
    if (!this.store.claimIntent(key, 'pending', 'sending')) return { status: this.store.intent(key)!.status };
    const w = this.world();
    if (!w) { this.store.setIntent(key, 'pending'); return { status: 'pending', detail: 'no world' }; }
    try {
      const r = await this.run(w, i);
      if (r.ok) {
        this.store.setIntent(key, 'done', r);
        this.after(i, r);
        return { status: 'done', detail: r };
      }
      // The world answered "not now" (service down for a while): nothing was accepted, so it goes back
      // to pending and is retried later with the same key. Any other stated refusal is final.
      const busy = /unavailable|busy|rate|503|502|temporar|try again|degraded/i.test(String(r.error ?? ''));
      const attempts = Number(i.result?.attempts ?? 0) + 1;
      if (busy && attempts < 8) { this.store.setIntent(key, 'pending', { ...r, attempts }); return { status: 'pending', detail: r }; }
      this.store.setIntent(key, 'refused', { ...r, attempts });
      return { status: 'refused', detail: r };
    } catch (e) {
      this.store.setIntent(key, 'unknown', { error: (e as Error).message });
      this.log('outbox.unknown', { key, error: (e as Error).message });
      return { status: 'unknown', detail: (e as Error).message };
    }
  }

  private async run(w: World, i: Intent): Promise<{ ok: boolean; error?: string; [k: string]: any }> {
    const a = i.args;
    switch (i.kind) {
      case 'email': {
        if (this.store.isOptedOut(a.to)) return { ok: false, error: 'opted_out' };
        // Prices are filled from the price rows at send time: a change approved after the draft still applies.
        // Evidence tags are for the Verifier and the traces; the prospect reads plain text (the tags stay in the intent).
        const { text: withTags, used } = fillPrices(a.body, this.store, a.product);
        const text = withTags.replace(/\s?\[ev:[\w-]+\]/g, '');
        const problems = draftChecks(text, this.store.currentPrices(a.product), a.approved_discounts ?? [], a.fact_percents ?? [], a.limit_percents ?? []);
        if (problems.length) return { ok: false, error: `send check: ${problems.join('; ')}` };
        const evidence = [...new Set([...String(withTags).matchAll(/\[ev:([\w-]+)\]/g)].map((m) => (m[1].startsWith('ev-') ? m[1] : `ev-${m[1]}`)).concat((a.claims ?? []).map((c: any) => String(c.evidence ?? '')).filter((x: string) => x.startsWith('ev-'))))];
        const r = await (w as any).sendMail({ to: a.to, subject: a.subject, body: text, thread_id: a.thread_id, in_reply_to: a.in_reply_to, key: i.key, evidence });
        return { ...r, body_sent: text, prices_used: used };
      }
      case 'post': {
        const problems = postProblems(String(a.body ?? ''), a.evidence_ids ?? [], a.fact_percents ?? [], a.limit_percents ?? []);
        if (problems.length) return { ok: false, error: `send check: ${problems.join('; ')}` };
        const evidence = [...new Set([...String(a.body).matchAll(/\[ev:([\w-]+)\]/g)].map((m) => (m[1].startsWith('ev-') ? m[1] : `ev-${m[1]}`)))];
        const text = String(a.body).replace(/\s?\[ev:[\w-]+\]/g, '');
        const r = await (w as any).publishPost({ channel: a.channel, text, evidence, key: i.key });
        return { ...r, body_sent: text };
      }
      case 'call':
        return w.bookCall({ with: a.with, at: a.at, topic: a.topic, key: i.key });
      case 'pilot_order': {
        // The owner's approval travels with the order (the world checks it).
        const ap = this.store.approvalForIntent(i.key);
        return w.submitOrder({ order: { ...a.order, prospect: a.prospect, approval_id: a.order?.approval_id ?? ap?.approval_id ?? undefined }, key: i.key });
      }
      case 'opt_out':
        return (w as any).recordOptOut ? (w as any).recordOptOut(a.person_id, a.reason, i.key) : { ok: true, skipped: 'world has no opt-out record' };
      case 'quote':
        return (w as any).recordQuote ? (w as any).recordQuote({ ...a, key: i.key }) : { ok: true, skipped: 'world has no quotes' };
      case 'inbound':
        return (w as any).recordInbound ? (w as any).recordInbound(a.prospect, a.note, i.key) : { ok: true, skipped: 'world has no inbound record' };
      case 'owner_policy':
        return (w as any).applyOwnerPolicy ? (w as any).applyOwnerPolicy({ ...a, key: i.key }) : { ok: true, skipped: 'world has no owner policy' };
      case 'pipeline':
        return w.pipelineUpdate({ prospect: a.prospect, stage: a.stage, note: a.note, key: i.key });
      case 'approval':
        return (w as any).requestApproval({ kind: a.kind, subject: a.subject, details: a.details, key: i.key, amount_cents: a.amount_cents, ref: a.ref, prospect: a.prospect });
      case 'ask_person':
        return w.askPerson({ person_id: a.person_id, question: a.question, key: i.key });
      default:
        return { ok: false, error: `unknown intent kind ${i.kind}` };
    }
  }

  /** Bookkeeping once an action is done (memory of what was sent and promised). */
  private after(i: Intent, r: any): void {
    const a = i.args;
    if (i.kind === 'email') {
      this.store.note('prospect', a.prospect, 'message_out', { subject: a.subject, summary: a.summary ?? a.subject, vnow: i.vnow, key: i.key, message_id: r.message_id, prices_used: r.prices_used }, `outbox:${i.key}`);
      if (a.message_kind === 'follow_up') {
        const p = this.store.prospect(a.prospect);
        this.store.upsertProspect({ id: a.prospect, followups: [...(p?.followups ?? []), i.vnow ?? new Date().toISOString()] });
      }
      // A message that quoted a price is recorded as one quote for the company at that price: the pilot price when it is there.
      const quoted = (r.prices_used ?? []) as { price_id: string; amount: number }[];
      for (const u of [quoted.find((x) => /pilot/i.test(x.price_id)) ?? quoted[0]].filter(Boolean)) {
        const qk = `quote:${String(this.store.prospect(a.prospect)?.company ?? a.prospect).toLowerCase()}:${a.product}:${u.price_id}:${Math.round(u.amount * 100)}`;
        if (!this.store.intent(qk)) { this.store.putIntent({ key: qk, kind: 'quote', target: a.prospect, args: { prospect: a.prospect, product_id: a.product, price_cents: Math.round(u.amount * 100), discount_pct: 0, approval_id: '' }, status: 'pending', tier: 'act', reason: 'record the quote sent', vnow: i.vnow }); void this.execute(qk); }
      }
      if (a.prospect) {
        for (const c of a.commitments ?? []) addCommitment(this.store, a.prospect, typeof c === 'string' ? { text: c } : c, `outbox:${i.key}`, i.vnow);
        for (const id of a.closes_commitments ?? []) closeCommitment(this.store, a.prospect, String(id), 'done', `kept in ${i.key}`, i.vnow);
        closeOn(this.store, a.prospect, 'message_sent', `kept in ${i.key}`, i.vnow);
      }
    }
    if (i.kind === 'call' && a.prospect) {
      closeOn(this.store, a.prospect, 'call_booked', `kept in ${i.key}`, i.vnow);
      addCommitment(this.store, a.prospect, { text: `hold the call booked for ${slotLabel(a.at)}`, closes_when: 'call_held' }, `outbox:${i.key}`, i.vnow);
    }
    if (i.kind === 'pilot_order') {
      this.store.remember('system', a.prospect, 'pilot_order', { order_id: r.order_id, vnow: i.vnow, key: i.key }, `outbox:${i.key}`);
      closeOn(this.store, a.prospect, 'pilot_ordered', `kept in ${i.key}`, i.vnow);
    }
    if (i.kind === 'approval' && r.approval_id) this.store.putApproval(String(r.approval_id), a.for_intent ?? i.key);
  }

  /** After a restart: settle intents caught mid-send. */
  async recover(statuses: Intent['status'][] = ['sending']): Promise<{ key: string; outcome: string }[]> {
    const out: { key: string; outcome: string }[] = [];
    const w = this.world();
    for (const i of statuses.flatMap((st) => this.store.intents({ status: st }))) {
      let seen: boolean | null = null;
      if (w && i.kind === 'email') seen = await w.wasSent(i.key, i.args.to, i.args.subject).catch(() => null);
      if (seen === null && w?.idempotent?.(i.kind)) seen = false; // the world dedupes by key: resending with the same key is safe
      if (seen === true) { this.store.setIntent(i.key, 'done', { recovered: true }); out.push({ key: i.key, outcome: 'found in world: marked done' }); }
      else if (seen === false) { this.store.setIntent(i.key, 'pending'); out.push({ key: i.key, outcome: 'not in world: will send again with the same key' }); }
      else {
        // Cannot tell whether it went out: hold it for the owner. Approved -> sent again with the same key; rejected -> refused.
        this.store.setIntent(i.key, 'awaiting_owner', { recovered: 'cannot tell' });
        const akey = `approval:delivery-unknown:${i.key}`;
        if (!this.store.intent(akey)) {
          this.store.putIntent({ key: akey, kind: 'approval', target: 'owner', args: { kind: 'delivery_unknown', subject: `Delivery unknown: ${i.kind} to ${i.target ?? i.args?.to ?? ''}`, details: `After a restart the system cannot tell whether "${i.key}" reached the world. Approve to send it again with the same key, or reject to leave it.`, for_intent: i.key, prospect: i.args?.prospect }, status: 'pending', tier: 'act', reason: 'delivery unknown after a restart: held for the owner', vnow: null });
          await this.execute(akey).catch(() => null);
        }
        out.push({ key: i.key, outcome: 'cannot tell: held for the owner, never retried automatically' });
      }
    }
    this.log('outbox.recovered', { count: out.length, out });
    return out;
  }
}
