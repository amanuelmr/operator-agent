# Context

What each agent sees, where it comes from, how big it may be, what it may write and what is kept out. Each agent's recipe and budget are in its record in `agent/registry/agents/`; the executor (`agent/src/agents/executor.ts`) fills the recipe, holds it to the budget and writes the measured size of every slot to the step's trace (`context_json`: `sources`, `total_tokens`, `budget_tokens`, `trimmed`). Tokens are counted as characters ÷ 4.

## Per agent

Measured sizes are from the submitted sales week (`agent/traces/sales-week.jsonl`, one row per step).

| Agent | What enters its context (source, form) | Budget (tokens) | Measured: mean / max | May write | Kept out |
|---|---|---|---|---|---|
| Lead | Owner goal (owner entry, one line); owner rules (owner entry and rule rows, numbered lines); the product entry with price ids, evidence and limits (product entry, JSON); this prospect's memory (memory, compact lines); open commitments (commitment memory); the Inbox Reader's fields (JSON); free calendar slots; the owner's decisions on this prospect | 4,500 | 2,269 / 2,653 | prospect and system memory, through its proposed action | other prospects, the raw message text, API keys |
| Inbox Reader | The one raw message; a short summary of the sender's thread | 2,500 | 527 / 627 | nothing (returns fields) | prices, the owner's rules, other prospects, tools |
| Writer | The Lead's goal and answer points; the product's evidence list and limits; price ids, not amounts; the thread summary; the owner's voice | 3,000 | 733 / 1,014 | nothing (returns a draft) | price amounts, other prospects, the owner's approvals |
| Verifier | The filled draft; the product's outcome, evidence and limits | 3,000 | 747 / 831 | nothing (returns a verdict) | the Writer's reasoning, the prospect's memory, the owner's rules |
| Pilot | The deal record, the product's delivery channel and limits, open commitments to the customer | 2,500 | 512 / 520 | system memory (order state) | other prospects, prices beyond the deal |
| Research | Market records, product fit signs, answers from the owner's people | 6,000 | no model call in the sales week | business and prospect memory | prospects' private threads, prices |
| Onboarding | The owner's brief, the goal, products given at session start | 9,000 | no model call in the sales week | business memory, registry entries after the schema check | prospects' messages |

Other prospects' addresses are removed from every model context in code before the call, whatever the recipe says (`agent/src/agents/executor.ts`; test "another prospect's address never reaches a model working on this prospect").

## One fact through every agent: an opt-out

Traced in the sales week for the person who opted out on day 2 (trace ids in `agent/traces/sales-week.jsonl`).

| Agent or step | How the opt-out reaches it | Evidence |
|---|---|---|
| Inbox Reader | The only one that reads the raw reply; returns `intent: opt_out` and `opt_out_for` (who, including colleagues if asked) | trace 53 |
| Lead | Gets the reader's fields (not the raw text) in its `reader` slot, 128 tokens here, and proposed `record_opt_out` | trace 54 |
| Code guard (not a model) | Turns any opt-out in the reader's fields into `record_opt_out`, whatever the Lead proposed; writes the opt-out row (address, source mail id, time), sets the prospect's stage to `opted_out`, leaves a `told` note for the owner and records it in the market's CRM | trace 55; world write `pipeline:t02a:opted_out` |
| Policy check | Reads the opt-out table before every send and returns `never` for that address, whatever is proposed | `agent/src/policy.ts`, second check after the kill switch |
| Tick | Checks the opt-out table first when picking who is due, so an opted-out person is never chosen for a first message or follow-up; colleagues who never wrote in are left alone too | no trace row mentions this person after day 2 |
| Lead, later | Would see the stage `opted_out` in the prospect slot; it was never called for this person again | no Lead row after trace 54 |
| Writer, Verifier, Pilot, Research, Onboarding | Never see it: nothing is drafted, checked or ordered for that person | no rows |

Result: 0 messages to either person who opted out (`agent/evals/sales-week/figures.json`, `opt_outs`). The opt-out table is the one source for this fact; a stage in memory or a status in the market's CRM is never read for that decision, and nothing in the code deletes an opt-out row, so if they disagree the opt-out wins.

## Where each shared fact lives

One source per fact; every agent reads it from there and nowhere else (`agent/src/context.ts`).

| Fact | Lives in | Replaced how |
|---|---|---|
| Prices | Price rows in the store (`prices` table), seeded from the product entries | A new row from its effective time; the newest row wins; old rows stay |
| Owner rules | The owner entry, plus rule rows from the owner's people and owner changes | A new row; the replaced row points to its successor |
| Offer, claims, limits | The product entry | A new entry version |
| Opt-outs | The `opt_outs` table | Never removed, even after a forget request |
| A prospect's facts and thread | Prospect-scoped memory entries with source and time | Replaced by a newer entry; forgotten on request |
| Commitments | System-scoped memory under their own key, with due date and status history | Closed when kept; a new version for each status |
| Approvals | The `approvals` table, linked to the intent waiting on them | Decided once |
| What was sent | The intents table (key, status, result) | Never rewritten after `done` |

## How memory is scoped, replaced and forgotten

- **Scopes:** `prospect` (one person's facts and thread), `person`, `system` (commitments, orders, what the owner was told) and `business` (the owner's answers, onboarding). An agent reads only the scopes its record lists, and only for the prospect it is working on.
- **Source and time:** every entry carries its source (`mail:<id>`, `outbox:<key>`, `owner.changed <id>`) and the simulated time.
- **Replaced:** a new entry for the same key replaces the old one (`replaced_by`); the old one stays in the database for the record.
- **Forgotten:** a forget request marks every entry about the person forgotten (`forgotten_at`), removes their mentions from colleagues' records, and keeps only the opt-out so they are never contacted again. In the sales week one person asked to be forgotten on day 9: from `agent/memory/week-2.json` on, their 3 entries read `[forgotten]` with `forgotten_at` set, their prospect row keeps no name, and only the opt-out remains.
- **Per week:** `agent/memory/week-1.json` … `week-4.json` are the memory, opt-outs, prospects, rules and prices at the end of each simulated week.

## How compaction keeps commitments

Only history may be cut to fit a budget. The rules, commitments, approvals, limits and the new message are never cut (`TRIMMABLE` in `agent/src/agents/executor.ts`). A prospect's slot keeps every saved fact and every "contact after" date for the whole cycle, then the newest entries that fit; older entries stay in the database with a note that they exist (`prospectSlot` in `agent/src/context.ts`). Commitments live under their own key, so compacting the thread never drops one.

- **Tested:** a thread with 80 turns and 12 promises keeps the early fact, the newest turn and all 12 promises, never trims rules, commitments, approvals or the reader's fields, and stays within the Lead's budget (test "a very long thread with many promises…" in `agent/test/system.test.ts`).
- **Measured in the sales week:** 0 of 441 steps needed any trimming, and no step went over its budget; the largest Lead context was 2,653 of 4,500 tokens (`agent/traces/sales-week.jsonl`).
