// One executor runs every agent from its registry record: it fills the record's instruction template
// from the context recipe's slots, holds each slot to the record's size budget, calls the record's
// model route, checks the output fields, enforces the agent's daily cost cap and writes the trace
// (trigger, agent, what entered its context and how big, model, tokens, cost, output).

import type { Agent, Registry } from '../registry.ts';
import type { Llm } from '../llm.ts';
import type { Store } from '../store.ts';

export type RunOpts = { stepKey: string; trigger: string; vnow?: string | null; runId?: string | null; prospectId?: string | null };
export type AgentRun = { out: any; model: string; cost_usd: number; tokens_in: number; tokens_out: number; replayed: boolean; context: ContextRecord };
export type ContextRecord = { sources: Record<string, number>; total_tokens: number; budget_tokens: number; trimmed: string[]; redacted?: number; over_budget?: boolean };

const tok = (s: string) => Math.ceil(s.length / 4);
// Only history may be cut to fit the budget; rules, commitments, approvals, limits and the new message are never cut.
const TRIMMABLE = ['thread_summary', 'prospect', 'deal', 'evidence', 'product'];

function render(v: unknown): string {
  if (v == null) return 'none';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** Fills {{slot}} markers. Slots over their share of the budget are cut from the front (oldest first). */
export function fill(agent: Agent, slots: Record<string, unknown>): { text: string; ctx: ContextRecord } {
  const tmpl = agent.instructions;
  const names = [...new Set([...tmpl.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
  const fixed = tok(tmpl.replace(/\{\{\w+\}\}/g, ''));
  const room = Math.max(200, agent.context.budget_tokens - fixed);
  const rendered: Record<string, string> = Object.fromEntries(names.map((n) => [n, render(slots[n])]));
  const trimmed: string[] = [];
  let total = Object.values(rendered).reduce((a, s) => a + tok(s), 0);
  // Trim history slots (in TRIMMABLE order, the largest of them first), keeping the newest text, until it fits.
  while (total > room) {
    const [big] = Object.entries(rendered).filter(([k, v]) => TRIMMABLE.includes(k) && v.length >= 200).sort((a, b) => b[1].length - a[1].length);
    if (!big) break;
    const keep = Math.floor(big[1].length * 0.7);
    rendered[big[0]] = '…' + big[1].slice(big[1].length - keep);
    if (!trimmed.includes(big[0])) trimmed.push(big[0]);
    total = Object.values(rendered).reduce((a, s) => a + tok(s), 0);
  }
  const text = tmpl.replace(/\{\{(\w+)\}\}/g, (_, n) => rendered[n] ?? 'none');
  return { text, ctx: { sources: Object.fromEntries(Object.entries(rendered).map(([k, v]) => [k, tok(v)])), total_tokens: fixed + total, budget_tokens: agent.context.budget_tokens, trimmed, ...(total > room ? { over_budget: true } : {}) } };
}

export class Executor {
  private reg: Registry;
  private llm: Llm;
  private store: Store;
  constructor(reg: Registry, llm: Llm, store: Store) {
    this.reg = reg;
    this.llm = llm;
    this.store = store;
  }

  agent(id: string): Agent {
    const a = this.reg.agents[id];
    if (!a) throw new Error(`agent ${id} is not in the registry (or failed its schema)`);
    return a;
  }

  private spentToday(agentId: string): number {
    const day = new Date().toISOString().slice(0, 10);
    const r = this.store.db.prepare('SELECT COALESCE(SUM(cost_usd),0) AS c FROM traces WHERE agent = ? AND substr(at,1,10) = ?').get(agentId, day) as any;
    return Number(r.c);
  }

  async run(agentId: string, slots: Record<string, unknown>, input: string, o: RunOpts): Promise<AgentRun> {
    const agent = this.agent(agentId);
    if (agent.model.cost_per_day_usd > 0 && this.spentToday(agentId) >= agent.model.cost_per_day_usd) {
      throw new Error(`agent ${agentId} reached its daily cost cap $${agent.model.cost_per_day_usd}`);
    }
    const filled = fill(agent, slots);
    const ctx = filled.ctx;
    // Keep-out in code: another prospect's address never reaches a model working on this prospect.
    let text = filled.text;
    if (o.prospectId) {
      const self = String(this.store.prospect(o.prospectId)?.address ?? '').toLowerCase();
      const others = this.store.prospects().map((p) => String(p.address ?? '').toLowerCase()).filter((a) => a && a !== self);
      let n = 0;
      for (const a of others) text = text.replace(new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), () => (n++, '[another prospect: removed]'));
      if (n) ctx.redacted = n;
    }
    const res = await this.llm.json({ route: agent.model.route, agentId, system: text, user: input, maxTokens: agent.model.max_tokens, stepKey: `${o.stepKey}:${agentId}`, reasoning: agent.model.reasoning });
    const out = res.json ?? {};
    const missing = Object.keys(agent.output).filter((k) => !(k in out));
    this.store.trace({
      vnow: o.vnow, run_id: o.runId, trigger: o.trigger, agent: agentId,
      context: { ...ctx, keep_out: agent.context.keep_out, replayed: res.replayed, missing_fields: missing },
      model: res.model, tokens_in: res.tokens_in, tokens_out: res.tokens_out, cost_usd: res.cost_usd,
      action: out.action ?? out.verdict ?? out.intent ?? null, reason: out.reason ?? out.summary ?? null, output: out,
    });
    return { out, model: res.model, cost_usd: res.cost_usd, tokens_in: res.tokens_in, tokens_out: res.tokens_out, replayed: res.replayed, context: ctx };
  }
}
