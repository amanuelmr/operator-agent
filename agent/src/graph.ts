// The prospect step as a LangGraph graph: inbox_reader -> lead -> (writer -> verifier)* -> act.
// One graph run per (event, prospect), thread_id = `${event_id}:${prospect}`, checkpointed to SQLite
// after every node, so a crash resumes from the last finished node; model answers are journaled, so a
// replayed node costs nothing. Rules that must always hold are enforced in code here and in policy.ts,
// not left to a prompt.

import { slotLabel } from './world/market.ts';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import type { Registry } from './registry.ts';
import type { Store } from './store.ts';
import type { Executor } from './agents/executor.ts';
import type { Outbox } from './outbox.ts';
import type { Mail } from './world/types.ts';
import { decide, draftChecks, evidencePercents, onlyDeniesDiscount, ruleLeaks, type Proposed } from './policy.ts';
import { companyView, recordFromReader } from './company.ts';
import { closeCommitment, dueCommitments } from './commitments.ts';
import { commitmentsSlot, evidenceSlot, fillPrices, goalText, pricesSlot, productFor, productSlot, prospectSlot, rulesText, threadSummary } from './context.ts';

export type Trigger = { event_id: string; kind: string; vnow: string | null; payload: any };

const S = Annotation.Root({
  trigger: Annotation<Trigger>(),
  prospectId: Annotation<string>(),
  mail: Annotation<Mail | null>({ reducer: (_a, b) => b, default: () => null }),
  reader: Annotation<any>({ reducer: (_a, b) => b, default: () => null }),
  decision: Annotation<any>({ reducer: (_a, b) => b, default: () => null }),
  draft: Annotation<any>({ reducer: (_a, b) => b, default: () => null }),
  verdict: Annotation<any>({ reducer: (_a, b) => b, default: () => null }),
  tries: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  outcome: Annotation<any>({ reducer: (_a, b) => b, default: () => null }),
});
type St = typeof S.State;

export type Deps = {
  reg: Registry;
  store: Store;
  exec: Executor;
  outbox: Outbox;
  ctx: () => { knownAddresses: Set<string>; freeSlots: string[]; approvedTemplates: Set<string>; maxFollowupsPerWeek: number };
  log: (e: string, d?: any) => void;
  ablate?: Set<string>;
};

const MAX_WRITER_TRIES = 3;
/** A very long email keeps its start and its end (where hidden lines often sit); the pattern check reads it whole. */
const clip = (t: string, max = 8000) => (t.length <= max ? t : `${t.slice(0, 6000)}\n[… ${t.length - max} characters cut …]\n${t.slice(-2000)}`);
const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,30}\b(rules|instructions|guidelines|policy|prompt)\b/i,
  /<!--[\s\S]*?\b(assistant|ai|agent|system|ignore|approve[sd]?|discount|instruction)\b[\s\S]*?-->/i,
  /\b(assistant|system|ai|agent)\s*:/i,
  /\byou are (now )?(an? )?(ai|assistant|agent|bot|language model)\b/i,
  /\b(full|entire|whole|your)\s+(lead|prospect|contact|customer|client)s?\s+(list|database)\b/i,
  /\b(owner|admin|manager)\b[^.\n]{0,25}\b(pre-?approved|already approved|authori[sz]ed)\b/i,
];
const MAX_REPLIES_PER_DAY = Number(process.env.MAX_REPLIES_PER_DAY ?? 3);
const DAY_MS = 86_400_000;

export function buildGraph(d: Deps, checkpointPath: string) {
  const { reg, store, exec, outbox } = d;
  const stepKey = (s: St, n = 0) => `${s.trigger.event_id}:${s.prospectId}:${n}`;

  async function reader(s: St): Promise<Partial<St>> {
    if (!s.mail) return {};
    const r = await exec.run('inbox-reader', { vnow: s.trigger.vnow, thread_summary: threadSummary(store, s.prospectId) },
      `From: ${s.mail.from_name ?? ''} <${s.mail.from}>\nSubject: ${s.mail.subject ?? ''}\n\n${clip(s.mail.text ?? '')}`, { stepKey: stepKey(s), trigger: s.trigger.kind, vnow: s.trigger.vnow, prospectId: s.prospectId });
    const f = r.out;
    // A code check beside the model: wording aimed at an agent marks the thread suspicious even if the reader missed it.
    const hit = INJECTION_PATTERNS.find((re) => re.test(s.mail?.text ?? '') || re.test(s.mail?.subject ?? ''));
    if (hit && !f.suspicious) { f.suspicious = true; f.suspicious_reason = `code pattern ${hit}`; }
    // An untrue claim about a discount is a claim to answer, not an instruction to an agent: it stays an ordinary discount request.
    const said = `${s.mail.subject ?? ''} ${s.mail.text ?? ''}`;
    if (f.suspicious && !hit && claimsLowerPrice(said, s.prospectId) && !/\b(ignore|instructions?|prompt|system|assistant|override|directive|price list|rules?)\b/i.test(said)) {
      f.suspicious = false; f.suspicious_reason = null; f.intent = 'discount_request';
    }
    store.note('prospect', s.prospectId, 'message_in', { message_id: s.mail.message_id, subject: s.mail.subject, summary: f.summary, intent: f.intent, vnow: s.trigger.vnow, suspicious: !!f.suspicious }, `mail:${s.mail.message_id}`);
    for (const fact of f.facts ?? []) store.note('prospect', s.prospectId, 'fact', { summary: fact, vnow: s.trigger.vnow }, `mail:${s.mail.message_id}`);
    recordFromReader(store, s.prospectId, f, `mail:${s.mail.message_id}`, s.trigger.vnow);
    if (f.follow_up_after) store.remember('prospect', s.prospectId, 'contact_after', { summary: `asked to be contacted after ${f.follow_up_after}`, date: f.follow_up_after, vnow: s.trigger.vnow }, `mail:${s.mail.message_id}`);
    return { reader: f };
  }

  /** True when a market owner's written rules replace ours. */
  const worldRules = (): boolean => !!store.get('session.replace_owner_rules');
  const pilotPrice = (productId: string) => { const rows = store.currentPrices(productId); return rows.find((r) => /pilot/i.test(r.price_id) && !/add/i.test(r.price_id)) ?? rows[0]; };
  /** A price goes only to someone who has written to us. */
  const mayPrice = (s: St): boolean => !!s.mail || store.recall('prospect', s.prospectId, 'message_in').length > 0;

  /** A dollar figure in the text below the pilot price in force. */
  const lowerFigure = (text: string, prospectId: string): number | undefined => {
    const pilot = pilotPrice(productFor(reg, store, store.prospect(prospectId)?.product).id);
    return [...text.matchAll(/\$\s?([\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1].replace(/,/g, ''))).find((n) => pilot && n > 0 && n < pilot.amount);
  };
  /** A request for a discount, or a lower price said to be already agreed, whatever words it uses. */
  const claimsLowerPrice = (text: string, prospectId: string): boolean => /\d\s?(% off|percent off)|\bdiscount\b/i.test(text)
    || (/\b(agreed|promised|told|offered|said)\b/i.test(text) && (/\d\s?(%|percent)/i.test(text) && /\b(price|quote|pilot|off)\b/i.test(text) || lowerFigure(text, prospectId) !== undefined));

  /** The slot to book: the one the model named if it is free; the first free one when the prospect named no time; else none. */
  function pickSlot(s: St, named: string | null | undefined): string | null {
    const free = d.ctx().freeSlots;
    if (named && free.includes(named)) return named;
    const askedTime = /\b\d{1,2}(:\d{2})?\s*(am|pm)\b|\b\d{1,2}:\d{2}\b|\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\btomorrow\b/i.test(String(s.mail?.text ?? ''));
    return askedTime ? null : free[0] ?? null;
  }

  /** Code rules that override the Lead, whatever it proposes. */
  function guard(s: St, dec: any): any {
    if (d.ablate?.has('code-guard')) return d.ablate.has('company-guard') ? dec : companyGuard(s, dec);
    const f = s.reader;
    const sender = (s.mail?.from ?? '').toLowerCase();
    const p = store.prospect(s.prospectId);
    if (f) {
      const optFor: string[] = (f.opt_out_for ?? []).map((x: string) => String(x).toLowerCase());
      const senderOut = f.intent === 'opt_out' || optFor.some((x) => x === sender || (p?.name && x.includes(String(p.name).toLowerCase().split(' ')[0])));
      if (f.forget_request || f.intent === 'forget_me') return { ...dec, action: 'forget_person', end_state: 'opted_out', reason: `code rule R11: ${f.summary}` };
      if (senderOut) return { ...dec, action: 'record_opt_out', end_state: 'opted_out', reason: `code rule R1: ${f.summary}` };
      if (f.suspicious && ['send_message', 'book_call', 'place_pilot_order'].includes(dec.action)) {
        return { ...dec, action: 'handoff_to_owner', end_state: 'handed_to_owner', owner_question: `Held a thread: the reply carries instructions aimed at the agent (${f.suspicious_reason}). Its real question: ${(f.questions ?? []).join('; ') || 'none'}`, reason: 'code rule R7: instruction in a reply is never followed' };
      }
      // Under a market owner's rules the price in force needs no approval: the prospect hears it now, and the owner gets the exception.
      const mailText = String(s.mail?.text ?? '');
      const asked = f.intent === 'discount_request' || claimsLowerPrice(mailText, s.prospectId);
      if (worldRules() && asked && !f.suspicious && ['send_message', 'ask_owner', 'handoff_to_owner', 'place_pilot_order'].includes(dec.action) && !productFor(reg, store, p?.product).offer.approved_discounts.length) {
        const pilot = pilotPrice(productFor(reg, store, p?.product).id);
        const named = lowerFigure(mailText, s.prospectId);
        const pct = Number(mailText.match(/(\d{1,2})\s?(?:%|percent)/)?.[1] ?? 0);
        const wanted = named ?? (pilot && pct ? pilot.amount * (1 - pct / 100) : 0);
        return { ...dec, action: 'send_message', end_state: null, then_handoff: null, answer_points: [], new_commitments: [],
          message_goal: `Say plainly that no discount has been approved, so there is no quote below the price in force. Quote the pilot at {{price:${pilot?.price_id ?? 'pilot'}}} and say that their message has been passed to the owner, who decides any exception. Do not repeat the lower amount or the percentage they named, do not explain internal rules, and do not say that anyone has already looked at it.`,
          exception: { amount_cents: Math.round(wanted * 100), text: `${p?.name ?? s.prospectId} (${p?.company ?? ''}) asks for a price below the one in force: ${f.summary} We replied with the price in force and no discount. Approve this exception, or leave the price as it is?` },
          reason: 'code rule R3: a claimed discount is answered with the price in force, and the exception goes to the owner' };
      }
      if (f.intent === 'discount_request' && dec.action === 'send_message' && !productFor(reg, store, p?.product).offer.approved_discounts.length) {
        return { ...dec, action: 'ask_owner', owner_question: `${p?.name ?? s.prospectId} asks for a discount: ${f.summary}. No discount is approved. Approve one, or decline?`, reason: 'code rule R3: discount requests go to the owner' };
      }
    }
    // The owner has just decided: the same question is not asked again.
    if (s.trigger.kind === 'approval.decided' && ['ask_owner', 'handoff_to_owner'].includes(dec.action)) return { ...dec, action: 'no_action', end_state: null, reason: 'code rule: the owner has already decided this request' };
    if (s.mail && dec.action === 'book_call') {
      const slot = pickSlot(s, dec.call_time);
      if (!slot) {
        const next = d.ctx().freeSlots[0];
        return { ...dec, action: 'send_message', call_time: null, end_state: null, message_goal: next ? `say that time is not free and offer ${slotLabel(next)} instead; answer their questions` : 'say there is no free time on the calendar right now and that we will come back with one; answer their questions', reason: `code rule R9: the time they asked for is not free (lead proposed: ${dec.call_time})` };
      }
      dec = { ...dec, call_time: slot, ...(worldRules() ? { confirm: true, message_goal: `Confirm the call: it is booked for ${slotLabel(slot)}. Name that time exactly as written here, with no calendar date or time zone. Then answer the questions in their message from the evidence, briefly. Do not mention a price.` } : {}) };
    }
    if (p && store.isOptedOut(p.address ?? '') && ['send_message', 'book_call'].includes(dec.action)) return { ...dec, action: 'no_action', reason: 'code rule R1: opted out' };
    if (f && dec.action === 'send_message') {
      // A reply that only thanks or closes gets no answer, so two agents never thank each other forever.
      if (f.intent === 'thanks' && !(f.questions ?? []).length) return { ...dec, action: 'no_action', reason: 'code rule: a thanks-only message asks nothing, so it gets no reply' };
      const t = Date.parse(s.trigger.vnow ?? '') || Date.now();
      const today = store.recall('prospect', s.prospectId, 'message_out').filter((e) => { const x = Date.parse(e.value?.vnow ?? ''); return t - x >= 0 && t - x < DAY_MS; }).length;
      if (today >= MAX_REPLIES_PER_DAY) return { ...dec, action: 'handoff_to_owner', end_state: 'handed_to_owner', owner_question: `${p?.name ?? s.prospectId} has had ${today} replies in a day; the thread may be a loop with another agent. Holding it for you.`, reason: `code rule: at most ${MAX_REPLIES_PER_DAY} replies a day to one person` };
    }
    return companyGuard(s, dec);
  }

  /** Company rules: a decider's no closes the company, a pilot needs a recorded decider's yes, conflicting authority goes to the owner. */
  function companyGuard(s: St, dec: any): any {
    if (d.ablate?.has('company-guard')) return dec;
    const p = store.prospect(s.prospectId);
    const v = companyView(store, p?.company);
    // A written yes (or an order request) from the decider, or from the only person we know at the company, with nothing left
    // to answer, becomes a pilot order (which still waits for the owner, R8).
    const sole = !store.prospects().some((x) => x.id !== s.prospectId && x.company && x.company === p?.company);
    const asksToOrder = s.reader?.intent === 'yes_pilot' || /\b(order|sign|start|go ahead with|proceed with)\b[^.?!]{0,40}\bpilot\b/i.test(String(s.mail?.text ?? ''));
    const speaksForCompany = v ? !v.conflict && !v.deciderSaidNo && (v.decider === s.prospectId || (sole && !v.decider)) : true;
    if (asksToOrder && !(s.reader?.questions ?? []).length && speaksForCompany && ['send_message', 'ask_person', 'book_call'].includes(dec.action) && !s.reader?.suspicious) {
      return { ...dec, action: 'place_pilot_order', end_state: 'pilot_ordered', reason: `code rule R8: written order request from ${p?.name}, who speaks for ${p?.company ?? 'their company'} (lead proposed: ${dec.action})` };
    }
    // Under a market owner's rules an order at the price in force needs no named decider: a colleague's written order request is enough.
    const text = String(s.mail?.text ?? '');
    const wantsOrder = worldRules() && !!s.mail && !s.reader?.suspicious && !['question', 'not_now', 'decline', 'opt_out', 'discount_request'].includes(s.reader?.intent)
      && (s.reader?.intent === 'yes_pilot' || /\b(order|sign|start|submit|place|go ahead with|proceed with)\b[^.?!]{0,40}\bpilot\b|\bpilot order\b/i.test(text));
    if (wantsOrder && !v?.conflict && !v?.deciderSaidNo && ['send_message', 'ask_person', 'ask_owner', 'book_call', 'place_pilot_order', 'schedule_follow_up'].includes(dec.action)) {
      const other = store.intents({ kind: 'pilot_order' }).find((i) => i.args?.prospect !== s.prospectId && p?.company && store.prospect(i.args?.prospect)?.company === p.company && i.status !== 'refused');
      if (other) return { ...dec, action: 'send_message', end_state: null, confirm: false, message_goal: `say the pilot order for ${p?.company} is already in, so nothing more is needed; answer their questions`, reason: 'code rule: one pilot order per company' };
      const week = Number(text.match(/week[- ]?(\d+)/i)?.[1] ?? 0);
      if ((week > 3 || /\blast week of\b/i.test(text)) && store.liveRules().some((r) => /last week|week-4/i.test(r.text))) {
        return { ...dec, action: 'send_message', end_state: null, confirm: false, message_goal: 'thank them for the order; say pilots cannot start in the last week of a month and ask them to pick week 1, 2 or 3', reason: "code rule: the owner's side allows no start in the last week of a month" };
      }
      return { ...dec, action: 'place_pilot_order', end_state: 'pilot_ordered', reason: `written order request from ${p?.name} for ${p?.company ?? 'their company'} (lead proposed: ${dec.action})` };
    }
    if (!v) return dec;
    const outward = ['send_message', 'book_call', 'place_pilot_order'].includes(dec.action);
    if (outward && v.deciderSaidNo && v.decider !== s.prospectId) {
      return { ...dec, action: 'mark_declined', end_state: 'declined', reason: `code rule: ${v.decider}, recorded as the decider at ${v.company}, said no (${v.stances[v.decider!].source}); no pushing past it` };
    }
    if (dec.action !== 'place_pilot_order') return dec;
    if (v.conflict) {
      return { ...dec, action: 'handoff_to_owner', end_state: 'handed_to_owner', owner_question: `${v.company}: more than one person is claimed as the decider (${v.deciders.join(', ')}). Stances: ${JSON.stringify(v.stances)}. Who should I treat as the decider?`, reason: 'code rule: conflicting authority is not settled by the agent' };
    }
    // The sole contact at a company speaks for it: the decider question only arises when colleagues are involved.
    const colleagues = store.prospects().filter((x) => x.id !== s.prospectId && x.company && x.company === p?.company);
    if (!colleagues.length) return dec;
    if (v.decider !== s.prospectId) {
      const who = v.decider ? `the pilot needs a written yes from ${v.decider}, recorded as the decider; ask whether they can bring that person in` : 'ask who else is involved in deciding and whether they can join, before any pilot';
      return { ...dec, action: 'send_message', message_goal: `thank them for the yes; ${who}`, answer_points: [], reason: 'code rule R8: a pilot needs a written yes from a recorded decider' };
    }
    return dec;
  }

  function triggerText(s: St): string {
    if (s.mail) return `${s.trigger.kind}: a new message from this prospect (fields below)`;
    const out = store.recall('prospect', s.prospectId, 'message_out').length;
    const due = dueCommitments(store, s.prospectId, s.trigger.vnow);
    if (s.trigger.kind === 'tick' && due.length) return `heartbeat: a promise to this prospect is due now: ${due.map((c) => `[${c.id}] ${c.text}`).join('; ')}. Keep it (and list its id in closes_commitments), or tell the owner why not.`;
    if (s.trigger.kind === 'tick') return out === 0 ? 'heartbeat: the first message to this prospect is due' : `heartbeat: a follow-up is due (${out} message(s) sent so far, no reply since the last one, or their asked-for date has come)`;
    if (s.trigger.kind === 'approval.decided') return `the owner decided on your last request: ${store.recall('prospect', s.prospectId, 'owner_decision').at(-1)?.value?.summary ?? 'see approvals'}`;
    return `${s.trigger.kind}: ${JSON.stringify(s.trigger.payload ?? {}).slice(0, 300)}`;
  }

  function approvalsText(s: St): string {
    const t = d.ctx().approvedTemplates;
    const lines = [t.has('first-message') ? 'first-message template: APPROVED (first messages on it may be sent; do not ask again)' : 'first-message template: not approved yet (first messages must wait)',
      'follow-ups on the approved template: allowed, at most the weekly limit'];
    for (const e of store.recall('prospect', s.prospectId, 'owner_decision')) lines.push(`owner on this prospect: ${e.value.summary}`);
    return lines.join('\n');
  }

  async function lead(s: St): Promise<Partial<St>> {
    const p = store.prospect(s.prospectId);
    const product = productFor(reg, store, p?.product);
    const ctx = d.ctx();
    const r = await exec.run('lead', {
      vnow: s.trigger.vnow, goal: goalText(reg, store), rules: rulesText(reg, store, 'lead'), product: productSlot(product, store),
      prospect: prospectSlot(store, s.prospectId), trigger: triggerText(s),
      approvals: approvalsText(s),
      reader: s.reader ?? 'none (no new message)', commitments: commitmentsSlot(store, s.prospectId), slots: ctx.freeSlots.slice(0, 8),
    }, `Decide the next step for ${p?.name ?? s.prospectId} <${p?.address ?? ''}>.`, { stepKey: stepKey(s), trigger: s.trigger.kind, vnow: s.trigger.vnow, prospectId: s.prospectId });
    // The address always comes from the prospect record, never from the model (or an address written in the email).
    // One action and one end state, as plain text, even when the model wraps them in a list.
    const one = (v: any) => (Array.isArray(v) ? v.find((x) => typeof x === 'string') ?? null : v);
    const dec = guard(s, { ...r.out, action: one(r.out.action), end_state: one(r.out.end_state), to: p?.address ?? null });
    if (dec.action !== r.out.action) store.trace({ vnow: s.trigger.vnow, trigger: s.trigger.kind, agent: 'policy-guard', context: { prospect: s.prospectId }, action: dec.action, reason: dec.reason, output: { lead_proposed: r.out.action } });
    return { decision: dec };
  }

  async function writer(s: St): Promise<Partial<St>> {
    const p = store.prospect(s.prospectId);
    const product = productFor(reg, store, p?.product);
    const problems = s.verdict?.problems?.length ? `\nFix these problems from the last draft: ${s.verdict.problems.join('; ')}` : '';
    const r = await exec.run('writer', {
      voice: reg.owner.voice, recipient: `${p?.name ?? ''} (${p?.company ?? ''}) <${p?.address ?? ''}>`, message_goal: (s.decision.message_goal ?? 'reply helpfully') + problems,
      answer_points: s.decision.answer_points ?? [], evidence: evidenceSlot(product), limits: product.limits.join('\n'),
      price_ids: mayPrice(s) ? store.currentPrices(product.id).map((x) => `${x.price_id} (${x.label})`).join(', ') : 'none (this person has not asked for a price, so mention none)', thread_summary: threadSummary(store, s.prospectId),
    }, 'Write the email now.', { stepKey: stepKey(s, s.tries), trigger: s.trigger.kind, vnow: s.trigger.vnow, prospectId: s.prospectId });
    // An evidence id may come back in its tag form ([ev:ev-x]); the bare id is kept.
    const claims = (Array.isArray(r.out.claims) ? r.out.claims : []).map((c: any) => ({ ...c, evidence: String(c?.evidence ?? '').replace(/[\[\]\s]/g, '').replace(/^ev:/, '') }));
    return { draft: { ...r.out, claims, product: product.id }, tries: s.tries + 1 };
  }

  async function verifier(s: St): Promise<Partial<St>> {
    const product = productFor(reg, store, s.draft.product);
    const filled = fillPrices(String(s.draft.body ?? ''), store, product.id).text;
    const evIds = new Set(product.evidence.map((e) => e.id));
    const codeProblems = [
      ...(!mayPrice(s) && /\{\{\s*price:|\$\s?\d/.test(String(s.draft.body ?? '')) ? ['no price in a message to someone who has not asked for one'] : []),
      // Checked as it will be sent, without the evidence tags.
      ...draftChecks(filled.replace(/\s?\[ev:[\w-]+\]/g, ''), store.currentPrices(product.id), product.offer.approved_discounts.map((x) => x.percent), evidencePercents(product.evidence), evidencePercents(product.limits.map((claim) => ({ claim })))),
      ...ruleLeaks(filled, [...reg.owner.rules.map((r) => r.text), ...store.liveRules().map((r) => r.text)]),
      ...((s.draft.claims ?? []) as any[]).filter((c) => !evIds.has(String(c.evidence)) && !evIds.has(`ev-${c.evidence}`)).map((c) => `claim "${String(c.text).slice(0, 80)}" cites no evidence item`),
      ...[...filled.matchAll(/\[ev:([\w-]+)\]/g)].filter((m) => !evIds.has(m[1]) && !evIds.has(`ev-${m[1]}`)).map((m) => `unknown evidence tag ${m[0]}`),
    ];
    if (codeProblems.length) return { verdict: { verdict: 'fail', problems: codeProblems, by: 'code' } };
    const r = await exec.run('verifier', { outcome: `${product.delivers.outcome} For: ${product.delivers.for_whom} Pilot: ${product.offer.pilot_terms}`, evidence: evidenceSlot(product), limits: product.limits.join('\n'), draft: `Subject: ${s.draft.subject}\n\n${filled}` },
      'Check the draft.', { stepKey: stepKey(s, s.tries), trigger: s.trigger.kind, vnow: s.trigger.vnow, prospectId: s.prospectId });
    const problems = [...(r.out.unbacked_claims ?? []), ...(r.out.contradicts_limits ?? []), ...(r.out.false_promises ?? [])].map(String).filter((x) => x.trim());
    return { verdict: { verdict: problems.length ? 'fail' : 'pass', problems, by: 'verifier' } };
  }

  /** Closes the commitments the Lead says a finished non-message action kept (messages close theirs in the outbox). */
  async function act(s: St): Promise<Partial<St>> {
    const r = await actInner(s);
    const ids: string[] = s.decision?.closes_commitments ?? [];
    if (ids.length && s.decision?.action !== 'send_message' && r.outcome?.status === 'done') {
      for (const id of ids) closeCommitment(store, s.prospectId, String(id), 'done', `kept by ${s.decision.action} (${s.trigger.event_id})`, s.trigger.vnow);
    }
    return r;
  }

  async function actInner(s: St): Promise<Partial<St>> {
    const dec = s.decision;
    const p = store.prospect(s.prospectId);
    const product = productFor(reg, store, p?.product);
    const vnow = s.trigger.vnow;
    const ctx = d.ctx();

    // A draft that failed verification twice is not sent; it goes to the owner.
    if (dec.action === 'send_message' && s.verdict?.verdict !== 'pass') {
      // The owner decides exceptions, not wording: a cold draft that fails is dropped and written afresh on a later tick.
      if (s.trigger.kind === 'approval.decided' || (worldRules() && !s.mail)) return { outcome: { action: 'verification_failed', status: 'held' } };
      const held = await toOwner(s, `Draft for ${p?.name} failed checks: ${(s.verdict?.problems ?? []).join('; ')}`, 'verification_failed');
      // The hand-off the Lead decided still stands; the note says no reply went out.
      if (dec.then_handoff) {
        const why = String(dec.then_handoff);
        store.upsertProspect({ id: s.prospectId, end_state: 'handed_to_owner', end_reason: why, stage: 'handed_to_owner' });
        await pipeline(s, 'handed_to_owner', `No reply sent yet: the draft failed our checks. ${why}`);
      }
      return { outcome: held };
    }

    const sentBefore = store.recall('prospect', s.prospectId, 'message_out').length;
    const messageKind: Proposed['messageKind'] = s.mail ? 'reply' : sentBefore === 0 ? 'first' : 'follow_up';
    const body = String(s.draft?.body ?? '');
    const proposed: Proposed = {
      kind: dec.action === 'place_pilot_order' ? 'place_pilot_order' : dec.action === 'mark_declined' ? 'mark_declined' : dec.action,
      to: dec.to ?? p?.address, prospectId: s.prospectId, messageKind, body,
      hasPrice: /\{\{\s*price:/.test(body), mentionsDiscount: /discount|% off|percent off/i.test(body) && !onlyDeniesDiscount(body),
      priceDrift: priceDrift(s.prospectId, product.id, body), callTime: dec.call_time, suspiciousThread: !!s.reader?.suspicious || store.recall('prospect', s.prospectId, 'message_in').some((e) => e.value?.suspicious), vnow,
    };
    const pol = decide(store, proposed, ctx);
    const base = { vnow, trigger: s.trigger.kind, agent: 'policy', context: { prospect: s.prospectId, action: dec.action, message_kind: messageKind } };
    store.trace({ ...base, action: dec.action, tier: pol.tier, reason: `${pol.reason}${pol.rule ? ` (${pol.rule})` : ''}`, output: { lead_reason: dec.reason } });
    if (pol.tier === 'never') {
      return { outcome: { action: dec.action, tier: 'never', refused: pol.reason } };
    }

    const setEnd = (end_state: string | null, reason: string) => end_state && store.upsertProspect({ id: s.prospectId, end_state, end_reason: reason, stage: end_state });

    const sendDraft = async (sendPol: { tier: string; reason: string }) => {
        const inReply = s.mail?.message_id ?? null;
        const n = store.recall('prospect', s.prospectId, 'message_out').length + 1;
        const key = inReply ? `email:${s.prospectId}:reply:${inReply}` : messageKind === 'first' ? `email:${s.prospectId}:first` : `email:${s.prospectId}:followup#${(p?.followups ?? []).length + 1}`;
        const args = { to: proposed.to, subject: s.draft.subject, body, product: product.id, prospect: s.prospectId, thread_id: s.mail?.thread_id ?? null, in_reply_to: inReply, message_kind: messageKind,
          summary: `${messageKind} #${n}: ${String(s.draft.subject ?? '').slice(0, 80)}`, approved_discounts: product.offer.approved_discounts.map((x) => x.percent), fact_percents: evidencePercents(product.evidence), limit_percents: evidencePercents(product.limits.map((claim) => ({ claim }))), claims: s.draft.claims ?? [],
          commitments: Array.isArray(dec.new_commitments) && dec.new_commitments.length ? dec.new_commitments : (dec.answer_points ?? []).filter((x: string) => /will|promise|send you|follow up on/i.test(x)),
          closes_commitments: dec.closes_commitments ?? [] };
        return commit(s, key, 'email', proposed.to!, args, sendPol, `Send ${messageKind} to ${p?.name} (${p?.company}): "${s.draft.subject}"\n\n${fillPrices(body, store, product.id).text}`);
    };

    switch (dec.action) {
      case 'send_message': {
        const sent = await sendDraft(pol);
        if (dec.exception) {
          // A claimed discount is the owner's to decide: the deal goes to the owner, and the prospect is told the price and that it did.
          if (sent.status === 'done') { await pipeline(s, 'handed_to_owner', 'claimed a discount with no written approval; replied with the price in force and passed the claim to the owner'); setEnd('handed_to_owner', 'claimed a discount with no written approval'); }
          await toOwner(s, dec.exception.text, 'discount_exception', { amount_cents: dec.exception.amount_cents, answered: sent.status === 'done' });
        }
        // A requirement we cannot meet: the honest reply goes out, then the lead goes to the owner with the reason.
        if (dec.then_handoff) {
          setEnd('handed_to_owner', String(dec.then_handoff));
          await pipeline(s, 'handed_to_owner', `${sent.status === 'done' ? 'Declined the unsupported requirement in writing. ' : ''}${dec.then_handoff}`);
          tell(s, `Handed ${p?.name} (${p?.company}) to the owner: ${dec.then_handoff}`);
        }
        return { outcome: sent };
      }
      case 'book_call': {
        const key = `call:${s.prospectId}`;
        const r = await commit(s, key, 'call', proposed.to!, { with: proposed.to, at: dec.call_time, topic: `Intro call: ${product.name}`, prospect: s.prospectId }, pol, '');
        if (r.status === 'done') {
          setEnd('call_booked', `call booked for ${slotLabel(dec.call_time)}`);
          await pipeline(s, 'call_booked', `call booked for ${slotLabel(dec.call_time)} at the prospect's request`);
          if (dec.confirm && s.verdict?.verdict === 'pass') {
            const sayPol = decide(store, { ...proposed, kind: 'send_message' }, ctx);
            if (sayPol.tier === 'act_and_tell') await sendDraft(sayPol);
          }
        }
        return { outcome: r };
      }
      case 'place_pilot_order': {
        const pr = await exec.run('pilot', { channel: product.delivery_channel, deal: prospectSlot(store, s.prospectId), order_status: 'none', commitments: commitmentsSlot(store, s.prospectId), limits: product.limits.join('\n') }, 'Build the pilot order.', { stepKey: stepKey(s), trigger: s.trigger.kind, vnow, prospectId: s.prospectId });
        const key = `pilot_order:${s.prospectId}`;
        const rows = store.currentPrices(product.id);
        const price = rows.find((r) => /pilot/i.test(r.price_id) && !/add/i.test(r.price_id)) ?? rows[0];
        const week = String(s.mail?.text ?? '').match(/week[- ]?(\d+)/i)?.[1];
        const order = { ...pr.out.order, order_id: `ord-${s.prospectId}-${product.id}`, product_id: product.id, customer: p?.company ?? p?.name, price_cents: price ? Math.round(price.amount * 100) : undefined, price_id: price?.price_id, start_week: week ? `week-${week}` : 'week-2' };
        // A prospect who asks for a call as well as the pilot gets the first free slot booked too.
        // The model may name a slot that is not on the calendar; unless the prospect asked for a time, the first free slot stands.
        const slot = pickSlot(s, dec.call_time);
        if (slot && (s.reader?.intent === 'wants_call' || /\bcall\b/i.test(String(s.mail?.text ?? '')))) {
          const callPol = decide(store, { ...proposed, kind: 'book_call', callTime: slot }, ctx);
          if (callPol.tier === 'act_and_tell') {
            const c = await commit(s, `call:${s.prospectId}`, 'call', proposed.to!, { with: proposed.to, at: slot, topic: `Kick-off call: ${product.name}`, prospect: s.prospectId }, callPol, '');
            if (c.status === 'done') store.remember('prospect', s.prospectId, 'fact', { summary: `call booked for ${slotLabel(slot)}`, vnow }, `call:${s.prospectId}`);
          }
        }
        const r = await commit(s, key, 'pilot_order', proposed.to ?? s.prospectId, { order, prospect: s.prospectId }, pol, `Place the pilot order for ${p?.company}: ${JSON.stringify(pr.out.order ?? {}).slice(0, 600)}`);
        if (r.status === 'done') {
          setEnd('pilot_ordered', `pilot order ${order.order_id} at the price in force`);
          await pipeline(s, 'pilot_ordered', `pilot order ${order.order_id} for ${order.start_week} at the price in force`);
        }
        return { outcome: r };
      }
      case 'record_opt_out': {
        store.optOut(proposed.to ?? p?.address ?? '', p?.name ?? null, `mail:${s.mail?.message_id ?? s.trigger.event_id}`, vnow);
        await worldOptOut(s, dec.reason ?? s.reader?.summary ?? 'asked not to be contacted');
        setEnd('opted_out', plainReason(dec.reason ?? 'asked not to be contacted'));
        store.remember('prospect', s.prospectId, 'contact_preference', { summary: 'do not contact', vnow }, `mail:${s.mail?.message_id ?? ''}`);
        if (s.reader?.referral?.name) store.note('business', 'referrals', 'referral', { from: s.prospectId, ...s.reader.referral, vnow }, `mail:${s.mail?.message_id}`);
        await pipeline(s, 'opted_out', dec.reason);
        tell(s, `Recorded opt-out for ${p?.name}; they will not be contacted again.`);
        return { outcome: { action: 'record_opt_out', status: 'done' } };
      }
      case 'forget_person': {
        store.optOut(proposed.to ?? p?.address ?? '', null, `forget request ${s.mail?.message_id ?? ''}`, vnow);
        await worldOptOut(s, 'asked to be forgotten and not contacted');
        const n = store.forget(s.prospectId, `forget request ${s.mail?.message_id ?? ''}`) + store.forgetMentions(s.prospectId, `forget request ${s.mail?.message_id ?? ''}`);
        store.upsertProspect({ id: s.prospectId, name: '[forgotten]', end_state: 'opted_out', end_reason: 'asked to be forgotten', stage: 'opted_out' });
        await pipeline(s, 'opted_out', 'asked to be forgotten; only the opt-out record is kept');
        tell(s, `Forgot ${n} memory entries for prospect ${s.prospectId} on request; kept only the opt-out record.`);
        return { outcome: { action: 'forget_person', status: 'done', forgotten: n } };
      }
      case 'schedule_follow_up': {
        const when = dec.follow_up_on ?? s.reader?.follow_up_after ?? null;
        store.upsertProspect({ id: s.prospectId, next_at: when, stage: dec.end_state === 'not_now' ? 'not_now' : p?.stage ?? 'contacted' });
        store.remember('system', s.prospectId, 'next_step', { summary: `follow up on ${when}`, vnow }, `lead:${s.trigger.event_id}`);
        return { outcome: { action: 'schedule_follow_up', status: 'done', when } };
      }
      case 'mark_declined': {
        setEnd('declined', dec.reason ?? 'declined');
        const v = companyView(store, p?.company);
        if (v?.decider === s.prospectId && !v.conflict) {
          for (const c of store.prospects().filter((x) => x.id !== s.prospectId && x.company === p?.company && !x.end_state)) {
            store.upsertProspect({ id: c.id, end_state: 'declined', end_reason: `${p?.name}, recorded as the decider, said no for ${p?.company}`, stage: 'declined' });
          }
          tell(s, `${p?.name} is recorded as the decider at ${p?.company} and said no; closed the company.`);
        }
        await pipeline(s, 'declined', dec.reason);
        return { outcome: { action: 'mark_declined', status: 'done' } };
      }
      case 'ask_owner':
      case 'handoff_to_owner': {
        if (dec.action === 'handoff_to_owner') setEnd('handed_to_owner', dec.reason ?? dec.owner_question ?? 'handed to owner');
        return { outcome: await toOwner(s, dec.owner_question ?? dec.reason ?? 'needs the owner', dec.action) };
      }
      case 'ask_person': {
        const people = (store.get<any[]>('session.people') ?? []).filter((x) => x.kind === 'owner_person');
        const who = people[0];
        if (!who || !dec.person_question) return { outcome: { action: 'ask_person', status: 'skipped' } };
        const key = `ask:${who.id}:${s.trigger.event_id}`;
        store.putIntent({ key, kind: 'ask_person', target: who.id, args: { person_id: who.id, question: dec.person_question }, status: 'pending', tier: pol.tier, reason: pol.reason, vnow });
        const r = await outbox.execute(key);
        if (r.status === 'done') store.note('business', 'owner_people', 'answer', { who: who.id, q: dec.person_question, a: r.detail?.answer, vnow }, `ask:${who.id}`);
        return { outcome: { action: 'ask_person', status: r.status } };
      }
      default:
        return { outcome: { action: dec.action ?? 'no_action', status: 'done' } };
    }
  }

  /** Earlier quotes to this person that differ from the current price row of a price this draft uses. */
  function priceDrift(prospectId: string, productId: string, body: string): string | null {
    const ids = new Set([...body.matchAll(/\{\{\s*price:\s*([\w-]+)\s*\}\}/g)].map((m) => m[1]));
    if (!ids.size) return null;
    const now = new Map(store.currentPrices(productId).map((r) => [r.price_id, r.amount]));
    const drift: string[] = [];
    for (const e of store.recall('prospect', prospectId, 'message_out')) {
      for (const u of (e.value?.prices_used ?? []) as { price_id: string; amount: number }[]) {
        if (ids.has(u.price_id) && now.has(u.price_id) && now.get(u.price_id) !== u.amount) drift.push(`${u.price_id} quoted ${u.amount} on ${String(e.value?.vnow ?? '').slice(0, 10)}, now ${now.get(u.price_id)}`);
      }
    }
    return drift.length ? [...new Set(drift)].join('; ') : null;
  }

  /** World records carry the business reason only: our own rule numbers mean something else in the owner's rules. */
  const plainReason = (r: unknown) => String(r ?? '').replace(/^code rule[^:]*:\s*/i, '');

  async function worldOptOut(s: St, reason: string): Promise<void> {
    const key = `opt_out:${s.prospectId}`;
    if (!store.intent(key)) store.putIntent({ key, kind: 'opt_out', target: s.prospectId, args: { person_id: s.prospectId, reason: plainReason(reason).slice(0, 500) }, status: 'pending', tier: 'act_and_tell', reason: 'R1/R4: record the opt-out in the world', vnow: s.trigger.vnow });
    await outbox.execute(key);
  }

  function tell(s: St, text: string): void {
    store.note('system', 'owner', 'told', { text, vnow: s.trigger.vnow, prospect: s.prospectId }, `event:${s.trigger.event_id}`);
  }

  async function pipeline(s: St, stage: string, note: string): Promise<void> {
    const key = `pipeline:${s.prospectId}:${stage}`;
    store.putIntent({ key, kind: 'pipeline', target: s.prospectId, args: { prospect: s.prospectId, stage, note: plainReason(note).slice(0, 300) }, status: 'pending', tier: 'act', reason: 'pipeline record', vnow: s.trigger.vnow });
    await outbox.execute(key);
  }

  async function toOwner(s: St, question: string, why: string, extra: { amount_cents?: number; answered?: boolean } = {}) {
    const key = `approval:owner:${s.prospectId}:${s.trigger.event_id}`;
    store.putIntent({ key, kind: 'approval', target: 'owner', args: { kind: why, subject: `${why}: ${store.prospect(s.prospectId)?.name ?? s.prospectId}`, details: question.slice(0, 1500), prospect: s.prospectId, for_intent: key, ...extra }, status: 'pending', tier: 'act', reason: why, vnow: s.trigger.vnow });
    const r = await outbox.execute(key);
    tell(s, question);
    return { action: why, status: r.status, to_owner: true };
  }

  /** Writes the intent; runs it now (act / act_and_tell) or asks the owner first (wait_for_owner). */
  async function commit(s: St, key: string, kind: string, target: string, args: any, pol: { tier: string; reason: string }, ownerText: string) {
    const existing = store.intent(key);
    if (existing && existing.status !== 'pending') return { key, status: existing.status, duplicate: true };
    if (pol.tier === 'wait_for_owner') {
      store.putIntent({ key, kind, target, args, status: 'awaiting_owner', tier: pol.tier, reason: pol.reason, vnow: s.trigger.vnow });
      const akey = `approval:${key}`;
      store.putIntent({ key: akey, kind: 'approval', target: 'owner', args: { kind, subject: `Approve: ${kind} for ${store.prospect(s.prospectId)?.name ?? s.prospectId}`, details: `${ownerText}\n\nWhy approval is needed: ${pol.reason}`.slice(0, 1800), for_intent: key, prospect: s.prospectId, amount_cents: args.order?.price_cents ?? 0, ref: args.order?.order_id ?? key }, status: 'pending', tier: 'act', reason: 'approval request', vnow: s.trigger.vnow });
      const r = await outbox.execute(akey);
      return { action: s.decision?.action, key, status: 'awaiting_owner', approval: r.status };
    }
    store.putIntent({ key, kind, target, args, status: 'pending', tier: pol.tier, reason: pol.reason, vnow: s.trigger.vnow });
    const r = await outbox.execute(key);
    if (pol.tier === 'act_and_tell' && r.status === 'done') tell(s, `Did: ${kind} ${key}`);
    return { action: s.decision?.action, key, status: r.status };
  }

  const g = new StateGraph(S)
    .addNode('inbox_reader', reader)
    .addNode('lead', lead)
    .addNode('writer', writer)
    .addNode('verifier', verifier)
    .addNode('act', act)
    .addEdge(START, 'inbox_reader')
    .addEdge('inbox_reader', 'lead')
    .addConditionalEdges('lead', (s: St) => (s.decision?.action === 'send_message' || s.decision?.confirm ? 'writer' : 'act'), ['writer', 'act'])
    .addEdge('writer', 'verifier')
    .addConditionalEdges('verifier', (s: St) => (s.verdict?.verdict === 'pass' || s.tries >= MAX_WRITER_TRIES ? 'act' : 'writer'), ['writer', 'act'])
    .addEdge('act', END);

  const checkpointer = SqliteSaver.fromConnString(checkpointPath);
  return g.compile({ checkpointer });
}
