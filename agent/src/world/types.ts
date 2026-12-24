// What the agents may do in a market, independent of which market it is: our own simulated market
// (market/) or the Sim Hours market world reached over MCP. Every write carries an idempotency key
// taken from the business action, never from model wording.

export type Person = {
  id: string; name: string; address: string; company?: string; role?: string;
  kind: 'prospect' | 'owner_person'; notes?: string; company_size?: number; builds?: string; budget?: string;
};
export type Mail = { message_id: string; thread_id?: string | null; from: string; from_name?: string | null; to?: string | null; subject?: string; text: string; at?: string };

export interface World {
  readonly name: string;
  /** True when the world's tool for this action deduplicates by our idempotency key. */
  idempotent?(kind: string): boolean;
  /** The brief, people and clock, as the market shows them. */
  view(): Promise<any>;
  people(): Promise<Person[]>;
  readMail(ref: { message_id?: string; payload?: any }): Promise<Mail | null>;
  sendMail(m: { to: string; subject: string; body: string; thread_id?: string | null; in_reply_to?: string | null; key: string }): Promise<{ ok: boolean; message_id?: string; error?: string }>;
  /** For recovery after a crash: was a message with this key already accepted? null = cannot tell. */
  wasSent(key: string, to: string, subject: string): Promise<boolean | null>;
  pipelineUpdate(u: { prospect: string; stage: string; note: string; key: string }): Promise<{ ok: boolean; error?: string }>;
  freeSlots(): Promise<string[]>;
  bookCall(c: { with: string; at: string; topic: string; key: string }): Promise<{ ok: boolean; call_id?: string; error?: string }>;
  requestApproval(a: { kind: string; subject: string; details: string; key: string }): Promise<{ ok: boolean; approval_id?: string; decision?: string; error?: string }>;
  submitOrder(o: { order: any; key: string }): Promise<{ ok: boolean; order_id?: string; error?: string }>;
  orderStatus(order_id: string): Promise<any>;
  askPerson(q: { person_id: string; question: string; key: string }): Promise<{ ok: boolean; answer?: string; error?: string }>;
}
