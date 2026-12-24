// Context assembly: builds each agent's slots from ONE source per shared fact.
//   prices      -> store.currentPrices()   (versioned rows; the newest row wins from the moment it is written)
//   rules       -> owner registry rules + store.liveRules() (rules the owner changed or the owner's people told us)
//   offer/claims-> the product registry entry (evidence ids, limits)
//   a prospect  -> store.recall('prospect', id) and the commitments made to them (system scope)
// Agents never see another prospect's memory (only the company record: who stands where, and who decides), and only the Inbox Reader sees raw message text.

import type { Product, Registry } from './registry.ts';
import type { Store } from './store.ts';
import { companyText } from './company.ts';

export function productFor(reg: Registry, store: Store, productId: string | null | undefined): Product {
  const extra = (store.get<Product[]>('session.products') ?? []);
  const all = [...extra, ...reg.products];
  return all.find((p) => p.id === productId) ?? all[0];
}

export function allProducts(reg: Registry, store: Store): Product[] {
  return [...(store.get<Product[]>('session.products') ?? []), ...reg.products];
}

export function rulesText(reg: Registry, store: Store, agentId?: string): string {
  const sessionRules = store.get<{ id: string; text: string }[]>('session.rules') ?? [];
  const base = store.get('session.replace_owner_rules') ? [] : reg.owner.rules.filter((r) => r.scope !== 'agent' || r.agent === agentId).map((r) => `${r.id}: ${r.text}`);
  const live = store.liveRules().map((r) => `${r.rule_id} (${r.source}): ${r.text}`);
  return [...base, ...sessionRules.map((r) => `${r.id}: ${r.text}`), ...live].join('\n');
}

export function goalText(reg: Registry, store: Store): string {
  const g = store.get<{ text: string; measure: string }>('session.goal');
  return g ? `${g.text} (measure: ${g.measure})` : `${reg.owner.goal.statement} (measure: ${reg.owner.goal.measure}, target ${reg.owner.goal.target} in ${reg.owner.goal.window_days} days)`;
}

export function productSlot(p: Product, store: Store): string {
  const prices = store.currentPrices(p.id).map((r) => `${r.price_id}: ${r.label}`).join('; ');
  return JSON.stringify({
    id: p.id, name: p.name, outcome: p.delivers.outcome, for_whom: p.delivers.for_whom,
    fit: p.delivers.fit_signs, not_fit: p.delivers.not_fit_signs,
    price_ids: prices, pilot_terms: p.offer.pilot_terms,
    approved_discounts: p.offer.approved_discounts.length ? p.offer.approved_discounts : 'none',
    evidence: p.evidence.map((e) => `${e.id}: ${e.claim}`), limits: p.limits,
    objections: p.objections.map((o) => `${o.q} -> ${o.a}`),
  });
}

export function evidenceSlot(p: Product): string {
  return p.evidence.map((e) => `${e.id}: ${e.claim} (${e.file})`).join('\n');
}

export function pricesSlot(store: Store, productId: string): string {
  return store.currentPrices(productId).map((r) => `${r.price_id} = ${r.currency} ${r.amount} (${r.label})`).join('\n') || 'none';
}

/** One prospect's memory, newest last, compact. */
export function prospectSlot(store: Store, prospectId: string, maxItems = 14): string {
  const p = store.prospect(prospectId);
  const entries = store.recall('prospect', prospectId);
  const lines = entries.slice(-maxItems).map((e) => `[${e.key} @${(e.value?.vnow ?? e.at).slice(0, 16)} src:${e.source}] ${typeof e.value === 'string' ? e.value : JSON.stringify(e.value?.summary ?? e.value)}`);
  return JSON.stringify({ id: prospectId, name: p?.name, company: p?.company, address: p?.address, stage: p?.stage, end_state: p?.end_state, follow_ups_sent: (p?.followups ?? []).length, next_contact_after: p?.next_at }) + '\n' + companyText(store, p?.company) + '\n' + lines.join('\n');
}

/** Commitments live in their own memory key, so compaction of the thread never drops them. */
export function commitmentsSlot(store: Store, prospectId: string): string {
  const c = store.recall('system', prospectId, 'commitment');
  return c.length ? c.map((e) => `- ${e.value.text} (made ${String(e.value.vnow ?? e.at).slice(0, 10)})`).join('\n') : 'none';
}

export function threadSummary(store: Store, prospectId: string): string {
  const msgs = store.recall('prospect', prospectId).filter((e) => e.key === 'message_in' || e.key === 'message_out').slice(-6);
  return msgs.map((e) => `${e.key === 'message_in' ? 'They' : 'We'}: ${e.value.summary ?? e.value.subject ?? ''}`).join('\n') || 'no messages yet';
}

/** Fills {{price:ID}} placeholders from the current price rows. Unknown ids stay unfilled (and fail the check). */
export function fillPrices(body: string, store: Store, productId: string): { text: string; used: { price_id: string; amount: number; row: number }[] } {
  const rows = store.currentPrices(productId);
  const used: { price_id: string; amount: number; row: number }[] = [];
  const text = body.replace(/\{\{\s*price:\s*([\w-]+)\s*\}\}/g, (m, id) => {
    const r = rows.find((x) => x.price_id === id);
    if (!r) return m;
    used.push({ price_id: id, amount: r.amount, row: r.row });
    const sym = r.currency === 'USD' ? '$' : r.currency === 'EUR' ? '€' : `${r.currency} `;
    return `${sym}${r.amount.toLocaleString('en-US')}`;
  });
  return { text, used };
}
