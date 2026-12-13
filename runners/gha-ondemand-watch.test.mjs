// node --test runners/gha-ondemand-watch.test.mjs
//
// The dispatcher itself, started the way its unit starts it. On a host no webhook delivery reaches:
// a row takes a job, and the job's record is on disk before the next poll; the job ends, and its
// outcome is on disk. On a host whose webhook covers one of two repositories: the other one's jobs
// are still watched and asked about, and the covered one's are not. While a repository's listing
// fails, its ended job is not asked about and stays kept. systemctl and GitHub are
// stand-ins (a script first on PATH, a fetch loaded ahead of the dispatcher); the cgroup is a real
// file and the worker a real process, read the way the dispatcher reads the host's. A row's
// registration file is what its mint step leaves (gha-isolation.test.mjs holds the mint step to it).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_SEC = 30;
const LINUX = { skip: process.platform === 'linux' ? false : 'the dispatcher reads /proc and runs on Linux' };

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

// GitHub's answers come from a file the test rewrites, one set per repository: runs by their status,
// one run's jobs, and one job by its id. The second page of a run's jobs answers only once the set
// holds `rest`: a long run's later pages, still to come while the test reads the first job's record.
// A set with `denied` answers 404 to everything: a token that cannot see the repository.
// Every path asked for is appended to a file beside the answers.
const GITHUB = `import { appendFileSync, readFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  const u = new URL(url);
  appendFileSync(process.env.FAKE_GITHUB + '.asked', u.pathname + '\\n');
  const parts = u.pathname.split('/');
  const read = () => JSON.parse(readFileSync(process.env.FAKE_GITHUB, 'utf8'))[parts[2] + '/' + parts[3]] ?? {};
  const later = u.pathname.endsWith('/jobs') && u.searchParams.get('page') !== '1';
  while (later && !read().rest && !read().denied) await new Promise((r) => setTimeout(r, 100));
  const a = read();
  const body = a.denied ? null : later ? a.rest : u.pathname.endsWith('/jobs') ? a.jobs : parts.at(-2) === 'jobs' ? a.job : a[u.searchParams.get('status')];
  return { ok: Boolean(body), status: body ? 200 : 404, headers: { get: () => null }, json: async () => body };
};
`;

const NO_RUNS = { queued: { workflow_runs: [] }, in_progress: { workflow_runs: [] } };
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const label = (row) => row.replace(/-e\d+$/, '');

/**
 * A host for one test: `rows` maps each row to its repository and its registration. The dispatcher
 * is started on it with `extra` in its environment; the worker is a process whose command line
 * names Runner.Worker, as a runner's job process does.
 */
function host(t, rows, extra = {}) {
  const base = mkdtempSync(join(tmpdir(), 'ondemand-watch-'));
  const p = (...a) => join(base, ...a);
  for (const d of ['bin', 'run/regs', 'park', 'state']) mkdirSync(p(d), { recursive: true });
  let manifest = '';
  for (const [name, { repo, reg }] of Object.entries(rows)) {
    for (const d of [`rows/${name}`, `cg/t/${name}`]) mkdirSync(p(d), { recursive: true });
    writeFileSync(p('run', 'regs', name), `${reg}\n`);
    writeFileSync(p(`cg/t/${name}/cgroup.procs`), '');
    manifest += `${name}  repo:${repo}  exec  gha-exec  /srv/gha/${name}  self-hosted,Linux,X64,${label(name)}  ephemeral\n`;
  }
  writeFileSync(p('manifest'), manifest);
  writeFileSync(p('token.env'), 'GITHUB_TOKEN=stand-in\n');
  writeFileSync(p('bin', 'systemctl'), SYSTEMCTL);
  chmodSync(p('bin', 'systemctl'), 0o755);
  writeFileSync(p('github.mjs'), GITHUB);
  const answer = (doc) => { writeFileSync(p('github.json.tmp'), JSON.stringify(doc)); renameSync(p('github.json.tmp'), p('github.json')); };
  answer(Object.fromEntries(Object.values(rows).map(({ repo }) => [repo, NO_RUNS])));

  const env = {
    ...process.env, PATH: `${p('bin')}:${process.env.PATH}`, MODE: 'dry', POLL_SEC: String(POLL_SEC), HOOK_SECRET: '', WARM: '',
    GHA_MANIFEST: p('manifest'), PITLANE_DIR: p('run'), PARK_DIR: p('park'), POOL_QUEUE: p('run', 'pool-queue'), PITLANE_STATE_DIR: p('state'),
    GHA_ROOT: p('rows'), GHA_TOKEN_ENV: p('token.env'), GHA_APP_TOKEN: p('bin', 'no-app-token'), PITLANE_REF_FILE: p('pitlane.ref'),
    CGROUP_ROOT: p('cg'), PITLANE_READ_GID: 'none', FAKE_GITHUB: p('github.json'), ...extra,
  };
  const h = { p, answer, out: '' };
  const dispatcher = spawn(process.execPath, ['--import', pathToFileURL(p('github.mjs')).href, join(HERE, 'gha-ondemand.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  dispatcher.stdout.on('data', (c) => { h.out += c; });
  dispatcher.stderr.on('data', (c) => { h.out += c; });
  const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', 'Runner.Worker'], { stdio: 'ignore' });
  t.after(() => { dispatcher.kill(); worker.kill(); });
  h.takes = (row) => writeFileSync(p(`cg/t/${row}/cgroup.procs`), `${worker.pid}\n`);
  h.letsGo = (row) => writeFileSync(p(`cg/t/${row}/cgroup.procs`), '');
  h.waits = () => (existsSync(p('run', 'waits.jsonl')) ? readFileSync(p('run', 'waits.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  h.outcomes = () => readdirSync(p('state')).filter((f) => f.startsWith('outcomes-')).flatMap((f) => readFileSync(p('state', f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  h.open = () => (existsSync(p('state', 'open-jobs.json')) ? JSON.parse(readFileSync(p('state', 'open-jobs.json'), 'utf8')) : null);
  h.asked = () => readFileSync(p('github.json.asked'), 'utf8').trim().split('\n');
  return h;
}

/** A job as a listing of its run's jobs shows it in progress, and as the job by its id shows it finished. */
const listed = (id, runId, row, reg, startedAt) => ({ id, run_id: runId, run_attempt: 1, runner_id: reg, status: 'in_progress', labels: ['self-hosted', 'Linux', 'X64', label(row)], runner_name: row, created_at: iso(startedAt - 4000), started_at: iso(startedAt) });
const finished = (job, startedAt) => ({ ...job, status: 'completed', conclusion: 'success', completed_at: iso(startedAt + 30000), steps: [] });

test('no delivery: a row taking a job ticks the dispatcher, and the first page of that tick\'s listing writes the job\'s wait and row record before the next poll, with the run\'s second page still to answer; when the job\'s worker is gone, under the same registration and with the listing still showing the job in progress, its outcome is asked for and written', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } });
  const { p } = h;
  try {
    // The first tick has listed and found nothing: the next poll is POLL_SEC away.
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    assert.equal(existsSync(p('run', 'jobs', 'app-exec-e1')), false);
    // The row takes a job: GitHub lists it in progress, and its worker is in the row's cgroup.
    const startedAt = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    const job = listed(71, 9001, 'app-exec-e1', 501, startedAt);
    const running = {
      queued: { workflow_runs: [] },
      in_progress: { workflow_runs: [{ id: 9001 }] },
      // A full page: this row's job, and 99 jobs of the same run on hosted runners.
      jobs: { jobs: [
        job,
        ...Array.from({ length: 99 }, (_, i) => ({ id: 100 + i, run_id: 9001, run_attempt: 1, status: 'queued', labels: ['ubuntu-latest'], runner_name: null, created_at: iso(startedAt - 4000), started_at: null })),
      ] },
    };
    h.answer({ 'example/app': running });
    const took = Date.now();
    h.takes('app-exec-e1');
    // Well inside the poll: without the watch's tick the listing that shows the job is POLL_SEC after the first.
    const record = await until("the job's row record", () => existsSync(p('run', 'jobs', 'app-exec-e1')) && readFileSync(p('run', 'jobs', 'app-exec-e1'), 'utf8'), (POLL_SEC - 10) * 1000);
    assert.equal(record, '9001 1 4000 4 s\n501\n');
    assert.ok(Date.now() - took < (POLL_SEC - 10) * 1000);
    assert.deepEqual(h.waits(), [{ at: startedAt, repo: 'example/app', runner: 'app-exec-e1', waitMs: 4000, job: 71 }]);
    // The job is kept, on disk, to ask about when its row lets it go.
    assert.deepEqual(await until('the job kept to ask about', h.open, 5000), [{ id: 71, repo: 'example/app', runner: 'app-exec-e1', runnerId: 501, startedAt }]);
    assert.deepEqual(h.outcomes(), []);
    // The job ends, with no delivery to say so. Its worker leaves the cgroup; the row's registration
    // is the same; the tick's listing, read before the job ended, shows it in progress, and the
    // run's second page now answers. The job by its id reads finished.
    h.letsGo('app-exec-e1');
    h.answer({ 'example/app': { ...running, rest: { jobs: [] }, job: finished(job, startedAt) } });
    const written = await until("the job's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, (POLL_SEC - 10) * 1000);
    assert.deepEqual(written, [{ id: 71, at: startedAt + 30000, repo: 'example/app', runner: 'app-exec-e1', conclusion: 'success', class: 'success', waitMs: 4000, runMs: 30000 }]);
    await until('the job no longer kept', () => h.open()?.length === 0, 5000);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('a webhook that covers one of two repositories: after a delivery from it, spelled GitHub\'s way, the other repository\'s row is still watched and its job\'s outcome asked for, and the covered one\'s job is not asked about', LINUX, async (t) => {
  const SECRET = 'a-stand-in-secret';
  const port = await freePort();
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'lib-exec-e1': { repo: 'example/lib', reg: 601 } }, { HOOK_SECRET: SECRET, HOOK_PORT: String(port) });
  const { p } = h;
  // A signed `queued` delivery for a self-hosted job of the covered repository, named as GitHub names it.
  const deliver = async (id) => {
    const body = JSON.stringify({ action: 'queued', repository: { full_name: 'Example/Lib' }, workflow_job: { id, labels: ['self-hosted', 'Linux', 'X64', 'lib-exec'] } });
    const res = await fetch(`http://127.0.0.1:${port}/pitlane`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-github-event': 'workflow_job', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
    });
    return res.status;
  };
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    const ticked = () => statSync(p('run', 'dispatcher.json')).mtimeMs;
    const first = ticked();
    assert.equal(await deliver(900), 202);
    await until('the delivery taken', () => h.out.includes('a delivery for a self-hosted job in Example/Lib arrived'), 5000);
    // The delivery's own tick is over before either row takes a job: the next poll is POLL_SEC away.
    await until("the delivery's tick", () => ticked() > first, 10000);
    // Each row takes a job; no delivery says so for either. Only the uncovered repository's row is
    // watched, and its worker ticks the dispatcher: the listing records both waits.
    const startedAt = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    const app = listed(71, 9001, 'app-exec-e1', 501, startedAt);
    const lib = listed(81, 9002, 'lib-exec-e1', 601, startedAt);
    h.answer({
      'example/app': { queued: { workflow_runs: [] }, in_progress: { workflow_runs: [{ id: 9001 }] }, jobs: { jobs: [app] } },
      'example/lib': { queued: { workflow_runs: [] }, in_progress: { workflow_runs: [{ id: 9002 }] }, jobs: { jobs: [lib] } },
    });
    // The covered repository's row is not watched: its worker ticks nothing, and the poll is far off.
    h.takes('lib-exec-e1');
    await new Promise((r) => setTimeout(r, 3500));
    assert.deepEqual(h.waits(), []);
    h.takes('app-exec-e1');
    await until('both waits', () => h.waits().length === 2, (POLL_SEC - 10) * 1000);
    assert.deepEqual(h.waits().map((e) => [e.job, e.repo, e.runner]).sort(), [[71, 'example/app', 'app-exec-e1'], [81, 'example/lib', 'lib-exec-e1']]);
    // Only the uncovered repository's job is kept to ask about.
    assert.deepEqual(await until('the job kept to ask about', h.open, 5000), [{ id: 71, repo: 'example/app', runner: 'app-exec-e1', runnerId: 501, startedAt }]);
    // Both jobs end. The next delivery ticks the dispatcher.
    h.letsGo('app-exec-e1');
    h.letsGo('lib-exec-e1');
    h.answer({ 'example/app': { ...NO_RUNS, job: finished(app, startedAt) }, 'example/lib': { ...NO_RUNS, job: finished(lib, startedAt) } });
    assert.equal(await deliver(901), 202);
    const written = await until("the uncovered repository's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, (POLL_SEC - 10) * 1000);
    assert.deepEqual(written, [{ id: 71, at: startedAt + 30000, repo: 'example/app', runner: 'app-exec-e1', conclusion: 'success', class: 'success', waitMs: 4000, runMs: 30000 }]);
    await until('the job no longer kept', () => h.open()?.length === 0, 5000);
    assert.deepEqual(h.asked().filter((path) => /\/actions\/jobs\/\d+$/.test(path)), ['/repos/example/app/actions/jobs/71']);
    assert.deepEqual(h.outcomes().map((o) => o.id), [71]);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('access lost and restored: while the repository answers 404 to its listing, its ended job is not asked about and stays kept; once a tick lists it again, the job\'s outcome is asked for and written', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'app-exec-e2': { repo: 'example/app', reg: 502 } });
  const { p } = h;
  const ticked = () => statSync(p('run', 'dispatcher.json')).mtimeMs;
  const nextTick = (what, since) => until(what, () => ticked() > since, (POLL_SEC - 10) * 1000);
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    let last = ticked();
    const startedAt = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    const job = listed(71, 9001, 'app-exec-e1', 501, startedAt);
    h.answer({ 'example/app': { queued: { workflow_runs: [] }, in_progress: { workflow_runs: [{ id: 9001 }] }, jobs: { jobs: [job] } } });
    h.takes('app-exec-e1');
    await nextTick("the job's tick", last);
    assert.deepEqual(h.open().map((j) => j.id), [71]);
    // The job ends while the token cannot see the repository. The second row's worker ticks the dispatcher.
    last = ticked();
    h.letsGo('app-exec-e1');
    h.answer({ 'example/app': { denied: true } });
    h.takes('app-exec-e2');
    await nextTick('the tick whose listing fails', last);
    await new Promise((r) => setTimeout(r, 1500));
    assert.match(h.out, /example\/app: GitHub 404 on /);
    assert.deepEqual(h.open().map((j) => j.id), [71]);
    assert.deepEqual(h.outcomes(), []);
    assert.deepEqual(h.asked().filter((path) => path.endsWith('/actions/jobs/71')), []);
    // Access is back. The first row's next listener, a new registration, takes a job, which ticks the dispatcher.
    h.answer({ 'example/app': { ...NO_RUNS, job: finished(job, startedAt) } });
    writeFileSync(p('run', 'regs', 'app-exec-e1'), '503\n');
    h.takes('app-exec-e1');
    const written = await until("the job's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, (POLL_SEC - 10) * 1000);
    assert.deepEqual(written.map((o) => [o.id, o.class, o.runMs]), [[71, 'success', 30000]]);
    await until('the job no longer kept', () => h.open()?.length === 0, 5000);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});
