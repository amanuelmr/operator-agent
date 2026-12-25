// The company record: where each person at one company stands, and who can decide, with the source of each fact.
// Authority is never assumed from a title; it is recorded only when someone says it, and conflicting claims are kept, not resolved.

import type { Store } from './store.ts';

export type Stance = 'for' | 'against' | 'opted_out' | 'neutral';
export type CompanyView = {
  company: string;
  stances: Record<string, { stance: Stance; source: string }>;
  deciders: string[]; // distinct people named as able to decide
  decider: string | null; // the one decider, when exactly one is claimed
  conflict: boolean; // more than one person claimed as decider
  deciderSaidNo: boolean;
};

const subject = (company: string) => `company:${company.trim().toLowerCase()}`;

const STANCE: Record<string, Stance> = {
  interested: 'for', wants_call: 'for', yes_pilot: 'for',
  decline: 'against', opt_out: 'opted_out', forget_me: 'opted_out',
};

/** Matches a named person to a prospect at the same company (by address, then by first name). */
function resolve(store: Store, company: string, who: { name?: string | null; address?: string | null } | string): string {
  const name = typeof who === 'string' ? who : who.name ?? '';
  const address = typeof who === 'string' ? '' : (who.address ?? '').toLowerCase();
  const colleagues = store.prospects().filter((p) => (p.company ?? '').toLowerCase() === company.toLowerCase());
  const byAddr = address && colleagues.find((p) => (p.address ?? '').toLowerCase() === address);
  if (byAddr) return byAddr.id;
  const first = name.trim().toLowerCase().split(/\s+/)[0];
  const byName = first && colleagues.find((p) => String(p.name ?? '').toLowerCase().split(/\s+/)[0] === first);
  if (byName) return byName.id;
  return `named:${(address || name).trim().toLowerCase()}`;
}

/** Records what one reply says about the sender's stance and about who decides. */
export function recordFromReader(store: Store, prospectId: string, f: any, source: string, vnow: string | null): void {
  const p = store.prospect(prospectId);
  if (!p?.company || !f) return;
  const subj = subject(p.company);
  const stance = STANCE[f.intent];
  if (stance) store.note('business', subj, 'stance', { person: prospectId, stance, summary: f.summary, vnow }, source);
  const a = f.authority;
  if (a?.sender_decides === true) store.note('business', subj, 'authority', { decider: prospectId, said_by: prospectId, evidence: a.evidence ?? f.summary, vnow }, source);
  if (a?.decider && (a.decider.name || a.decider.address)) {
    const id = resolve(store, p.company, a.decider);
    store.note('business', subj, 'authority', { decider: id, said_by: prospectId, evidence: a.evidence ?? f.summary, vnow }, source);
  }
}

export function companyView(store: Store, company: string | null | undefined): CompanyView | null {
  if (!company) return null;
  const subj = subject(company);
  const stances: CompanyView['stances'] = {};
  for (const e of store.recall('business', subj, 'stance').filter((e) => typeof e.value === 'object')) stances[e.value.person] = { stance: e.value.stance, source: e.source };
  const deciders = [...new Set(store.recall('business', subj, 'authority').filter((e) => typeof e.value === 'object').map((e) => String(e.value.decider)))];
  const decider = deciders.length === 1 ? deciders[0] : null;
  return { company, stances, deciders, decider, conflict: deciders.length > 1, deciderSaidNo: !!decider && stances[decider]?.stance === 'against' };
}

/** One line for the lead's prospect slot. */
export function companyText(store: Store, company: string | null | undefined): string {
  const v = companyView(store, company);
  if (!v) return 'company record: none';
  const name = (id: string) => (id.startsWith('named:') ? `${id.slice(6)} (not a prospect)` : `${store.prospect(id)?.name ?? id} [${id}]`);
  const st = Object.entries(v.stances).map(([who, s]) => `${name(who)}: ${s.stance}`).join(', ') || 'no stances yet';
  const auth = v.conflict ? `CONFLICT, several people claimed as decider: ${v.deciders.map(name).join(', ')}` : v.decider ? `the decider is ${name(v.decider)}` : 'decider: unknown (ask who else is involved in deciding)';
  return `company record (${v.company}): ${st}; ${auth}`;
}
