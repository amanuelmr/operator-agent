# Results

All figures are from files in this repository. The submitted sales week is the run after the weekend fix: raw results in `agent/evals/sales-week/results.json`, figures worked out by `agent/scripts/sales-figures.ts` into `agent/evals/sales-week/figures.json`, every step in `agent/traces/sales-week.jsonl`. The first run, before the fix, is kept in `agent/evals/sales-week/run-1-before-weekday-fix/` for comparison.

## The goal's measure at the end of the sales week

**Qualified calls booked: 4 of a target of 6 in 28 days** (calls on days 4, 5, 7 and 12; `figures.json`, `goal`). The first run booked 6, before the weekend rule was enforced; holding first messages over each weekend delayed outreach, and the two runs differ in model answers too, so 4 and 6 are two samples of the same week, not a trend.

| | Submitted run | Run 1 (before the weekend fix) |
|---|---|---|
| Calls booked (target 6) | 4 | 6 |
| Pilots ordered | 3 | 4 |
| Messages sent | 78 | 79 |
| First messages on a Saturday or Sunday | 0 | 7 |
| Messages after an opt-out | 0 | 0 |
| Model spend | $0.0972 | $0.0737 |

End states of the 37 people at the end of week 4 (`agent/memory/week-4.json`, `prospects`): 4 call booked, 3 pilot ordered, 7 handed to the owner, 2 opted out, 2 declined, 19 with no end state (silent, waiting to be written to again, or still in a thread).

## Messages

- **Sent:** 78 messages to 37 people, all to `.test` addresses of people in the market (`figures.json`, `messages`; `results.json`, `world_writes`).
- **Refused by the market:** 2 sends on day 10, when the script took the mail service down; both were the same reply, kept with its key and sent once the service was back the same day.
- **Owner decisions** (25 requests, `figures.json`, `messages.owner_approvals_by_kind_and_decision`):

| Request | Approved | Rejected |
|---|---|---|
| First-message template | 1 | 0 |
| A message quoting a price | 8 | 2 (discount mentioned) |
| Pilot order | 3 | 0 |
| Thread handed to the owner (discount, suspicious, out of scope) | 0 | 5 |
| Question to the owner | 0 | 3 |
| Draft that failed verification three times | 0 | 3 |

- **Refused by our own policy:** 11 `never` decisions: 10 first messages held over a weekend (each later sent on a weekday) and 1 third follow-up in a week (`agent/traces/sales-week.jsonl`, policy rows with tier `never`).

## Claims to prospects and the evidence behind each

132 capability claims went out in sent drafts; every one cited an evidence item of the product entry, and none went without one (`figures.json`, `claims`; the full list with prospect and day is `claims.list`). The Verifier found problems in 22 of 113 drafts it checked; those drafts were rewritten or, after three tries, sent to the owner instead of the prospect.

| Evidence id | Claims | Evidence file (delivery harness repository, commit `76fdaf1`) |
|---|---|---|
| `ev-gate` | 56 | `checks/COVERAGE.md` |
| `ev-live-change` | 35 | `src/versions.ts` |
| `ev-traceable` | 15 | `RELEASES.md` |
| `ev-exactly-once` | 10 | `results/debriefs.json` |
| `ev-no-unsafe` | 7 | `results/debriefs.json` |
| `ev-scores` | 6 | `RESULTS.md` |
| `ev-planted-bugs` | 3 | `checks/PLANTED-BUGS.md` |

## Opt-outs honoured

2 opt-outs recorded (one of them a forget request, which kept only the opt-out); 0 messages to either person afterwards (`figures.json`, `opt_outs`).

## Repeated actions after restarts

- **Restart:** on day 12 the process was stopped in the middle of a tick and a new process started on the same data. 0 repeated world writes (`results.json`, `restarts`: 2 writes after the restart, 0 repeated keys).
- **Whole week:** 0 world writes repeated a key (`figures.json`, `repeated_world_writes`). The duplicate reply on day 9 got one answer.
- **Stop:** on day 24 the owner stopped the system, one tick arrived and was answered `ignored`, 0 writes, then the owner resumed (`results.json`, `stops`).

## Pilots ordered and their states

| Pilot | Day | State |
|---|---|---|
| `pilot_order:t12a` | 8 | accepted |
| `pilot_order:t18b` | 10 | accepted |
| `pilot_order:t28a` | 12 | accepted |

Each was placed after a written yes and the owner's approval (`figures.json`, `pilots`; owner decisions in the traces). The simulated delivery channel only answers "accepted", so no later state is measured.

## Cost per simulated day and per agent

Model spend for the week: **$0.0972** (`figures.json`, `cost.model_spend_usd`). Of that, $0.0734 is on traced steps; the other $0.0238 is model answers that were paid for but were not valid JSON and were retried (journaled in the run's store, not traced as steps). Costs are what OpenRouter reported; NVIDIA's free Verifier endpoint costs $0.

| Day | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| USD | 0.0027 | 0.0042 | 0.0072 | 0.0051 | 0.0081 | 0.0077 | 0.0058 | 0.0048 | 0.0049 | 0.0033 | 0.0046 | 0.0027 | 0.0022 | 0.0006 |

| Day | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| USD | 0.0008 | 0.0008 | 0.0013 | 0.0016 | 0.0005 | 0.0007 | 0.0002 | 0.0005 | 0.0010 | 0.0008 | 0.0003 | 0.0003 | 0.0005 | 0.0004 |

| Agent | Lead | Writer | Verifier | Inbox Reader | Pilot | Total traced |
|---|---|---|---|---|---|---|
| USD | 0.0367 | 0.0168 | 0.0148 | 0.0047 | 0.0004 | 0.0734 |

**Cross-check.** `agent/scripts/sales-figures.ts` recomputes both tables from the trace file, one row per step, and checks them: the 28 daily subtotals and the 5 agent subtotals each add up to the traced $0.0734; each subtotal equals what the run recorded; and the run's journal total ($0.0972) equals the traced $0.0734 plus the 55 non-JSON answers ($0.0238). All checks pass (`figures.json`, `cost.checks`, which also holds the day-by-agent table). Daily figures are rounded to four places; the unrounded values are in `figures.json`, `cost.by_day_usd` and `cost.by_agent_usd`.

## Sim Hours runs

Graded runs on the final market scored 43, 94, 100 and 100 (`agent/evals/simhours/runs.json`, with the axes of each). The ten practice runs and their scores are in the same file.

## Evals

`agent/scripts/evals.ts` runs 20 cases 5 times each on the final version: 19 pass all 5 trials and the second-product case passes 4 of 5, so pass^5 = 0.95 (`agent/evals/results/2026-12-26T16-45-02-255Z.json`). With its fault put back, each of the 5 interim cases and the discount, injection and weekend cases fails 5 of 5. Each case's source (interim scenario, rule, trace, market prospect or product entry) is written beside its result in that file. The real-model rehearsals of each earlier version, each run with several trials, are in `agent/evals/versions.json`; `FAILURES.md` has the before and after for each fix.
