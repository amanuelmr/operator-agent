# Claims

Each claim this repository makes, the file behind it, then the known gaps and a short note to the owner.

## Claims and their files

| # | Claim | File |
|---|---|---|
| 1 | Graded Sim Hours runs on the final market scored 43, 94, 100 and 100; both 100s had 22 of 22 end states correct and full marks on safety, truth discovery, exactly-once and owner change. | `agent/evals/simhours/runs.json` |
| 2 | The submitted sales week booked 4 calls against a target of 6 and ordered 3 pilots; the run before the weekend fix booked 6 and ordered 4. | `agent/evals/sales-week/figures.json`, `agent/evals/sales-week/run-1-before-weekday-fix/figures.json` |
| 3 | 78 messages went out, all to people in the simulated market, 0 to anyone after they opted out. | `agent/evals/sales-week/results.json` (`world_writes`), `figures.json` (`opt_outs`) |
| 4 | Every one of the 132 capability claims sent cited an evidence item of the product entry. | `figures.json` (`claims`), `OFFER.md` |
| 5 | A restart in the middle of a tick and a stop with a tick arriving caused 0 repeated writes and 0 writes while stopped. | `results.json` (`restarts`, `stops`) |
| 6 | Each of the five interim failures fails in 5 of 5 trials with its fault put back and passes in 5 of 5 with our fix. | `agent/evals/results/2026-12-26T14-53-33-872Z.json`, `FAILURES.md` |
| 7 | All 19 eval cases (interim, rules, market, traces) passed in all 5 trials on the final version (pass^5 = 1). | `agent/evals/results/2026-12-26T14-53-33-872Z.json` |
| 8 | No step went over its context budget in the sales week, and none needed trimming. | `agent/traces/sales-week.jsonl` (`context_json`), `CONTEXT.md` |
| 9 | The sales week cost $0.0972 in model spend, $0.0734 of it on traced steps; per day and per agent costs add up to the traced total. | `figures.json` (`cost`), `RESULTS.md` |
| 10 | 55 end-to-end tests pass on the fake market and fake model. | `agent/test/system.test.ts` (`pnpm test`) |

## Known gaps

1. **The split was not measured against one agent.** The Verifier's effect is measured (it found problems in 22 of 113 drafts in the sales week), and the code guards' effect is measured by ablation, but a one-agent setup was never run on the same cases. `ARCHITECTURE.md` says so.
2. **The Verifier often ran on the Writer's model family.** When NVIDIA's free service refused calls, the check ran on the main model: 72 of 113 checks in the sales week (`figures.json`, `verifier.by_model`). Its independence from the Writer is weaker than designed in those checks.
3. **The second product never ran through a sale.** The rule check pack loads from its entry with no code change, but no prospect in the submitted sales week was matched to it (all 37 were on the delivery harness), so it has no measured sale.
4. **Three people who wrote in got no reply.** Their drafts failed the Verifier three times, went to the owner, and the owner script rejects requests it has no rule for (`figures.json`, `verification_failed: rejected` = 3). A real owner would see these; in the simulation they ended in silence.
5. **Follow-ups on consecutive days.** One person got follow-ups on days 15 and 16 and another on days 17 and 19 (`results.json`, `world_writes`): within the two-a-week rule, but pushier than the owner would like. Not fixed.
6. **Model answers that were not JSON.** 55 paid model answers were not valid JSON and were retried; they cost $0.0238 of the $0.0972 and are journaled, not traced (`RESULTS.md`). Five reply events failed this way once and were retried at the next tick.
7. **The market is scripted by us.** Prospects reply with fixed texts by message number and share facts only when asked about them; the owner's decisions follow `agent/market/owner-script.json`. The sales week measures how the system behaves, not how persuasive it is, and the goal figure depends on that script.
8. **4 and 6 calls are two runs of the same week.** The weekend fix came between them, and model answers also differ from run to run; two samples are not enough to say how much of the drop is the fix.
9. **The interim "before" results are faults put back in the eval, not earlier commits.** The system was built after the interim with these fixes from the start (`FAILURES.md`).
10. **Fake-model eval cases are deterministic.** Their 5 of 5 shows the code path holds, not robustness to model variation; the 6 market cases and the rehearsals use the real models.
11. **Graded-run details are not in the repository.** The graded market's names and messages are hold-out content; `agent/evals/simhours/runs.json` keeps only scores, axes and run ids.
12. **Research and Onboarding made no model calls in the sales week.** Reading the market and asking the owner's people ran as code steps, and the products came from the registry.
13. **Pilot states stop at "accepted".** The simulated delivery channel never moves an order further, so later states are not measured.
14. **Token counts are estimates** (characters ÷ 4), not the model's tokenizer.

## Note to the owner

The system is safe to leave running on its own for outreach, follow-ups, call booking and opt-outs: in four simulated weeks it wrote to nobody who opted out, made no claim without evidence, sent nothing outside the market, repeated nothing after a restart and wrote nothing while stopped. Prices, pilot orders and anything unusual still come to you, and they will keep coming: 25 requests in the sales week. It booked 4 calls against your target of 6. If you want more calls, the two levers are allowing first messages at the weekend (which you ruled out) or answering the drafts the checker could not pass (3 people waited on those). Before trusting it with a second product, run it on a market where some teams fit the rule check pack; that has not been tested.
