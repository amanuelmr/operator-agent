// Relay transport (reused from the Week 2 harness, src/relay.ts; adapted to the operator contract).
// The agent connects OUT to Sim Hours, so no public address is needed.
//   POST https://<sim hours>/api/mcp/relay (Streamable HTTP MCP), Authorization: Bearer <swrelay key>
//   loop: endpoint_inbox_next(wait_s) -> endpoint_inbox_ack(message_id) -> handle -> endpoint_reply
// Item kinds: call (one of the five operator tools), health, probe, webhook.
// Unacknowledged items come back after 30 s with the same message_id, and replies are
// answered once per message (tools.ts stores results by message id).
// Limits: at most 4 concurrent polls, 600 polls and 600 replies a minute. We run 3 pollers.
//
// The guide documents the tools but not every field of an item, so the reader below accepts the
// likely spellings and every item's shape (keys only, never values) is logged to
// data/relay/items.jsonl to confirm it on the first contract check.

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OperatorSystem } from '../system.ts';
import { callTool, TOOL_NAMES } from './tools.ts';

let sys: OperatorSystem;
const config = { get dataDir() { return process.env.DATA_DIR ?? './data'; }, name: 'trp2-operator-agent', version: '0.1.0', relayKey: process.env.SIMHOURS_RELAY_KEY ?? '', relayUrl: process.env.SIMHOURS_RELAY_URL ?? 'https://simhours.10academy.org/api/mcp/relay' };
const log = (e: string, d?: any) => sys?.log(e, d);
function parseResult(_tool: string, res: any): any {
  if (res?.structuredContent) return res.structuredContent;
  const text = (res?.content ?? []).map((c: any) => c.text ?? '').join('');
  try { return JSON.parse(text); } catch { return { text }; }
}

// Each poller holds its own MCP session, and acks/replies use one more, so a reply never waits
// behind a 20 s long-poll on a shared session (that made the first contract check time out).
// 3 pollers + 1 control session stays within the relay's 4 concurrent polls.
const POLLERS = 3;
const MAX_OUTPUT = 60 * 1024;

const pick = (o: any, ...paths: string[]): any => {
  for (const p of paths) {
    let v = o;
    for (const k of p.split('.')) v = v?.[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

/** Keys and types of an item, recursively, with no values: safe to log (items carry tokens). */
function shape(v: any, depth = 0): any {
  if (depth > 4) return '…';
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
  return typeof v;
}

let shapeLog: string | null = null;
function recordShape(item: any): void {
  try {
    if (!shapeLog) {
      const dir = join(config.dataDir, 'relay');
      mkdirSync(dir, { recursive: true });
      shapeLog = join(dir, 'items.jsonl');
    }
    appendFileSync(shapeLog, JSON.stringify({ at: new Date().toISOString(), kind: item?.kind, tool: toolName(item), shape: shape(item) }) + '\n');
  } catch {
    /* logging only */
  }
}

/** The JSON-RPC message an item may wrap, if it wraps one. */
const rpcOf = (item: any): any => pick(item, 'request', 'message', 'body', 'rpc', 'payload.request', 'call.request');

function toolName(item: any): string | undefined {
  const rpc = rpcOf(item);
  return pick(item, 'tool', 'name', 'tool_name', 'call.tool', 'call.name', 'payload.tool', 'payload.name') ?? pick(rpc, 'params.name');
}

function toolArgs(item: any): unknown {
  const rpc = rpcOf(item);
  return pick(item, 'arguments', 'args', 'input', 'params.arguments', 'call.arguments', 'call.args', 'payload.arguments', 'payload.args') ?? pick(rpc, 'params.arguments') ?? {};
}

/** The answer is the tool's own result object, nothing else: Sim Hours checks it against the tool's output schema. */
function toolOutput(result: Record<string, unknown>, isError: boolean): { output?: Record<string, unknown>; error?: { code: string; message?: string } } {
  if (isError) {
    const message = String((result as any)?.error ?? (result as any)?.message ?? JSON.stringify(result)).slice(0, 500);
    return { error: { code: String((result as any)?.code ?? 'tool_error'), message } };
  }
  const text = JSON.stringify(result);
  if (text.length > MAX_OUTPUT) return { error: { code: 'output_too_large', message: `${text.length} bytes` } };
  return { output: result };
}

async function handle(item: any): Promise<{ output?: Record<string, unknown>; error?: { code: string; message?: string } }> {
  const kind = String(pick(item, 'kind', 'type') ?? 'call');
  const messageId = String(pick(item, 'message_id', 'id'));

  if (kind === 'health' || kind === 'probe') return { output: sys.describe() };

  if (kind === 'webhook') {
    // The operator contract sends events through deliver; a webhook item is recorded as an event too.
    const env = pick(item, 'envelope', 'payload', 'body', 'webhook') ?? item;
    const envelope = typeof env === 'string' ? JSON.parse(env) : env;
    const webhookId = String(pick(item, 'webhook_id', 'headers.webhook-id') ?? pick(envelope, 'webhook_id', 'id') ?? messageId);
    const r = await sys.deliver({ event_id: `wh:${webhookId}`, kind: String(pick(envelope, 'type', 'event') ?? 'webhook'), virtual_now: pick(envelope, 'timestamp'), payload: pick(envelope, 'data') ?? {} });
    return { output: { received: true, status: r.status } };
  }

  // call: a JSON-RPC message, or a tool name with arguments
  const rpc = rpcOf(item);
  const method = pick(rpc, 'method');
  if (method === 'initialize') {
    return { output: { protocolVersion: pick(rpc, 'params.protocolVersion') ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: config.name, version: config.version } } };
  }
  if (method === 'tools/list') return { output: { tools: TOOL_NAMES.map((name) => ({ name, inputSchema: { type: 'object' } })) } };
  if (typeof method === 'string' && method.startsWith('notifications/')) return { output: {} };

  const name = toolName(item);
  if (!name) return { error: { code: 'bad_request', message: 'no tool name in item' } };
  const dedupe = String(pick(item, 'webhook_id', 'headers.webhook-id') ?? messageId);
  const out = await callTool(sys, String(name), toolArgs(item), dedupe);
  return toolOutput(out.result, out.isError);
}

/** One MCP session to the relay. */
class Session {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private label: string;
  constructor(label: string) {
    this.label = label;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const c = new Client({ name: config.name, version: config.version });
        await c.connect(new StreamableHTTPClientTransport(new URL(config.relayUrl), { requestInit: { headers: { authorization: `Bearer ${config.relayKey}` } } }));
        log('relay.connected', { session: this.label });
        this.client = c;
        return c;
      })().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  /** Open the session ahead of time: connecting costs seconds the first reply cannot spare. */
  warm(): void {
    void this.connect().catch((e) => log('relay.connect_failed', { session: this.label, error: (e as Error).message }));
  }

  async call(tool: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
    const c = await this.connect();
    try {
      return parseResult(tool, await c.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs }));
    } catch (e) {
      if (/session|not connected|closed|fetch failed|ECONN|socket|timed out|timeout/i.test((e as Error).message)) {
        const old = this.client;
        this.client = null;
        void old?.close().catch(() => {});
      }
      throw e;
    }
  }
}

class Relay {
  // Replies and acks on separate sessions: the reply is the one on the clock.
  private control = new Session('reply');
  private acks = new Session('ack');
  private stopped = false;

  private async reply(messageId: string, r: { output?: Record<string, unknown>; error?: { code: string; message?: string } }, receivedAt: number): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const t = Date.now();
        const res = await this.control.call('endpoint_reply', { message_id: messageId, ...(r.error ? { error: r.error } : { output: r.output ?? {} }) }, 20_000);
        log('relay.replied', { message_id: messageId, status: res?.status, error: r.error?.code, reply_call_ms: Date.now() - t, total_ms: Date.now() - receivedAt });
        return;
      } catch (e) {
        log('relay.reply_failed', { message_id: messageId, attempt, error: (e as Error).message });
        await new Promise((ok) => setTimeout(ok, 300 * attempt));
      }
    }
  }

  private async process(item: any, receivedAt: number): Promise<void> {
    const messageId = String(pick(item, 'message_id', 'id'));
    // The ack only stops a re-offer after 30 s; don't make the answer wait for it.
    // It runs beside the work and the reply, on its own session, and is never waited for.
    void this.acks.call('endpoint_inbox_ack', { message_id: messageId }, 20_000).catch((e) => log('relay.ack_failed', { message_id: messageId, error: (e as Error).message }));
    let r: Awaited<ReturnType<typeof handle>>;
    const t = Date.now();
    try {
      r = await handle(item);
    } catch (e) {
      log('relay.handle_failed', { message_id: messageId, error: (e as Error).message });
      r = { error: { code: 'internal_error', message: (e as Error).message.slice(0, 300) } };
    }
    const handleMs = Date.now() - t;
    if (handleMs > 1000) log('relay.slow_handle', { message_id: messageId, handle_ms: handleMs });
    await this.reply(messageId, r, receivedAt);
  }

  private async poller(n: number): Promise<void> {
    const session = new Session(`poller-${n}`);
    let backoff = 500;
    while (!this.stopped) {
      try {
        // Short waits: a long-poll the relay never answers is dropped and re-opened within 18 s,
        // so items don't sit queued behind a stuck poll (seen as 9 s queue times in Check contract).
        const res = await session.call('endpoint_inbox_next', { wait_s: 10 }, 18_000);
        backoff = 500;
        const item = res?.item;
        if (!item) continue;
        const receivedAt = Date.now();
        recordShape(item);
        const sentAt = Date.parse(String(pick(item, 'sent_at') ?? ''));
        log('relay.item', {
          poller: n,
          message_id: pick(item, 'message_id', 'id'),
          kind: pick(item, 'kind', 'type'),
          tool: toolName(item),
          delivery: pick(item, 'delivery'),
          budget_ms: Number(pick(item, 'deadline_ms')) - receivedAt || undefined,
          queued_ms: Number.isFinite(sentAt) ? receivedAt - sentAt : undefined,
        });
        void this.process(item, receivedAt); // keep polling while this one is handled
      } catch (e) {
        log('relay.poll_failed', { poller: n, error: (e as Error).message, retry_ms: backoff });
        await new Promise((ok) => setTimeout(ok, backoff));
        // Capped low: a submit_order may give only ~10 s to answer, so a busy spell must not park every poller.
        backoff = Math.min(backoff * 2, 2_000);
      }
    }
  }

  start(): void {
    this.control.warm();
    this.acks.warm();
    for (let i = 0; i < POLLERS; i++) void this.poller(i + 1);
  }

  stop(): void {
    this.stopped = true;
  }
}

let relay: Relay | null = null;

export function startRelay(system: OperatorSystem): void {
  sys = system;
  if (relay) return;
  relay = new Relay();
  relay.start();
  log('relay.started', { url: config.relayUrl, pollers: POLLERS });
}

export function stopRelay(): void {
  relay?.stop();
}
