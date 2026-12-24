// The three registries: owner, products, agents. Each entry is a JSON file checked against its
// schema when it loads. An entry that fails is reported and never used: an agent never reads it.
// Agent records may extend a base record; fields the base marks as locked cannot be overridden.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const Lineage = z.array(z.object({ version: z.number().int(), by: z.string(), at: z.string(), why: z.string() })).min(1);
const Status = z.enum(['draft', 'live', 'paused', 'retired']);
const Tier = z.enum(['act', 'act_and_tell', 'wait_for_owner', 'never']);
export type Tier = z.infer<typeof Tier>;

export const RuleSchema = z.object({
  id: z.string().regex(/^R\d+$/),
  scope: z.enum(['business', 'product', 'agent']),
  product: z.string().optional(),
  agent: z.string().optional(),
  owner: z.string(),
  date: z.string(),
  text: z.string().min(10),
}).refine((r) => (r.scope !== 'product' || r.product) && (r.scope !== 'agent' || r.agent), 'a product or agent rule must name its product or agent');

export const OwnerSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  status: Status,
  name: z.string(),
  contact: z.string(),
  goal: z.object({ statement: z.string(), measure: z.string(), target: z.number(), window_days: z.number().int(), at_risk_rule: z.string() }),
  approves: z.array(z.string()),
  approval_limit_usd: z.number(),
  stand_in: z.string().nullable(),
  voice: z.string(),
  rules: z.array(RuleSchema).min(10),
  lineage: Lineage,
});
export type Owner = z.infer<typeof OwnerSchema>;

export const ProductSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  version: z.number().int(),
  status: Status,
  owner: z.string(),
  name: z.string(),
  delivers: z.object({ outcome: z.string(), for_whom: z.string(), fit_signs: z.array(z.string()), not_fit_signs: z.array(z.string()) }),
  offer: z.object({
    unit: z.string(),
    prices: z.array(z.object({ id: z.string(), label: z.string(), amount_usd: z.number().positive() })).min(1),
    pilot_terms: z.string(),
    approved_discounts: z.array(z.object({ id: z.string(), percent: z.number(), condition: z.string() })),
  }),
  evidence_base: z.string(),
  evidence: z.array(z.object({ id: z.string().startsWith('ev-'), claim: z.string(), file: z.string(), measured: z.string() })).min(1),
  limits: z.array(z.string()).min(1),
  delivery_channel: z.object({ kind: z.string(), submit: z.string(), status: z.string() }),
  capacity: z.object({ pilots_at_once: z.number().int(), lead_time_days: z.number() }),
  objections: z.array(z.object({ q: z.string(), a: z.string(), evidence: z.array(z.string()) })),
  lineage: Lineage,
}).superRefine((p, ctx) => {
  const ids = new Set(p.evidence.map((e) => e.id));
  for (const o of p.objections) for (const e of o.evidence) if (!ids.has(e)) ctx.addIssue({ code: 'custom', message: `objection "${o.q}" cites unknown evidence ${e}` });
});
export type Product = z.infer<typeof ProductSchema>;

const AgentFields = {
  id: z.string(),
  version: z.number().int(),
  status: Status.optional(),
  extends: z.string().nullable().optional(),
  role: z.string(),
  goal: z.string(),
  instructions: z.string(),
  model: z.object({ route: z.enum(['main', 'verifier']), max_tokens: z.number().int(), max_turns: z.number().int(), cost_per_day_usd: z.number(), reasoning: z.enum(['off', 'low', 'default']).optional() }),
  tools: z.array(z.object({ name: z.string(), tier: Tier })),
  context: z.object({ sources: z.array(z.string()), budget_tokens: z.number().int(), keep_out: z.array(z.string()) }),
  memory: z.object({ reads: z.array(z.enum(['prospect', 'person', 'system', 'business'])), writes: z.array(z.enum(['prospect', 'person', 'system', 'business'])) }),
  triggers: z.array(z.string()),
  skills: z.array(z.string()),
  output: z.record(z.string(), z.string()),
  evals: z.array(z.string()),
  lineage: Lineage,
  locked: z.array(z.string()).optional(),
};
const AgentPartial = z.object(AgentFields).partial().extend({ id: z.string(), version: z.number().int(), lineage: Lineage });
export const AgentSchema = z.object(AgentFields);
export type Agent = z.infer<typeof AgentSchema>;

export type Registry = {
  owner: Owner;
  products: Product[];
  agents: Record<string, Agent>;
  rejected: { file: string; errors: string[] }[];
};

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);

/** Merges an agent record over its base. Locked fields of the base keep the base's value. */
function resolveAgent(id: string, raw: Record<string, any>, seen: string[] = []): Record<string, any> {
  const rec = raw[id];
  if (!rec) throw new Error(`unknown agent ${id}`);
  if (!rec.extends) return rec;
  if (seen.includes(id)) throw new Error(`agent inheritance loop: ${[...seen, id].join(' -> ')}`);
  const base = resolveAgent(rec.extends, raw, [...seen, id]);
  const merged: Record<string, any> = { ...base, ...rec };
  for (const f of base.locked ?? []) merged[f] = base[f];
  // Rules every agent must keep (the base's keep_out list) are added to, never replaced.
  if (base.context && rec.context) merged.context = { ...rec.context, keep_out: [...new Set([...(base.context.keep_out ?? []), ...(rec.context.keep_out ?? [])])] };
  merged.locked = base.locked;
  return merged;
}

export function loadRegistry(dir: string): Registry {
  const rejected: Registry['rejected'] = [];
  const ownerFiles = readdirSync(join(dir, 'owner')).filter((f) => f.endsWith('.json'));
  const owners = ownerFiles.map((f) => ({ f, r: OwnerSchema.safeParse(readJson(join(dir, 'owner', f))) }));
  for (const o of owners) if (!o.r.success) rejected.push({ file: `owner/${o.f}`, errors: issues(o.r.error) });
  const owner = owners.find((o) => o.r.success)?.r.data;
  if (!owner) throw new Error(`no valid owner entry: ${JSON.stringify(rejected)}`);

  const products: Product[] = [];
  for (const f of readdirSync(join(dir, 'products')).filter((f) => f.endsWith('.json'))) {
    const r = ProductSchema.safeParse(readJson(join(dir, 'products', f)));
    if (r.success) {
      if (r.data.status === 'live') products.push(r.data);
    } else rejected.push({ file: `products/${f}`, errors: issues(r.error) });
  }

  const raw: Record<string, any> = {};
  for (const f of readdirSync(join(dir, 'agents')).filter((f) => f.endsWith('.json'))) {
    const rec = readJson(join(dir, 'agents', f));
    const r = AgentPartial.safeParse(rec);
    if (r.success) raw[r.data.id] = rec;
    else rejected.push({ file: `agents/${f}`, errors: issues(r.error) });
  }
  const agents: Record<string, Agent> = {};
  for (const id of Object.keys(raw)) {
    if (raw[id].abstract) continue;
    try {
      const r = AgentSchema.safeParse(resolveAgent(id, raw));
      if (r.success) {
        if ((r.data.status ?? 'live') === 'live') agents[id] = r.data;
      } else rejected.push({ file: `agents/${id}.json`, errors: issues(r.error) });
    } catch (e) {
      rejected.push({ file: `agents/${id}.json`, errors: [(e as Error).message] });
    }
  }
  return { owner, products, agents, rejected };
}

/** Validates a product entry built at run time (for example from a market's brief) before any agent may read it. */
export function admitProduct(entry: unknown): { ok: true; product: Product } | { ok: false; errors: string[] } {
  const r = ProductSchema.safeParse(entry);
  return r.success ? { ok: true, product: r.data } : { ok: false, errors: issues(r.error) };
}
