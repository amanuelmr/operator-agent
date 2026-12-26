// Results of each version of the system on the real-model rehearsals (scripts/rehearse.ts and scripts/rehearse-month.ts),
// each run with several trials: the version is the last commit before the rehearsal ran (edits not yet committed
// at that moment are not told apart; the rehearsals of 26 Dec 12:29-12:48 ran on the edits committed as fc9a192).
// Run: node scripts/eval-versions.ts   (writes evals/versions.json)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const rows = readdirSync('evals/rehearsal').filter((f) => f.endsWith('.json')).sort().map((f) => {
  const d = JSON.parse(readFileSync(`evals/rehearsal/${f}`, 'utf8'));
  const commit = execSync(`git log -1 --before="${d.at}" --format=%h`).toString().trim();
  const runs: any[] = d.runs ?? [];
  const names = Object.keys(runs[0]?.checks ?? {});
  const allK = names.filter((n) => runs.length && runs.every((r) => r.checks[n]));
  return {
    file: `evals/rehearsal/${f}`, suite: f.startsWith('month-') ? 'month (scripts/rehearse-month.ts)' : 'practice (scripts/rehearse.ts)', at: d.at, commit,
    trials: d.trials, crashed: d.crashed ?? 0, checks: names.length, passed_in_all_trials: allK.length,
    pass_hat_k: names.length ? Number((allK.length / names.length).toFixed(3)) : null,
    failed_checks: names.filter((n) => !allK.includes(n)),
  };
});
writeFileSync('evals/versions.json', JSON.stringify(rows, null, 2));
for (const r of rows) console.log(`${r.at.slice(0, 16)} ${r.commit} ${r.suite.split(' ')[0].padEnd(8)} k=${r.trials} ${r.passed_in_all_trials}/${r.checks}`);
