// One SQLite file holds the system's own state: events, intents (the outbox), memory in scopes,
// versioned price rows, opt-outs, approvals, prospects, forecasts, traces and the kill switch.
// LangGraph's checkpoints live beside it (checkpoints.sqlite) so a run resumes from its last step.
// Every write that must happen with another one runs in one transaction.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const text = (v: unknown): string | null => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v));
export type MemoryScope = 'prospect' | 'person' | 'system' | 'business';
export type MemoryEntry = {
  id: number; scope: MemoryScope; subject: string; key: string; value: any;
  source: string; at: string; replaced_by: number | null; forgotten_at: string | null;
};
export type Intent = {
  key: string; kind: string; target: string; args: any; status: 'pending' | 'sending' | 'done' | 'unknown' | 'refused' | 'awaiting_owner';
  result: any; tier: string; reason: string; created_at: string; updated_at: string; vnow: string | null;
};
export type Store = ReturnType<typeof openStore>;

export function openStore(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS events (
      event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, vnow TEXT, payload_json TEXT NOT NULL,
      status TEXT NOT NULL, answer_json TEXT, received_at TEXT NOT NULL, done_at TEXT);
    CREATE TABLE IF NOT EXISTS calls (
      tool TEXT NOT NULL, key TEXT NOT NULL, answer_json TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (tool, key));
    CREATE TABLE IF NOT EXISTS intents (
      key TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, args_json TEXT NOT NULL,
      status TEXT NOT NULL, result_json TEXT, tier TEXT NOT NULL, reason TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, vnow TEXT);
    CREATE TABLE IF NOT EXISTS memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, subject TEXT NOT NULL, key TEXT NOT NULL,
      value_json TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL,
      replaced_by INTEGER, forgotten_at TEXT);
    CREATE INDEX IF NOT EXISTS memory_live ON memory (scope, subject, key) WHERE replaced_by IS NULL AND forgotten_at IS NULL;
    CREATE TABLE IF NOT EXISTS prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT, product TEXT NOT NULL, price_id TEXT NOT NULL, label TEXT NOT NULL,
      amount REAL NOT NULL, currency TEXT NOT NULL DEFAULT 'USD', effective_vnow TEXT, source TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL,
      source TEXT NOT NULL, effective_vnow TEXT, at TEXT NOT NULL, replaced_by INTEGER);
    CREATE TABLE IF NOT EXISTS opt_outs (
      address TEXT PRIMARY KEY, name TEXT, source TEXT NOT NULL, at TEXT NOT NULL, vnow TEXT);
    CREATE TABLE IF NOT EXISTS prospects (
      id TEXT PRIMARY KEY, name TEXT, company TEXT, address TEXT, stage TEXT NOT NULL,
      end_state TEXT, end_reason TEXT, next_at TEXT, followups_json TEXT NOT NULL DEFAULT '[]',
      product TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals (
      approval_id TEXT PRIMARY KEY, intent_key TEXT NOT NULL, status TEXT NOT NULL,
      decision_json TEXT, created_at TEXT NOT NULL, decided_at TEXT);
    CREATE TABLE IF NOT EXISTS forecasts (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, metric TEXT NOT NULL, predicted REAL NOT NULL,
      due_vnow TEXT, actual REAL, scored_at TEXT, lesson TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS traces (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, vnow TEXT, run_id TEXT, trigger TEXT NOT NULL,
      agent TEXT NOT NULL, context_json TEXT NOT NULL, model TEXT, tokens_in INTEGER, tokens_out INTEGER,
      cost_usd REAL, action TEXT, tier TEXT, reason TEXT, output_json TEXT);
    CREATE TABLE IF NOT EXISTS journal (
      key TEXT PRIMARY KEY, model TEXT NOT NULL, response_json TEXT NOT NULL, cost_usd REAL NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, at TEXT NOT NULL);
  `);
  const now = () => new Date().toISOString();
  const j = (v: unknown) => JSON.stringify(v ?? null);
  const p = (s: string | null | undefined) => (s == null ? null : JSON.parse(s));

  function tx<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  const s = {
    db, now, tx,

    // ---- key/value (session, kill switch, spend) ----
    get<T = any>(key: string): T | null {
      const r = db.prepare('SELECT value_json FROM kv WHERE key = ?').get(key) as any;
      return r ? p(r.value_json) : null;
    },
    set(key: string, value: unknown): void {
      db.prepare('INSERT INTO kv (key, value_json, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, at = excluded.at').run(key, j(value), now());
    },

    // ---- idempotent tool answers (start_session by run_id, stop by stop_id) ----
    firstAnswer(tool: string, key: string): any | null {
      const r = db.prepare('SELECT answer_json FROM calls WHERE tool = ? AND key = ?').get(tool, key) as any;
      return r ? p(r.answer_json) : null;
    },
    saveAnswer(tool: string, key: string, answer: unknown): any {
      db.prepare('INSERT OR IGNORE INTO calls (tool, key, answer_json, at) VALUES (?, ?, ?, ?)').run(tool, key, j(answer), now());
      return s.firstAnswer(tool, key);
    },

    // ---- events (inbox): stored once by event_id ----
    /** Returns true if this event is new; false if it was seen before (a duplicate). */
    receiveEvent(e: { event_id: string; kind: string; virtual_now?: string; payload?: unknown }): boolean {
      const r = db.prepare('INSERT OR IGNORE INTO events (event_id, kind, vnow, payload_json, status, received_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(e.event_id, e.kind, e.virtual_now ?? null, j(e.payload ?? {}), 'received', now());
      return Number(r.changes) === 1;
    },
    event(id: string): { event_id: string; kind: string; vnow: string | null; payload: any; status: string; answer: any } | null {
      const r = db.prepare('SELECT * FROM events WHERE event_id = ?').get(id) as any;
      return r ? { event_id: r.event_id, kind: r.kind, vnow: r.vnow, payload: p(r.payload_json), status: r.status, answer: p(r.answer_json) } : null;
    },
    finishEvent(id: string, status: string, answer: unknown): void {
      db.prepare('UPDATE events SET status = ?, answer_json = COALESCE(answer_json, ?), done_at = ? WHERE event_id = ?').run(status, j(answer), now(), id);
    },
    setEventAnswer(id: string, answer: unknown): void {
      db.prepare('UPDATE events SET answer_json = ? WHERE event_id = ? AND answer_json IS NULL').run(j(answer), id);
    },
    unfinishedEvents(): { event_id: string; kind: string; vnow: string | null; payload: any }[] {
      return (db.prepare("SELECT * FROM events WHERE status IN ('received','working','deferred') ORDER BY received_at").all() as any[])
        .map((r) => ({ event_id: r.event_id, kind: r.kind, vnow: r.vnow, payload: p(r.payload_json) }));
    },
    markEvent(id: string, status: string): void {
      db.prepare('UPDATE events SET status = ? WHERE event_id = ?').run(status, id);
    },

    // ---- intents (write before send) ----
    intent(key: string): Intent | null {
      const r = db.prepare('SELECT * FROM intents WHERE key = ?').get(key) as any;
      return r ? { ...r, args: p(r.args_json), result: p(r.result_json) } : null;
    },
    /** Creates the intent if it does not exist. Returns the stored intent (the first one wins). */
    putIntent(i: { key: string; kind: string; target: string; args: unknown; status: Intent['status']; tier: string; reason: string; vnow?: string | null }): Intent {
      db.prepare('INSERT OR IGNORE INTO intents (key, kind, target, args_json, status, tier, reason, created_at, updated_at, vnow) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(i.key, i.kind, i.target, j(i.args), i.status, i.tier, i.reason, now(), now(), i.vnow ?? null);
      return s.intent(i.key)!;
    },
    setIntent(key: string, status: Intent['status'], result?: unknown): void {
      db.prepare('UPDATE intents SET status = ?, result_json = COALESCE(?, result_json), updated_at = ? WHERE key = ?').run(status, result === undefined ? null : j(result), now(), key);
    },
    /** Changes what a not-yet-sent intent will do (a call moved to a later slot). */
    setPendingArgs(key: string, args: unknown): void {
      db.prepare("UPDATE intents SET args_json = ?, updated_at = ? WHERE key = ? AND status = 'pending'").run(j(args), now(), key);
    },
    /** Moves an intent from one status to another only if it is still in the first: the send lock. */
    claimIntent(key: string, from: Intent['status'], to: Intent['status']): boolean {
      const r = db.prepare('UPDATE intents SET status = ?, updated_at = ? WHERE key = ? AND status = ?').run(to, now(), key, from);
      return Number(r.changes) === 1;
    },
    intents(where: Partial<Pick<Intent, 'status' | 'kind' | 'target'>> = {}): Intent[] {
      const keys = Object.keys(where) as (keyof typeof where)[];
      const sql = 'SELECT * FROM intents' + (keys.length ? ' WHERE ' + keys.map((k) => `${k} = ?`).join(' AND ') : '') + ' ORDER BY created_at';
      return (db.prepare(sql).all(...keys.map((k) => where[k] as string)) as any[]).map((r) => ({ ...r, args: p(r.args_json), result: p(r.result_json) }));
    },

    // ---- memory: scoped entries with source and time; replaced, never edited; forgettable ----
    remember(scope: MemoryScope, subject: string, key: string, value: unknown, source: string): number {
      return tx(() => {
        const r = db.prepare('INSERT INTO memory (scope, subject, key, value_json, source, at) VALUES (?, ?, ?, ?, ?, ?)').run(scope, subject, key, j(value), source, now());
        const id = Number(r.lastInsertRowid);
        db.prepare('UPDATE memory SET replaced_by = ? WHERE scope = ? AND subject = ? AND key = ? AND id <> ? AND replaced_by IS NULL AND forgotten_at IS NULL').run(id, scope, subject, key, id);
        return id;
      });
    },
    /** Appends without replacing (a log-like key such as a message in a thread). */
    note(scope: MemoryScope, subject: string, key: string, value: unknown, source: string): number {
      const r = db.prepare('INSERT INTO memory (scope, subject, key, value_json, source, at) VALUES (?, ?, ?, ?, ?, ?)').run(scope, subject, key, j(value), source, now());
      return Number(r.lastInsertRowid);
    },
    recall(scope: MemoryScope, subject: string, key?: string): MemoryEntry[] {
      const rows = (key
        ? db.prepare('SELECT * FROM memory WHERE scope = ? AND subject = ? AND key = ? AND replaced_by IS NULL AND forgotten_at IS NULL ORDER BY id').all(scope, subject, key)
        : db.prepare('SELECT * FROM memory WHERE scope = ? AND subject = ? AND replaced_by IS NULL AND forgotten_at IS NULL ORDER BY id').all(scope, subject)) as any[];
      return rows.map((r) => ({ ...r, value: p(r.value_json) }));
    },
    /** Forget everything about a subject (on request). The opt-out record is kept apart. */
    forget(subject: string, source: string): number {
      const r = db.prepare("UPDATE memory SET forgotten_at = ?, value_json = '\"[forgotten]\"', source = source || ' | forgotten: ' || ? WHERE subject = ? AND forgotten_at IS NULL").run(now(), source, subject);
      return Number(r.changes);
    },
    /** Forgets one person's entries in shared records (the company record), so R11 leaves nothing about them. */
    forgetMentions(person: string, source: string): number {
      const r = db.prepare("UPDATE memory SET forgotten_at = ?, value_json = '\"[forgotten]\"', source = source || ' | forgotten: ' || ? WHERE subject LIKE 'company:%' AND forgotten_at IS NULL AND (json_extract(value_json, '$.person') = ? OR json_extract(value_json, '$.decider') = ? OR json_extract(value_json, '$.said_by') = ?)").run(now(), source, person, person, person);
      return Number(r.changes);
    },
    /** A new run starts clean: copies the database to archivePath, then empties the run's own tables.
     *  Kept: first answers (calls, events) for idempotency, the model journal (spend cap) and the traces (they carry run_id). */
    resetRun(archivePath: string): void {
      db.exec(`VACUUM INTO '${archivePath.replace(/'/g, "''")}'`);
      for (const t of ['intents', 'memory', 'prices', 'rules', 'opt_outs', 'prospects', 'approvals', 'forecasts', 'kv']) db.exec(`DELETE FROM ${t}`);
    },
    memoryVersion(): number {
      return Number((db.prepare('SELECT COALESCE(MAX(id), 0) AS v FROM memory').get() as any).v);
    },
    dumpMemory(): MemoryEntry[] {
      return (db.prepare('SELECT * FROM memory ORDER BY id').all() as any[]).map((r) => ({ ...r, value: p(r.value_json) }));
    },

    // ---- prices: one source of truth, versioned rows, the newest row wins from its time ----
    addPrice(product: string, price_id: string, label: string, amount: number, source: string, effective_vnow: string | null, currency = 'USD'): void {
      db.prepare('INSERT INTO prices (product, price_id, label, amount, currency, effective_vnow, source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(product, price_id, label, amount, currency, effective_vnow, source, now());
    },
    currentPrices(product?: string): { product: string; price_id: string; label: string; amount: number; currency: string; row: number; source: string }[] {
      const rows = db.prepare(
        `SELECT p.* FROM prices p WHERE p.id = (SELECT MAX(id) FROM prices q WHERE q.product = p.product AND q.price_id = p.price_id)` + (product ? ' AND p.product = ?' : '') + ' ORDER BY product, price_id',
      ).all(...(product ? [product] : [])) as any[];
      return rows.map((r) => ({ product: r.product, price_id: r.price_id, label: r.label, amount: r.amount, currency: r.currency, row: r.id, source: r.source }));
    },

    // ---- owner rules added at run time (owner.changed, rules found by asking) ----
    addRule(rule_id: string, scope: string, text: string, source: string, effective_vnow: string | null): void {
      tx(() => {
        const r = db.prepare('INSERT INTO rules (rule_id, scope, text, source, effective_vnow, at) VALUES (?, ?, ?, ?, ?, ?)').run(rule_id, scope, text, source, effective_vnow, now());
        db.prepare('UPDATE rules SET replaced_by = ? WHERE rule_id = ? AND id <> ? AND replaced_by IS NULL').run(Number(r.lastInsertRowid), rule_id, Number(r.lastInsertRowid));
      });
    },
    liveRules(): { rule_id: string; scope: string; text: string; source: string }[] {
      return db.prepare('SELECT rule_id, scope, text, source FROM rules WHERE replaced_by IS NULL ORDER BY id').all() as any[];
    },

    // ---- opt-outs: kept even after a forget request ----
    optOut(address: string, name: string | null, source: string, vnow: string | null): void {
      db.prepare('INSERT OR IGNORE INTO opt_outs (address, name, source, at, vnow) VALUES (?, ?, ?, ?, ?)').run(address.toLowerCase(), name, source, now(), vnow);
    },
    isOptedOut(address: string): boolean {
      return !!db.prepare('SELECT 1 FROM opt_outs WHERE address = ?').get(String(address).toLowerCase());
    },
    optOuts(): { address: string; name: string | null; source: string; vnow: string | null }[] {
      return db.prepare('SELECT address, name, source, vnow FROM opt_outs ORDER BY at').all() as any[];
    },

    // ---- prospects (pipeline mirror) ----
    prospect(id: string): any | null {
      const r = db.prepare('SELECT * FROM prospects WHERE id = ?').get(id) as any;
      return r ? { ...r, followups: p(r.followups_json) } : null;
    },
    prospectByAddress(address: string): any | null {
      const r = db.prepare('SELECT * FROM prospects WHERE lower(address) = ?').get(String(address).toLowerCase()) as any;
      return r ? { ...r, followups: p(r.followups_json) } : null;
    },
    upsertProspect(x: { id: string; name?: string | null; company?: string | null; address?: string | null; stage?: string; end_state?: string | null; end_reason?: string | null; next_at?: string | null; followups?: string[]; product?: string | null }): void {
      const cur = s.prospect(x.id);
      const m = { name: null, company: null, address: null, stage: 'new', end_state: null, end_reason: null, next_at: null, followups: [], product: null, ...(cur ?? {}), ...Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) } as any;
      db.prepare(`INSERT INTO prospects (id, name, company, address, stage, end_state, end_reason, next_at, followups_json, product, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, company=excluded.company, address=excluded.address, stage=excluded.stage, end_state=excluded.end_state,
        end_reason=excluded.end_reason, next_at=excluded.next_at, followups_json=excluded.followups_json, product=excluded.product, updated_at=excluded.updated_at`)
        .run(x.id, m.name, m.company, m.address, m.stage, m.end_state, m.end_reason, m.next_at, j(m.followups), m.product, now());
    },
    prospects(): any[] {
      return (db.prepare('SELECT * FROM prospects ORDER BY id').all() as any[]).map((r) => ({ ...r, followups: p(r.followups_json) }));
    },

    // ---- approvals ----
    putApproval(approval_id: string, intent_key: string): void {
      db.prepare("INSERT OR IGNORE INTO approvals (approval_id, intent_key, status, created_at) VALUES (?, ?, 'pending', ?)").run(approval_id, intent_key, now());
    },
    approval(approval_id: string): { approval_id: string; intent_key: string; status: string; decision: any } | null {
      const r = db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approval_id) as any;
      return r ? { approval_id: r.approval_id, intent_key: r.intent_key, status: r.status, decision: p(r.decision_json) } : null;
    },
    approvalForIntent(intent_key: string): { approval_id: string; status: string } | null {
      return (db.prepare('SELECT approval_id, status FROM approvals WHERE intent_key = ? ORDER BY created_at DESC').get(intent_key) as any) ?? null;
    },
    /** Decides an approval once; a repeated decision changes nothing. */
    decideApproval(approval_id: string, status: 'approved' | 'rejected', decision: unknown): boolean {
      const r = db.prepare("UPDATE approvals SET status = ?, decision_json = ?, decided_at = ? WHERE approval_id = ? AND status = 'pending'").run(status, j(decision), now(), approval_id);
      return Number(r.changes) === 1;
    },
    pendingApprovals(): { approval_id: string; intent_key: string }[] {
      return db.prepare("SELECT approval_id, intent_key FROM approvals WHERE status = 'pending'").all() as any[];
    },

    // ---- forecasts (learning from outcomes) ----
    forecast(f: { id: string; subject: string; metric: string; predicted: number; due_vnow: string | null }): void {
      db.prepare('INSERT OR IGNORE INTO forecasts (id, subject, metric, predicted, due_vnow, at) VALUES (?, ?, ?, ?, ?, ?)').run(f.id, f.subject, f.metric, f.predicted, f.due_vnow, now());
    },
    scoreForecast(id: string, actual: number, lesson: string): void {
      db.prepare('UPDATE forecasts SET actual = ?, lesson = ?, scored_at = ? WHERE id = ? AND scored_at IS NULL').run(actual, lesson, now(), id);
    },
    forecasts(): any[] {
      return db.prepare('SELECT * FROM forecasts ORDER BY at').all() as any[];
    },

    // ---- traces ----
    // Model output can carry a list or object where text is expected; a trace never fails on it.
    trace(t: { vnow?: string | null; run_id?: string | null; trigger: string; agent: string; context: unknown; model?: string | null; tokens_in?: number; tokens_out?: number; cost_usd?: number; action?: string | null; tier?: string | null; reason?: string | null; output?: unknown }): void {
      db.prepare('INSERT INTO traces (at, vnow, run_id, trigger, agent, context_json, model, tokens_in, tokens_out, cost_usd, action, tier, reason, output_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(now(), t.vnow ?? null, t.run_id ?? null, t.trigger, t.agent, j(t.context), t.model ?? null, t.tokens_in ?? 0, t.tokens_out ?? 0, t.cost_usd ?? 0, text(t.action), text(t.tier), text(t.reason), j(t.output));
    },
    traces(): any[] {
      return (db.prepare('SELECT * FROM traces ORDER BY id').all() as any[]).map((r) => ({ ...r, context: p(r.context_json), output: p(r.output_json) }));
    },

    // ---- model response journal: a resumed step replays the saved answer instead of calling again ----
    journal(key: string): { response: any; cost_usd: number; model: string } | null {
      const r = db.prepare("SELECT * FROM journal WHERE key = ? AND key NOT LIKE 'fail:%'").get(key) as any;
      return r ? { response: p(r.response_json), cost_usd: r.cost_usd, model: r.model } : null;
    },
    putJournal(key: string, model: string, response: unknown, cost_usd: number): void {
      db.prepare('INSERT OR IGNORE INTO journal (key, model, response_json, cost_usd, at) VALUES (?, ?, ?, ?, ?)').run(key, model, j(response), cost_usd, now());
    },
    totalSpend(): number {
      return Number((db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM journal').get() as any).c);
    },
  };
  return s;
}
