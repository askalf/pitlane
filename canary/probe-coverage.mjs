// The canary's last job: did a probe that passed run on a pool row (docs/pools.md), and did the Redline
// probe pass on a Redline row? A pool row takes every askalf repository's jobs in turn, so it is where
// one repository's job sits beside another's; a Redline row holds the review's key files. An enforce
// run that never probed from one of each has not checked those rows, so it must not be green. The
// Redline probe is not a job of the canary's run: a Redline row of one repository runs only the
// dispatch of its redline.yml, so the plant asked that workflow for it (redline-probe.mjs) and this job
// reads the run it started (docs/isolation.md).
// Exits 0 when both did (or in report mode, after printing the rows), 1 otherwise.
import { pathToFileURL } from 'node:url';
import { probeRun, redlineProbe } from './redline-probe.mjs';

const POOL_ROW = /^pool-e\d+$/;

/** From a run's job list: the row each probe ran on and how it ended, whether a passing probe was on a pool row, and when the plant job started. Pure, exported for tests. */
export function coverage(jobs) {
  const probes = (jobs ?? []).filter((j) => /^probe( \(.*\))?$/.test(j.name ?? ''));
  const passed = (j, row) => j.conclusion === 'success' && row.test(j.runner_name ?? '');
  return {
    probes: probes.map((j) => ({ name: j.name, runner: j.runner_name || null, conclusion: j.conclusion ?? null })),
    pool: probes.some((j) => passed(j, POOL_ROW)),
    settled: probes.length > 0 && probes.every((j) => j.status === 'completed' && j.conclusion),
    plantStarted: (jobs ?? []).find((j) => j.name === 'plant')?.started_at ?? null,
  };
}

async function main() {
  const { GH_TOKEN, REPO, RUN_ID, MODE = 'enforce' } = process.env;
  const get = async (path) => {
    const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
      headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'pitlane-canary' },
    });
    return res.ok ? res.json() : null;
  };
  let result = coverage([]);
  // The probes are done when this job starts; their conclusions can reach the API a few seconds later.
  for (let i = 0; i < 10; i++) {
    const body = await get(`/actions/runs/${RUN_ID}/jobs?per_page=100`);
    if (body) result = coverage(body.jobs);
    if (result.settled) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  for (const p of result.probes) console.log(`${p.name}: ${p.runner ?? '(no runner)'}, ${p.conclusion ?? 'not finished'}`);
  // The Redline probe ran in the run of redline.yml the plant asked for, in this run's mode. It waits
  // for the plant at most as long as the plant sits, so it has ended by now or within the minute; a
  // run that has not is no pass. A finished run's job can reach the API a few seconds after the run
  // does, so the look ends only once the probe job has its conclusion.
  let redline = redlineProbe(null);
  for (let i = 0; i < 20; i++) {
    const listed = await get('/actions/workflows/redline.yml/runs?event=workflow_dispatch&per_page=100');
    const run = probeRun(listed?.workflow_runs, RUN_ID, MODE, result.plantStarted);
    if (run?.status === 'completed') {
      const body = await get(`/actions/runs/${run.id}/jobs?per_page=100`);
      if (body) redline = redlineProbe(body.jobs);
      if (redline.conclusion) break;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(`Redline probe: ${redline.runner ?? '(no runner)'}, ${redline.conclusion ?? 'not finished or not found'}`);
  const missing = [
    ...(result.pool ? [] : ['no passing probe ran on a pool row, so the rows that take every repository\'s jobs were not checked']),
    ...(redline.passed ? [] : ['the Redline probe did not pass on a Redline row, so what the review\'s account can read was not checked']),
  ];
  if (missing.length === 0) { console.log('a passing probe ran on a pool row and on a Redline row'); return 0; }
  if (MODE === 'report') { for (const m of missing) console.log(`note: ${m}; report mode does not fail on it`); return 0; }
  for (const m of missing) console.log(`INCONCLUSIVE: ${m}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main());
