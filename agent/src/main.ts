// Starts the operator agent: loads the registries, opens the store, resumes unfinished work and
// connects out to Sim Hours over the relay (SIMHOURS_RELAY_KEY).
import { resolve } from 'node:path';
import { OperatorSystem } from './system.ts';
import { MarketWorld } from './world/market.ts';
import { startRelay } from './operator/relay.ts';

const dataDir = resolve(process.env.DATA_DIR ?? './data');
const sys: OperatorSystem = new OperatorSystem({
  dataDir,
  registryDir: resolve(process.env.REGISTRY_DIR ?? './registry'),
  capUsd: Number(process.env.LLM_SPEND_CAP_USD ?? 2.5),
  makeWorld: (w) => new MarketWorld(w.mcp_url, w.operator_token, dataDir, (e, d) => sys.log(e, d)),
  name: 'trp2-operator-agent',
  version: process.env.OPERATOR_VERSION ?? '0.1.0',
  acceptFirst: false,
  deliverBudgetMs: 55_000,
});
sys.log('operator.started', { products: sys.describe().products, agents: Object.keys(sys.reg.agents), spend_usd: sys.llm.spent() });
await sys.recoverOnStart();
if (process.env.SIMHOURS_RELAY_KEY) startRelay(sys);
else sys.log('relay.off', { reason: 'SIMHOURS_RELAY_KEY is empty' });
process.on('SIGINT', () => { sys.log('operator.stopping'); process.exit(0); });
