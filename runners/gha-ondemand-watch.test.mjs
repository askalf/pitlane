// node --test runners/gha-ondemand-watch.test.mjs
//
// The dispatcher itself, started the way its unit starts it. On a host no webhook delivery reaches:
// a row takes a job, and the job's record is on disk before the next poll; the job ends, and its
// outcome is on disk. On a host whose webhook covers one of two repositories: the other one's jobs
// are still watched and asked about, and the covered one's are not. While a repository's listing
// fails, its ended job is not asked about and stays kept. A job no listing shows in progress is
// found finished among the newest runs, by the registration of the row that took it: by a search
// the watch starts while the row holds it, or by a tick's. So is the job of a row that had a worker
// at two looks under a new registration, and one taken while the first listing is on its way; and
// one repository's search does not wait for another's, and between ticks only a repository whose
// row still holds its job is searched. A row a webhook gave a job stays counted, and is given to
// no second job, across the tick whose listing misses that job, until a delivery says the job has
// its runner or 15 s have passed; a start that waited for its slot is made then, with no poll in
// between. A job a delivery says has started is given no second row, and the row that has it holds
// its slot before its worker is seen. A pool entry a row has claimed is
// not written again. systemctl and GitHub are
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
import { describe, test } from 'node:test';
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
// A row with a file of its name under FAKE_STOPPED is a stopped unit: inactive, in no cgroup. A start takes
// FAKE_START_SECS and leaves the unit as it was.
const SYSTEMCTL = `#!/bin/sh
[ "$1" = start ] && sleep "\${FAKE_START_SECS:-0}"
[ "$1" = show ] || exit 0
shift 3
for u in "$@"; do
  n=\${u#*@}; n=\${n%.service}
  if [ -n "$FAKE_STOPPED" ] && [ -e "$FAKE_STOPPED/$n" ]; then printf 'Id=%s\\nActiveState=inactive\\nControlGroup=\\n\\n' "$u"
  else printf 'Id=%s\\nActiveState=active\\nControlGroup=/t/%s\\n\\n' "$u" "$n"; fi
done
`;

// GitHub's answers come from a file the test rewrites, one set per repository: runs by their status,
// one run's jobs, and one job by its id. The second page of a run's jobs answers only once the set
// holds `rest`: a long run's later pages, still to come while the test reads the first job's record.
// The runs asked for with no status are the set's `newest`, none when it has none.
// The runs asked for by their status answer only once the set no longer holds `slow`.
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
  while (u.pathname.endsWith('/runs') && u.searchParams.get('status') && read().slow) await new Promise((r) => setTimeout(r, 100));
  const a = read();
  const body = a.denied ? null : later ? a.rest : u.pathname.endsWith('/jobs') ? a.jobs : parts.at(-2) === 'jobs' ? a.job : a[u.searchParams.get('status') ?? 'newest'] ?? { workflow_runs: [] };
  return { ok: Boolean(body), status: body ? 200 : 404, headers: { get: () => null }, json: async () => body };
};
`;

const NO_RUNS = { queued: { workflow_runs: [] }, in_progress: { workflow_runs: [] } };
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const label = (row) => row.replace(/-e\d+$/, '');

/**
 * A host for one test: `rows` maps each row to its repository (or, a pool row, its owner) and its registration. The dispatcher
 * is started on it with `extra` in its environment, and GitHub answering `first` (no runs when not
 * given); the worker is a process whose command line names Runner.Worker, as a runner's job process does.
 * `waited` is the jobs whose waits are on file from before it started.
 */
function host(t, rows, extra = {}, first = null, waited = []) {
  const base = mkdtempSync(join(tmpdir(), 'ondemand-watch-'));
  const p = (...a) => join(base, ...a);
  for (const d of ['bin', 'run/regs', 'park', 'state']) mkdirSync(p(d), { recursive: true });
  let manifest = '';
  for (const [name, { repo, pool, reg }] of Object.entries(rows)) {
    for (const d of [`rows/${name}`, `cg/t/${name}`]) mkdirSync(p(d), { recursive: true });
    writeFileSync(p('run', 'regs', name), `${reg}\n`);
    writeFileSync(p(`cg/t/${name}/cgroup.procs`), '');
    manifest += `${name}  ${pool ? `pool:${pool}` : `repo:${repo}`}  exec  gha-exec  /srv/gha/${name}  self-hosted,Linux,X64,${label(name)}  ephemeral\n`;
  }
  writeFileSync(p('manifest'), manifest);
  writeFileSync(p('token.env'), 'GITHUB_TOKEN=stand-in\n');
  writeFileSync(p('bin', 'systemctl'), SYSTEMCTL);
  chmodSync(p('bin', 'systemctl'), 0o755);
  writeFileSync(p('github.mjs'), GITHUB);
  const answer = (doc) => { writeFileSync(p('github.json.tmp'), JSON.stringify(doc)); renameSync(p('github.json.tmp'), p('github.json')); };
  answer(first ?? Object.fromEntries(Object.values(rows).map(({ repo }) => [repo, NO_RUNS])));

  if (waited.length) writeFileSync(p('run', 'waits.jsonl'), waited.map((e) => `${JSON.stringify(e)}\n`).join(''));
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

// Each test has a host, a dispatcher and a port of its own and mostly waits, so several run side by side.
describe('the dispatcher on a fake host', { concurrency: 6 }, () => {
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

test('access lost and restored: while the repository answers 404 to its listing, its ended job is not asked about and stays kept, though its row holds a new registration when the next worker appears; once a tick lists it again, the job\'s outcome is asked for and written', LINUX, async (t) => {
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
    // The job ends while the token cannot see the repository, and its row registers again: the job
    // is one to ask about from then on. The second row's worker ticks the dispatcher, and until
    // that tick the last listing that answered is the one from before the access was lost.
    last = ticked();
    h.letsGo('app-exec-e1');
    writeFileSync(p('run', 'regs', 'app-exec-e1'), '503\n');
    h.answer({ 'example/app': { denied: true } });
    h.takes('app-exec-e2');
    await nextTick('the tick whose listing fails', last);
    await new Promise((r) => setTimeout(r, 1500));
    assert.match(h.out, /example\/app: GitHub 404 on /);
    assert.deepEqual(h.open().map((j) => j.id), [71]);
    assert.deepEqual(h.outcomes(), []);
    assert.deepEqual(h.asked().filter((path) => path.endsWith('/actions/jobs/71')), []);
    // Access is back. The first row's new listener takes a job, which ticks the dispatcher.
    h.answer({ 'example/app': { ...NO_RUNS, job: finished(job, startedAt) } });
    h.takes('app-exec-e1');
    const written = await until("the job's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, (POLL_SEC - 10) * 1000);
    assert.deepEqual(written.map((o) => [o.id, o.class, o.runMs]), [[71, 'success', 30000]]);
    await until('the job no longer kept', () => h.open()?.length === 0, 5000);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('a job no listing shows in progress: a row takes a job while GitHub lists no run; the job is looked for while the row holds it and found finished among the newest runs, by the row\'s registration, and its wait is written; the looking then stops, and once the row lets the job go its outcome is written, once', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'app-exec-e2': { repo: 'example/app', reg: 502 } });
  const { p } = h;
  const ticked = () => statSync(p('run', 'dispatcher.json')).mtimeMs;
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    // The row takes a job. The tick that follows lists nothing: GitHub does not show the job yet.
    const last = ticked();
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    h.takes('app-exec-e1');
    await until("the job's tick", () => ticked() > last, (POLL_SEC - 10) * 1000);
    assert.deepEqual(h.waits(), []);
    // GitHub now has the job's run among its newest, finished, with another runner's job in it.
    // No row took a job since and the next poll is far: only a search made because the row still
    // holds the job reads it.
    const job = finished(listed(71, 9001, 'app-exec-e1', 501, startedAt), startedAt);
    const other = finished(listed(72, 9001, 'app-exec-e9', 509, startedAt), startedAt);
    h.answer({ 'example/app': { ...NO_RUNS, newest: { workflow_runs: [{ id: 9001, status: 'completed', updated_at: iso(startedAt + 30000) }] }, jobs: { jobs: [other, job] }, job } });
    await until("the job's wait", () => h.waits().length > 0, (POLL_SEC - 10) * 1000);
    assert.deepEqual(h.waits().map((w) => [w.job, w.runner, w.waitMs]), [[71, 'app-exec-e1', 4000]]);
    // The job is found: nothing more is asked for while the row still holds it, and its outcome
    // waits. The search that found it has a moment to end.
    await new Promise((r) => setTimeout(r, 1500));
    const asked = h.asked().length;
    await new Promise((r) => setTimeout(r, 5000));
    assert.equal(h.asked().length, asked, 'a found job is not looked for again');
    assert.deepEqual(h.outcomes(), []);
    // The row lets the job go and registers again. The second row's worker ticks the dispatcher.
    h.letsGo('app-exec-e1');
    writeFileSync(p('run', 'regs', 'app-exec-e1'), '503\n');
    h.takes('app-exec-e2');
    const written = await until("the job's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, (POLL_SEC - 10) * 1000);
    assert.deepEqual(written.map((o) => [o.id, o.runner, o.class, o.runMs]), [[71, 'app-exec-e1', 'success', 30000]]);
    await until('the job no longer kept', () => h.open()?.length === 0, 5000);
    // The second row's job is looked for in the same run every second: the found job stays written once.
    await new Promise((r) => setTimeout(r, 5000));
    assert.equal(h.waits().length, 1);
    assert.equal(h.outcomes().length, 1);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('a job over before any search finds it: its row lets it go while GitHub lists no run, and nothing looks for it until a tick; that tick\'s search finds it finished and writes its wait, and the next tick\'s round asks how it ended', LINUX, async (t) => {
  const SECRET = 'a-stand-in-secret';
  const port = await freePort();
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'lib-exec-e1': { repo: 'example/lib', reg: 601 } }, { HOOK_SECRET: SECRET, HOOK_PORT: String(port) });
  const { p } = h;
  const ticked = () => statSync(p('run', 'dispatcher.json')).mtimeMs;
  // A signed `queued` delivery for the other repository: it ticks the dispatcher, and no row takes a job for it.
  const deliver = async (id) => {
    const body = JSON.stringify({ action: 'queued', repository: { full_name: 'example/lib' }, workflow_job: { id, labels: ['self-hosted', 'Linux', 'X64', 'lib-exec'] } });
    const res = await fetch(`http://127.0.0.1:${port}/pitlane`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-github-event': 'workflow_job', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
    });
    return res.status;
  };
  const tickBy = async (id) => {
    const last = ticked();
    assert.equal(await deliver(id), 202);
    await until(`the tick of delivery ${id}`, () => ticked() > last, 10000);
  };
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    await tickBy(900);
    // The row takes a job, the tick that follows lists nothing, and the job is over.
    const last = ticked();
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    h.takes('app-exec-e1');
    await until("the job's tick", () => ticked() > last, 10000);
    h.letsGo('app-exec-e1');
    await new Promise((r) => setTimeout(r, 2500));
    // GitHub now has the run, finished. No row holds a job and the poll is far: nothing looks.
    const job = finished(listed(71, 9001, 'app-exec-e1', 501, startedAt), startedAt);
    h.answer({ 'example/app': { ...NO_RUNS, newest: { workflow_runs: [{ id: 9001, status: 'completed', updated_at: iso(startedAt + 30000) }] }, jobs: { jobs: [job] }, job }, 'example/lib': NO_RUNS });
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(h.waits(), []);
    // A tick: its search finds the job and writes its wait. That tick's round had picked its jobs already.
    await tickBy(901);
    await until("the job's wait", () => h.waits().length > 0, 10000);
    assert.deepEqual(h.waits().map((w) => [w.job, w.runner, w.waitMs]), [[71, 'app-exec-e1', 4000]]);
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(h.outcomes(), []);
    // The next tick's round asks how it ended.
    await tickBy(902);
    const written = await until("the job's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, 10000);
    assert.deepEqual(written.map((o) => [o.id, o.runner, o.class, o.runMs]), [[71, 'app-exec-e1', 'success', 30000]]);
    await until('the job no longer kept', () => h.open()?.length === 0, 5000);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('a row with a worker at two looks under a new registration: the job it took in between is looked for too, and found', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } });
  const { p } = h;
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    const first = finished(listed(71, 9001, 'app-exec-e1', 501, startedAt), startedAt);
    const runs = (...ids) => ({ workflow_runs: ids.map((id) => ({ id, status: 'completed', updated_at: iso(startedAt + 30000) })) });
    h.answer({ 'example/app': { ...NO_RUNS, newest: runs(9001), jobs: { jobs: [first] }, job: first } });
    h.takes('app-exec-e1');
    await until("the first job's wait", () => h.waits().length === 1, (POLL_SEC - 10) * 1000);
    // The row ends that job, registers again and takes the next, and no look sees it without a
    // worker: the worker's file is not touched, only the registration changes.
    const second = finished(listed(73, 9002, 'app-exec-e1', 503, startedAt), startedAt);
    h.answer({ 'example/app': { ...NO_RUNS, newest: runs(9002, 9001), jobs: { jobs: [first, second] }, job: first } });
    writeFileSync(p('run', 'regs', 'app-exec-e1'), '503\n');
    await until("the second job's wait", () => h.waits().length === 2, (POLL_SEC - 10) * 1000);
    assert.deepEqual(h.waits().map((w) => [w.job, w.runner, w.waitMs]), [[71, 'app-exec-e1', 4000], [73, 'app-exec-e1', 4000]]);
    // The first job's registration is gone from its row: a tick's round asks how it ended.
    const written = await until("the first job's outcome", () => { const o = h.outcomes(); return o.length ? o : null; }, (POLL_SEC - 10) * 1000);
    assert.deepEqual(written.map((o) => [o.id, o.runner, o.class]), [[71, 'app-exec-e1', 'success']]);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('a row takes a job and lets it go while the first listing after a start is still on its way: the job is looked for once that listing is in, and found', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } }, {}, { 'example/app': { ...NO_RUNS, slow: true } });
  const { p } = h;
  try {
    await until('the first listing asked for', () => existsSync(p('github.json.asked')), 20000);
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    h.takes('app-exec-e1');
    await new Promise((r) => setTimeout(r, 2500));
    h.letsGo('app-exec-e1');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(existsSync(p('run', 'dispatcher.json')), false, 'the first tick is still listing');
    // The listing answers, with no run in progress; the job's run is among the newest, finished.
    const job = finished(listed(71, 9001, 'app-exec-e1', 501, startedAt), startedAt);
    h.answer({ 'example/app': { ...NO_RUNS, newest: { workflow_runs: [{ id: 9001, status: 'completed', updated_at: iso(startedAt + 30000) }] }, jobs: { jobs: [job] }, job } });
    await until("the job's wait", () => h.waits().length > 0, 15000);
    assert.deepEqual(h.waits().map((w) => [w.job, w.runner, w.waitMs]), [[71, 'app-exec-e1', 4000]]);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('two repositories: the search of one, still waiting on a page GitHub has not answered, does not hold the search of the other', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'lib-exec-e1': { repo: 'example/lib', reg: 601 } });
  const { p } = h;
  const appJobs = () => h.asked().filter((path) => path === '/repos/example/app/actions/runs/9001/jobs').length;
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    // The first repository's run is in progress with a full first page of other runners' jobs:
    // the search for its row's job asks for the second page, which does not answer.
    const app = {
      ...NO_RUNS, newest: { workflow_runs: [{ id: 9001, status: 'in_progress', updated_at: iso(startedAt) }] },
      jobs: { jobs: Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, run_id: 9001, run_attempt: 1, runner_id: null, status: 'queued', labels: ['ubuntu-latest'], runner_name: null, created_at: iso(startedAt - 4000), started_at: null })) },
    };
    h.answer({ 'example/app': app, 'example/lib': NO_RUNS });
    h.takes('app-exec-e1');
    await until("the first repository's second page asked for", () => appJobs() === 2, (POLL_SEC - 10) * 1000);
    // The second repository's row takes a job, found finished among its newest runs.
    const job = finished(listed(81, 9002, 'lib-exec-e1', 601, startedAt), startedAt);
    h.answer({ 'example/app': app, 'example/lib': { ...NO_RUNS, newest: { workflow_runs: [{ id: 9002, status: 'completed', updated_at: iso(startedAt + 30000) }] }, jobs: { jobs: [job] }, job } });
    h.takes('lib-exec-e1');
    await until("the second repository's wait", () => h.waits().length > 0, 10000);
    assert.deepEqual(h.waits().map((w) => [w.job, w.runner, w.waitMs]), [[81, 'lib-exec-e1', 4000]]);
    assert.equal(appJobs(), 2, "the first repository's search is still waiting, and was not started again");
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

test('two repositories: between ticks only the one whose row still holds a job being looked for is searched; the other, whose row has let its job go, waits for a tick', LINUX, async (t) => {
  const h = host(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'lib-exec-e1': { repo: 'Example/Lib', reg: 601 } });
  const { p } = h;
  const ticked = () => statSync(p('run', 'dispatcher.json')).mtimeMs;
  const asked = (repo) => h.asked().filter((path) => path.startsWith(`/repos/${repo}/`)).length;
  try {
    await until('the first tick', () => existsSync(p('run', 'dispatcher.json')), 20000);
    // The first repository's row takes a job GitHub never shows, and lets it go: still looked for.
    let last = ticked();
    h.takes('app-exec-e1');
    await until("the first job's tick", () => ticked() > last, (POLL_SEC - 10) * 1000);
    h.letsGo('app-exec-e1');
    await new Promise((r) => setTimeout(r, 2500));
    // The second repository's row takes one GitHub does not show either, and holds it.
    last = ticked();
    h.takes('lib-exec-e1');
    await until("the second job's tick", () => ticked() > last, (POLL_SEC - 10) * 1000);
    // That tick's own searches have a moment to end. The next poll is far.
    await new Promise((r) => setTimeout(r, 1500));
    const [app, lib] = [asked('example/app'), asked('Example/Lib')];
    await new Promise((r) => setTimeout(r, 5000));
    assert.equal(asked('example/app'), app, 'the repository whose row let its job go is not asked about between ticks');
    assert.ok(asked('Example/Lib') >= lib + 3, `the repository whose row holds its job is searched about once a second (${asked('Example/Lib') - lib} requests in 5 s)`);
  } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
});

/**
 * A host with a webhook: `deliver(action, id, repo, more)` sends a signed delivery for a self-hosted job of
 * example/<repo> (its labels <repo>-exec) and answers the status. `stopped` names the rows whose unit is stopped.
 */
async function hooked(t, rows, stopped, extra = {}, waited = []) {
  const SECRET = 'a-stand-in-secret';
  const port = await freePort();
  const off = mkdtempSync(join(tmpdir(), 'ondemand-stopped-'));
  for (const name of stopped) writeFileSync(join(off, name), '');
  const h = host(t, rows, { HOOK_SECRET: SECRET, HOOK_PORT: String(port), FAKE_STOPPED: off, ...extra }, null, waited);
  h.deliver = async (action, id, repo, more = {}) => {
    const body = JSON.stringify({ action, repository: { full_name: `example/${repo}` }, workflow_job: { id, labels: jobLabels(repo), ...more } });
    const res = await fetch(`http://127.0.0.1:${port}/pitlane`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-github-event': 'workflow_job', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
    });
    return res.status;
  };
  /** The row's unit stops, and the dispatcher is not told. */
  h.stops = (row) => writeFileSync(join(off, row), '');
  h.started = (id, repo, runner) => {
    const at = Math.floor(Date.now() / 1000) * 1000;
    return h.deliver('in_progress', id, repo, { run_id: 9000 + id, run_attempt: 1, runner_id: 501, runner_name: runner, created_at: iso(at - 2000), started_at: iso(at) });
  };
  h.ended = (id, repo, runner) => {
    const at = Math.floor(Date.now() / 1000) * 1000;
    return h.deliver('completed', id, repo, { run_id: 9000 + id, run_attempt: 1, runner_id: 501, runner_name: runner, conclusion: 'success', steps: [], created_at: iso(at - 4000), started_at: iso(at - 2000), completed_at: iso(at) });
  };
  h.doc = () => JSON.parse(readFileSync(h.p('run', 'dispatcher.json'), 'utf8'));
  h.starts = () => h.doc().events.filter((e) => e.kind === 'start').map((e) => e.row);
  // The tick a queued delivery starts: the state file written after it.
  h.queues = async (id, repo) => {
    const ticked = () => statSync(h.p('run', 'dispatcher.json')).mtimeMs;
    const before = ticked();
    assert.equal(await h.deliver('queued', id, repo), 202);
    await until('the tick after the delivery', () => ticked() > before, 10000);
    return h.doc();
  };
  await until('the first tick', () => existsSync(h.p('run', 'dispatcher.json')), 20000);
  return h;
}
const jobLabels = (repo) => ['self-hosted', 'Linux', 'X64', `${repo}-exec`];
/** Runs a test's steps, with the dispatcher's output on a failure. */
async function shown(h, steps) {
  try { await steps(); } catch (err) {
    err.message += `\n--- dispatcher output ---\n${h.out}`;
    throw err;
  }
}

test('a webhook\'s job the listing misses: the warm row it was given stays counted across the tick, the same delivery again starts nothing, a second job is given the stopped row, and the warm row holds its slot until the job has ended', LINUX, async (t) => {
  // app's first row is warm and idle, its second stopped; lib's row is an idle listener, one slot of three.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'app-exec-e2': { repo: 'example/app', reg: 502 }, 'lib-exec-e1': { repo: 'example/lib', reg: 601 } },
    ['app-exec-e2'], { WARM: 'app-exec-e1', EXEC_CAP: '3' });
  await shown(h, async () => {
    assert.equal(h.doc().load, 1, 'lib\'s idle listener; a warm idle row holds no slot');
    // GitHub lists no run for the whole test: every listing misses the jobs the deliveries announce.
    assert.equal((await h.queues(900, 'app')).load, 2, 'the warm row is promised to job 900, which no listing shows');
    assert.deepEqual(h.starts(), []);
    // The same delivery again: the job has its row.
    assert.equal((await h.queues(900, 'app')).load, 2);
    assert.deepEqual(h.starts(), []);
    // A second job of the repository: the warm row is taken, so the stopped row is started for it.
    assert.equal((await h.queues(901, 'app')).load, 3);
    assert.deepEqual(h.starts(), ['app-exec-e2']);
    // Job 900 is in progress on the warm row, where no worker shows: the row holds its slot until the job has ended.
    assert.equal(await h.started(900, 'app', 'app-exec-e1'), 200);
    assert.equal((await h.queues(901, 'app')).load, 3);
    assert.equal(await h.ended(900, 'app', 'app-exec-e1'), 200);
    assert.equal((await h.queues(901, 'app')).load, 2, 'lib\'s listener and the row started for job 901');
    assert.deepEqual(h.starts(), ['app-exec-e2']);
  });
});

// Two slots: lib's row has a worker for the whole test, and app's row is promised to a job no listing shows. tool's
// row is stopped, and its job waits on the cap until that promise is over; GitHub lists it unless `listed` is false.
async function heldByAPromise(t, { listed: shows = true, stopped = [], extra = { WARM: 'app-exec-e1' } } = {}) {
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'lib-exec-e1': { repo: 'example/lib', reg: 601 }, 'tool-exec-e1': { repo: 'example/tool', reg: 701 } },
    ['tool-exec-e1', ...stopped], { EXEC_CAP: '2', ...extra });
  h.takes('lib-exec-e1');
  await until('lib\'s job seen', () => h.doc().rows.find((r) => r.name === 'lib-exec-e1').busy, 10000);
  const promisedAt = Date.now();
  await h.queues(900, 'app');
  const list = () => h.answer({ 'example/app': NO_RUNS, 'example/lib': NO_RUNS, 'example/tool': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9910 }] }, jobs: { jobs: [{ id: 910, status: 'queued', labels: jobLabels('tool') }] } } });
  if (shows) list();
  const d = await h.queues(910, 'tool');
  assert.deepEqual([d.load, d.held, h.starts().includes('tool-exec-e1')], [2, shows ? 1 : 0, false], 'lib\'s job and the promised row: tool\'s job waits');
  // How long after app's delivery tool's row was started.
  const toolAfter = async (ms) => {
    const start = () => h.doc().events.find((e) => e.kind === 'start' && e.row === 'tool-exec-e1');
    return (await until('tool\'s start', start, ms)).at - promisedAt;
  };
  return { h, list, toolAfter };
}

test('a promise no delivery and no listing ends is over after 15 s: the start that waited for its slot is made then, before the next poll', LINUX, async (t) => {
  const { h, toolAfter } = await heldByAPromise(t);
  await shown(h, async () => {
    const ms = await toolAfter(25000);
    assert.ok(ms >= 15000 && ms < 17000, `started ${ms} ms after the delivery`);
    assert.deepEqual(h.starts(), ['tool-exec-e1']);
  });
});

test('the 15 s are counted from the delivery, not from the end of the start it made', LINUX, async (t) => {
  // app's row is stopped: the delivery starts it, which takes 3 s, and it never comes up.
  const { h, toolAfter } = await heldByAPromise(t, { stopped: ['app-exec-e1'], extra: { MODE: 'on', FAKE_START_SECS: '3' } });
  await shown(h, async () => {
    const ms = await toolAfter(25000);
    assert.ok(ms >= 15000 && ms < 17000, `started ${ms} ms after the delivery`);
  });
});

test('a promised job that starts on another runner: the start that waited for the promised row\'s slot is made at the delivery that says so, though no listing showed its job before', LINUX, async (t) => {
  const { h, list, toolAfter } = await heldByAPromise(t, { listed: false });
  await shown(h, async () => {
    list();
    assert.equal(await h.started(900, 'app', 'elsewhere'), 200);
    const ms = await toolAfter(6000);
    assert.ok(ms < 15000, `started ${ms} ms after the queued delivery`);
    assert.deepEqual(h.starts(), ['tool-exec-e1']);
  });
});

test('a promised job whose completed delivery comes with no in_progress one before it: the start that waited is made at that delivery', LINUX, async (t) => {
  const { h, list, toolAfter } = await heldByAPromise(t, { listed: false });
  await shown(h, async () => {
    list();
    assert.equal(await h.ended(900, 'app', 'app-exec-e1'), 200);
    const ms = await toolAfter(6000);
    assert.ok(ms < 15000, `started ${ms} ms after the queued delivery`);
  });
});

test('a job a delivery says has started is given no second row, by a queued delivery sent again or by a tick whose listing still shows it queued', LINUX, async (t) => {
  // app's first row is warm and idle, its second stopped, and there is no cap in the way.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'app-exec-e2': { repo: 'example/app', reg: 502 } }, ['app-exec-e2'], { WARM: 'app-exec-e1' });
  await shown(h, async () => {
    // GitHub's listing shows job 900 queued for the whole test, as one read just before it started does.
    h.answer({ 'example/app': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs: [{ id: 900, status: 'queued', labels: jobLabels('app') }] } } });
    const d = await h.queues(900, 'app');
    assert.deepEqual([d.queued.map((j) => j.id), h.starts()], [[900], []], 'listed, and promised the warm row');
    // It starts there. Its queued delivery comes again before the next tick, and that tick lists it as queued.
    h.takes('app-exec-e1');
    assert.equal(await h.started(900, 'app', 'app-exec-e1'), 200);
    const again = await h.queues(900, 'app');
    assert.deepEqual([again.rows.find((r) => r.name === 'app-exec-e1').busy, again.queued.map((j) => j.id), h.starts()], [true, [900], []]);
    // A job of its own is still given the stopped row.
    await h.queues(901, 'app');
    assert.deepEqual(h.starts(), ['app-exec-e2']);
  });
});

test('a delivery just after its row went down: the row is promised as the last tick saw it, and started by the tick that reads it stopped, not 15 s later', LINUX, async (t) => {
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } }, []);
  await shown(h, async () => {
    h.answer({ 'example/app': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs: [{ id: 900, status: 'queued', labels: jobLabels('app') }] } } });
    h.stops('app-exec-e1');
    // The tick the delivery starts is the one that starts the row.
    await h.queues(900, 'app');
    assert.deepEqual(h.starts(), ['app-exec-e1']);
  });
});

test('a pool entry another row claimed is not written again when the row the job was promised goes down', LINUX, async (t) => {
  // app's own row has a job. Both pool rows are up with no claim, as they are while they look for an entry.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'pool-e1': { pool: 'example', reg: 801 }, 'pool-e2': { pool: 'example', reg: 802 } }, []);
  const queue = (...a) => h.p('run', 'pool-queue', ...a);
  await shown(h, async () => {
    h.takes('app-exec-e1');
    await until('app\'s job seen', () => h.doc().rows.find((r) => r.name === 'app-exec-e1').busy, 10000);
    const app = { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs: [{ id: 900, status: 'queued', labels: jobLabels('app') }] } };
    h.answer({ 'example/app': { ...app, slow: true } });
    const { at } = h.doc();
    assert.equal(await h.deliver('queued', 900, 'app'), 202);
    assert.deepEqual(readdirSync(queue()), ['900']);
    // The first row had looked a moment before, and parks itself. The second finds the entry.
    h.stops('pool-e1');
    renameSync(queue('900'), queue('.pool-e2'));
    h.answer({ 'example/app': app });
    await until('the tick that lists the job', () => h.doc().at > at, 10000);
    assert.deepEqual([h.doc().queued.map((j) => [j.id, j.pool]), h.starts(), readdirSync(queue())], [[[900, true]], [], ['.pool-e2']]);
  });
});

test('a pool row that claimed a job\'s entry and was given another job: the row started in its place finds the entry written again', LINUX, async (t) => {
  // app's own row has a job. One pool row is up and looks for an entry, and the other is stopped.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'pool-e1': { pool: 'example', reg: 801 }, 'pool-e2': { pool: 'example', reg: 802 } }, ['pool-e2']);
  const queue = (...a) => h.p('run', 'pool-queue', ...a);
  await shown(h, async () => {
    h.takes('app-exec-e1');
    await until('app\'s job seen', () => h.doc().rows.find((r) => r.name === 'app-exec-e1').busy, 10000);
    const app = { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs: [{ id: 900, status: 'queued', labels: jobLabels('app') }] } };
    h.answer({ 'example/app': { ...app, slow: true } });
    const { at } = h.doc();
    assert.equal(await h.deliver('queued', 900, 'app'), 202);
    renameSync(queue('900'), queue('.pool-e1'));
    h.takes('pool-e1');
    h.answer({ 'example/app': app });
    await until('the tick that lists the job', () => h.doc().at > at, 10000);
    assert.deepEqual([h.starts(), readdirSync(queue()).sort()], [['pool-e2'], ['.pool-e1', '900']]);
  });
});

test('a pool row that claimed an entry after its last job, which a listing still shows: the entry is not written again', LINUX, async (t) => {
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'pool-e1': { pool: 'example', reg: 801 }, 'pool-e2': { pool: 'example', reg: 802 } }, ['pool-e2']);
  const queue = (...a) => h.p('run', 'pool-queue', ...a);
  await shown(h, async () => {
    h.takes('app-exec-e1');
    await until('app\'s job seen', () => h.doc().rows.find((r) => r.name === 'app-exec-e1').busy, 10000);
    // The listing: job 900 is queued, and job 890, which pool-e1 has finished, is in progress there.
    const jobs = [{ id: 900, status: 'queued', labels: jobLabels('app') }, { ...listed(890, 9900, 'pool-e1', 800, Date.now() - 20000), labels: jobLabels('app') }];
    const app = { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs } };
    h.answer({ 'example/app': { ...app, slow: true } });
    const { at } = h.doc();
    assert.equal(await h.deliver('queued', 900, 'app'), 202);
    renameSync(queue('900'), queue('.pool-e1'));
    h.answer({ 'example/app': app });
    await until('the tick that lists the job', () => h.doc().at > at, 10000);
    assert.deepEqual([h.doc().rows.find((r) => r.name === 'pool-e1').busy, readdirSync(queue())], [true, ['.pool-e1']]);
  });
});

test('a job that starts while a tick\'s listing is out: that tick reads its row before the worker is seen, and the row keeps the one slot', LINUX, async (t) => {
  // One slot. app's warm row is promised to job 900; tool's row is stopped.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'tool-exec-e1': { repo: 'example/tool', reg: 701 } }, ['tool-exec-e1'], { WARM: 'app-exec-e1', EXEC_CAP: '1' });
  await shown(h, async () => {
    await h.queues(900, 'app');
    const app = { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs: [{ id: 900, status: 'queued', labels: jobLabels('app') }] } };
    const tool = { ...NO_RUNS, queued: { workflow_runs: [{ id: 9910 }] }, jobs: { jobs: [{ id: 910, status: 'queued', labels: jobLabels('tool') }] } };
    h.answer({ 'example/app': { ...app, slow: true }, 'example/tool': tool });
    const asked = h.asked().length;
    const before = h.doc().at;
    assert.equal(await h.deliver('queued', 900, 'app'), 202);
    await until('the next tick\'s listing', () => h.asked().length > asked, 10000);
    // The delivery comes while GitHub has not answered; no worker shows on the row for the rest of the test.
    assert.equal(await h.started(900, 'app', 'app-exec-e1'), 200);
    h.answer({ 'example/app': app, 'example/tool': tool });
    await until('that tick', () => h.doc().at > before, 10000);
    // The tick lists job 900 as queued, reads its row idle, and holds tool's job: the slot is taken.
    const d = h.doc();
    assert.deepEqual([d.queued.map((j) => j.id).sort(), d.rows.find((r) => r.name === 'app-exec-e1').busy, d.load, d.held, h.starts()], [[900, 910], false, 1, 1, []]);
    // Nor does the webhook of another job of tool's, which no listing shows, find it free. It is once job 900 has ended.
    assert.equal((await h.queues(911, 'tool')).load, 1);
    assert.deepEqual(h.starts(), []);
    assert.equal(await h.ended(900, 'app', 'app-exec-e1'), 200);
    await until('tool\'s start', () => h.starts().length, 6000);
    assert.deepEqual(h.starts(), ['tool-exec-e1']);
  });
});

test('a job turned away at the cap whose repository\'s listing fails is looked at when the job in its slot ends, not at the next poll', LINUX, async (t) => {
  // One slot. Job 900 runs on app's warm row; tool's row is stopped, and GitHub answers nothing for tool.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'tool-exec-e1': { repo: 'example/tool', reg: 701 } }, ['tool-exec-e1'], { WARM: 'app-exec-e1', EXEC_CAP: '1' });
  await shown(h, async () => {
    h.answer({ 'example/app': NO_RUNS, 'example/tool': { denied: true } });
    await h.queues(900, 'app');
    h.takes('app-exec-e1');
    assert.equal(await h.started(900, 'app', 'app-exec-e1'), 200);
    const d = await h.queues(910, 'tool');
    assert.deepEqual([d.load, d.held, h.starts()], [1, 0, []]);
    // Longer than a listing that answers has to show a job. No tick is asked for while tool does not answer, and the
    // one a delivery starts says nothing about its job.
    await new Promise((r) => setTimeout(r, 16000));
    assert.equal(h.doc().at, d.at);
    assert.deepEqual([(await h.queues(900, 'app')).held, h.starts()], [0, []]);
    h.answer({ 'example/app': NO_RUNS, 'example/tool': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9910 }] }, jobs: { jobs: [{ id: 910, status: 'queued', labels: jobLabels('tool') }] } } });
    h.letsGo('app-exec-e1');
    assert.equal(await h.ended(900, 'app', 'app-exec-e1'), 200);
    await until('tool\'s start', () => h.starts().length, 6000);
    assert.deepEqual(h.starts(), ['tool-exec-e1']);
  });
});

test('a job whose promised row another job took, and that the listing misses, is looked for again in seconds, not at the next poll', LINUX, async (t) => {
  // lib's first row is warm and promised to job 910, and its second is stopped. No cap.
  const h = await hooked(t, { 'lib-exec-e1': { repo: 'example/lib', reg: 601 }, 'lib-exec-e2': { repo: 'example/lib', reg: 602 } }, ['lib-exec-e2'], { WARM: 'lib-exec-e1' });
  await shown(h, async () => {
    await h.queues(910, 'lib');
    // GitHub gives the warm row another job, and the tick that reads it busy lists neither.
    h.takes('lib-exec-e1');
    assert.equal(await h.started(911, 'lib', 'lib-exec-e1'), 200);
    const lost = await h.queues(911, 'lib');
    assert.deepEqual([lost.held, h.starts()], [0, []]);
    h.answer({ 'example/lib': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9910 }] }, jobs: { jobs: [{ id: 910, status: 'queued', labels: jobLabels('lib') }] } } });
    await until('lib\'s second row', () => h.starts().length, 9000);
    const { at } = h.doc().events.find((e) => e.kind === 'start');
    assert.deepEqual(h.starts(), ['lib-exec-e2']);
    // Before the promise's own 15 s are over, too.
    assert.ok(at - lost.at < 9000, `started ${at - lost.at} ms after the row was lost`);
  });
});

test('a delivery that spells the repository in another case than the manifest starts its row, before the listing', LINUX, async (t) => {
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } }, ['app-exec-e1']);
  await shown(h, async () => {
    // No listing shows the job at any time.
    await h.queues(900, 'App');
    assert.deepEqual(h.starts(), ['app-exec-e1']);
  });
  // Its entry for the pool names it as the manifest does: the mint step compares the owner as it is written.
  const p = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'pool-e1': { pool: 'example', reg: 801 } }, ['pool-e1']);
  await shown(p, async () => {
    p.takes('app-exec-e1');
    await until('app\'s job seen', () => p.doc().rows.find((r) => r.name === 'app-exec-e1').busy, 10000);
    assert.equal(await p.deliver('queued', 901, 'App'), 202);
    assert.match(readFileSync(p.p('run', 'pool-queue', '901'), 'utf8'), /^repo:example\/app /);
  });
});

test('a job of a repository the manifest drops is not looked for again', LINUX, async (t) => {
  // One slot, taken; tool's job is turned away and no listing shows it.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'tool-exec-e1': { repo: 'example/tool', reg: 701 } }, ['tool-exec-e1'], { WARM: 'app-exec-e1', EXEC_CAP: '1' });
  await shown(h, async () => {
    h.takes('app-exec-e1');
    await until('app\'s job seen', () => h.doc().rows.find((r) => r.name === 'app-exec-e1').busy, 10000);
    await h.queues(910, 'tool');
    writeFileSync(h.p('manifest'), readFileSync(h.p('manifest'), 'utf8').split('\n').filter((l) => !l.startsWith('tool-')).join('\n'));
    await until('the tick without tool', () => h.doc().rows.length === 1, 9000);
    const { at } = h.doc();
    await new Promise((r) => setTimeout(r, 6500));
    assert.equal(h.doc().at, at);
  });
});

test('a look asked for is not made when a tick that began before it was due finds nothing to look for', LINUX, async (t) => {
  // One slot, held by lib's idle listener, and tool's job waits for it: the tick asks for a look in 5 s.
  const h = await hooked(t, { 'lib-exec-e1': { repo: 'example/lib', reg: 601 }, 'tool-exec-e1': { repo: 'example/tool', reg: 701 } }, ['tool-exec-e1'], { EXEC_CAP: '1' });
  await shown(h, async () => {
    const tool = { ...NO_RUNS, queued: { workflow_runs: [{ id: 9910 }] }, jobs: { jobs: [{ id: 910, status: 'queued', labels: jobLabels('tool') }] } };
    h.answer({ 'example/lib': NO_RUNS, 'example/tool': tool });
    const { at: first, held } = await h.queues(910, 'tool');
    assert.equal(held, 1);
    // Each tick asks for tool's runs twice, the queued ones and those in progress.
    const listings = () => h.asked().filter((path) => path === '/repos/example/tool/actions/runs').length / 2;
    const before = listings();
    // A delivery that needs nothing starts the next tick two seconds on, and GitHub takes longer than the look to
    // answer it. By then tool's job is gone.
    h.answer({ 'example/lib': { ...NO_RUNS, slow: true }, 'example/tool': NO_RUNS });
    assert.equal(await h.deliver('queued', 911, 'lib', { labels: ['self-hosted', 'gpu'] }), 202);
    await new Promise((r) => setTimeout(r, 6500));
    assert.deepEqual([h.doc().at, listings()], [first, before + 1], 'that tick is still listing');
    h.answer({ 'example/lib': NO_RUNS, 'example/tool': NO_RUNS });
    await until('that tick', () => h.doc().at > first, 5000);
    await new Promise((r) => setTimeout(r, 4500));
    assert.equal(listings(), before + 1, 'and no other after it');
  });
});

test('a job no row here can take is not looked for again, and the end of another job starts no tick for it', LINUX, async (t) => {
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } }, [], { WARM: 'app-exec-e1' });
  await shown(h, async () => {
    const before = h.doc().at;
    assert.equal(await h.deliver('queued', 900, 'app', { labels: ['self-hosted', 'gpu'] }), 202);
    await until('the tick after the delivery', () => h.doc().at > before, 10000);
    const { at } = h.doc();
    assert.equal(await h.ended(899, 'app', 'app-exec-e1'), 200);
    // Neither at once, which is two seconds after the last tick began, nor as a second look, which is after five.
    await new Promise((r) => setTimeout(r, 6500));
    assert.equal(h.doc().at, at);
  });
});

test('a queued delivery for a job whose wait is on file starts nothing, after a restart too', LINUX, async (t) => {
  const waited = [{ at: Date.now() - 3600000, repo: 'example/app', runner: 'app-exec-e1', waitMs: 2000, job: 900 }];
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 } }, ['app-exec-e1'], {}, waited);
  await shown(h, async () => {
    await h.queues(900, 'app');
    assert.deepEqual(h.starts(), []);
    await h.queues(901, 'app');
    assert.deepEqual(h.starts(), ['app-exec-e1']);
  });
});

test('a pool entry a row has claimed is not written again, by the next webhook or by a tick that lists its job; the state file says the job waits for the pool', LINUX, async (t) => {
  // app's own row has a job, so its next one goes to the pool, whose one row is stopped and is started for it.
  const h = await hooked(t, { 'app-exec-e1': { repo: 'example/app', reg: 501 }, 'pool-e1': { pool: 'example', reg: 801 } }, ['pool-e1']);
  const entries = () => readdirSync(h.p('run', 'pool-queue')).sort();
  await shown(h, async () => {
    h.takes('app-exec-e1');
    await until('app\'s job seen', () => h.doc().rows.find((r) => r.name === 'app-exec-e1').busy, 10000);
    await h.queues(900, 'app');
    assert.deepEqual([h.starts(), entries()], [['pool-e1'], ['900']], 'no listing shows job 900: its entry stays');
    // The mint step claims it: the entry becomes the row's claim file.
    renameSync(h.p('run', 'pool-queue', '900'), h.p('run', 'pool-queue', '.pool-e1'));
    h.answer({ 'example/app': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9900 }] }, jobs: { jobs: [{ id: 900, status: 'queued', labels: jobLabels('app') }] } } });
    const d = await h.queues(901, 'app');
    assert.deepEqual(entries(), ['.pool-e1', '901']);
    assert.deepEqual(d.queued.map((j) => [j.id, j.pool]), [[900, true]]);
    // Job 900 starts, and its queued delivery comes once more.
    assert.equal(await h.started(900, 'app', 'pool-e1'), 200);
    assert.equal(await h.deliver('queued', 900, 'app'), 202);
    assert.deepEqual(entries(), ['.pool-e1', '901']);
  });
});

test('a job that waits on the cap behind an idle listener it cannot use: the listener is parked and the job\'s row started 10 s after it went idle, not at the poll', LINUX, async (t) => {
  // One slot, held by lib's idle listener. tool's row is stopped, and GitHub lists its job. No job ends meanwhile.
  const h = await hooked(t, { 'lib-exec-e1': { repo: 'example/lib', reg: 601 }, 'tool-exec-e1': { repo: 'example/tool', reg: 701 } }, ['tool-exec-e1'], { EXEC_CAP: '1' });
  await shown(h, async () => {
    const since = h.doc().rows.find((r) => r.name === 'lib-exec-e1').idleSince;
    h.answer({ 'example/lib': NO_RUNS, 'example/tool': { ...NO_RUNS, queued: { workflow_runs: [{ id: 9910 }] }, jobs: { jobs: [{ id: 910, status: 'queued', labels: jobLabels('tool') }] } } });
    const d = await h.queues(910, 'tool');
    assert.deepEqual([d.held, h.starts()], [1, []]);
    await until('tool\'s start', () => h.starts().length, 20000);
    const { at } = h.doc().events.find((e) => e.kind === 'start');
    assert.deepEqual([h.starts(), h.doc().events.filter((e) => e.kind === 'park').map((e) => e.row)], [['tool-exec-e1'], ['lib-exec-e1']]);
    assert.ok(at - since >= 10000 && at - since < 18000, `started ${at - since} ms after the listener went idle`);
  });
});
});
