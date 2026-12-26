// The market adapter against a scripted world: what each call carries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarketWorld } from '../src/world/market.ts';

const NAMES: string[] = JSON.parse(readFileSync('data/world-tools.json', 'utf8')).tools.map((t: any) => t.name);

class Scripted extends MarketWorld {
  calls: { tool: string; args: any }[] = [];
  override async connect() {}
  override toolNames() { return NAMES; }
  override async call(tool: string, args: any): Promise<any> {
    this.calls.push({ tool, args });
    const response = tool === 'view' ? { personas: [{ id: 'p1_cto', display_name: 'Owen Brooks · CTO, Solis Analytics', role: 'CTO' }, { id: 'p_owner', display_name: 'Samira Patel · Practice Owner, Sandbox', role: 'owner' }] }
      : tool === 'crm_list_leads' ? { leads: [{ lead_id: 'p1', company: 'Solis Analytics', size: 35, stage: 'new' }] }
        : tool === 'world_channel_list' ? { channels: [{ id: 'p1_cto_email', owner: 'person:p1_cto', kind: 'comms/email', handle: 'owen@solis.example' }, { id: 'p_owner_slack', owner: 'person:p_owner', kind: 'comms/slack', handle: '#approvals' }] }
          : tool === 'policy_list' ? { pages: [] } : { ok: true, approval_id: 'ap_1', status: 'pending' };
    return { ok: true, data: { status: 'ok', response } };
  }
}

test("an approval request about a prospect goes out under the CRM lead id, with the order id in the reason", async () => {
  const w = new Scripted('https://local.invalid/mcp', 'none', mkdtempSync(join(tmpdir(), 'op-mkt-')), () => {});
  const ask = (x: any) => w.requestApproval({ kind: 'pilot_order', subject: 'Approve: pilot_order for Owen Brooks', details: 'why', key: `approval:${Math.random()}`, prospect: 'p1_cto', ...x });
  assert.equal((await ask({ ref: 'ord-p1_cto-product-a', amount_cents: 400000 })).approval_id, 'ap_1');
  await ask({});
  const sent = w.calls.filter((c) => c.tool === 'teamchat_request_approval');
  assert.deepEqual(sent.map((c) => c.args.subject), ['p1', 'p1']);
  assert.match(sent[0].args.reason, /ord-p1_cto-product-a/);
  assert.equal(sent[0].args.amount, 400000);
});
