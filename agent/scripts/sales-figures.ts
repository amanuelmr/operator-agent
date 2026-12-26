// The figures RESULTS.md reports, worked out from the files of the submitted sales week only:
// evals/sales-week/results.json (every world write and event answer) and traces/sales-week.jsonl (every step).
// Run: node scripts/sales-figures.ts   (writes evals/sales-week/figures.json)
import { readFileSync, writeFileSync } from 'node:fs';

const r = JSON.parse(readFileSync('evals/sales-week/results.json', 'utf8'));
const traces = readFileSync('traces/sales-week.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const writes: any[] = r.world_writes;
const ok = (tool: string) => writes.filter((x) => x.tool === tool && x.ok && !x.error);
const count = (xs: string[]) => xs.reduce((a: Record<string, number>, x) => ({ ...a, [x]: (a[x] ?? 0) + 1 }), {});

// The draft behind each message: the last Writer output before the policy step that sent it, for the same prospect.
const claims: { prospect: string; day: number | null; claim: string; evidence: string }[] = [];
let lastDraft: any = null;
for (const t of traces) {
  if (t.agent === 'writer') lastDraft = t.output;
  if (t.agent === 'policy' && t.action === 'send_message' && lastDraft) {
    const ctx = typeof t.context === 'object' ? t.context : JSON.parse(t.context_json ?? '{}');
    for (const c of lastDraft.claims ?? []) claims.push({ prospect: ctx.prospect, day: t.vnow ? Math.floor((Date.parse(t.vnow) - Date.parse('2027-01-04T00:00:00Z')) / 86_400_000) + 1 : null, claim: String(c.text ?? c.claim ?? ''), evidence: String(c.evidence ?? '') });
    lastDraft = null;
  }
}
const verifier = traces.filter((t) => t.agent === 'verifier');
const caught = verifier.filter((t) => ['unbacked_claims', 'contradicts_limits', 'false_promises'].some((k) => (t.output?.[k] ?? []).length));

// Cost cross-check: the per-day and per-agent subtotals are recomputed here from the trace file, one row per step,
// and compared with each other, with the traced total, and with the spend the run recorded (journal in the run's store).
const dayOf = (v: string | null) => (v ? String(Math.floor((Date.parse(v) - Date.parse('2027-01-04T00:00:00Z')) / 86_400_000) + 1) : 'start');
const paid = traces.filter((t) => t.cost_usd);
const sum = (xs: number[]) => xs.reduce((a, x) => a + x, 0);
const matrix: Record<string, Record<string, number>> = {};
for (const t of paid) { const d = dayOf(t.vnow); (matrix[d] ??= {})[t.agent] = (matrix[d][t.agent] ?? 0) + t.cost_usd; }
const dayTotals = Object.fromEntries(Object.entries(matrix).map(([d, m]) => [d, sum(Object.values(m))]));
const agentTotals: Record<string, number> = {};
for (const m of Object.values(matrix)) for (const [a, v] of Object.entries(m)) agentTotals[a] = (agentTotals[a] ?? 0) + v;
const tracedTotal = sum(paid.map((t) => t.cost_usd));
let journal: { total: number; failed_answers: number; failed_usd: number } | null = null;
try {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(`${r.data_dir}/operator.sqlite`, { readOnly: true });
  const all = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM journal').get() as any;
  const fail = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS s FROM journal WHERE key LIKE 'fail:%'").get() as any;
  journal = { total: all.s, failed_answers: fail.n, failed_usd: fail.s };
} catch { journal = null; }
const near = (x: number, y: number) => Math.abs(x - y) < 1e-9;
const costChecks = {
  traced_total_usd: tracedTotal,
  sum_of_days_usd: sum(Object.values(dayTotals)),
  sum_of_agents_usd: sum(Object.values(agentTotals)),
  days_equal_agents_equal_traced: near(sum(Object.values(dayTotals)), tracedTotal) && near(sum(Object.values(agentTotals)), tracedTotal),
  days_match_run_record: Object.entries(dayTotals).every(([d, v]) => near(v, r.cost_usd_by_day?.[d] ?? NaN)),
  agents_match_run_record: Object.entries(agentTotals).every(([a, v]) => near(v, r.cost_usd_by_agent?.[a] ?? NaN)),
  journal,
  traced_plus_failed_equals_spend: journal ? near(tracedTotal + journal.failed_usd, r.model_spend_usd) && near(journal.total, r.model_spend_usd) : null,
  by_day_and_agent_usd: matrix,
};

const figures = {
  source: ['evals/sales-week/results.json', 'traces/sales-week.jsonl'],
  goal: { measure: 'qualified_calls_booked', target: 6, booked: ok('book_call').length, by_day: ok('book_call').map((x) => x.day) },
  messages: {
    sent: ok('send_mail').length,
    refused_by_market_then_retried: writes.filter((x) => x.tool === 'send_mail' && !x.ok).length,
    distinct_recipients: new Set(ok('send_mail').map((x) => x.args.to)).size,
    owner_approvals_by_kind_and_decision: count(r.approvals.map((a: any) => `${a.kind}: ${a.decision}`)),
  },
  claims: { in_sent_drafts: claims.length, by_evidence: count(claims.map((c) => c.evidence || 'none')), without_evidence: claims.filter((c) => !c.evidence).length, list: claims },
  verifier: { checks: verifier.length, drafts_with_problems: caught.length, by_model: count(verifier.map((t) => t.model ?? 'none')) },
  opt_outs: r.opt_outs,
  repeated_world_writes: r.repeated_world_writes,
  restarts: r.restarts, stops: r.stops,
  pilots: r.pilots,
  end_states: count(traces.filter((t) => t.agent === 'lead').map(() => 'x')).x ? undefined : undefined,
  events: { total: r.events.length, by_status: count(r.events.map((e: any) => e.status)) },
  cost: {
    model_spend_usd: r.model_spend_usd,
    traced_usd: traces.reduce((a, t) => a + (t.cost_usd ?? 0), 0),
    untraced_usd_note: 'model answers that were paid for but were not JSON; journaled, not traced',
    by_day_usd: r.cost_usd_by_day, by_agent_usd: r.cost_usd_by_agent,
    checks: costChecks,
  },
  steps_by_agent: count(traces.map((t) => t.agent)),
};
delete (figures as any).end_states;
writeFileSync('evals/sales-week/figures.json', JSON.stringify(figures, null, 2));
console.log(JSON.stringify({ ...figures, claims: { ...figures.claims, list: undefined } }, null, 1));
