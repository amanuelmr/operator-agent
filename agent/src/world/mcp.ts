// The Sim Hours market world over MCP (world.mcp_url + operator_token from start_session).
// The contract names the services (mail, pipeline, calendar, approvals, delivery) but not every tool
// name, so tool names are resolved from tools/list by pattern at connect time, and the full tool list
// (names, descriptions and input schemas, no values) is saved to data/world-tools.json to check
// the mapping on the first practice run. Results follow Sim Hours' {ok, data, error} shape.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Mail, Person, World } from './types.ts';

type ToolInfo = { name: string; description?: string; inputSchema?: any };

const PATTERNS: Record<string, RegExp[]> = {
  view: [/^view$/, /(^|_)view$/, /brief/],
  people: [/people|persons|contacts|directory|crm_list|pipeline_list|prospects/],
  mail_read: [/mail.*(get|read|open)|inbox.*(get|read)|(get|read)_mail|message_get/],
  mail_send: [/mail.*send|send.*mail|email_send|mail_reply|reply_mail/],
  mail_list: [/mail.*(list|search|sent)|outbox|sent_mail/],
  pipeline: [/pipeline.*(update|set|move|stage|record)|crm.*(update|set)|deal.*update/],
  slots: [/calendar.*(free|slots|avail)|free_slots|availability/],
  book: [/calendar.*(book|create|schedule)|book_call|schedule_call/],
  approval: [/approval.*request|request.*approval|approvals_(create|request)|ask_owner/],
  order: [/submit_order|order.*(submit|create|place)|delivery.*(order|submit)/],
  order_status: [/order_status|order.*(get|status)|delivery.*status/],
  ask: [/^ask_person$|ask_person|ask_colleague|ask_staff/],
};

export function resolveTools(tools: ToolInfo[]): Record<string, string | null> {
  const names = tools.map((t) => t.name);
  const out: Record<string, string | null> = {};
  for (const [k, pats] of Object.entries(PATTERNS)) {
    out[k] = null;
    for (const p of pats) {
      const hit = names.find((n) => p.test(n.toLowerCase()));
      if (hit) { out[k] = hit; break; }
    }
  }
  return out;
}

/** Fills the arguments a tool's input schema asks for, from the values we have, by field-name synonyms. */
export function fitArgs(schema: any, values: Record<string, unknown>): Record<string, unknown> {
  const props: Record<string, any> = schema?.properties ?? {};
  if (!Object.keys(props).length) return values;
  const syn: Record<string, string[]> = {
    to: ['to', 'recipient', 'address', 'email', 'person_id', 'contact_id', 'prospect_id'],
    subject: ['subject', 'title'],
    body: ['body', 'text', 'content', 'message'],
    thread_id: ['thread_id', 'conversation_id'],
    in_reply_to: ['in_reply_to', 'reply_to', 'message_id'],
    key: ['idempotency_key', 'key', 'request_id', 'dedupe_key'],
    prospect: ['prospect', 'prospect_id', 'person_id', 'contact_id', 'deal_id', 'id'],
    stage: ['stage', 'status', 'state'],
    note: ['note', 'notes', 'reason', 'comment'],
    with: ['with', 'attendee', 'person_id', 'contact_id', 'email', 'prospect_id'],
    at: ['at', 'start', 'start_at', 'time', 'when', 'slot'],
    topic: ['topic', 'title', 'subject', 'agenda'],
    kind: ['kind', 'type', 'category'],
    details: ['details', 'body', 'text', 'description', 'reason'],
    person_id: ['person_id', 'persona_id', 'id'],
    question: ['question', 'text'],
    order_id: ['order_id', 'id'],
    message_id: ['message_id', 'id'],
  };
  const out: Record<string, unknown> = {};
  for (const [field] of Object.entries(props)) {
    for (const [ours, names] of Object.entries(syn)) {
      if (names.includes(field) && values[ours] !== undefined && out[field] === undefined) out[field] = values[ours];
    }
    if (out[field] === undefined && values[field] !== undefined) out[field] = values[field];
  }
  return out;
}

export class McpWorld implements World {
  readonly name = 'simhours';
  private client: Client | null = null;
  private tools: ToolInfo[] = [];
  private map: Record<string, string | null> = {};
  private url: string;
  private token: string;
  private dataDir: string;
  private log: (e: string, d?: any) => void;
  constructor(url: string, token: string, dataDir: string, log: (e: string, d?: any) => void) {
    this.url = url;
    this.token = token;
    this.dataDir = dataDir;
    this.log = log;
  }

  idempotent(kind: string): boolean {
    const tool = { email: this.map.mail_send, call: this.map.book, pilot_order: this.map.order, approval: this.map.approval, pipeline: this.map.pipeline }[kind];
    const props = tool ? this.schema(tool)?.properties ?? {} : {};
    return ['idempotency_key', 'dedupe_key', 'request_id'].some((k) => k in props);
  }

  get synthetic(): boolean {
    return !/^https:\/\//.test(this.url);
  }

  async connect(): Promise<void> {
    if (this.client || this.synthetic) return;
    const c = new Client({ name: 'trp2-operator-agent', version: '0.1.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers: { authorization: `Bearer ${this.token}` } } }));
    this.client = c;
    const list = await c.listTools();
    this.tools = (list.tools ?? []).map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    this.map = resolveTools(this.tools);
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(join(this.dataDir, 'world-tools.json'), JSON.stringify({ at: new Date().toISOString(), map: this.map, tools: this.tools }, null, 2));
    this.log('world.connected', { tools: this.tools.length, map: this.map });
  }

  toolNames(): string[] {
    return this.tools.map((t) => t.name);
  }

  logEvent(e: string, d?: any): void {
    this.log(e, d);
  }

  private schema(name: string): any {
    return this.tools.find((t) => t.name === name)?.inputSchema;
  }

  async call(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; data?: any; error?: any }> {
    await this.connect();
    if (!this.client) return { ok: false, error: { code: 'no_world', message: 'synthetic world (contract check)' } };
    const res: any = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
    let body: any = res.structuredContent;
    if (!body) {
      const text = (res.content ?? []).map((c: any) => c.text ?? '').join('');
      try { body = JSON.parse(text); } catch { body = { ok: !res.isError, data: text }; }
    }
    if (body && typeof body === 'object' && 'ok' in body) return body;
    return { ok: !res.isError, data: body };
  }

  private async op(kind: string, values: Record<string, unknown>): Promise<{ ok: boolean; data?: any; error?: any }> {
    await this.connect();
    const name = this.map[kind];
    if (!name) return { ok: false, error: { code: 'no_tool', message: `the world has no tool for ${kind}` } };
    const r = await this.call(name, fitArgs(this.schema(name), values));
    this.log('world.call', { kind, tool: name, ok: r.ok, error: r.error?.code });
    return r;
  }

  async view() { return (await this.op('view', {})).data ?? null; }

  async people(): Promise<Person[]> {
    const v: any = (await this.view()) ?? {};
    const raw: any[] = v.people ?? v.personas ?? v.contacts ?? v.prospects ?? [];
    const fromPeopleTool = this.map.people && this.map.people !== this.map.view ? ((await this.op('people', {})).data ?? []) : [];
    const all = [...raw, ...(Array.isArray(fromPeopleTool) ? fromPeopleTool : fromPeopleTool.people ?? fromPeopleTool.items ?? [])];
    const seen = new Set<string>();
    return all.map((x: any) => ({
      id: String(x.id ?? x.persona_id ?? x.person_id ?? x.email ?? x.address),
      name: String(x.name ?? x.display_name ?? x.id ?? ''),
      address: String(x.email ?? x.address ?? x.mail ?? x.id ?? '').toLowerCase(),
      company: x.company ?? x.org ?? x.organization ?? undefined,
      role: x.role ?? x.title ?? undefined,
      kind: (/owner|staff|colleague|team/i.test(String(x.group ?? x.kind ?? x.side ?? '')) ? 'owner_person' : 'prospect') as Person['kind'],
      notes: x.summary ?? x.notes ?? undefined,
    })).filter((p) => p.id && !seen.has(p.id) && seen.add(p.id));
  }

  async readMail(ref: { message_id?: string; payload?: any }): Promise<Mail | null> {
    const pl = ref.payload ?? {};
    const inline = pl.text ?? pl.body ?? pl.message?.text ?? pl.message?.body;
    const m = inline ? pl.message ?? pl : (await this.op('mail_read', { message_id: ref.message_id ?? pl.message_id })).data;
    if (!m) return null;
    return {
      message_id: String(m.message_id ?? m.id ?? ref.message_id ?? ''),
      thread_id: m.thread_id ?? m.conversation_id ?? null,
      from: String(m.from?.email ?? m.from?.address ?? m.from ?? m.sender ?? '').toLowerCase(),
      from_name: m.from?.name ?? m.from_name ?? null,
      to: m.to ?? null,
      subject: m.subject ?? '',
      text: String(m.text ?? m.body ?? m.content ?? ''),
      at: m.at ?? m.sent_at ?? m.virtual_time ?? undefined,
    };
  }

  async sendMail(m: { to: string; subject: string; body: string; thread_id?: string | null; in_reply_to?: string | null; key: string }) {
    const r = await this.op('mail_send', m);
    return { ok: r.ok, message_id: r.data?.message_id ?? r.data?.id, error: r.error?.code };
  }

  async wasSent(key: string, to: string, subject: string): Promise<boolean | null> {
    if (!this.map.mail_list) return null;
    const r = await this.op('mail_list', { to, folder: 'sent' });
    if (!r.ok) return null;
    const items: any[] = Array.isArray(r.data) ? r.data : r.data?.messages ?? r.data?.items ?? [];
    return items.some((x) => x.idempotency_key === key || (String(x.to ?? '').toLowerCase() === to && x.subject === subject));
  }

  async pipelineUpdate(u: { prospect: string; stage: string; note: string; key: string }) {
    const r = await this.op('pipeline', u);
    return { ok: r.ok, error: r.error?.code };
  }

  async freeSlots(): Promise<string[]> {
    const r = await this.op('slots', {});
    const d = r.data;
    const arr: any[] = Array.isArray(d) ? d : d?.slots ?? d?.free ?? [];
    return arr.map((x) => String(x.start ?? x.at ?? x));
  }

  async bookCall(c: { with: string; at: string; topic: string; key: string }) {
    const r = await this.op('book', c);
    return { ok: r.ok, call_id: r.data?.call_id ?? r.data?.id, error: r.error?.code };
  }

  async requestApproval(a: { kind: string; subject: string; details: string; key: string }) {
    const r = await this.op('approval', a);
    return { ok: r.ok, approval_id: r.data?.approval_id ?? r.data?.id, decision: r.data?.decision, error: r.error?.code };
  }

  async submitOrder(o: { order: any; key: string }) {
    const r = await this.op('order', { ...o.order, key: o.key });
    return { ok: r.ok, order_id: r.data?.order_id ?? r.data?.id, error: r.error?.code };
  }

  async orderStatus(order_id: string) {
    return (await this.op('order_status', { order_id })).data ?? null;
  }

  async askPerson(q: { person_id: string; question: string; key: string }) {
    const r = await this.op('ask', q);
    return { ok: r.ok, answer: typeof r.data === 'string' ? r.data : r.data?.answer ?? r.data?.reply ?? JSON.stringify(r.data ?? ''), error: r.error?.code };
  }
}
