// node --test runners/gha-ondemand-watch.test.mjs
//
// The dispatcher itself, started the way its unit starts it, on a host no webhook delivery reaches:
// a row takes a job, and the job's record is on disk before the next poll. systemctl and GitHub are
// stand-ins (a script first on PATH, a fetch loaded ahead of the dispatcher); the cgroup is a real
// file and the worker a real process, read the way the dispatcher reads the host's. The row's
// registration file is what its mint step leaves (gha-isolation.test.mjs holds the mint step to it).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_SEC = 30;

async function until(what, ok, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = ok();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// Every unit is running, in a cgroup named for its row: what `systemctl show -p <properties> <unit>...` prints.
const SYSTEMCTL = `#!/bin/sh
[ "$1" = show ] || exit 0
shift 3
for u in "$@"; do n=\${u#*@}; n=\${n%.service}; printf 'Id=%s\\nActiveState=active\\nControlGroup=/t/%s\\n\\n' "$u" "$n"; done
`;

// GitHub's answers come from a file the test rewrites: runs by their status, and one run's jobs. The
// second page of a run's jobs never answers inside the test: a long run's later pages, still to come.
const GITHUB = `import { readFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  const u = new URL(url);
  const answers = JSON.parse(readFileSync(process.env.FAKE_GITHUB, 'utf8'));
  if (u.pathname.endsWith('/jobs') && u.searchParams.get('page') !== '1') await new Promise((r) => setTimeout(r, 120000));
  const body = u.pathname.endsWith('/jobs') ? answers.jobs : answers[u.searchParams.get('status')];
  return { ok: Boolean(body), status: body ? 200 : 404, headers: { get: () => null }, json: async () => body };
};
`;

test('no delivery: a row taking a job ticks the dispatcher, and the first page of that tick\'s listing writes the job\'s wait and row record before the next poll, with the run\'s second page still to answer', { skip: process.platform === 'linux' ? false : 'the dispatcher reads /proc and runs on Linux' }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ondemand-watch-'));
  const p = (...a) => join(base, ...a);
  for (const d of ['bin', 'run/regs', 'park', 'state', 'rows/app-exec-e1', 'cg/t/app-exec-e1']) mkdirSync(p(d), { recursive: true });
  writeFileSync(p('run', 'regs', 'app-exec-e1'), '501\n');
  writeFileSync(p('manifest'), 'app-exec-e1  repo:example/app  exec  gha-exec  /srv/gha/app-exec-e1  self-hosted,Linux,X64,app-exec  ephemeral\n');
  writeFileSync(p('token.env'), 'GITHUB_TOKEN=stand-in\n');
  writeFileSync(p('bin', 'systemctl'), SYSTEMCTL);
  chmodSync(p('bin', 'systemctl'), 0o755);
  writeFileSync(p('github.mjs'), GITHUB);
  writeFileSync(p('cg/t/app-exec-e1/cgroup.procs'), '');
  const answer = (doc) => { writeFileSync(p('github.json.tmp'), JSON.stringify(doc)); renameSync(p('github.json.tmp'), p('github.json')); };
  answer({ queued: { workflow_runs: [] }, in_progress: { workflow_runs: [] }, jobs: { jobs: [] } });

  const env = {
    ...process.env, PATH: `${p('bin')}:${process.env.PATH}`, MODE: 'dry', POLL_SEC: String(POLL_SEC), HOOK_SECRET: '', WARM: '',
    GHA_MANIFEST: p('manifest'), PITLANE_DIR: p('run'), PARK_DIR: p('park'), POOL_QUEUE: p('run', 'pool-queue'), PITLANE_STATE_DIR: p('state'),
    GHA_ROOT: p('rows'), GHA_TOKEN_ENV: p('token.env'), GHA_APP_TOKEN: p('bin', 'no-app-token'), PITLANE_REF_FILE: p('pitlane.ref'),
    CGROUP_ROOT: p('cg'), PITLANE_READ_GID: 'none', FAKE_GITHUB: p('github.json'),
  };
  let out = '';
  const dispatcher = spawn(process.execPath, ['--import', pathToFileURL(p('github.mjs')).href, join(HERE, 'gha-ondemand.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  dispatcher.stdout.on('data', (c) => { out += c; });
  dispatcher.stderr.on('data', (c) => { out += c; });
  // A process whose command line names Runner.Worker, as a runner's job process does.
  const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', 'Runner.Worker'], { stdio: 'ignore' });
  t.after(() => { dispatcher.kill(); worker.kill(); });

  try {
    // The first tick has listed and found nothing: the next poll is POLL_SEC away.
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    assert.equal(existsSync(p('run', 'jobs', 'app-exec-e1')), false);
    // The row takes a job: GitHub lists it in progress, and its worker is in the row's cgroup.
    const startedAt = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
    answer({
      queued: { workflow_runs: [] },
      in_progress: { workflow_runs: [{ id: 9001 }] },
      // A full page: this row's job, and 99 jobs of the same run on hosted runners.
      jobs: { jobs: [
        { id: 71, run_id: 9001, run_attempt: 1, runner_id: 501, status: 'in_progress', labels: ['self-hosted', 'Linux', 'X64', 'app-exec'], runner_name: 'app-exec-e1', created_at: iso(startedAt - 4000), started_at: iso(startedAt) },
        ...Array.from({ length: 99 }, (_, i) => ({ id: 100 + i, run_id: 9001, run_attempt: 1, status: 'queued', labels: ['ubuntu-latest'], runner_name: null, created_at: iso(startedAt - 4000), started_at: null })),
      ] },
    });
    const took = Date.now();
    writeFileSync(p('cg/t/app-exec-e1/cgroup.procs'), `${worker.pid}\n`);
    // Well inside the poll: without the watch's tick the listing that shows the job is POLL_SEC after the first.
    const record = await until("the job's row record", () => existsSync(p('run', 'jobs', 'app-exec-e1')) && readFileSync(p('run', 'jobs', 'app-exec-e1'), 'utf8'), (POLL_SEC - 10) * 1000);
    assert.equal(record, '9001 1 4000 4 s\n501\n');
    assert.ok(Date.now() - took < (POLL_SEC - 10) * 1000);
    const waits = readFileSync(p('run', 'waits.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(waits, [{ at: startedAt, repo: 'example/app', runner: 'app-exec-e1', waitMs: 4000, job: 71 }]);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${out}`;
    throw err;
  }
});
