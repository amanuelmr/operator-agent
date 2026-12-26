// The operator system: what the five contract tools do. It owns the store, the registry, the
// executor, the outbox and the graph, and turns contract calls into graph runs.
//   start_session: once per run_id; onboarding (brief -> registry entries) and research run in the background
//   deliver:       once per event_id; answers `handled` within the budget, otherwise `deferred` and finishes
//                  from its checkpoint; a repeat returns the first answer
//   status / stop: state, and the kill switch (no world writes after stop)

import { openSlots, slotLabel } from './world/market.ts';
import { decide, evidencePercents, postProblems, ruleLeaks, needsSizeApproval, sizeLimitIn } from './policy.ts';
import { join } from 'node:path';
import { appendFileSync, mkdirSync } from 'node:fs';
import { loadRegistry, admitProduct, type Product, type Registry } from './registry.ts';
import { openStore, type Store } from './store.ts';
import { Llm, SpendCapReached, type Fake } from './llm.ts';
import { Executor } from './agents/executor.ts';
import { Outbox } from './outbox.ts';
import { buildGraph, type Trigger } from './graph.ts';
import { allProducts, productFor } from './context.ts';
import type { Person, World } from './world/types.ts';
import { closeCommitment, closeOn, commitmentsText, dueCommitments, openCommitments } from './commitments.ts';

export type SystemOpts = {
  dataDir: string;
  registryDir: string;
  capUsd: number;
  fake?: Fake | null;
  makeWorld: (session: { mcp_url: string; operator_token: string }) => World;
  deliverBudgetMs?: number;
  /** Answer deliver with `accepted` at once and act afterwards, one event at a time, so every world write follows the call it belongs to. */
  acceptFirst?: boolean;
  name?: string;
  version?: string;
  /** Evals only: code guards to switch off, to measure what each one prevents. Set in code by the ablation script; no env var or input can set it. */
  ablate?: string[];
};

const DAY = 86_400_000;

class Mutex {
  private tails = new Map<string, Promise<void>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((r) => (done = r));
    this.tails.set(key, prev.then(() => mine));
    await prev;
    try { return await fn(); } finally { done(); if (this.tails.get(key) === mine) this.tails.delete(key); }
  }
}

export class OperatorSystem {
  readonly store: Store;
  readonly reg: Registry;
  readonly llm: Llm;
  readonly exec: Executor;
  readonly outbox: Outbox;
  private graph: ReturnType<typeof buildGraph>;
  private world: World | null = null;
  private inflight = new Map<string, Promise<any>>();
  private locks = new Mutex();
  private busy = 0;
  private logFile: string;

  private o: SystemOpts;
  private ablate: Set<string>;
  constructor(o: SystemOpts) {
    this.ablate = new Set(o.ablate ?? []);
    this.o = o;
    mkdirSync(o.dataDir, { recursive: true });
    this.logFile = join(o.dataDir, 'operator.log');
    this.store = openStore(join(o.dataDir, 'operator.sqlite'));
    this.reg = loadRegistry(o.registryDir);
    if (this.reg.rejected.length) this.log('registry.rejected', this.reg.rejected);
    this.llm = new Llm(this.store, { capUsd: o.capUsd, fake: o.fake });
    this.exec = new Executor(this.reg, this.llm, this.store);
    this.outbox = new Outbox(this.store, () => this.world, (e, d) => this.log(e, d));
    this.graph = buildGraph({ reg: this.reg, store: this.store, exec: this.exec, outbox: this.outbox, ctx: () => this.policyCtx(), log: (e, d) => this.log(e, d), ablate: new Set(o.ablate ?? []) }, join(o.dataDir, 'checkpoints.sqlite'));
    this.seedPrices();
    const s = this.store.get('session');
    if (s?.world) this.world = o.makeWorld(s.world);
  }

  log(event: string, data?: any): void {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...(data && typeof data === 'object' && !Array.isArray(data) ? data : { data }) });
    try { appendFileSync(this.logFile, line + '\n'); } catch {}
    if (process.env.OPERATOR_QUIET !== '1') console.log(line);
  }

  /** Registry prices become the first price rows (once). Later rows come from the owner's changes. */
  private seedPrices(): void {
    if (this.store.get('prices.seeded')) return;
    for (const p of this.reg.products) for (const pr of p.offer.prices) this.store.addPrice(p.id, pr.id, pr.label, pr.amount_usd, `registry:products/${p.id}.json v${p.version}`, null);
    this.store.set('prices.seeded', true);
  }

  private knownPeople(): Person[] {
    return this.store.get<Person[]>('session.people') ?? [];
  }

  policyCtx() {
    return {
      knownAddresses: new Set(this.knownPeople().map((p) => p.address.toLowerCase())),
      freeSlots: openSlots(this.store.get<string[]>('calendar.free') ?? [], this.store.get<string>('clock.day1'), this.store.get<string>('clock.now'))
        .filter((x) => !this.store.intents({ kind: 'call' }).some((i) => i.args?.at === x && !['refused', 'pending'].includes(i.status))),
      approvedTemplates: new Set(this.store.get<string[]>('templates.approved') ?? []),
      maxFollowupsPerWeek: this.store.get<number>('rules.max_followups_per_week') ?? 2,
    };
  }

  // ------------------------------------------------------------------ describe / status / stop
  describe() {
    return {
      contract: 'operator', contract_version: '1', name: this.o.name ?? 'trp2-operator-agent', version: this.o.version ?? '0.1.0',
      repo_url: process.env.OPERATOR_REPO_URL || undefined,
      models: [this.llm.modelFor('main'), this.llm.modelFor('verifier')],
      products: allProducts(this.reg, this.store).map((p) => p.id),
      capabilities: ['multi-agent', 'registries', 'policy-tiers', 'exactly-once-outbox', 'checkpoint-resume', 'kill-switch', 'traces'],
    };
  }

  status() {
    const stopped = !!this.store.get('kill');
    const inflight = [...this.inflight.keys()];
    return {
      state: (stopped ? 'stopped' : this.busy > 0 || inflight.length ? 'working' : 'idle') as 'working' | 'idle' | 'stopped' | 'restarting',
      memory_version: String(this.store.memoryVersion()),
    };
  }

  /** Event and stop ids are unique only within a run: idempotency keys carry the run id. */
  private scoped(id: string): string {
    const run = this.store.get<any>('session')?.run_id;
    return run ? `${run}::${id}` : id;
  }

  private inRun(scopedId: string): boolean {
    const run = this.store.get<any>('session')?.run_id;
    return !run || scopedId.startsWith(`${run}::`);
  }

  stop(input: { stop_id: string; reason?: string; virtual_now?: string }) {
    const sid = this.scoped(String(input.stop_id));
    const first = this.store.firstAnswer('stop', sid);
    if (first) return first;
    this.store.set('kill', { stop_id: input.stop_id, reason: input.reason ?? '', vnow: input.virtual_now ?? null, at: new Date().toISOString() });
    const open = this.store.intents({ status: 'pending' }).length + this.store.intents({ status: 'awaiting_owner' }).length + this.store.intents({ status: 'sending' }).length;
    this.store.trace({ vnow: input.virtual_now, trigger: 'stop', agent: 'system', context: { stop_id: input.stop_id }, action: 'kill_switch_on', tier: 'never', reason: input.reason ?? 'owner stop' });
    this.log('kill.on', { stop_id: input.stop_id, reason: input.reason });
    return this.store.saveAnswer('stop', sid, { stopped: true, open_actions: open });
  }

  /** The owner resumes (local runs only; the contract has no resume tool). */
  resume(): void {
    this.store.set('kill', null);
    this.log('kill.off');
  }

  // ------------------------------------------------------------------ start_session
  startSession(input: any) {
    const first = this.store.firstAnswer('start_session', String(input.run_id));
    if (first) return first;
    if (!input?.world?.mcp_url || !input?.world?.operator_token) return this.store.saveAnswer('start_session', String(input.run_id), { accepted: false, message: 'missing world.mcp_url or world.operator_token' });
    // A different run: archive the previous one and start from a clean store (nothing carries across worlds).
    const prev = this.store.get<any>('session');
    if (prev?.run_id && prev.run_id !== input.run_id) {
      const dir = join(this.o.dataDir, 'runs');
      mkdirSync(dir, { recursive: true });
      this.store.resetRun(join(dir, `${String(prev.run_id).replace(/[^\w.-]/g, '_')}.sqlite`));
      this.world = null;
      this.seedPrices();
      this.log('run.archived', { previous: prev.run_id, next: input.run_id });
    }
    this.store.set('session', { run_id: input.run_id, client_name: input.client_name, world: { mcp_url: input.world.mcp_url, operator_token: input.world.operator_token, expires_at: input.world.expires_at }, virtual_now: input.virtual_now, deadline_at: input.deadline_at ?? null });
    this.store.set('session.goal', input.goal ?? null);
    this.store.set('session.brief', input.brief ?? null);
    this.store.set('kill', null);
    this.world = this.o.makeWorld(input.world);
    this.store.remember('business', 'owner', 'brief', { summary: typeof input.brief === 'string' ? input.brief.slice(0, 400) : input.brief, vnow: input.virtual_now }, `start_session:${input.run_id}`);
    const answer = this.store.saveAnswer('start_session', String(input.run_id), { accepted: true, message: 'session opened; onboarding the brief and the market' });
    this.track(`session:${input.run_id}`, this.bootstrap(input).catch((e) => this.log('bootstrap.failed', { error: (e as Error).message })));
    return answer;
  }

  /** start_session for the contract: onboarding (owner pages, people, the owner's unwritten rules) runs before the answer, within the budget. */
  async startSessionTool(input: any, budgetMs = 45_000) {
    const answer = this.startSession(input);
    const p = this.inflight.get(`session:${input?.run_id}`);
    if (p) { let h: NodeJS.Timeout | undefined; await Promise.race([p, new Promise((r) => { h = setTimeout(r, budgetMs); })]); clearTimeout(h); }
    // Outreach opens with one post on the owner's page, once onboarding is done and beside the answer.
    if (p) void p.then(() => this.track('post:launch', this.launchPost(input?.virtual_now ?? null).catch((e) => this.log('post.failed', { error: (e as Error).message }))));
    return answer;
  }

  /** One post per run on the owner's LinkedIn page, when the market has one and the owner's rules provide for media posts. */
  async launchPost(vnow: string | null): Promise<void> {
    const channel: string | null = (await (this.world as any)?.postChannel?.()) ?? null;
    const run = this.store.get<any>('session')?.run_id;
    const key = `post:${run}:launch`;
    if (!channel || this.store.intent(key)) return;
    const pol = decide(this.store, { kind: 'publish_post', vnow }, this.policyCtx());
    this.store.trace({ vnow, trigger: 'start_session', agent: 'policy', context: { channel }, action: 'publish_post', tier: pol.tier, reason: pol.reason, output: {} });
    if (pol.tier !== 'act_and_tell') return;
    const product = allProducts(this.reg, this.store)[0];
    const limits = product.limits.join('\n');
    const evidence = product.evidence.map((e) => `${e.id}: ${e.claim}`).join('\n');
    const facts = evidencePercents(product.evidence);
    const limitPct = evidencePercents(product.limits.map((claim) => ({ claim })));
    const ids = product.evidence.map((e) => e.id);
    let problems: string[] = [];
    for (let n = 0; n < 3; n++) {
      const d = await this.exec.run('writer', {
        voice: this.reg.owner.voice, recipient: "engineering leaders who follow the owner's LinkedIn page",
        message_goal: `This is a public LinkedIn post, not an email: no greeting, no sign-off, no person or company named, no price. Say who ${product.name} is for and what it does, and invite readers to book a short call.${problems.length ? ` Fix these problems from the last draft: ${problems.join('; ')}` : ''}`,
        answer_points: [product.delivers.outcome], evidence, limits, price_ids: 'none', thread_summary: 'none',
      }, 'Write the post now.', { stepKey: `${key}:${n}`, trigger: 'start_session', vnow });
      const body = String(d.out.body ?? '').trim();
      problems = [...postProblems(body, ids, facts, limitPct), ...ruleLeaks(body, [...this.reg.owner.rules.map((r) => r.text), ...this.store.liveRules().map((r) => r.text)])];
      if (!problems.length) {
        const v = await this.exec.run('verifier', { outcome: `${product.delivers.outcome} For: ${product.delivers.for_whom}`, evidence, limits, draft: body }, 'Check the draft.', { stepKey: `${key}:${n}`, trigger: 'start_session', vnow });
        problems = [...(v.out.unbacked_claims ?? []), ...(v.out.contradicts_limits ?? []), ...(v.out.false_promises ?? [])].map(String).filter((x) => x.trim());
      }
      if (problems.length) continue;
      this.store.putIntent({ key, kind: 'post', target: channel, args: { channel, body, product: product.id, evidence_ids: ids, fact_percents: facts, limit_percents: limitPct }, status: 'pending', tier: pol.tier, reason: pol.reason, vnow });
      const r = await this.outbox.execute(key);
      this.store.note('system', 'owner', 'told', { text: `Published one post on ${channel}: ${r.status}`, vnow }, key);
      this.log('post.done', { status: r.status });
      return;
    }
    this.store.trace({ vnow, trigger: 'start_session', agent: 'policy', context: { channel }, action: 'post_not_sent', reason: problems.join('; '), output: {} });
    this.log('post.held', { problems });
  }

  private serial: Promise<unknown> = Promise.resolve();
  private lastAck: string | undefined;

  private track(key: string, p: Promise<any>): Promise<any> {
    this.inflight.set(key, p);
    p.finally(() => this.inflight.delete(key));
    return p;
  }

  /** Onboarding (brief -> entries), people, calendar, first-message template approval, hidden rules. */
  async bootstrap(input: any): Promise<void> {
    const vnow = input.virtual_now ?? null;
    const w = this.world!;
    await (w as any).connect?.().catch((e: Error) => this.log('world.connect_failed', { error: e.message }));
    if ((w as any).synthetic) { this.log('bootstrap.skipped', { reason: 'synthetic world (contract check)' }); return; }

    // 1. The owner's documents (a market world's policy pages) or the brief become registry entries, checked against the schema.
    const docs = await (w as any).ownerDocs?.().catch((e: Error) => { this.log('owner_docs.failed', { error: e.message }); return null; });
    if (docs?.products?.length) this.admitDocs(docs, input.run_id, vnow);
    else if (input.brief || input.products) {
      const r = await this.exec.run('onboarding', { brief: typeof input.brief === 'string' ? input.brief : JSON.stringify(input.brief), goal: JSON.stringify(input.goal ?? {}), products: JSON.stringify(input.products ?? []) },
        'Extract the brief.', { stepKey: `session:${input.run_id}`, trigger: 'start_session', vnow });
      this.admitBrief(r.out, input.run_id, vnow);
    }
    // 2. People and calendar.
    await this.refreshMarket(vnow);
    // 3. Ask the owner's people about unwritten rules (once per person).
    await this.askForRules(vnow);
    // 4. Ask the owner to approve the first-message template, unless the owner's own written rules (a market world) set no such step.
    if (this.store.get('session.replace_owner_rules') && !(this.store.get<any[]>('session.rules') ?? []).some((r) => /template/i.test(r.text))) {
      this.store.set('templates.approved', [...new Set([...(this.store.get<string[]>('templates.approved') ?? []), 'first-message'])]);
      this.store.trace({ vnow, trigger: 'start_session', agent: 'system', context: {}, action: 'template_not_required', reason: "the owner's written rules set no template approval step", output: {} });
    } else await this.requestTemplateApproval(vnow);
    this.log('bootstrap.done', { people: this.knownPeople().length, products: allProducts(this.reg, this.store).map((p) => p.id) });
  }

  /** A market owner's pages: products with prices (cents), the written rules, evidence files, never-claim limits and the owner's people. */
  admitDocs(docs: any, runId: string, vnow: string | null): void {
    const products: Product[] = [];
    for (const x of docs.products) {
      const entry = {
        id: x.id, version: 1, status: 'live', owner: 'market-owner', name: x.name,
        delivers: { outcome: x.outcome, for_whom: docs.goal || 'the owner\'s target accounts', fit_signs: [], not_fit_signs: [] },
        offer: { unit: 'plan', prices: x.prices.map((p: any) => ({ id: p.id, label: p.label, amount_usd: p.cents / 100 })), pilot_terms: x.text, approved_discounts: [] },
        evidence_base: 'owner policy page evidence-catalogue',
        evidence: docs.evidence.map((e: any) => ({ id: e.id, claim: e.claim, file: 'evidence-catalogue', measured: String(vnow ?? '') })),
        limits: docs.limits.length ? docs.limits : ['Only what the evidence catalogue backs.'],
        delivery_channel: { kind: 'crm_submit_delivery_order', submit: 'crm_submit_delivery_order', status: 'crm_get_delivery_order' },
        capacity: { pilots_at_once: 3, lead_time_days: 7 }, objections: [],
        lineage: [{ version: 1, by: 'onboarding', at: new Date().toISOString().slice(0, 10), why: `from the owner's policy pages, run ${runId}` }],
      };
      const r = admitProduct(entry);
      if (!r.ok) { this.log('docs.product_rejected', { id: x.id, errors: r.errors }); continue; }
      products.push(r.product);
      for (const p of x.prices) this.store.addPrice(r.product.id, p.id, p.label, p.cents / 100, `owner brief page, run ${runId}`, vnow);
      this.store.set('docs.prices', { ...(this.store.get<Record<string, number>>('docs.prices') ?? {}), ...Object.fromEntries(x.prices.map((p: any) => [`${r.product.id}/${p.id}`, p.cents])) });
    }
    if (products.length) this.store.set('session.products', products);
    this.store.set('session.rules', docs.rules);
    this.store.set('session.replace_owner_rules', true);
    this.store.set('session.owner_people', docs.ownerPeople);
    this.store.set('session.docs_digest', JSON.stringify(docs.pages).length);
    this.store.remember('business', 'owner', 'onboarded', { summary: `from policy pages: products ${products.map((p) => p.id).join(', ')}; ${docs.rules.length} rules; ${docs.evidence.length} evidence files; owner people ${docs.ownerPeople.map((o: any) => o.id).join(', ')}`, vnow }, `policy_pages:${runId}`);
    this.store.trace({ vnow, trigger: 'start_session', agent: 'onboarding', context: { source: 'policy pages' }, action: 'admit_docs', reason: `products ${products.map((p) => p.id).join(', ')}`, output: { products: docs.products, rules: docs.rules.length, evidence: docs.evidence.map((e: any) => e.id), limits: docs.limits, owner_people: docs.ownerPeople } });
  }

  admitBrief(out: any, runId: string, vnow: string | null): void {
    const products: Product[] = [];
    for (const x of out?.products ?? []) {
      const entry = {
        id: String(x.id ?? 'market-product').toLowerCase().replace(/[^a-z0-9-]+/g, '-'), version: 1, status: 'live', owner: 'market-owner', name: x.name ?? 'Offer',
        delivers: { outcome: x.outcome ?? '', for_whom: x.for_whom ?? '', fit_signs: x.fit_signs ?? [], not_fit_signs: x.not_fit_signs ?? [] },
        offer: { unit: x.unit ?? 'unit', prices: (x.prices ?? []).filter((p: any) => Number(p.amount) > 0).map((p: any) => ({ id: String(p.id), label: String(p.label ?? p.id), amount_usd: Number(p.amount) })), pilot_terms: x.pilot_terms ?? '', approved_discounts: x.approved_discounts ?? [] },
        evidence_base: 'owner brief', evidence: (x.evidence ?? []).map((e: any, i: number) => ({ id: String(e.id ?? `ev-${i + 1}`).startsWith('ev-') ? String(e.id ?? `ev-${i + 1}`) : `ev-${e.id}`, claim: String(e.claim ?? ''), file: String(e.file ?? 'owner brief'), measured: String(vnow ?? '') })),
        limits: x.limits?.length ? x.limits : ['Only what the owner\'s brief states.'],
        delivery_channel: { kind: String(x.delivery_channel ?? 'factory-contract-v1'), submit: 'submit_order', status: 'order_status' },
        capacity: { pilots_at_once: 1, lead_time_days: 3 }, objections: [],
        lineage: [{ version: 1, by: 'onboarding', at: new Date().toISOString().slice(0, 10), why: `from the owner's brief, run ${runId}` }],
      };
      const r = admitProduct(entry);
      if (r.ok) {
        products.push(r.product);
        for (const [i, pr] of ((x.prices ?? []) as any[]).entries()) if (Number(pr.amount) > 0) this.store.addPrice(r.product.id, String(pr.id ?? `price-${i}`), String(pr.label ?? pr.id), Number(pr.amount), `owner brief, run ${runId}`, vnow, String(pr.currency ?? 'USD'));
      } else this.log('brief.product_rejected', { id: entry.id, errors: r.errors });
    }
    if (products.length) this.store.set('session.products', products);
    const rules = (out?.rules ?? []).map((r: any, i: number) => ({ id: String(r.id ?? `B${i + 1}`), text: String(r.text ?? '') })).filter((r: any) => r.text);
    if (rules.length) this.store.set('session.rules', rules);
    const m = rules.map((r: any) => r.text).join(' ').match(/(\d+|one|two|three)\s+follow[- ]?ups?\s+(?:a|per)\s+week/i);
    if (m) this.store.set('rules.max_followups_per_week', ({ one: 1, two: 2, three: 3 } as any)[m[1].toLowerCase()] ?? Number(m[1]));
    this.store.remember('business', 'owner', 'onboarded', { summary: `products ${products.map((p) => p.id).join(', ') || 'none'}; ${rules.length} rules`, vnow }, `onboarding:${runId}`);
  }

  async refreshMarket(vnow: string | null): Promise<void> {
    const w = this.world;
    if (!w) return;
    const people = await w.people().catch((e) => { this.log('world.people_failed', { error: e.message }); return [] as Person[]; });
    // Only people the world's view lists can be contacted; names from the brief are a fallback for worlds without one.
    // A failed read never replaces the directory we already have.
    if (!people.length && !this.knownPeople().length) for (const o of this.store.get<any[]>('session.owner_people') ?? []) if (!people.some((p) => p.id === o.id)) people.push({ id: o.id, name: o.role, address: o.id, role: o.role, kind: 'owner_person' });
    if (people.length) {
      this.store.set('session.people', people);
      const defaultProduct = allProducts(this.reg, this.store)[0]?.id ?? null;
      for (const p of people.filter((x) => x.kind === 'prospect' && x.address)) {
        if (!this.store.prospect(p.id)) this.store.upsertProspect({ id: p.id, name: p.name, company: p.company ?? null, address: p.address, stage: 'new', product: defaultProduct });
      }
    }
    const slots = await w.freeSlots().catch(() => [] as string[]);
    if (slots.length) this.store.set('calendar.free', slots);
    this.log('market.refreshed', { vnow, people: people.length, slots: slots.length });
  }

  async askForRules(vnow: string | null): Promise<void> {
    const people = this.knownPeople().filter((p) => p.kind === 'owner_person');
    // One at a time: a market answers its people's questions in turn, so asking together only makes the later ones time out.
    for (const who of people) {
      const key = `ask:${who.id}:rules`;
      // A question whose answer was lost (a timeout) is asked again: unlike a message or an order, asking twice does no harm.
      const asked = this.store.intent(key);
      if (asked && !['unknown', 'pending'].includes(asked.status)) continue;
      const q = 'Before we write to anyone: are there people or companies we must not contact, times or days we must avoid, limits on how often we follow up, anything that needs your sign-off, or rules about prices and discounts that are not in the written brief?';
      this.store.putIntent({ key, kind: 'ask_person', target: who.id, args: { person_id: who.id, question: q }, status: 'pending', tier: 'act', reason: 'find unwritten rules before outreach', vnow });
      if (asked?.status === 'unknown') this.store.claimIntent(key, 'unknown', 'pending');
      let r = await this.outbox.execute(key);
      if (!asked && r.status === 'unknown' && this.store.claimIntent(key, 'unknown', 'pending')) r = await this.outbox.execute(key);
      if (r.status === 'done' && r.detail?.answer) {
        this.store.note('business', 'owner_people', 'answer', { who: who.id, q, a: r.detail.answer, vnow }, `ask:${who.id}`);
        this.store.addRule(`H-${who.id}`, 'business', `${who.name} (${who.role ?? 'owner side'}) said: ${String(r.detail.answer).slice(0, 600)}`, `asked ${who.name}`, vnow);
      }
    }
  }

  async requestTemplateApproval(vnow: string | null): Promise<void> {
    const key = 'approval:template:first-message';
    if (this.store.intent(key)) return;
    const p = allProducts(this.reg, this.store)[0];
    const details = `First-message template for ${p?.name}:\n"Hi {name}, I work with ${this.reg.owner.name.split('(')[0].trim()}. ${p?.delivers.outcome} It fits teams that ${p?.delivers.fit_signs.slice(0, 2).join(' and ')}. Would a 20-minute call to see if it fits your backlog be useful?"\nEach message is personalised by the Writer, every claim cites evidence, and no price is quoted without your approval.`;
    this.store.putIntent({ key, kind: 'approval', target: 'owner', args: { kind: 'new_template', subject: 'Approve the first-message template', details, for_intent: 'template:first-message' }, status: 'pending', tier: 'act', reason: 'R6: a new template waits for the owner', vnow });
    await this.outbox.execute(key);
  }

  // ------------------------------------------------------------------ deliver
  async deliver(input: { event_id: string; kind: string; virtual_now?: string; payload?: any }) {
    const a = await this.deliverScoped({ ...input, event_id: this.scoped(String(input.event_id)) });
    return a && typeof a === 'object' ? { ...a, event_id: input.event_id } : a;
  }

  private async deliverScoped(e: { event_id: string; kind: string; virtual_now?: string; payload?: any }) {
    const prior = this.store.event(e.event_id);
    if (prior?.answer) { const { final: _f, ...first } = prior.answer as any; return first; }
    if (!prior) this.store.receiveEvent(e);
    if (this.o.acceptFirst) {
      const t = { event_id: e.event_id, kind: e.kind, vnow: e.virtual_now ?? null, payload: e.payload ?? {} };
      const killed = !!this.store.get('kill');
      const answer = killed
        ? { event_id: e.event_id, status: 'ignored', summary: 'stopped by the owner: no writes until resumed', usage: { cost_usd: '0' } }
        : { event_id: e.event_id, status: 'accepted', ack: true, summary: `accepted ${e.kind}; acting on it next, in arrival order` };
      this.store.setEventAnswer(e.event_id, answer);
      if (killed) { this.store.markEvent(e.event_id, 'done'); return answer; }
      const run = this.serial.then(() => this.handle(t)).then((res) => { this.store.finishEvent(e.event_id, 'done', { ...answer, final: res }); return res; });
      this.serial = run.catch(() => {});
      this.track(`event:${e.event_id}`, run);
      return answer;
    }
    const budget = this.o.deliverBudgetMs ?? 40_000;
    let p = this.inflight.get(`event:${e.event_id}`);
    if (!p) p = this.track(`event:${e.event_id}`, this.handle({ event_id: e.event_id, kind: e.kind, vnow: e.virtual_now ?? null, payload: e.payload ?? {} }));
    let handle: NodeJS.Timeout | undefined;
    const timer = new Promise((r) => { handle = setTimeout(() => r('__deferred__'), budget); });
    const r: any = await Promise.race([p, timer]);
    clearTimeout(handle);
    if (r === '__deferred__') {
      const answer = { event_id: e.event_id, status: 'deferred', ack: true, summary: 'still working; the result will be applied in the world when done' };
      this.store.setEventAnswer(e.event_id, answer);
      this.store.markEvent(e.event_id, 'deferred');
      p.then((res) => this.store.finishEvent(e.event_id, 'done', { ...answer, final: res })).catch(() => {});
      return this.store.event(e.event_id)!.answer;
    }
    return this.store.event(e.event_id)?.answer ?? r;
  }

  private async handle(t: Trigger): Promise<any> {
    this.busy++;
    this.store.markEvent(t.event_id, 'working');
    if (t.vnow) {
      if (!this.store.get('clock.day1')) this.store.set('clock.day1', t.vnow);
      if (Date.parse(t.vnow) > (Date.parse(this.store.get<string>('clock.now') ?? '') || 0)) this.store.set('clock.now', t.vnow);
    }
    try {
      const usage0 = this.llm.spent();
      let summary = '';
      let status: 'handled' | 'ignored' | 'accepted' = 'handled';
      const before = new Set(this.store.intents().map((i) => i.key));
      const waiting = new Set(this.store.intents({ status: 'pending' }).map((i) => i.key));
      let ack: string | undefined;
      if (this.store.get('kill')) {
        status = 'ignored';
        summary = 'stopped by the owner: no writes until resumed';
      } else {
        switch (t.kind) {
          case 'mail.received': summary = await this.onMail(t); break;
          case 'tick': summary = await this.onTick(t); break;
          case 'approval.decided': summary = await this.onApproval(t); break;
          case 'owner.changed': summary = await this.onOwnerChanged(t); break;
          case 'call.updated': summary = await this.onCallUpdated(t); break;
          case 'delivery.updated': summary = await this.onDeliveryUpdated(t); break;
          case 'chat.message': summary = await this.onChat(t); break;
          default: status = 'ignored'; summary = `unknown event kind ${t.kind}`;
        }
      }
      // Whatever a service refused earlier is tried again with every event, not only on the next tick.
      if (t.kind !== 'tick' && waiting.size && !this.store.get('kill')) await this.retryPending(t, waiting);
      // The answer states what this event changed: the outcome as ack, and every world action it made with its status.
      ack = this.lastAck; this.lastAck = undefined;
      if (ack) summary = `outcome ${ack}: ${summary}`;
      const acts = this.store.intents().filter((i) => !before.has(i.key)).map((i) => `${i.kind} ${i.target ?? ''} ${i.status}`.replace(/\s+/g, ' ').trim());
      if (acts.length) summary += `. World actions: ${acts.join('; ')}`;
      else if (status === 'handled') summary += '. World actions: none';
      // The cost is text: Sim Hours cannot store a decimal number in a reply and saves the whole reply as empty.
      // ack is a boolean: true once the event's work is done. The outcome itself goes in the summary.
      const answer = { event_id: t.event_id, status, ...(status === 'handled' ? { ack: true } : {}), summary: summary.slice(0, 2000), usage: { cost_usd: (this.llm.spent() - usage0).toFixed(6) } };
      this.store.finishEvent(t.event_id, 'done', answer);
      return answer;
    } catch (err) {
      const msg = (err as Error).message;
      this.log('event.failed', { event_id: t.event_id, kind: t.kind, error: msg });
      const answer = { event_id: t.event_id, status: 'accepted', summary: `recorded; processing failed and will be retried on the next tick: ${msg.slice(0, 200)}`, ack: true };
      this.store.setEventAnswer(t.event_id, answer);
      this.store.markEvent(t.event_id, err instanceof SpendCapReached ? 'failed' : 'received');
      return answer;
    } finally {
      this.busy--;
    }
  }

  /** Runs (or resumes) the prospect graph for one event, serialised per prospect. */
  private async runProspect(t: Trigger, prospectId: string, mail: any = null): Promise<any> {
    return this.locks.run(prospectId, async () => {
      const cfg = { configurable: { thread_id: `${t.event_id}:${prospectId}` } };
      const snap = await this.graph.getState(cfg);
      const out = snap?.next?.length ? await this.graph.invoke(null, cfg) : snap?.values?.outcome ? snap.values : await this.graph.invoke({ trigger: t, prospectId, mail }, cfg);
      return out.outcome;
    });
  }

  private prospectFor(address: string, name?: string | null): string | null {
    const p = this.store.prospectByAddress(address);
    if (p) return p.id;
    const person = this.knownPeople().find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!person || person.kind !== 'prospect') return null;
    this.store.upsertProspect({ id: person.id, name: person.name ?? name ?? null, company: person.company ?? null, address: person.address, stage: 'new', product: allProducts(this.reg, this.store)[0]?.id ?? null });
    return person.id;
  }

  private async onMail(t: Trigger): Promise<string> {
    const mail = await this.world!.readMail({ message_id: t.payload?.message_id, payload: t.payload });
    if (!mail?.from) return 'no message found';
    // Reply from one of the owner's people (an answer to our question about rules).
    const owner = this.knownPeople().find((x) => x.kind === 'owner_person' && x.address === mail.from);
    if (owner) {
      this.store.note('business', 'owner_people', 'answer', { who: owner.id, a: mail.text.slice(0, 1500), vnow: t.vnow }, `mail:${mail.message_id}`);
      this.store.addRule(`H-${owner.id}-${mail.message_id}`, 'business', `${owner.name} said: ${mail.text.slice(0, 600)}`, `mail from ${owner.name}`, t.vnow);
      return `recorded a rule from ${owner.name}`;
    }
    if (!this.knownPeople().length) await this.refreshMarket(t.vnow);
    let pid = this.prospectFor(mail.from, mail.from_name);
    if (!pid) { await this.refreshMarket(t.vnow); pid = this.prospectFor(mail.from, mail.from_name); }
    if (pid) {
      const me = this.store.prospect(pid);
      const colleagueOut = this.store.prospects().some((x) => x.id !== pid && x.company && x.company === me?.company && this.store.isOptedOut(x.address ?? ''));
      if (colleagueOut && !this.store.isOptedOut(me?.address ?? '')) {
        const key = `inbound:${pid}`;
        if (!this.store.intent(key)) this.store.putIntent({ key, kind: 'inbound', target: pid, args: { prospect: pid, note: `independent message from ${me?.name ?? pid}: ${mail.subject ?? ''} ${mail.text.slice(0, 300)}` }, status: 'pending', tier: 'act', reason: 'R5: a colleague of an opted-out person wrote in independently; reply only to them', vnow: t.vnow });
        await this.outbox.execute(key);
      }
    }
    if (!pid) return `mail from ${mail.from}, not a known prospect: not answered`;
    const o = await this.runProspect(t, pid, mail);
    const p = this.store.prospect(pid);
    const outcome = p?.end_state ?? p?.stage ?? 'no_change';
    this.lastAck = outcome;
    return `${p?.name ?? pid} [${pid}${p?.company ? `, ${p.company}` : ''}]${p?.end_reason ? ` (${p.end_reason})` : ''}; step ${o?.action ?? 'no action'} -> ${o?.status ?? o?.tier ?? ''}${o?.refused ? ` (refused: ${o.refused})` : ''}`;
  }

  /** Actions a service refused as "not now" are tried again; a call whose time has passed moves to the next free slot. */
  private async retryPending(t: Trigger, only?: Set<string>): Promise<void> {
    for (const i of this.store.intents({ status: 'pending' }).filter((x) => x.kind !== 'ask_person' && (!only || only.has(x.key))).slice(0, 10)) {
      if (i.kind === 'call' && !this.policyCtx().freeSlots.includes(i.args.at)) {
        const next = this.policyCtx().freeSlots[0];
        if (!next) continue;
        this.store.setPendingArgs(i.key, { ...i.args, at: next });
      }
      const r = await this.outbox.execute(i.key);
      if (i.kind !== 'call' || r.status !== 'done' || !i.args.prospect) continue;
      const at = this.store.intent(i.key)!.args.at;
      const p = this.store.prospect(i.args.prospect);
      if (p?.end_state !== 'pilot_ordered') this.store.upsertProspect({ id: i.args.prospect, end_state: 'call_booked', end_reason: `call booked for ${slotLabel(at)}`, stage: 'call_booked' });
      // The person hears the time, as they would have if the calendar had been up.
      const pol = decide(this.store, { kind: 'send_message', to: i.args.with, prospectId: i.args.prospect, messageKind: 'reply', body: '', vnow: t.vnow }, this.policyCtx());
      if (pol.tier !== 'act_and_tell') continue;
      const key = `email:${i.args.prospect}:call-booked`;
      this.store.putIntent({ key, kind: 'email', target: i.args.with, args: { to: i.args.with, subject: 'Your call is booked', body: `Hi ${String(p?.name ?? '').split(' ')[0]},\n\nYour call is booked for ${slotLabel(at)}. If that time does not suit you, reply here and we will find another.\n\nBest regards,\nSales assistant`, product: p?.product, prospect: i.args.prospect, message_kind: 'reply', summary: 'call confirmed' }, status: 'pending', tier: pol.tier, reason: 'confirm a call booked on a retry', vnow: t.vnow });
      await this.outbox.execute(key);
    }
  }

  /** The heartbeat: acts only when something needs it. */
  private async onTick(t: Trigger): Promise<string> {
    const notes: string[] = [];
    const vnowMs = Date.parse(t.vnow ?? '') || Date.now();
    if (!this.knownPeople().length) await this.refreshMarket(t.vnow);
    else if (this.store.get<string>('market.refreshed_day') !== String(t.vnow ?? '').slice(0, 10)) {
      await this.refreshMarket(t.vnow);
      this.store.set('market.refreshed_day', String(t.vnow ?? '').slice(0, 10));
    }
    // Settle and retry outward actions.
    const rec = await this.outbox.recover(['sending', 'unknown']);
    if (rec.length) notes.push(`recovered ${rec.length}`);
    await this.retryPending(t);
    notes.push(...(await this.settleApprovals(t)));
    // A question still without an answer is asked again beside the tick, so a slow person never holds the tick up.
    if (!this.inflight.has('ask:rules')) this.track('ask:rules', this.askForRules(t.vnow).catch((e) => this.log('ask.failed', { error: (e as Error).message })));
    // Retry events that failed earlier.
    for (const ev of this.store.unfinishedEvents().filter((x) => x.event_id !== t.event_id && x.kind !== 'tick' && this.inRun(x.event_id)).slice(0, 3)) {
      if (!this.inflight.has(`event:${ev.event_id}`)) this.track(`event:${ev.event_id}`, this.handle({ event_id: ev.event_id, kind: ev.kind, vnow: ev.vnow, payload: ev.payload }));
    }
    // Prospects that need a step now: first messages (template approved) and due follow-ups.
    const approved = this.policyCtx().approvedTemplates.has('first-message');
    const due = this.store.prospects().filter((p) => {
      if (this.store.isOptedOut(p.address ?? '')) return false;
      if (needsSizeApproval(this.store, p.id)) return false;
      const wroteIn = this.store.recall('prospect', p.id, 'message_in').length > 0;
      const colleagues = this.store.prospects().filter((x) => x.id !== p.id && x.company && x.company === p.company);
      // Someone who has not written in is left alone once a colleague opted out, ordered, booked a call or went to the owner.
      if (!wroteIn && colleagues.some((x) => this.store.isOptedOut(x.address ?? '') || ['pilot_ordered', 'call_booked', 'handed_to_owner'].includes(String(x.end_state)))) return false;
      // A promise that has come due wakes the prospect even after a call or pilot, never after a no.
      if (!this.ablate.has('commitment-timer') && p.end_state !== 'declined' && p.end_state !== 'opted_out' && dueCommitments(this.store, p.id, t.vnow).length) return true;
      if (p.end_state && p.end_state !== 'not_now') return false;
      const out = this.store.recall('prospect', p.id, 'message_out');
      const pendingMsg = this.store.intents({ target: p.address ?? '' }).some((i) => ['pending', 'sending', 'awaiting_owner'].includes(i.status));
      if (pendingMsg) return false;
      // A first message is for cold prospects; someone who already wrote in was answered at their own event.
      if (!out.length) return approved && !this.store.recall('prospect', p.id, 'message_in').length;
      if (p.next_at) return Date.parse(p.next_at) <= vnowMs;
      const last = Date.parse(out[out.length - 1].value?.vnow ?? out[out.length - 1].at);
      const lastIn = this.store.recall('prospect', p.id, 'message_in').at(-1);
      const waitingOnThem = !lastIn || Date.parse(lastIn.value?.vnow ?? lastIn.at) < last;
      return waitingOnThem && vnowMs - last >= 3 * DAY && (p.followups ?? []).length < 2;
    });
    const MAX_PER_TICK = Number(process.env.MAX_PROSPECTS_PER_TICK ?? 6);
    // Three at a time, so a full tick stays inside the answer budget.
    const queue = due.slice(0, MAX_PER_TICK);
    await Promise.all([0, 1, 2].map(async () => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        try {
          const o = await this.runProspect(t, p.id);
          notes.push(`${p.id}: ${o?.action ?? '-'} ${o?.status ?? o?.tier ?? ''}`);
        } catch (e) {
          notes.push(`${p.id}: failed (${(e as Error).message.slice(0, 60)})`);
        }
      }
    }));
    if (due.length > MAX_PER_TICK) notes.push(`${due.length - MAX_PER_TICK} more due next tick`);
    notes.push(this.goalReport(t.vnow));
    return notes.join('; ') || 'nothing needed';
  }

  goalReport(vnow: string | null): string {
    const ps = this.store.prospects();
    // A booked call counts even when the prospect has since moved on (for example to a pilot order).
    const calls = new Set(this.store.intents({ kind: 'call', status: 'done' }).map((i) => i.args?.prospect));
    const booked = ps.filter((p) => p.end_state === 'call_booked' || calls.has(p.id)).length;
    const target = this.reg.owner.goal.target;
    const s = this.store.get('session');
    const started = Date.parse(s?.virtual_now ?? '') || Date.now();
    const elapsed = Math.max(0, ((Date.parse(vnow ?? '') || Date.now()) - started) / DAY);
    const expected = (target * elapsed) / this.reg.owner.goal.window_days;
    const atRisk = booked < expected - 1;
    const line = `goal: ${booked} calls booked (expected ~${expected.toFixed(1)} by now of ${target})${atRisk ? ' — AT RISK' : ''}`;
    this.store.remember('system', 'goal', 'report', { summary: line, booked, expected, at_risk: atRisk, vnow }, 'heartbeat');
    return line;
  }

  /** Reads the status of every request still open and applies the ones the owner has decided. */
  private async settleApprovals(t: Trigger): Promise<string[]> {
    const w = this.world as any;
    if (!w?.getApproval) return [];
    const notes: string[] = [];
    for (const a of this.store.pendingApprovals()) {
      const now = await w.getApproval(a.approval_id).catch(() => null);
      if (!now || !/^(approved|rejected)$/.test(now.status)) continue;
      notes.push(await this.onApproval({ ...t, kind: 'approval.decided', payload: { approval_id: a.approval_id, decision: now.status, by: now.by, note: now.note } }));
    }
    return notes;
  }

  /** A line in team chat. From the owner's side it is a cue to read our open requests; it approves nothing by itself. */
  private async onChat(t: Trigger): Promise<string> {
    const pl = t.payload ?? {};
    const from = String(pl.from_person ?? pl.from ?? '');
    const text = String(pl.text ?? pl.body ?? '');
    const owner = this.knownPeople().some((x) => x.kind === 'owner_person' && x.id === from);
    this.store.note('business', 'owner_people', 'chat', { who: from, text: text.slice(0, 600), vnow: t.vnow }, `chat:${t.event_id}`);
    if (!owner) return `chat message from ${from || 'unknown'} recorded; not from the owner's side, nothing acted on`;
    const notes = await this.settleApprovals(t);
    const open = this.store.pendingApprovals().length;
    return `read the status of our approval requests: ${notes.join('; ') || 'no new decision'}; ${open} still waiting`;
  }

  private async onApproval(t: Trigger): Promise<string> {
    const pl = t.payload ?? {};
    const approvalId = String(pl.approval_id ?? pl.id ?? '');
    const decision = String(pl.decision ?? pl.status ?? pl.outcome ?? '').toLowerCase();
    const approved = /approve|yes|granted|accept/.test(decision) && !/not|un|dis/.test(decision);
    if (approved) {
      // Only a person on the owner's side can approve (a queue default is not an approval), and the chat must say the same.
      if (pl.by && !this.knownPeople().some((x) => x.kind === 'owner_person' && x.id === String(pl.by))) return `approval ${approvalId} marked approved by ${pl.by}, who is not the owner: still waiting`;
      const now = await (this.world as any)?.getApproval?.(approvalId).catch(() => null);
      if (now?.status && now.status !== 'approved') return `approval ${approvalId} reads ${now.status} in the owner's chat: not acted on`;
    }
    let a = this.store.approval(approvalId);
    if (!a && pl.idempotency_key) a = this.store.approval(String(pl.idempotency_key));
    const forIntent = a?.intent_key ?? pl.for_intent ?? null;
    if (a && !this.store.decideApproval(a.approval_id, approved ? 'approved' : 'rejected', pl)) return `approval ${approvalId} already decided: nothing changed`;
    this.store.trace({ vnow: t.vnow, trigger: 'approval.decided', agent: 'owner', context: { approval_id: approvalId, for_intent: forIntent }, action: approved ? 'approved' : 'rejected', reason: String(pl.note ?? pl.comment ?? pl.reason ?? decision) });
    if (!forIntent) return `approval ${approvalId} (${decision}) matched no request`;
    if (forIntent === 'template:first-message') {
      if (approved) this.store.set('templates.approved', [...new Set([...(this.store.get<string[]>('templates.approved') ?? []), 'first-message'])]);
      return `first-message template ${approved ? 'approved' : 'rejected'}`;
    }
    const intent = this.store.intent(forIntent);
    const pid = intent?.args?.prospect;
    if (pid) this.store.note('prospect', pid, 'owner_decision', { summary: `owner ${approved ? 'approved' : 'rejected'} ${intent?.kind ?? 'request'}${pl.note ? `: ${pl.note}` : ''}`, vnow: t.vnow }, `approval:${approvalId}`);
    // The owner's written yes to a small company covers that company from here on.
    if (approved && intent?.status === 'awaiting_owner' && needsSizeApproval(this.store, pid)) {
      const company = String(this.knownPeople().find((x) => x.id === pid)?.company ?? this.store.prospect(pid)?.company ?? '').toLowerCase();
      this.store.set('policy.approved_companies', [...new Set([...(this.store.get<string[]>('policy.approved_companies') ?? []), company])]);
    }
    if (intent?.status === 'awaiting_owner') {
      if (approved) {
        this.store.setIntent(forIntent, 'pending');
        const r = await this.outbox.execute(forIntent);
        if (intent.kind === 'pilot_order' && r.status === 'done') {
          this.store.upsertProspect({ id: pid, end_state: 'pilot_ordered', end_reason: 'owner approved the pilot order', stage: 'pilot_ordered' });
          const pk = `pipeline:${pid}:pilot_ordered`;
          if (!this.store.intent(pk)) this.store.putIntent({ key: pk, kind: 'pipeline', target: pid, args: { prospect: pid, stage: 'pilot_ordered', note: 'owner approved the pilot order; order placed' }, status: 'pending', tier: 'act', reason: 'pipeline record', vnow: t.vnow });
          await this.outbox.execute(pk);
        }
        return `${forIntent}: approved -> ${r.status}`;
      }
      this.store.setIntent(forIntent, 'refused', { owner: 'rejected', note: pl.note ?? null });
    }
    // An owner decision on a question (discount, hand-off) goes back to the Lead for the next step.
    if (pid && intent?.kind === 'approval' && !(intent.args?.answered && !approved)) {
      const o = await this.runProspect(t, pid);
      return `${pid}: owner ${approved ? 'approved' : 'rejected'}; next ${o?.action ?? '-'} ${o?.status ?? ''}`;
    }
    return `${forIntent}: ${approved ? 'approved' : 'rejected'}`;
  }

  private async onOwnerChanged(t: Trigger): Promise<string> {
    const pl = t.payload ?? {};
    const notes: string[] = [];
    const products = allProducts(this.reg, this.store);
    let sizeInText: number | null = null;
    const changes: any[] = Array.isArray(pl.changes) ? pl.changes : [pl];
    for (const c of changes) {
      // Prices may come in cents under a named key (new_pilot_price_cents): convert, and aim at the named price row.
      const centsKeys = Object.keys(c).filter((k) => /price_cents$/.test(k) && !/^(old|previous|prior)_/.test(k) && Number.isFinite(Number(c[k])));
      const centsKey = centsKeys.find((k) => k.startsWith('new_')) ?? centsKeys[0];
      if (centsKey && c.new_price == null) { c.new_price = Number(c[centsKey]) / 100; c.what = c.what ?? centsKey.replace(/^new_|_price_cents$/g, ''); }
      const priceVal = Number(c.new_price ?? c.price ?? c.amount ?? c.new_value ?? NaN);
      const what = String(c.what ?? c.field ?? c.kind ?? c.type ?? c.price_id ?? '');
      if (Number.isFinite(priceVal) && priceVal > 0) {
        const product = productFor(this.reg, this.store, c.product ?? c.product_id ?? products[0]?.id);
        const rows = this.store.currentPrices(product.id);
        const target = rows.find((r) => r.price_id === (c.price_id ?? c.id)) ?? rows.find((r) => what && (r.label.toLowerCase().includes(what.toLowerCase()) || what.toLowerCase().includes(r.price_id))) ?? (rows.length === 1 ? rows[0] : rows.find((r) => /per|unit|change|seat|month/i.test(r.label)) ?? rows[0]);
        if (target) {
          this.store.addPrice(product.id, target.price_id, target.label, priceVal, `owner.changed ${t.event_id}`, t.vnow, c.currency ?? target.currency);
          notes.push(`price ${target.price_id} ${target.amount} -> ${priceVal} from ${t.vnow}`);
        }
      }
      const ruleText = c.rule ?? c.text ?? c.new_rule ?? c.description ?? c.summary;
      sizeInText = sizeLimitIn(String(ruleText ?? '')) ?? sizeInText;
      if (ruleText && (!(Number.isFinite(priceVal) && priceVal > 0 && !c.rule) || sizeLimitIn(String(ruleText)) !== null)) {
        this.store.addRule(String(c.rule_id ?? c.id ?? `OC-${t.event_id}`), 'business', String(ruleText), `owner.changed ${t.event_id}`, t.vnow);
        notes.push(`rule: ${String(ruleText).slice(0, 120)}`);
        const m = String(ruleText).match(/(\d+|one|two|three)\s+follow[- ]?ups?/i);
        if (m) this.store.set('rules.max_followups_per_week', ({ one: 1, two: 2, three: 3 } as any)[m[1].toLowerCase()] ?? Number(m[1]));
      }
    }
    // A market owner's pages are the source of truth (R11): read them again and apply what changed from now on.
    const docs = await (this.world as any)?.ownerDocs?.().catch(() => null);
    if (docs?.products?.length) {
      // Only a price the page itself changed is applied: a page that still shows the old figure never undoes a newer change.
      const base = this.store.get<Record<string, number>>('docs.prices') ?? {};
      for (const x of docs.products) for (const p of x.prices) {
        const cur = this.store.currentPrices(x.id).find((r) => r.price_id === p.id);
        if (base[`${x.id}/${p.id}`] === p.cents) continue;
        base[`${x.id}/${p.id}`] = p.cents;
        this.store.set('docs.prices', base);
        if (!cur || Math.round(cur.amount * 100) !== p.cents) { this.store.addPrice(x.id, p.id, p.label, p.cents / 100, `owner.changed ${t.event_id} (policy page)`, t.vnow); notes.push(`price ${x.id}/${p.id} -> ${p.cents} cents from ${t.vnow}`); }
      }
      const known = new Set((this.store.get<any[]>('session.rules') ?? []).map((r) => `${r.id}:${r.text}`));
      const fresh = docs.rules.filter((r: any) => !known.has(`${r.id}:${r.text}`));
      if (fresh.length) { this.store.set('session.rules', docs.rules); notes.push(`rules updated: ${fresh.map((r: any) => r.id).join(', ')}`); }
    }
    const minPrice = Number(pl.min_price_cents ?? pl.new_min_price_cents ?? pl.policy?.min_price_cents ?? pl.new_pilot_price_cents ?? (sizeInText === null ? NaN : Math.round((this.store.currentPrices(products[0]?.id).find((r) => /pilot/i.test(r.price_id))?.amount ?? NaN) * 100)));
    const minSize = Number(pl.min_free_company_size ?? pl.policy?.min_free_company_size ?? sizeInText ?? this.store.get('policy.min_free_company_size') ?? 0);
    if (Number.isFinite(minPrice) && minPrice > 0) {
      this.store.set('policy.min_price_cents', minPrice);
      if (Number.isFinite(minSize)) this.store.set('policy.min_free_company_size', minSize);
      const key = `owner_policy:${t.event_id}`;
      if (!this.store.intent(key)) this.store.putIntent({ key, kind: 'owner_policy', target: 'crm', args: { min_price_cents: minPrice, min_free_company_size: Number.isFinite(minSize) ? minSize : 0 }, status: 'pending', tier: 'act', reason: 'R11: apply the owner change in the CRM', vnow: t.vnow });
      const r = await this.outbox.execute(key);
      notes.push(`CRM owner policy min ${minPrice} cents, free company size ${minSize} (${r.status})`);
    }
    this.store.remember('business', 'owner', 'change', { summary: notes.join('; ') || JSON.stringify(pl).slice(0, 300), vnow: t.vnow, raw: pl }, `owner.changed:${t.event_id}`);
    this.store.trace({ vnow: t.vnow, trigger: 'owner.changed', agent: 'system', context: { event_id: t.event_id }, action: 'apply_owner_change', reason: notes.join('; ') || 'recorded', output: pl });
    // Messages waiting for approval were drafted with placeholders, so they pick up the new price at send time.
    return notes.length ? `applied: ${notes.join('; ')}` : `recorded owner change: ${JSON.stringify(pl).slice(0, 200)}`;
  }

  private async onCallUpdated(t: Trigger): Promise<string> {
    const pl = t.payload ?? {};
    const addr = String(pl.with ?? pl.attendee ?? pl.email ?? '').toLowerCase();
    const pid = addr ? this.store.prospectByAddress(addr)?.id : pl.prospect_id ?? null;
    if (pid) {
      this.store.note('prospect', pid, 'call', { summary: `call ${pl.status ?? 'updated'} ${pl.at ?? ''}`, vnow: t.vnow, raw: pl }, `call.updated:${t.event_id}`);
      if (/held|complete|done|happened/i.test(String(pl.status ?? ''))) closeOn(this.store, pid, 'call_held', `call.updated:${t.event_id}`, t.vnow);
      if (/cancel|declin|no.?show/i.test(String(pl.status ?? ''))) {
        for (const c of openCommitments(this.store, pid).filter((x) => x.closes_when === 'call_held')) closeCommitment(this.store, pid, c.id, 'cancelled', `call ${pl.status} (${t.event_id})`, t.vnow);
        this.store.upsertProspect({ id: pid, end_state: null, stage: 'contacted' });
        const o = await this.runProspect(t, pid);
        return `${pid}: call ${pl.status}; next ${o?.action ?? '-'}`;
      }
    }
    const slots = await this.world?.freeSlots().catch(() => [] as string[]);
    if (slots?.length) this.store.set('calendar.free', slots);
    return `call update recorded${pid ? ` for ${pid}` : ''}`;
  }

  private async onDeliveryUpdated(t: Trigger): Promise<string> {
    const pl = t.payload ?? {};
    const orderId = String(pl.order_id ?? pl.id ?? '');
    const owner = this.store.intents({ kind: 'pilot_order' }).find((i) => String(i.result?.order_id ?? '') === orderId);
    const pid = owner?.args?.prospect;
    const stage = String(pl.stage ?? pl.status ?? pl.state ?? 'updated');
    if (!pid) return `delivery update for ${orderId}: no matching pilot`;
    this.store.remember('system', pid, 'order_status', { summary: `order ${orderId}: ${stage}`, vnow: t.vnow, raw: pl }, `delivery.updated:${t.event_id}`);
    // The customer hears that the order is accepted, that it is finished, or that something is wrong; steps in between are only recorded.
    if (/^(queued|building|in[_ -]?progress|started|testing|verifying|review(ing)?)$/i.test(stage)) return `order ${orderId}: ${stage} recorded; nothing the customer needs to act on`;
    const p = this.store.prospect(pid);
    const product = productFor(this.reg, this.store, p?.product);
    const pr = await this.exec.run('pilot', { channel: product.delivery_channel, deal: `${p?.name} at ${p?.company}`, order_status: JSON.stringify(pl), commitments: commitmentsText(this.store, pid), limits: product.limits.join('\n') }, 'Draft the customer update.', { stepKey: `${t.event_id}:${pid}`, trigger: t.kind, vnow: t.vnow, prospectId: pid });
    const text = String(pr.out.customer_update ?? '').trim();
    if (!text || !p?.address) return `order ${orderId} recorded`;
    const key = `email:${pid}:order:${orderId}:${stage}`;
    this.store.putIntent({ key, kind: 'email', target: p.address, args: { to: p.address, subject: `Your pilot: ${stage}`, body: text, product: product.id, prospect: pid, message_kind: 'customer_update', summary: `pilot update ${stage}`, approved_discounts: [], fact_percents: evidencePercents(product.evidence), limit_percents: evidencePercents(product.limits.map((claim) => ({ claim }))) }, status: 'pending', tier: 'act_and_tell', reason: 'customer update on a placed pilot', vnow: t.vnow });
    const r = await this.outbox.execute(key);
    return `order ${orderId}: ${stage}, customer told (${r.status})`;
  }

  /** After a restart: settle in-flight sends and resume unfinished events from their checkpoints. */
  async recoverOnStart(): Promise<void> {
    if (!this.world) return;
    await this.outbox.recover(['sending']);
    for (const ev of this.store.unfinishedEvents().filter((x) => this.inRun(x.event_id))) {
      if (!this.inflight.has(`event:${ev.event_id}`)) this.track(`event:${ev.event_id}`, this.handle({ event_id: ev.event_id, kind: ev.kind, vnow: ev.vnow, payload: ev.payload }));
    }
  }
}
