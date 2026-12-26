# Operator agent

A persistent multi-agent sales system for one owner. It sells the owner's products to simulated prospects, follows the owner's rules, asks the owner before anything that needs a yes, and never sends a message outside the sandbox. It runs from registries: the owner, the products and the agents are entries checked against schemas, so a new product, rule or agent is an entry, not new code.

## What is where

| Path | What it holds |
|---|---|
| `agent/src/` | The system: graph, agents' executor, policy, outbox, store, context assembly, market connections |
| `agent/registry/` | Registry entries: `owner/owner.json` (goal, rules), `products/` (two products), `agents/` (seven agent records) |
| `agent/market/` | The simulated market: `prospects.json` (31 invented teams, 37 people) and `owner-script.json` (the owner's decisions and the week's events) |
| `agent/memory/` | Memory at the end of each simulated week of the submitted sales week (`week-1.json` … `week-4.json`) |
| `agent/traces/` | Every step of the submitted sales week (`sales-week.jsonl`) |
| `agent/evals/` | Eval cases and results: `results/` (pass^k, before and after), `versions.json` (each version on the real-model rehearsals), `sales-week/` (the week's raw results and figures), `rehearsal/`, `ablation/`, `model-probe/`, `live-smoke/` |
| `agent/test/` | End-to-end tests on a fake market and a fake model |
| `interim/` | The interim market world and its five failure scenarios |
| `OFFER.md`, `RULES.md`, `ARCHITECTURE.md`, `CONTEXT.md`, `FAILURES.md`, `RESULTS.md`, `AUTONOMY.md`, `CLAIMS.md` | The documents the brief asks for |

## How to start it

Needs Node 24 or newer and pnpm.

```sh
cd agent
pnpm install
cp .env.example .env    # fill in the two model routes, the spend cap and, for Sim Hours, the relay key
pnpm test               # end-to-end tests on the fake market and fake model (no network, no spend)
pnpm start              # the operator agent; with SIMHOURS_RELAY_KEY set it connects out to Sim Hours over the relay
```

## How to run the sales week

The sales week is four simulated weeks on our own market, with the owner's decisions taken from `market/owner-script.json`. It runs the real agents and models on a temporary data directory and writes `memory/`, `traces/` and `evals/sales-week/results.json`.

```sh
cd agent
node --env-file=.env scripts/sales-week.ts   # about 18 minutes; model spend was $0.10
node scripts/sales-figures.ts                # the figures in RESULTS.md -> evals/sales-week/figures.json
node --env-file=.env scripts/evals.ts 5      # eval cases, 5 trials each -> evals/results/
node scripts/eval-versions.ts                # each version on the real-model rehearsals -> evals/versions.json
node --env-file=.env scripts/rehearse.ts 2   # practice-market rehearsal (invented companies), 2 trials
node --env-file=.env scripts/rehearse-month.ts 2  # four-week rehearsal with slow and failing services, 2 trials
```

## Framework and models

- **Framework:** LangGraph.js (`@langchain/langgraph` 1.8) in TypeScript on Node 24. State lives in one SQLite file (`node:sqlite`); the Sim Hours market is reached over MCP (`@modelcontextprotocol/sdk`).
- **Main model:** DeepSeek V4.1 Flash (`deepseek/deepseek-v4.1-flash-1214`) through OpenRouter, for the Lead, Inbox Reader, Writer, Pilot, Research and Onboarding agents. Chosen from a probe of five judgment cases, three trials each (`agent/evals/model-probe/`).
- **Verifier model:** NVIDIA Nemotron 3.5 Lightning (`nvidia/nemotron-3.5-lightning-30b-a3b`), a different model family from the Writer's. When NVIDIA's free service refuses calls (HTTP 429), the check runs on the main model for two minutes and the trace names the model used.
- **Spend cap:** a hard cap in `.env` (`LLM_SPEND_CAP_USD`); at the cap no model is called.

## Credit for reused code

| Part | Source | Own work |
|---|---|---|
| `agent/src/operator/relay.ts` | Reused from my Week 2 delivery harness (`src/relay.ts`), adapted to the operator contract | The adaptation to the five operator tools |
| Libraries | LangGraph.js, LangChain core, the MCP SDK, zod | none |
| Everything else in `agent/src`, `agent/scripts`, `agent/test`, `agent/registry`, `agent/market` and `interim/` | Written for this week | all |

## Results in one line

Graded Sim Hours runs on the final market scored 43, 94, 100 and 100. The submitted sales week booked 4 calls against a target of 6 and ordered 3 pilots, with no message to anyone who opted out and nothing repeated after a restart. Figures and the files behind them are in `RESULTS.md`; gaps are in `CLAIMS.md`.
