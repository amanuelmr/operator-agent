// Model calls through OpenAI-compatible chat endpoints: "main" (OpenRouter) and "verifier" (NVIDIA).
// - Every answer is journaled by a key built from the run step, so a resumed step replays the saved
//   answer instead of calling the model again (and is not paid for twice).
// - Spend is the cost the provider reports (OpenRouter usage.cost; NVIDIA's free endpoint costs 0)
//   and a hard cap stops all model calls when it is reached.
// - LLM_FAKE=1 swaps in a deterministic stub for tests: no network, no spend.

import { createHash } from 'node:crypto';
import type { Store } from './store.ts';

export type Route = { baseUrl: string; apiKey: string; models: string[]; extra: Record<string, unknown> };
export type LlmResult = { json: any; text: string; model: string; tokens_in: number; tokens_out: number; cost_usd: number; replayed: boolean; ms: number };
export type Fake = (agentId: string, system: string, user: string) => any;

export class SpendCapReached extends Error {}

export function routesFromEnv(env = process.env): Record<'main' | 'verifier', Route> {
  const list = (s?: string) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const extra = (s?: string) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
  return {
    main: { baseUrl: (env.LLM_BASE_URL ?? '').replace(/\/+$/, ''), apiKey: env.LLM_API_KEY ?? '', models: list(env.LLM_MODEL), extra: extra(env.LLM_EXTRA) },
    verifier: { baseUrl: (env.LLM2_BASE_URL ?? env.LLM_BASE_URL ?? '').replace(/\/+$/, ''), apiKey: env.LLM2_API_KEY ?? env.LLM_API_KEY ?? '', models: list(env.LLM2_MODEL ?? env.LLM_MODEL), extra: extra(env.LLM2_EXTRA) },
  };
}

function parseJson(text: string): any {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('no JSON object in model output');
  return JSON.parse(text.slice(s, e + 1));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits after HTTP 429: about 20 s in all, inside the 55 s answer budget. */
const RATE_LIMIT_WAITS_MS = [1_500, 3_000, 6_000, 9_000];

/** After the verifier's service has refused a call, how long the main service is used for checks before it is tried again. */
const REFUSED_FOR_MS = 120_000;

export class Llm {
  private refusedUntil = 0;
  private routes: Record<'main' | 'verifier', Route>;
  private store: Store;
  private opts: { capUsd: number; fake?: Fake | null; env?: NodeJS.ProcessEnv };
  constructor(store: Store, opts: { capUsd: number; fake?: Fake | null; env?: NodeJS.ProcessEnv }) {
    this.store = store;
    this.opts = opts;
    this.routes = routesFromEnv(opts.env);
  }

  modelFor(route: 'main' | 'verifier'): string {
    return this.opts.fake ? `fake-${route}` : this.routes[route].models[0] ?? 'none';
  }

  spent(): number {
    return this.store.totalSpend();
  }

  /**
   * One JSON-producing call. `stepKey` identifies the run step (event + agent + attempt); the same
   * key returns the journaled answer.
   */
  async json(p: { route: 'main' | 'verifier'; agentId: string; system: string; user: string; maxTokens: number; stepKey: string; timeoutMs?: number; reasoning?: 'off' | 'low' | 'default' }): Promise<LlmResult> {
    const key = createHash('sha256').update(`${p.stepKey}\n${p.system}\n${p.user}`).digest('hex').slice(0, 32);
    const saved = this.store.journal(key);
    if (saved) {
      const r = saved.response;
      return { ...r, replayed: true, cost_usd: 0, ms: 0 };
    }
    const t0 = Date.now();
    if (this.opts.fake) {
      const json = this.opts.fake(p.agentId, p.system, p.user);
      const res = { json, text: JSON.stringify(json), model: this.modelFor(p.route), tokens_in: Math.ceil((p.system.length + p.user.length) / 4), tokens_out: Math.ceil(JSON.stringify(json).length / 4), cost_usd: 0 };
      this.store.putJournal(key, res.model, res, 0);
      return { ...res, replayed: false, ms: Date.now() - t0 };
    }
    if (this.spent() >= this.opts.capUsd) throw new SpendCapReached(`model spend cap $${this.opts.capUsd} reached`);
    const own = this.routes[p.route];
    if (!own.baseUrl || !own.apiKey || !own.models.length) throw new Error(`model route ${p.route} is not configured`);
    // The verifier has a second service: when its own refuses calls, the check runs on the main model. The trace names the model used.
    const second = p.route === 'verifier' && this.routes.main.baseUrl && this.routes.main.apiKey && this.routes.main.baseUrl !== own.baseUrl ? this.routes.main : null;
    const tries = [...(second && Date.now() < this.refusedUntil ? [] : own.models.map((model) => ({ route: own, model }))), ...(second ? second.models.map((model) => ({ route: second, model })) : [])];

    let lastErr: Error | null = null;
    for (const { route, model } of tries) {
      const waits = second && route === own ? RATE_LIMIT_WAITS_MS.slice(0, 1) : RATE_LIMIT_WAITS_MS;
      let limited = 0; // rate-limit waits do not use up the ordinary attempts
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(`${route.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${route.apiKey}` },
            body: JSON.stringify({
              model,
              messages: [{ role: 'system', content: p.system }, { role: 'user', content: p.user }],
              temperature: 0.2,
              max_tokens: p.maxTokens,
              ...(route.baseUrl.includes('openrouter') ? { response_format: { type: 'json_object' }, usage: { include: true } } : {}),
              ...route.extra,
              ...(route.baseUrl.includes('openrouter') && p.reasoning && p.reasoning !== 'default' ? { reasoning: p.reasoning === 'off' ? { enabled: false } : { effort: 'low' } } : {}),
            }),
            signal: AbortSignal.timeout(p.timeoutMs ?? 45_000),
          });
          const body: any = await res.json().catch(() => ({}));
          if (res.status === 429 && limited < waits.length) {
            const asked = Number(res.headers.get('retry-after')) * 1000;
            const wait = waits[limited++];
            attempt--;
            await sleep(asked > 0 ? Math.min(Math.max(asked, wait), 10_000) : wait);
            continue;
          }
          if (res.status === 429 && second && route === own) { this.refusedUntil = Date.now() + REFUSED_FOR_MS; lastErr = new Error('HTTP 429'); break; }
          if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}`), { retry: true });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
          const text: string = body.choices?.[0]?.message?.content ?? '';
          const cost = Number(body.usage?.cost ?? 0) || 0;
          let json: any;
          try {
            json = parseJson(text);
          } catch (pe) {
            // A paid answer that is not JSON still counts toward spend; then try again.
            this.store.putJournal(`fail:${key}:${model}:${attempt}:${Date.now()}`, model, { failed: true, text: text.slice(0, 500), finish: body.choices?.[0]?.finish_reason }, cost);
            throw pe;
          }
          const out = { json, text, model, tokens_in: Number(body.usage?.prompt_tokens ?? 0), tokens_out: Number(body.usage?.completion_tokens ?? 0), cost_usd: cost };
          this.store.putJournal(key, model, out, cost);
          return { ...out, replayed: false, ms: Date.now() - t0 };
        } catch (e) {
          lastErr = e as Error;
          if (attempt < 3) await sleep(600 * attempt * attempt);
        }
      }
    }
    throw lastErr ?? new Error('model call failed');
  }
}
