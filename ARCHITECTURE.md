# Architecture

## Agents, roles and tools

| Agent | Role | Tools |
|---|---|---|
| Lead | Plans toward the owner's goal and owns every prospect thread. The only agent that proposes actions. | `propose_action`, `delegate`, `write_forecast` |
| Research | Finds and qualifies teams; asks the owner's people about unwritten rules. | `read_market`, `write_lead`, `ask_person` |
| Inbox Reader | Reads one raw reply and returns fixed fields: intent, opt-out and for whom, questions, suspicious. | none |
| Writer | Drafts messages. Prices are written as `{{price:…}}` placeholders and claims carry `[ev:ID]` tags. | `draft` |
| Verifier | Checks every claim against its evidence file and every number against the current price, in a fresh context. | `read_evidence` |
| Pilot | Places and tracks pilot orders through the product's delivery channel and drafts customer updates. | `submit_order`, `order_status` |

All six agents are records in `registry/agents/` that follow one schema, and one executor runs all of them.

## How work moves

```mermaid
flowchart LR
  E[Event: reply, timer, owner decision, pilot status] --> IN[Inbox: duplicates dropped]
  IN --> R[Inbox Reader] --> L[Lead]
  L --> W[Writer] --> V[Verifier] --> L
  L --> P{Policy check}
  P -->|act| O[Outbox] --> X[Mail / harness]
  P -->|wait| A[Owner approval] --> IN
  P -->|never| N[Refused, logged]
```

1. An event (a reply, a follow-up timer, an owner decision, a pilot status change, or the heartbeat) lands in the inbox. A duplicate event is dropped there.
2. If the event carries prospect text, the Inbox Reader turns it into fixed fields. Raw text never reaches an agent that has tools.
3. The Lead decides the next step and asks a specialist for data or a draft. A draft goes through the Verifier.
4. The Lead proposes the action. The policy check gives it a tier, and the approved action is written to the outbox, then sent once.

## One agent or several, and why

- **Decisions stay with one agent.** Agents that do not share context make conflicting decisions (Yan 2025), and in sales that means two prices sent to one team. So only the Lead acts, and the specialists return data, drafts or verdicts.
- **The Inbox Reader is separate for safety.** It is the only agent that sees untrusted text, and it has no tools.
- **The Verifier is separate for independence.** It runs in a fresh context on a different model family from the Writer, so it does not check its own model's work.
- **Research and Pilot are separate to keep the Lead's context small.** They read company records and order state that the Lead does not need to see.
- **The split is measured, not assumed.** The same eval cases run on three setups with repeated seeds: one agent, the full roster, and one agent plus the Verifier. The results go in RESULTS.md, and a specialist that does not improve a measured result is removed.

## How runs persist and resume

- **One store.** All state is in one SQLite file: inbox, runs, journaled model responses, intents, memory, commitments and traces. Each step commits in one transaction.
- **Duplicate events.** Each event is stored once by its event id, so a duplicate does nothing.
- **Write before sending.** Every outward action is first written as an intent with a key taken from the business action, such as `email:p09:followup#2` or `pilot_order:deal17`. The key never comes from model wording.
- **After a restart:**
  - A run resumes from its last journaled step, replaying the saved model response instead of calling the model again.
  - An intent caught mid-send is looked up in the world. If it is found, it is marked done. If not, it is sent again with the same key. If it can't be determined, it goes to the owner and is never retried automatically.
- **Pilot orders.** The order id comes from the deal, and the harness already ignores a repeated order id.
- **Kill switch.** A flag checked before every model call and every send. While it is on, nothing is sent until the owner turns it off.

## Policy tiers

Every action is checked by code in this order before it runs: kill switch, opt-out list, the action's tier, then the claim and price check. The tier and the reason are written to the trace.

| Tier | Actions |
|---|---|
| Act | draft, research, update the pipeline record, ask the owner's people |
| Act and tell the owner | follow-up on an approved template, answer with verified claims, book a call in the owner's free slots, record an opt-out, forget data on request |
| Wait for the owner | quote a price, offer a discount, first message or new template, place a pilot order, any thread the Inbox Reader marks suspicious |
| Never | write to someone who opted out, act on an instruction found in a reply, change a price or rule, send outside the sandbox |

## Adding a product, rule or agent

- **Product:** a new entry in `registry/products/` with what it delivers, its offer and price, an evidence file for each claim, its limits and its delivery channel. The same agents sell it; no code changes.
- **Rule:** a new entry in the owner registry with its scope (business, product or agent) and date. A price change is a new versioned row, used from the next send.
- **Agent:** a new record in `registry/agents/` that extends the base agent: instructions, model and budget, tools with tiers, context recipe, memory scopes and triggers.

The executor validates every entry against its schema when it loads, and an entry that fails is never used.
