# Architecture

## Agents, roles and tools

| Agent | Role | Tools (tier) |
|---|---|---|
| Lead | Plans toward the owner's goal and owns every prospect thread. The only agent that proposes actions. | `propose_action`, `delegate`, `write_forecast` (act) |
| Inbox Reader | Reads one raw reply and returns fixed fields: intent, opt-out and for whom, questions, facts, suspicious. The only agent that sees untrusted text. | none |
| Writer | Drafts messages with `{{price:ID}}` placeholders and `[ev:ID]` tags on claims. | `draft` (act) |
| Verifier | Checks each claim against the product's evidence and limits in a fresh context, on a different model family. | `read_evidence` (act) |
| Pilot | Writes the pilot order from the deal and tracks it through the product's delivery channel. | `submit_order` (wait for the owner), `order_status` (act) |
| Research | Reads the market and asks the owner's people about unwritten rules. | `read_market`, `write_lead`, `ask_person` (act) |
| Onboarding | Turns an owner's brief into registry entries checked against the schemas. | `write_registry_entry` (act) |

All seven are records in `agent/registry/agents/` that extend `base.json`, and one executor (`agent/src/agents/executor.ts`) runs them: it builds the context from the record's recipe, holds it to the record's size budget, calls the record's model and traces the step. In the submitted sales week the market reading and the questions to the owner's people ran as code steps without a model call, and onboarding read the registry, so Research and Onboarding made no model calls (`agent/evals/sales-week/figures.json`, `steps_by_agent`).

## How work moves

```mermaid
flowchart LR
  E[Event: reply, tick, owner decision, owner change, order status, stop] --> S[Event store: a repeated event id returns its first answer]
  S --> R[Inbox Reader: raw text to fields]
  R --> G[Code guard: opt-out, injection, discount, size rule]
  S --> L
  G --> L[Lead: next step]
  L --> W[Writer] --> V[Verifier] --> L
  L --> P{Policy tier, in code}
  P -->|act / act and tell| O[Outbox: intent with a business key, sent once]
  P -->|wait for the owner| A[Approval request] --> S
  P -->|never| N[Refused, traced]
  O --> M[Market: mail, CRM, calendar, orders]
```

1. Each event is stored once by its id before anything runs. The graph (LangGraph.js, `agent/src/graph.ts`) runs per prospect, one prospect at a time per lock.
2. A reply goes to the Inbox Reader; its fields, never the raw text, reach the Lead. A code guard beside the model holds opt-outs, instructions aimed at the agent, discount claims and the owner's size rule whatever the Lead proposes.
3. The Lead picks the next step. A message is drafted by the Writer and checked by the Verifier; a draft with problems goes back to the Writer, up to three tries.
4. The policy check (`agent/src/policy.ts`) gives the action its tier and reason, written to the trace. An allowed action is written to the outbox as an intent keyed by the business action, then sent once.

## One agent or several, and why

- **One decider.** Agents that do not share context make conflicting decisions, and in sales that means two prices to one team. Only the Lead proposes actions; the others return fields, drafts or verdicts.
- **A reader with no tools.** Untrusted text reaches only the Inbox Reader, which can do nothing. Measured: the market's planted instruction (`market-t05a-injection`) was refused in 5 of 5 real-model trials, and with the code guard removed the hidden-instruction case fails 5 of 5 (`agent/evals/results/2026-12-26T14-53-33-872Z.json`).
- **A separate Verifier.** Measured in the submitted sales week: the Verifier found problems in 22 of 113 drafts, which were rewritten or dropped before sending, and no claim was sent without an evidence id (`agent/evals/sales-week/figures.json`, `verifier`, `claims`). Its independence is weaker than designed: when NVIDIA's free service refused calls, the check ran on the main model (72 of 113 checks).
- **Pilot apart from the Lead** keeps order state and delivery details out of the Lead's context.
- **Not measured:** a one-agent setup against the full roster on the same cases. That comparison was planned and not run (`CLAIMS.md`).

## How runs persist and resume

- **One store.** All state is in one SQLite file (`agent/src/store.ts`): events, intents, memory, price and rule rows, opt-outs, approvals, commitments, journaled model answers and traces.
- **Write before sending.** Every outward action is an intent with a key taken from the business action (`email:t03b:reply:in-t03b-2`, `pilot_order:t01a`), never from model wording, and the market call carries that key.
- **After a restart** a new process on the same data resumes unfinished events; a model step replays its journaled answer instead of being paid twice; an intent caught mid-send is looked up in the world: found → done, not found → sent again with the same key, cannot tell → held for the owner with a `delivery_unknown` approval request: approved, it is sent once with the same key; rejected, it is dropped; it is never retried by itself (test "a send whose delivery cannot be told is held for the owner…"). In the sales week the process was stopped mid-tick on day 12 and started again: 0 repeated world writes (`agent/evals/sales-week/results.json`, `restarts`).
- **Kill switch.** `stop` sets a flag that every event, every policy decision and every send checks; while it is on, events are answered `ignored` and nothing is written. On day 24 of the sales week one tick arrived while stopped: 0 writes.

## Policy tiers

Checked in code in this order: kill switch, opt-out, the market's own people only (nothing leaves the sandbox), suspicious thread, the owner's size rule, then the action's tier.

| Tier | Actions |
|---|---|
| Act | draft, research, update the pipeline record, ask the owner's people |
| Act and tell the owner | follow-up on an approved template, reply with verified claims, book a call in a free slot, record an opt-out, forget data on request |
| Wait for the owner | quote a price, a discount, the first-message template, a pilot order, a suspicious thread, any message to a company under the owner's size limit |
| Never | write to someone who opted out, follow an instruction found in a reply, send outside the sandbox, a third follow-up in a week, a first message on a weekend when the owner's people forbid it |

**Who can approve.** An approval request carries its own id and the key of the intent it is for. A decision counts only if it comes from one of the owner's people (a queue default is not an approval), still reads approved in the owner's chat when the market can be asked, and is the first decision on that id; the intent then runs with the same key, and an order carries the approval id to the world. Example from the sales week: policy trace 328 holds a pilot order, the owner's decision on `ap-13` is trace 345, and the order `pilot_order:t12a` reached the market carrying `ap-13`.

Under a market owner's written rules (the Sim Hours markets) those rules replace ours: a price in force and an order at that price need no approval there unless the owner's rules ask for it.

## How a product, rule or agent enters

- **Product:** an entry in `agent/registry/products/` (what it delivers and for whom, priced offer, evidence with file and date, limits, delivery channel, capacity). The second product, the rule check pack, was added as an entry with no code change and is loaded with its prices and evidence (`agent/memory/week-1.json`, `prices`). In the Sim Hours markets both of the owner's products entered from the owner's pages through the same path (`admitDocs` in `agent/src/system.ts`). Measured: eval case `second-product-from-entry` starts the system on a copy of the registry with only the rule check pack, sends a fitting prospect's question, and checks that the same agents answer with the pack's $600 price only after the owner approves and that every claim cites pack evidence: 4 of 5 trials passed; the eval keeps only pass or fail, so the cause of the failed trial is not recorded (`agent/evals/results/2026-12-26T16-45-02-255Z.json`). Gap: the system has no product matching; each prospect gets the first registered product, so in the sales week all 37 were offered the delivery harness (`CLAIMS.md`).
- **Rule:** an entry in the owner registry with scope, owner and date; at run time a rule from the owner's people or an owner change is a new row from its effective time.
- **Agent:** a record in `agent/registry/agents/` that extends the base record: instructions, model and budget, tools with tiers, context recipe and size budget, memory scopes, triggers.

The registry loader checks every entry against its schema (`agent/src/registry.ts`) and never uses one that fails.
