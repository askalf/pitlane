// The Redline row's probe, for the isolation canary (docs/isolation.md).
//
// A Redline row of one repository runs only the dispatch of that repository's redline.yml (the
// job-start guard), so no job of the canary's own workflow reaches one. The probe is a job of that
// dispatch instead: redline.yml takes a `probe` input, the canary run's id, and then runs
// canary/isolation-probe.sh on a Redline row in place of a review. This file is the canary's two ends
// of it:
//   ask   the plant job's step: dispatch redline.yml on the default branch for this canary run.
//         The redline.yml it asks is the operator's own, given the `probe` and `mode` inputs and
//         the probe job (docs/isolation.md). One without the inputs is refused by GitHub and `ask`
//         fails; one with the inputs and no probe job takes the dispatch, and an enforce run's
//         coverage job is what fails then.
//   the coverage job (probe-coverage.mjs) finds that run by its title and reads its probe job
import { pathToFileURL } from 'node:url';

const REDLINE_ROW = /^[a-z0-9-]+-redline-e\d+$/;

const modeOf = (mode) => (mode === 'report' ? 'report' : 'enforce');

/**
 * The title redline.yml gives the probe run of one canary run in one mode (its run-name). The mode
 * is in it so an enforce run never counts a report probe, which passes whatever it finds.
 */
export const probeTitle = (canaryRun, mode) => `Redline probe for canary run ${canaryRun} (${modeOf(mode)})`;

/** The dispatch that asks for the probe. Pure, exported for tests. */
export function askBody(ref, canaryRun, mode) {
  return { ref, inputs: { probe: String(canaryRun), mode: modeOf(mode) } };
}

/**
 * From redline.yml's runs: the newest dispatch titled for this canary run and mode and created since
 * `since` (the plant job's start, so a rerun of the canary never reads the probe an earlier attempt
 * asked for). Null when there is none. Pure, exported for tests.
 */
export function probeRun(runs, canaryRun, mode, since) {
  const from = Date.parse(since ?? '');
  if (Number.isNaN(from)) return null;
  const mine = (runs ?? []).filter((r) => r.event === 'workflow_dispatch' && r.display_title === probeTitle(canaryRun, mode)
    && Date.parse(r.created_at ?? '') >= from);
  mine.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return mine[0] ?? null;
}

/** From the probe run's jobs: the row its probe job ran on, how it ended, and whether it passed on a Redline row. Pure, exported for tests. */
export function redlineProbe(jobs) {
  const probe = (jobs ?? []).find((j) => j.name === 'probe');
  return {
    runner: probe?.runner_name || null,
    conclusion: probe?.conclusion ?? null,
    passed: probe?.conclusion === 'success' && REDLINE_ROW.test(probe.runner_name ?? ''),
  };
}

async function ask() {
  const { GH_TOKEN, REPO, RUN_ID, REF, MODE = 'enforce' } = process.env;
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/redline.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'pitlane-canary' },
    body: JSON.stringify(askBody(REF, RUN_ID, MODE)),
  });
  if (!res.ok) { console.log(`redline.yml was not dispatched on ${REF}: HTTP ${res.status}`); return 1; }
  console.log(`asked redline.yml on ${REF} for the Redline row's probe: "${probeTitle(RUN_ID, MODE)}"`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== 'ask') { console.log('usage: redline-probe.mjs ask'); process.exit(2); }
  process.exit(await ask());
}
