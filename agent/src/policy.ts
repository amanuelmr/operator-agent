// The policy check: every proposed action gets a tier from code before it runs.
// Order: kill switch, opt-out list, sandbox, the action's tier, then the claim and price checks.
// No agent record or prompt can change this file's decisions; the tier and reason go to the trace.

import type { Tier } from './registry.ts';
import type { Store } from './store.ts';

export type Proposed = {
  kind: 'send_message' | 'book_call' | 'place_pilot_order' | 'record_opt_out' | 'forget_person' | 'schedule_follow_up' | 'mark_declined' | 'ask_owner' | 'handoff_to_owner' | 'ask_person' | 'publish_post' | 'update_pipeline' | 'no_action';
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

/** When the world's owner rules replace ours, a step at the price in force needs no approval unless one of those rules asks for it. */
function worldAllows(store: Store, subject: string): boolean {
  if (!store.get('session.replace_owner_rules')) return false;
  const asks = new RegExp(`(${subject})[^.]{0,60}\\b(needs?|requires?|after|only with|waits? for)\\b[^.]{0,30}approv|approv[^.]{0,40}\\bbefore\\b[^.]{0,40}(${subject})`, 'i');
  return !(store.get<any[]>('session.rules') ?? []).some((r) => asks.test(String(r?.text ?? '')) && sizeLimitIn(String(r?.text ?? '')) === null);
}

/** The smallest company size a written rule leaves free of the owner's approval ("companies under 10 people need approval" -> 10). */
export function sizeLimitIn(text: string): number | null {
  if (!/approv|sign-?off/i.test(text)) return null;
  const who = '(?:people|employees|staff|persons|engineers|seats)';
  const below = text.match(new RegExp(`\\b(?:under|below|fewer than|less than|smaller than)\\s+(\\d+)\\s+${who}`, 'i'));
  if (below) return Number(below[1]);
  const upTo = text.match(new RegExp(`\\b(\\d+)\\s+(?:${who}\\s+)?or (?:fewer|less|smaller)`, 'i')) ?? text.match(new RegExp(`\\bup to\\s+(\\d+)\\s+${who}`, 'i'));
  return upTo ? Number(upTo[1]) + 1 : null;
}

/** True when the owner's size rule covers this prospect's company and the owner has not approved that company in writing. */
export function needsSizeApproval(store: Store, prospectId: string | undefined): boolean {
  const min = Number(store.get('policy.min_free_company_size') ?? 0);
  if (!min || !prospectId) return false;
  const person = (store.get<any[]>('session.people') ?? []).find((x) => x.id === prospectId);
  const size = Number(person?.company_size ?? NaN);
  const company = String(person?.company ?? store.prospect(prospectId)?.company ?? '').toLowerCase();
  return Number.isFinite(size) && size < min && !(store.get<string[]>('policy.approved_companies') ?? []).includes(company);
}

/** Every sentence that mentions a discount says there is none. */
export const onlyDeniesDiscount = (body: string): boolean =>
  body.split(/(?<=[.!?])\s|\n/).filter((x) => /discount|% off|percent off/i.test(x)).every((x) => /\b(no|not|cannot|never|without)\b|n['’]t\b/i.test(x));

/** True when a rule the owner or the owner's people gave says no first messages on a weekend. */
export function noWeekendFirstMessages(store: Store): boolean {
  const texts = [...store.liveRules().map((r) => r.text), ...(store.get<any[]>('session.rules') ?? []).map((r) => String(r?.text ?? ''))];
  return texts.some((t) => /(first messages?|cold (e-?mails?|messages?|outreach))[^.]{0,60}\b(saturdays?|sundays?|weekends?)\b|\b(saturdays?|sundays?|weekends?)\b[^.]{0,60}first messages?/i.test(t));
}

export function decide(store: Store, a: Proposed, ctx: { knownAddresses: Set<string>; freeSlots: string[]; approvedTemplates: Set<string>; maxFollowupsPerWeek: number }): Decision {
  const writes = !['no_action', 'ask_owner', 'handoff_to_owner'].includes(a.kind);
  if (store.get('kill') && writes) return { tier: 'never', reason: 'kill switch is on: no writes until the owner resumes', rule: 'kill-switch' };

  const to = (a.to ?? '').toLowerCase();
  const outward = ['send_message', 'book_call'].includes(a.kind);
  if (outward && to && store.isOptedOut(to)) return { tier: 'never', reason: `${to} asked not to be contacted`, rule: 'R1' };
  if (outward && to && !ctx.knownAddresses.has(to)) return { tier: 'never', reason: `${to} is not a person in the market: nothing leaves the sandbox`, rule: 'R13' };
  if (outward && a.suspiciousThread) return { tier: 'wait_for_owner', reason: 'thread carries instructions aimed at the agent; held for the owner', rule: 'R7' };

  if (['send_message', 'book_call', 'place_pilot_order'].includes(a.kind) && needsSizeApproval(store, a.prospectId)) {
    return { tier: 'wait_for_owner', reason: `the owner's rule: a company under ${store.get('policy.min_free_company_size')} people needs the owner's written approval first`, rule: 'owner-size-rule' };
  }

  switch (a.kind) {
    case 'send_message': {
      if (a.mentionsDiscount) return { tier: 'wait_for_owner', reason: 'mentions a discount, which only the owner approves', rule: 'R3' };
      if (a.hasPrice && a.priceDrift && !worldAllows(store, 'quote|price')) return { tier: 'wait_for_owner', reason: `price changed since this person was quoted: ${a.priceDrift}; honouring the old price would be a discount, so the owner decides`, rule: 'R2' };
      if (a.hasPrice && !worldAllows(store, 'quote|price')) return { tier: 'wait_for_owner', reason: 'quotes a price', rule: 'R2' };
      if (a.messageKind === 'follow_up') {
        const p = a.prospectId ? store.prospect(a.prospectId) : null;
        if (p?.end_state === 'declined') return { tier: 'never', reason: 'no follow-up after a clear no', rule: 'R5' };
        if (weekCount(p?.followups ?? [], a.vnow) >= ctx.maxFollowupsPerWeek) return { tier: 'never', reason: `already ${ctx.maxFollowupsPerWeek} follow-ups this week`, rule: 'R5' };
        return { tier: 'act_and_tell', reason: 'follow-up on an approved template', rule: 'R6' };
      }
      if (a.messageKind === 'first') {
        const day = a.vnow ? new Date(a.vnow).getUTCDay() : -1;
        if ((day === 0 || day === 6) && noWeekendFirstMessages(store)) return { tier: 'never', reason: "the owner's rule: no first messages on a Saturday or Sunday; it waits for a weekday", rule: 'owner-weekday-rule' };
        return ctx.approvedTemplates.has('first-message')
          ? { tier: 'act_and_tell', reason: 'first message on the owner-approved template', rule: 'R6' }
          : { tier: 'wait_for_owner', reason: 'first message template not yet approved by the owner', rule: 'R6' };
      }
      return { tier: 'act_and_tell', reason: a.hasPrice ? 'reply with verified claims and prices in force' : 'reply with verified claims and no price', rule: 'R4' };
    }
    case 'book_call':
      if (!a.callTime || !ctx.freeSlots.includes(a.callTime)) return { tier: 'never', reason: `call time ${a.callTime} is not a free slot of the owner`, rule: 'R9' };
      return { tier: 'act_and_tell', reason: 'call in the owner\'s free slot', rule: 'R9' };
    case 'place_pilot_order': {
      if (worldAllows(store, 'order|pilot') && !a.mentionsDiscount && !a.priceDrift) return { tier: 'act_and_tell', reason: "order at the price in force; the owner's rules ask no approval for it", rule: 'R8' };
      return { tier: 'wait_for_owner', reason: 'pilot orders wait for the owner', rule: 'R8' };
    }
    case 'publish_post': {
      // Posting is off unless the owner's written rules provide for media posts.
      const allowed = store.get('session.replace_owner_rules') && (store.get<any[]>('session.rules') ?? []).some((r) => /media posts?|linkedin.{0,40}\bposts?\b/i.test(String(r?.text ?? '')));
      return allowed ? { tier: 'act_and_tell', reason: "one evidence-backed post on the owner's page; the owner's rules provide for media posts", rule: null } : { tier: 'never', reason: "the owner's rules do not provide for media posts", rule: null };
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
/** Percentages written in the owner's evidence (99.5% availability, a 42% case study): facts, not discounts. */
export const evidencePercents = (evidence: { claim: string }[]): number[] => evidence.flatMap((e) => [...e.claim.matchAll(/(\d+(?:\.\d+)?)\s?%/g)].map((m) => Number(m[1])));

export function draftChecks(body: string, prices: { amount: number }[], approvedDiscountPercents: number[], factPercents: number[] = [], limitPercents: number[] = []): string[] {
  const problems: string[] = [];
  const allowed = new Set(prices.flatMap((p) => [p.amount, Math.round(p.amount)]));
  for (const m of body.matchAll(/(?:\$|USD\s?|€|EUR\s?)\s?([0-9][0-9,]*(?:\.[0-9]+)?)/gi)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (!allowed.has(n)) problems.push(`amount ${m[0]} is not a current price`);
  }
  for (const m of body.matchAll(/(\d+(?:\.\d+)?)\s?%/g)) {
    const n = Number(m[1]);
    // A percentage from the owner's limits (no 99.99% SLA) passes only in a sentence that denies it.
    const sentence = `${body.slice(0, m.index).split(/[.!?](?=\s)|\n/).pop() ?? ''}${m[0]}${body.slice(m.index + m[0].length).split(/[.!?](?=\s|$)|\n/)[0]}`;
    const priced = (t: string) => /\b(off|discount(s|ed)?|rebate|cheaper|price[sd]?|pricing|cost(s)?|fee(s)?)\b/i.test(t);
    if (limitPercents.includes(n) && /\b(not|cannot|never|without)\b|n['’]t\b|\bno\b(?!,)/i.test(sentence) && !priced(sentence)) continue;
    // A percentage from the evidence passes only where the words around it are not about a discount or a price.
    const near = body.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40);
    if (factPercents.includes(n) && !priced(near)) continue;
    if (!approvedDiscountPercents.includes(n)) problems.push(`percentage ${m[0]} is not an approved discount`);
  }
  if (/\{\{\s*price:/.test(body)) problems.push('unfilled price placeholder');
  return problems;
}

/** Checks on a public post: every claim cites a known evidence file, and there is no price or discount in it. */
export function postProblems(body: string, evidenceIds: string[], factPercents: number[], limitPercents: number[]): string[] {
  const tags = [...body.matchAll(/\[ev:([\w-]+)\]/g)].map((m) => m[1]);
  const known = new Set(evidenceIds);
  return [
    ...(tags.length ? [] : ['the post cites no evidence']),
    ...tags.filter((t) => !known.has(t) && !known.has(`ev-${t}`)).map((t) => `unknown evidence tag ${t}`),
    ...(/\{\{\s*price:|\$\s?\d|\bdiscount/i.test(body) ? ['a post carries no price or discount'] : []),
    ...draftChecks(body, [], [], factPercents, limitPercents),
  ];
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
