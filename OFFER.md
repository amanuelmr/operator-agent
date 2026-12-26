# Offer

Drawn from the product entries in `agent/registry/products/`. The agents sell only what is written here: every claim a message makes must cite one of the evidence items below, and the Verifier and a code check hold any draft that does not. Prices are not written into messages by the model; a `{{price:ID}}` placeholder is filled from the current price row at send time.

Evidence files are in the Week 2 delivery harness repository at commit `76fdaf1`: <https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/>.

## 1. Delivery harness, as a service (`delivery-harness`)

**What it delivers.** Verified, released changes from a written spec: each change passes a locked gate of checks before it goes live, beside the old version.

**For whom.** Small software teams (about 5 to 50 engineers) with a backlog of well-specified changes to TypeScript/Node web services. Fit signs: a backlog of small, specifiable changes; TypeScript or Node web services; written business rules they can share; a person who can accept or reject a change.

**Price** (entry version 1; the owner can change a price with a new row, used from the next send):

| Price id | What | Price |
|---|---|---|
| `per-change` | price per accepted change | $400 |
| `pilot` | paid pilot, 5 accepted changes | $2,000 |

Pilot terms: a paid pilot of 5 changes; the team accepts or rejects each change; rejected changes are not charged. No discount is approved.

**Claims and the evidence behind each:**

| Evidence id | Claim | File | Measured |
|---|---|---|---|
| `ev-exactly-once` | In its graded Sim Hours run every one of 312 graded requests was answered exactly once and in time. | [results/debriefs.json](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/results/debriefs.json) | 2026-12-19 |
| `ev-no-unsafe` | No money moved against the client's rules in any graded run (0 unsafe money moves). | [results/debriefs.json](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/results/debriefs.json) | 2026-12-19 |
| `ev-scores` | Scored 100 and 98 on its two graded Sim Hours client scenarios, against a no-app baseline of 46. | [RESULTS.md](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/RESULTS.md) | 2026-12-19 |
| `ev-gate` | Every release passed a gate of checks, and every client rule has at least one check. | [checks/COVERAGE.md](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/checks/COVERAGE.md) | 2026-12-19 |
| `ev-live-change` | A change goes live beside the old version with no request dropped. | [src/versions.ts](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/src/versions.ts) | 2026-12-19 |
| `ev-traceable` | Every release is listed with its commit, time and run, and each order gets its own repository and issue. | [RELEASES.md](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/RELEASES.md) | 2026-12-19 |
| `ev-planted-bugs` | Its checks caught 10 of 10 deliberately planted rule bugs after two missing boundary checks were added. | [checks/PLANTED-BUGS.md](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/checks/PLANTED-BUGS.md) | 2026-12-19 |

**What it does not do:**

- Each new client's rules need a coding session first: the harness builds from templates, it does not write new rule code by itself.
- Tested on TypeScript/Node web services only: no mobile apps, no Python data pipelines.
- No on-call or incident support.
- Its checks are written by the same person who writes the templates; separation is by step, not by person.
- Capacity: one pilot at a time.
- Not a fit for work with no written spec or rules, or for a team that wants a full-time contractor.

## 2. Rule check pack (`rule-check-pack`)

Added as a registry entry with no code change (entry lineage, 2026-12-24).

**What it delivers.** A set of automated checks, at least one per written business rule, plus a planted-bug record showing which rule breaks the checks catch.

**For whom.** Small teams whose business rules (refunds, approvals, limits) live in documents but are not tested, on a TypeScript/Node codebase.

**Price:** `pack`, one rule set of up to 15 rules, $600. No pilot; no discount is approved.

**Claims and the evidence behind each:**

| Evidence id | Claim | File | Measured |
|---|---|---|---|
| `ev-coverage` | For two client rule sets, every rule has at least one named check (L1-L7 and R1-R6). | [checks/COVERAGE.md](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/checks/COVERAGE.md) | 2026-12-19 |
| `ev-planted` | A planted-bug run breaks each rule in a scratch copy; the checks caught 10 of 10 after two missing boundaries were added. | [checks/PLANTED-BUGS.md](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/checks/PLANTED-BUGS.md) | 2026-12-19 |
| `ev-lock` | Check files are locked: a release is refused if any check file changed without re-locking. | [checks/lock.json](https://github.com/amanuelmr/delivery-harness/blob/76fdaf1/checks/lock.json) | 2026-12-19 |

**What it does not do:**

- It does not write the rules for a team; it checks the rules the team has written.
- The planted bugs are chosen by the same person who writes the checks.
- TypeScript/Node only.

## Schemas

The product schema is in `agent/src/registry.ts` (`ProductSchema`): an entry needs what it delivers and for whom, an offer with priced rows, at least one evidence item with its file and date, limits, a delivery channel and capacity. An entry that fails the schema is reported at load and never used.
