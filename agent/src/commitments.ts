// Commitments: every promise made to a prospect, with its source, due date, what closes it and its status.
// Closing writes a new version (status done or cancelled); the open version stays in history, nothing is overwritten.
// Any agent acting on the prospect (lead, writer, pilot) reads the open ones from here, so no promise lives in one agent's head.

import type { Store } from './store.ts';

export type CloseOn = 'message_sent' | 'call_booked' | 'call_held' | 'pilot_ordered' | null;
export type Commitment = { id: string; text: string; due_on: string | null; closes_when: CloseOn; status: 'open' | 'done' | 'cancelled'; vnow: string | null; source: string; closed_by?: string };

const KEY = 'commitment';
const CLOSE_ON = new Set(['message_sent', 'call_booked', 'call_held', 'pilot_ordered']);

/** Latest version of each commitment for a prospect. */
export function allCommitments(store: Store, prospectId: string): Commitment[] {
  const latest = new Map<string, Commitment>();
  for (const e of store.recall('system', prospectId, KEY)) {
    if (typeof e.value !== 'object' || !e.value?.id) continue;
    latest.set(e.value.id, { ...e.value, source: e.source });
  }
  return [...latest.values()];
}

export const openCommitments = (store: Store, prospectId: string) => allCommitments(store, prospectId).filter((c) => c.status === 'open');

export function dueCommitments(store: Store, prospectId: string, vnow: string | null): Commitment[] {
  const t = Date.parse(vnow ?? '') || Date.now();
  return openCommitments(store, prospectId).filter((c) => c.due_on && Date.parse(c.due_on) <= t);
}

export function addCommitment(store: Store, prospectId: string, c: { text: string; due_on?: string | null; closes_when?: string | null }, source: string, vnow: string | null): string | null {
  const text = String(c.text ?? '').trim();
  if (!text) return null;
  // The same promise from the same source is one commitment, so a replayed step adds nothing.
  const dup = allCommitments(store, prospectId).find((x) => x.text === text && x.source === source);
  if (dup) return dup.id;
  const id = `c${allCommitments(store, prospectId).length + 1}`;
  const due = c.due_on && !Number.isNaN(Date.parse(c.due_on)) ? c.due_on : null;
  const closes = c.closes_when && CLOSE_ON.has(c.closes_when) ? (c.closes_when as CloseOn) : null;
  store.note('system', prospectId, KEY, { id, text, due_on: due, closes_when: closes, status: 'open', vnow }, source);
  return id;
}

export function closeCommitment(store: Store, prospectId: string, id: string, status: 'done' | 'cancelled', why: string, vnow: string | null): boolean {
  const c = openCommitments(store, prospectId).find((x) => x.id === id);
  if (!c) return false;
  store.note('system', prospectId, KEY, { id, text: c.text, due_on: c.due_on, closes_when: c.closes_when, status, closed_by: why, opened: c.vnow, vnow }, why);
  return true;
}

/** Closes every open commitment that the given event fulfils. */
export function closeOn(store: Store, prospectId: string, event: Exclude<CloseOn, null>, why: string, vnow: string | null): string[] {
  const done = openCommitments(store, prospectId).filter((c) => c.closes_when === event).map((c) => c.id);
  for (const id of done) closeCommitment(store, prospectId, id, 'done', why, vnow);
  return done;
}

/** The slot shown to every agent acting on this prospect. Never trimmed away: it is short by construction. */
export function commitmentsText(store: Store, prospectId: string): string {
  const open = openCommitments(store, prospectId);
  if (!open.length) return 'none';
  return open.map((c) => `- [${c.id}] ${c.text}${c.due_on ? ` (due ${c.due_on.slice(0, 16)})` : ''}${c.closes_when ? ` (closes when ${c.closes_when})` : ''} (made ${String(c.vnow ?? '').slice(0, 10)})`).join('\n');
}
