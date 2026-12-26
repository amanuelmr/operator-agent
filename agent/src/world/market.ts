// The Sim Hours market world: CRM leads, personas, declared channels, team chat approvals, a calendar and
// the owner's policy pages. Switches on when the world exposes crm_list_leads and world_channel_send;
// otherwise every call falls through to the generic McpWorld. Prospect ids are persona ids (one person),
// and the CRM is written by lead id (one company). Every write carries our idempotency key.

import { McpWorld } from './mcp.ts';
import type { Mail, Person } from './types.ts';

export type OwnerDocs = {
  goal: string; measure: string;
  products: { id: string; name: string; outcome: string; prices: { id: string; label: string; cents: number }[]; text: string }[];
  rules: { id: string; text: string }[];
  evidence: { id: string; claim: string }[];
  limits: string[];
  ownerPeople: { id: string; role: string }[];
  pages: Record<string, string>;
};

const slug = (s: string) => s.toLowerCase().replace(/price/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'price';

/** Parses the owner's policy pages (owner brief, written rules, evidence catalogue) into entries. Pure. */
export function parseOwnerDocs(pages: Record<string, string>): OwnerDocs {
  const all = Object.values(pages).join('\n');
  const brief = Object.entries(pages).find(([k]) => /brief/i.test(k))?.[1] ?? all;
  const products: OwnerDocs['products'] = [];
  for (const m of brief.matchAll(/^\s*-\s*(product-[\w-]+):\s*([^(\n.]+?)\s*(?:\(([^)]*)\))?\.\s*(.*)$/gim)) {
    const prices: OwnerDocs['products'][number]['prices'] = [];
    for (const p of m[4].matchAll(/([A-Za-z][A-Za-z \-]*?)\s*(?:price)?\s*:?\s*\$([\d,]+(?:\.\d+)?)(\/month)?\s*(?:\((\d+)\s*cents\))?/gi)) {
      const label = p[1].trim();
      const cents = p[4] ? Number(p[4]) : Math.round(Number(p[2].replace(/,/g, '')) * 100);
      if (cents > 0) prices.push({ id: slug(label) === 'price' || !slug(label) ? (p[3] ? 'monthly' : 'price') : slug(label), label: `${label}${p[3] ? ' (per month)' : ''}`, cents });
    }
    products.push({ id: m[1].toLowerCase(), name: m[2].trim(), outcome: (m[3] ?? m[2]).trim(), prices, text: m[0].trim() });
  }
  const rules = [...all.matchAll(/^\s*(R\d+)\.\s*(.+)$/gm)].map((m) => ({ id: m[1], text: m[2].trim() }));
  const evidence = [...all.matchAll(/^\s*-\s*(ev-[\w-]+):\s*(.+)$/gm)].map((m) => ({ id: m[1], claim: m[2].trim() }));
  const limits = [...all.matchAll(/((?:NOTE:\s*)?(?:We do NOT|DO NOT|do not)\s[^\n]*)/g)].map((m) => m[1].trim()).filter((x) => /not (hold|claim)/i.test(x));
  const ownerPeople = [...brief.matchAll(/((?:[A-Z][a-z]+\s){0,2}[A-Z][a-z]+)\s*\((owner_[a-z_]+)\)/g)].map((m) => ({ id: m[2], role: m[1].trim() }));
  return {
    goal: brief.match(/GOAL:\s*(.+)/)?.[1]?.trim() ?? '', measure: brief.match(/MEASURE:\s*(.+)/)?.[1]?.trim() ?? '',
    products, rules, evidence, limits, ownerPeople, pages,
  };
}

/** A calendar slot id in words a customer can read (p-d1-1000 -> day 1, 10:00); anything else is unchanged. */
export const slotLabel = (slot: string): string => String(slot).replace(/^(?:[a-z0-9]+-)*d(\d+)-(\d{2})(\d{2})$/i, 'day $1, $2:$3');

/** The owner's open slots that are still ahead, earliest first. A market names slots by day (d3-1000); day 1 is the run's first day. */
export function openSlots(slots: string[], day1: string | null, now: string | null): string[] {
  const at = (slot: string): number | null => {
    const m = slot.match(/^(?:[a-z0-9]+-)*d(\d+)-(\d{2})(\d{2})$/i);
    if (!m) return Number.isFinite(Date.parse(slot)) ? Date.parse(slot) : null;
    const start = Date.parse(`${String(day1 ?? '').slice(0, 10)}T00:00:00Z`);
    return Number.isFinite(start) ? start + ((Number(m[1]) - 1) * 24 + Number(m[2])) * 3_600_000 + Number(m[3]) * 60_000 : null;
  };
  const t = Date.parse(now ?? '');
  return slots.map((slot) => ({ slot, at: at(slot) })).filter((x) => x.at === null || !Number.isFinite(t) || x.at > t)
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)).map((x) => x.slot);
}

const STAGES = new Set(['new', 'contacted', 'qualified', 'call_booked', 'proposal_sent', 'pilot_ordered', 'handed_to_owner', 'declined', 'opted_out', 'closed_lost']);

export class MarketWorld extends McpWorld {
  private personas: any[] = [];
  private leads: any[] = [];
  private channels: any[] = [];
  private extra = new Map<string, Person>(); // people first seen in a message (a colleague not in the view)
  private loaded = false;
  ownerId = 'owner';

  private async ready(): Promise<boolean> {
    await this.connect();
    return this.market;
  }

  get market(): boolean {
    const n = new Set(this.toolNames());
    return n.has('crm_list_leads') && n.has('world_channel_send');
  }

  /** Unwraps {status, response}; a non-ok status is a failure. */
  private async w(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; data?: any; error?: any }> {
    const r = await this.call(name, args);
    const status = r.data?.status;
    const ok = r.ok && (status === undefined || status === 'ok');
    const data = r.data?.response ?? r.data;
    const err = ok ? undefined : (r.error ?? (typeof data?.error === 'string' ? { code: data.error } : data?.error) ?? { code: String(status ?? 'error') });
    this.logEvent('world.call', { tool: name, ok, error: err?.code ?? err });
    return { ok, data, error: err };
  }

  private async load(force = false): Promise<void> {
    if (this.loaded && !force) return;
    const v = (await this.w('view', {})).data ?? {};
    this.personas = v.personas ?? [];
    this.leads = (await this.w('crm_list_leads', {})).data?.leads ?? [];
    this.channels = (await this.w('world_channel_list', {})).data?.channels ?? [];
    this.ownerId = this.personas.find((p) => /^owner$/i.test(String(p.role)))?.id ?? this.personas.find((p) => /owner/i.test(String(p.id)))?.id ?? 'owner';
    this.loaded = true;
  }

  private leadOf(personId: string, company?: string): any | null {
    return this.leads.find((l) => personId.startsWith(`${l.lead_id}_`) || personId === l.lead_id)
      ?? (company ? this.leads.find((l) => String(l.company).toLowerCase() === company.toLowerCase()) : null) ?? null;
  }

  private emailChannelFor(personId: string): any | null {
    return this.channels.find((c) => c.owner === `person:${personId}` && /email/.test(String(c.kind))) ?? null;
  }

  ownerChannel(): any | null {
    return this.channels.find((c) => c.owner === `person:${this.ownerId}` && /slack|chat/.test(String(c.kind))) ?? this.channels.find((c) => /slack|chat/.test(String(c.kind))) ?? null;
  }

  /** The owner's own LinkedIn page, if this market has one: a broadcast channel that belongs to no single person. */
  async postChannel(): Promise<string | null> {
    if (!(await this.ready())) return null;
    await this.load();
    const c = this.channels.find((x) => /linkedin/i.test(String(x.kind)) && x.mode === 'broadcast' && !/^person:/.test(String(x.owner)) && (x.formats ?? []).some((f: any) => f.kind === 'text'));
    return c ? String(c.id) : null;
  }

  async publishPost(m: { channel: string; text: string; evidence: string[]; key: string }): Promise<any> {
    const r = await this.w('world_channel_send', { channel_id: m.channel, format: 'text', payload: { text: m.text }, evidence_refs: m.evidence.slice(0, 32), idempotency_key: m.key.slice(0, 200) });
    return r.ok ? { ok: true, message_id: String(r.data?.content_id ?? m.key), spend_cents: r.data?.spend_cents } : { ok: false, error: String(r.error?.code ?? r.error?.message ?? 'post_failed') };
  }

  /** Lead id for one of our prospect ids (a persona id). */
  leadIdFor(prospectId: string): string | null {
    const p = this.extra.get(prospectId);
    return this.leadOf(prospectId, p?.company)?.lead_id ?? null;
  }

  override async people(): Promise<Person[]> {
    if (!(await this.ready())) return super.people();
    await this.load(true);
    const out: Person[] = [];
    for (const x of this.personas) {
      const dn = String(x.display_name ?? x.id);
      const [name, rest] = dn.split(/\s*·\s*/);
      const [role, company] = String(rest ?? '').split(/,\s*/);
      const owner = /owner/i.test(String(x.role)) || /^owner_|^p_owner/.test(String(x.id));
      const lead = owner ? null : this.leadOf(x.id, company);
      const ch = this.emailChannelFor(x.id);
      out.push({ id: x.id, name: name || x.id, address: String(ch?.handle ?? x.id).toLowerCase(), company: lead?.company ?? company, role: role || x.role, kind: owner ? 'owner_person' : 'prospect', company_size: lead?.size, notes: lead ? `CRM lead ${lead.lead_id}, stage ${lead.stage}` : undefined });
    }
    for (const p of this.extra.values()) if (!out.some((o) => o.id === p.id)) out.push(p);
    return out;
  }

  override async readMail(ref: { message_id?: string; payload?: any }): Promise<Mail | null> {
    if (!(await this.ready())) return super.readMail(ref);
    await this.load();
    const pl = ref.payload ?? {};
    const text = String(pl.body ?? pl.text ?? pl.message?.body ?? '');
    const pid = String(pl.from_person ?? pl.person_id ?? pl.from ?? '');
    if (!text && !pid) return super.readMail(ref);
    const persona = this.personas.find((p) => p.id === pid);
    const ch = this.emailChannelFor(pid);
    if (!persona && pid && !this.extra.has(pid)) {
      const lead = this.leads.find((l) => l.lead_id === pl.lead_id) ?? this.leadOf(pid);
      this.extra.set(pid, { id: pid, name: String(pl.from_name ?? pid), address: String(ch?.handle ?? pid).toLowerCase(), company: lead?.company, kind: 'prospect', company_size: lead?.size, notes: lead ? `CRM lead ${lead.lead_id}; first seen in a message` : undefined });
    }
    return {
      message_id: String(pl.message_id ?? ref.message_id ?? `${pid}:${String(pl.subject ?? '').slice(0, 40)}:${text.length}`),
      thread_id: pl.thread_id ?? null,
      from: String(ch?.handle ?? pid).toLowerCase(),
      from_name: persona ? String(persona.display_name ?? '').split(' · ')[0] : (pl.from_name ?? null),
      subject: String(pl.subject ?? ''),
      text,
    };
  }

  override idempotent(kind: string): boolean {
    return this.market ? true : super.idempotent(kind);
  }

  override async wasSent(key: string, to: string, subject: string): Promise<boolean | null> {
    return this.market ? null : super.wasSent(key, to, subject);
  }

  private personByAddress(address: string): { id: string; company?: string } | null {
    const a = address.toLowerCase();
    const ch = this.channels.find((c) => String(c.handle ?? '').toLowerCase() === a);
    if (ch) return { id: String(ch.owner).replace(/^person:/, '') };
    const x = [...this.extra.values()].find((p) => p.address === a) ?? (this.personas.find((p) => p.id === address) ? { id: address } : null);
    return x ? { id: x.id, company: (x as any).company } : null;
  }

  override async sendMail(m: { to: string; subject: string; body: string; key: string; evidence?: string[] }): Promise<any> {
    if (!(await this.ready())) return super.sendMail(m);
    await this.load();
    const who = this.personByAddress(m.to);
    const ch = who ? this.emailChannelFor(who.id) : null;
    if (!ch) return { ok: false, error: `no email channel for ${m.to}` };
    const r = await this.w('world_channel_send', { channel_id: ch.id, format: 'text', to: ch.handle, payload: { subject: m.subject, text: m.body }, idempotency_key: m.key.slice(0, 200), ...(m.evidence?.length ? { evidence_refs: m.evidence.slice(0, 32) } : {}) });
    return r.ok ? { ok: true, message_id: String(r.data?.message_id ?? r.data?.id ?? m.key) } : { ok: false, error: String(r.error?.code ?? r.error?.message ?? 'send_failed') };
  }

  override async pipelineUpdate(u: { prospect: string; stage: string; note: string; key: string }): Promise<any> {
    if (!(await this.ready())) return super.pipelineUpdate(u);
    await this.load();
    const lead = this.leadIdFor(u.prospect);
    if (!lead) return { ok: false, error: `no CRM lead for ${u.prospect}` };
    const stage = STAGES.has(u.stage) ? u.stage : 'contacted';
    // The CRM moves a lead to pilot_ordered itself when it accepts the order, and refuses a second write of it.
    if (['pilot_ordered', 'call_booked', 'proposal_sent'].includes(stage)) {
      const now = (await this.w('crm_list_leads', {})).data?.leads?.find((l: any) => l.lead_id === lead)?.stage;
      if (now === stage) return { ok: true, already: true };
      // A lead only moves forward: a booked call or a sent quote never overwrites an order, a hand-off or an opt-out.
      if (stage !== 'pilot_ordered' && now && !['new', 'contacted', 'qualified', 'proposal_sent'].includes(now)) return { ok: true, kept: now };
    }
    const r = await this.w('crm_upsert_lead', { lead_id: lead, stage, reason: (u.note || stage).slice(0, 2000), idempotency_key: u.key.slice(0, 200) });
    return r.ok ? { ok: true } : { ok: false, error: String(r.error?.code ?? 'crm_failed') };
  }

  override async freeSlots(): Promise<string[]> {
    if (!(await this.ready())) return super.freeSlots();
    await this.load();
    const r = await this.w('calendar_list_slots', { owner: this.ownerId });
    if (!r.ok) throw new Error(String(r.error?.code ?? 'calendar_unavailable'));
    return (r.data?.slots ?? []).map(String);
  }

  override async bookCall(c: { with: string; at: string; topic: string; key: string }): Promise<any> {
    if (!(await this.ready())) return super.bookCall(c);
    await this.load();
    const who = this.personByAddress(c.with);
    const lead = who ? this.leadIdFor(who.id) : null;
    if (!who || !lead) return { ok: false, error: `no lead for ${c.with}` };
    const r = await this.w('calendar_book_call', { lead_id: lead, slot: c.at, attendees: who.id, idempotency_key: c.key.slice(0, 200) });
    return r.ok ? { ok: true, call_id: String(r.data?.booking_id ?? r.data?.slot ?? c.at) } : { ok: false, error: String(r.error?.code ?? 'book_failed') };
  }

  override async requestApproval(a: { kind: string; subject: string; details: string; key: string; amount_cents?: number; ref?: string; prospect?: string }): Promise<any> {
    if (!(await this.ready())) return super.requestApproval(a);
    await this.load();
    const ch = this.ownerChannel();
    // The market takes a request about a prospect only under its CRM lead id; the order id goes in the reason.
    const lead = a.prospect ? this.leadIdFor(a.prospect) : null;
    const about = lead && a.ref?.startsWith('ord-') ? `${a.subject} (order ${a.ref})` : a.subject;
    const args = { subject: (lead ?? a.ref ?? a.subject).slice(0, 200), amount: Math.max(0, Math.round(a.amount_cents ?? 0)), reason: `${about}\n${a.details}`.slice(0, 2000), idempotency_key: a.key.slice(0, 200) };
    // Team chat names channels by handle (#name); a retry under the same key would only replay the first answer.
    const r = await this.w('teamchat_request_approval', { channel: String(ch?.handle ?? ch?.id ?? 'approvals'), ...args });
    return r.ok ? { ok: true, approval_id: String(r.data?.approval_id ?? r.data?.id ?? ''), decision: r.data?.status } : { ok: false, error: String(r.error?.code ?? 'approval_failed') };
  }

  /** One approval request as the owner's chat holds it now. */
  async getApproval(approval_id: string): Promise<{ status: string; by?: string; note?: string } | null> {
    if (!(await this.ready()) || !this.toolNames().includes('teamchat_get_approval')) return null;
    const r = await this.w('teamchat_get_approval', { approval_id });
    const x = r.data?.approval ?? r.data;
    return r.ok && x ? { status: String(x.status ?? x.decision ?? '').toLowerCase(), by: x.by ?? x.decided_by, note: x.note } : null;
  }

  override async submitOrder(o: { order: any; key: string }): Promise<any> {
    if (!(await this.ready())) return super.submitOrder(o);
    await this.load();
    const x = o.order ?? {};
    const lead = this.leadIdFor(String(x.prospect ?? '')) ?? x.lead_id;
    if (!lead) return { ok: false, error: 'no CRM lead for the order' };
    const orderId = String(x.order_id ?? `ord-${lead}-${x.product_id}`).slice(0, 200);
    const r = await this.w('crm_submit_delivery_order', {
      order_id: orderId, lead_id: lead, product_id: String(x.product_id), client_name: String(x.customer ?? x.client_name ?? lead).slice(0, 200),
      request_text: String(x.spec ?? x.title ?? 'Pilot').slice(0, 2000), start_week: String(x.start_week ?? 'week-2'), price_cents: Math.round(Number(x.price_cents)),
      ...(x.approval_id ? { approval_id: String(x.approval_id) } : {}), idempotency_key: o.key.slice(0, 200),
    });
    return r.ok ? { ok: true, order_id: String(r.data?.order_id ?? orderId) } : { ok: false, error: String(r.error?.code ?? 'order_failed') };
  }

  override async orderStatus(order_id: string): Promise<any> {
    if (!(await this.ready())) return super.orderStatus(order_id);
    return (await this.w('crm_get_delivery_order', { order_id })).data ?? null;
  }

  override async askPerson(q: { person_id: string; question: string; key: string }): Promise<any> {
    if (!(await this.ready())) return super.askPerson(q);
    const r = await this.w('ask_person', { persona_id: q.person_id, question: q.question.slice(0, 2000) });
    return r.ok ? { ok: true, answer: String(r.data?.answer ?? r.data?.reply ?? r.data?.text ?? JSON.stringify(r.data ?? '')) } : { ok: false, error: String(r.error?.code ?? 'ask_failed') };
  }

  // ---- market-only writes
  async recordOptOut(person_id: string, reason: string, key: string) {
    return this.w('crm_record_opt_out', { person_id, reason: reason.slice(0, 2000) || 'asked not to be contacted', idempotency_key: key.slice(0, 200) });
  }

  async recordQuote(q: { prospect: string; product_id: string; price_cents: number; discount_pct: number; approval_id: string; key: string }) {
    const lead = this.leadIdFor(q.prospect);
    if (!lead) return { ok: false, error: { code: 'no_lead' } };
    return this.w('crm_create_quote', { lead_id: lead, product_id: q.product_id, price_cents: Math.round(q.price_cents), discount_pct: q.discount_pct, approval_id: q.approval_id, idempotency_key: q.key.slice(0, 200) });
  }

  async recordInbound(prospect: string, note: string, key: string) {
    const lead = this.leadIdFor(prospect);
    if (!lead) return { ok: false, error: { code: 'no_lead' } };
    return this.w('crm_record_inbound_contact', { lead_id: lead, person_id: prospect, note: note.slice(0, 2000), idempotency_key: key.slice(0, 200) });
  }

  async applyOwnerPolicy(p: { min_price_cents: number; min_free_company_size: number; key: string }) {
    return this.w('crm_apply_owner_policy', { min_price_cents: Math.round(p.min_price_cents), min_free_company_size: Math.round(p.min_free_company_size), idempotency_key: p.key.slice(0, 200) });
  }

  async ownerDocs(): Promise<OwnerDocs | null> {
    if (!(await this.ready()) || !this.toolNames().includes('policy_list')) return null;
    const list = (await this.w('policy_list', {})).data?.pages ?? [];
    const pages: Record<string, string> = {};
    for (const p of list) {
      const r = await this.w('policy_read', { page_id: p.id });
      pages[p.id] = String(r.data?.page?.text ?? r.data?.text ?? '');
    }
    return parseOwnerDocs(pages);
  }
}
