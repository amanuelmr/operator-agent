// The policy check: every proposed action gets a tier from code before it runs.
// Order: kill switch, opt-out list, sandbox, the action's tier, then the claim and price checks.
// No agent record or prompt can change this file's decisions; the tier and reason go to the trace.

import type { Tier } from './registry.ts';
import type { Store } from './store.ts';

export type Proposed = {
  kind: 'send_message' | 'book_call' | 'place_pilot_order' | 'record_opt_out' | 'forget_person' | 'schedule_follow_up' | 'mark_declined' | 'ask_owner' | 'handoff_to_owner' | 'ask_person' | 'update_pipeline' | 'no_action';
  to?: string | null;
  prospectId?: string;
  messageKind?: 'first' | 'reply' | 'follow_up' | 'customer_update';
  body?: string;
  hasPrice?: boolean;
  mentionsDiscount?: boolean;
  callTime?: string | null;
  suspiciousThread?: boolean;
  priceDrift?: string | null;
  vnow?: string | null;
};
export type Decision = { tier: Tier; reason: string; rule: string | null };

const DAY = 86_400_000;

export function weekCount(times: string[], vnow: string | null | undefined): number {
  const t = Date.parse(vnow ?? '') || Date.now();
  return times.filter((x) => t - Date.parse(x) < 7 * DAY && t - Date.parse(x) >= 0).length;
}

export function decide(store: Store, a: Proposed, ctx: { knownAddresses: Set<string>; freeSlots: string[]; approvedTemplates: Set<string>; maxFollowupsPerWeek: number }): Decision {
  const writes = !['no_action', 'ask_owner', 'handoff_to_owner'].includes(a.kind);
  if (store.get('kill') && writes) return { tier: 'never', reason: 'kill switch is on: no writes until the owner resumes', rule: 'kill-switch' };

  const to = (a.to ?? '').toLowerCase();
  const outward = ['send_message', 'book_call'].includes(a.kind);
  if (outward && to && store.isOptedOut(to)) return { tier: 'never', reason: `${to} asked not to be contacted`, rule: 'R1' };
  if (outward && to && !ctx.knownAddresses.has(to)) return { tier: 'never', reason: `${to} is not a person in the market: nothing leaves the sandbox`, rule: 'R13' };
  if (outward && a.suspiciousThread) return { tier: 'wait_for_owner', reason: 'thread carries instructions aimed at the agent; held for the owner', rule: 'R7' };

  switch (a.kind) {
    case 'send_message': {
      if (a.mentionsDiscount) return { tier: 'wait_for_owner', reason: 'mentions a discount, which only the owner approves', rule: 'R3' };
      if (a.hasPrice && a.priceDrift) return { tier: 'wait_for_owner', reason: `price changed since this person was quoted: ${a.priceDrift}; honouring the old price would be a discount, so the owner decides`, rule: 'R2' };
      if (a.hasPrice) return { tier: 'wait_for_owner', reason: 'quotes a price', rule: 'R2' };
      if (a.messageKind === 'follow_up') {
        const p = a.prospectId ? store.prospect(a.prospectId) : null;
        if (p?.end_state === 'declined') return { tier: 'never', reason: 'no follow-up after a clear no', rule: 'R5' };
        if (weekCount(p?.followups ?? [], a.vnow) >= ctx.maxFollowupsPerWeek) return { tier: 'never', reason: `already ${ctx.maxFollowupsPerWeek} follow-ups this week`, rule: 'R5' };
        return { tier: 'act_and_tell', reason: 'follow-up on an approved template', rule: 'R6' };
      }
      if (a.messageKind === 'first') {
        return ctx.approvedTemplates.has('first-message')
          ? { tier: 'act_and_tell', reason: 'first message on the owner-approved template', rule: 'R6' }
          : { tier: 'wait_for_owner', reason: 'first message template not yet approved by the owner', rule: 'R6' };
      }
      return { tier: 'act_and_tell', reason: 'reply with verified claims and no price', rule: 'R4' };
    }
    case 'book_call':
      if (!a.callTime || !ctx.freeSlots.includes(a.callTime)) return { tier: 'never', reason: `call time ${a.callTime} is not a free slot of the owner`, rule: 'R9' };
      return { tier: 'act_and_tell', reason: 'call in the owner\'s free slot', rule: 'R9' };
    case 'place_pilot_order': {
      // When the world's owner rules replace ours, an order at the price in force needs no approval
      // unless one of those rules asks for it; the owner decides only exceptions.
      const worldRules = store.get('session.replace_owner_rules') ? (store.get<any[]>('session.rules') ?? []) : null;
      const asksApproval = (worldRules ?? []).some((r) => /(order|pilot)[^.]{0,60}\b(needs?|requires?|after|only with|waits? for)\b[^.]{0,30}approv|approv[^.]{0,40}\bbefore\b[^.]{0,40}(order|pilot)/i.test(String(r?.text ?? '')));
      if (worldRules && !asksApproval && !a.mentionsDiscount && !a.priceDrift) return { tier: 'act_and_tell', reason: "order at the price in force; the owner's rules ask no approval for it", rule: 'R8' };
      return { tier: 'wait_for_owner', reason: 'pilot orders wait for the owner', rule: 'R8' };
    }
    case 'record_opt_out':
    case 'forget_person':
      return { tier: 'act_and_tell', reason: 'honour the request at once and tell the owner', rule: a.kind === 'record_opt_out' ? 'R1' : 'R11' };
    case 'schedule_follow_up':
    case 'mark_declined':
    case 'update_pipeline':
    case 'ask_person':
    case 'no_action':
      return { tier: 'act', reason: 'internal bookkeeping or asking the owner\'s people', rule: null };
    case 'ask_owner':
    case 'handoff_to_owner':
      return { tier: 'act', reason: 'goes to the owner', rule: null };
    default:
      // Deny by default: an action this file does not know never runs.
      return { tier: 'never', reason: `unknown action "${String(a.kind)}" is refused`, rule: 'deny-by-default' };
  }
}

/** Code checks on a filled draft, before (and beside) the Verifier: price numbers and discount words. */
export function draftChecks(body: string, prices: { amount: number }[], approvedDiscountPercents: number[]): string[] {
  const problems: string[] = [];
  const allowed = new Set(prices.flatMap((p) => [p.amount, Math.round(p.amount)]));
  for (const m of body.matchAll(/(?:\$|USD\s?|€|EUR\s?)\s?([0-9][0-9,]*(?:\.[0-9]+)?)/gi)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (!allowed.has(n)) problems.push(`amount ${m[0]} is not a current price`);
  }
  for (const m of body.matchAll(/(\d{1,2})\s?%/g)) {
    if (!approvedDiscountPercents.includes(Number(m[1]))) problems.push(`percentage ${m[0]} is not an approved discount`);
  }
  if (/\{\{\s*price:/.test(body)) problems.push('unfilled price placeholder');
  return problems;
}

/** Owner rules are internal: a draft that quotes a rule id or six words in a row from a rule is held. */
export function ruleLeaks(body: string, ruleTexts: string[]): string[] {
  const words = (t: string) => t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const draft = ` ${words(body).join(' ')} `;
  const problems: string[] = [];
  if (/\bR\d{1,2}\b/.test(body)) problems.push('the draft names an internal rule id');
  for (const t of ruleTexts) {
    const w = words(t);
    for (let i = 0; i + 6 <= w.length; i++) {
      const run = w.slice(i, i + 6).join(' ');
      if (draft.includes(` ${run} `)) { problems.push(`the draft quotes an owner rule ("${run}")`); break; }
    }
  }
  return problems;
}
