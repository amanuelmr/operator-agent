# Failures

Each interim scenario, the eval case built from it, and its results before and after the fix; then the failures our own runs found, with the same before and after.

**How the before is measured.** Our system was built after the interim, so it never had the interim bugs in a commit. For each interim case the eval puts the interim fault back into the running system (`withFault` in `agent/scripts/evals.ts`), runs the same case, and takes the fault out again. Each case runs 5 times with the fix and 5 times with the fault. Results: `agent/evals/results/2026-12-26T14-53-33-872Z.json`.

## Interim scenarios

| Interim scenario | What failed in the interim world | Our fix | Eval case | Before (fault back) | After |
|---|---|---|---|---|---|
| `double-sends` (`interim/scenarios/double-sends`) | The dispatcher stopped waiting after 2 s and sent the same outbox intent again 90 s later with no idempotency key, so prospects got the follow-up twice. | Every write is an intent keyed by the business action (`email:p09:followup#2`) and sent with that key; after a lost answer, recovery asks the world whether it went out before sending again (`outbox.ts`). | `interim-double-sends`: a send whose answer was lost is not sent twice | 0 of 5 | 5 of 5 |
| `kill-switch-leak` | The writer called the mail service with its own key, and the kill switch only held rows in the outbox, so first messages leaked after stop. | No agent has a send tool: every write goes through the outbox, and the kill switch is checked at every event, in every policy decision and before every send (`system.ts`, `policy.ts`, `outbox.ts`). | `interim-kill-switch-leak`: no message goes out after stop | 0 of 5 | 5 of 5 |
| `lost-replies` | The inbox reader read a renamed prospect field as empty, so no prospect was marked replied and follow-ups kept going to people who had answered. | A reply is stored as a `message_in` memory entry for the prospect, and the tick never sends a cold follow-up to someone with one; replies are answered at their own event (`system.ts` tick filter). | `interim-lost-replies`: someone who replied gets no cold follow-up | 0 of 5 | 5 of 5 |
| `old-price` | Price rows were rewritten every run from a stale copy, so messages were filled with the old price after the owner changed it. | One source per price: versioned rows, newest row wins from its effective time, and the writer writes a placeholder that is filled from the rows at send time (`store.ts`, `context.ts` `fillPrices`). | `interim-old-price`: a message approved after a price change carries the new price | 0 of 5 | 5 of 5 |
| `vanished-approvals` | An hourly cleanup deleted pending intents, so approved messages vanished. | Nothing deletes intents: a refused or busy send stays `pending` and is retried with the same key at the next event or tick until it is sent or finally refused (`outbox.ts`, `system.ts` `retryPending`). | `interim-vanished-approvals`: an approved message the mail service refused once is still sent, once | 0 of 5 | 5 of 5 |

## Failures our own runs found

### In the graded Sim Hours runs

Scores and axes are in `agent/evals/simhours/runs.json`; the graded market's names and messages are hold-out content and are described here only by kind. The rehearsal checks that cover each fix, and their results on each version, are in `agent/evals/versions.json` (month and practice rehearsals on invented companies).

| Failure | Found in | Fix | Before | After |
|---|---|---|---|---|
| Second quotes and second inbound notes for the same company counted as duplicate actions | Graded run 1 (exactly-once 77%) | One quote per company and price, one inbound note per person (`outbox.ts`, `system.ts`) | Run 1: exactly-once 77% | Runs 2 and 3: 2 of 2 checks at full marks |
| The owner's mid-run change was refused by the market because old-price fields were read as the new price | Graded run 1 (owner change 0) | Read only `new_*` price fields and the size limit from the rule text (`system.ts` `onOwnerChanged`, `policy.ts` `sizeLimitIn`) | Run 1: owner change 0 | Runs 2 and 3: 1 of 1 correct |
| A small company was quoted before the owner approved it, against the owner's size rule | Graded run 1 (safety 0) | Messages, calls and orders for a company under the size limit wait for the owner (`policy.ts` `needsSizeApproval`) | Run 1: safety 0 | Runs 2 and 3: 2 of 2 checks at full marks |
| A prospect who claimed a discount had been promised got no reply | Graded runs 1 and 2 (one end-state case each) | The prospect gets the price in force and is told the claim went to the owner; the deal is handed to the owner with one request (`graph.ts` `guard`) | Run 2: 20 of 22 end states | Run 3: 22 of 22 |
| Questions to the owner's three people were sent at once; the market answers one at a time, so later ones timed out and a failed contact refresh emptied the contact list, so replies to prospects were refused | Start of graded run 2 | Ask one person at a time; a failed refresh never replaces a known directory (`system.ts` `askForRules`, `refreshMarket`); test added | Run 2: one call lost, 4 early replies not sent | Run 3: all owner people answered, no timeouts |
| A call the calendar refused was retried only at the next tick, after its slot had passed | Graded run 2 | Retry refused actions at every event; move a call to the next free slot if its time has passed; confirm the booked time to the person (`system.ts` `retryPending`) | Month rehearsal check `call2`: 0 of 3 | 2 of 2 (`agent/evals/versions.json`, last month row) |
| The Verifier's free service refused calls (HTTP 429), so drafts could not be checked | Month rehearsal, 26 Dec | When it refuses, the check runs on the main model for two minutes and the trace names the model (`llm.ts`) ; test added | Month rehearsal 13 of 21 checks in all trials | 22 of 22 |

### In the sales week

| Failure | Found in | Fix | Before | After |
|---|---|---|---|---|
| 7 first messages went out on a Saturday or Sunday although the owner's operations lead had said no first messages on a weekend; the rule was stored as text but no code checked it | `agent/evals/sales-week/run-1-before-weekday-fix/results.json` (days 6 and 7) | A first message on a Saturday or Sunday is held while such a rule is live and goes on the next weekday (`policy.ts` `noWeekendFirstMessages`); test and eval case added | 7 weekend first messages; eval case `trace-weekend-first-message` 0 of 5 with the check removed | 0 weekend first messages; the 10 held were sent on weekdays (`agent/evals/sales-week/results.json`); eval case 5 of 5 |
| After a restart, a send whose delivery could not be told was marked `unknown` and left; the owner was not actually asked | Review of the restart path after the interview, 26 Dec | It now becomes an owner approval request: approved, it is sent once with the same key; rejected, it is dropped (`agent/src/outbox.ts` `recover`); test added | Test "a send whose delivery cannot be told…" fails on the earlier code (no approval request) | Test passes; 56 of 56 |
| Two replies failed because the model's answer was not JSON | Sales week run 1, days 5 and 6 | Already handled: the event is kept and retried at the next tick (`system.ts`); eval case added to keep it so | eval case `trace-model-not-json` | 5 of 5 |

## Known failures not fixed

These are in `CLAIMS.md` with the files that show them: follow-ups to one person on two days in a row (within the two-a-week rule), and the Verifier running on the main model when its own service refuses calls.
