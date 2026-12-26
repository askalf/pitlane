// node --test deploy/gha-runners/gha-ondemand.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_REDLINE_CAP, KICK_KEEP_MS, PRESSURE_IDLE_MS, REDLINE_ROW_MB, POOL_IDLE_MS, RateFloorError, afterParks, claimLabels, endEntries, endPromises, entryIno, execLoad, kickStep, kickView, promisedView, rowStarted, runningView, offeredRows, recentKicks, wakesOnEnd, appToken, cgroupsOf, claimOf, fileToken, tokensByOwner, clearedMarks, collectJobs, deployRecord, idleClock, jobsOf, kickPlan, limitPool, managedRows, plan, askable, findUnseen, oneAtATime, oneAtATimeEach, rowsThatTook, promised, readDeploy, tookJobs, unseenJobs, unseenList, recent, recordEnded, registeredIn, releaseRegistration, repoJobs, stateDoc, syncQueue, unitFor, watchedRows, writeState } from './gha-ondemand.mjs';

test('the state document: every row with its unit reading and what the tick did to it, each queued job and where it went, the knobs, the budget, the events; and it serialises', () => {
  const state = {
    'ci-exec-e1': { raw: 'inactive', active: false, busy: false, idleSince: null, claimed: null },
    'dario-exec-e1': { raw: 'active', active: true, busy: true, idleSince: null, claimed: null },
    'pool-e1': { raw: 'active', active: true, busy: false, idleSince: 500, claimed: 'askalf/ci' },
  };
  const queued = [{ id: 1, repo: 'askalf/ci', labels: ['self-hosted', 'ci-exec'] }, { id: 2, repo: 'askalf/dario', labels: ['self-hosted', 'dario-exec'] }];
  const decided = { start: ['ci-exec-e1'], park: ['pool-e1'], room: [], held: 0, queue: [queued[1]] };
  const knobs = { pollSec: 30, idleMin: 10, execCap: 12, poolMax: 12, warm: ['dario-exec-e1'] };
  const github = { left: 4000, resetAt: 9000, floor: 500, tokens: 'askalf: app', failed: [] };
  const doc = stateDoc({ now: 1000, mode: 'on', rows: POOLED, state, marks: ['gha-ephemeral-first-party@pool-e1.service'], hold: ['dario-exec-e1'], queued, decided, knobs, load: 2, github, events: [{ at: 900, kind: 'kick', repo: 'askalf/ci', job: 1 }] });
  assert.equal(doc.at, 1000);
  assert.equal(doc.mode, 'on');
  assert.deepEqual(doc.knobs, { ...knobs, poolIdleSec: 45 });
  const by = Object.fromEntries(doc.rows.map((r) => [r.name, r]));
  assert.equal(doc.rows.length, POOLED.length, 'one entry per managed row, a row never read included');
  assert.equal(doc.rows.filter((r) => r.raw === 'unknown').length, POOLED.length - 3, 'a row the tick did not read is unknown, never a guess');
  assert.equal(by['ci-exec-e1'].tick, 'start', 'a started row says so, its reading still the one before the start');
  assert.equal(by['ci-exec-e1'].raw, 'inactive');
  assert.equal(by['ci-exec-e1'].repo, 'askalf/ci');
  assert.equal(by['ci-exec-e1'].unit, 'gha-ephemeral-first-party@ci-exec-e1.service');
  assert.deepEqual([by['dario-exec-e1'].busy, by['dario-exec-e1'].warm, by['dario-exec-e1'].hold, by['dario-exec-e1'].tick], [true, true, true, null]);
  assert.deepEqual([by['pool-e1'].pool, by['pool-e1'].tick, by['pool-e1'].parked, by['pool-e1'].claimed, by['pool-e1'].idleSince], ['askalf', 'park', true, 'askalf/ci', 500]);
  assert.deepEqual(doc.queued.map((j) => [j.id, j.repo, j.pool]), [[1, 'askalf/ci', false], [2, 'askalf/dario', true]], 'the job routed to the pool is flagged');
  assert.deepEqual([doc.held, doc.load], [0, 2]);
  assert.deepEqual(doc.github, github);
  assert.equal(doc.events.length, 1);
  assert.equal(doc.deploy, null, 'no deploy record given: null, not a guess');
  const deploy = { ref: 'a'.repeat(40), installedAt: 800, startedAt: 900, restart: false };
  assert.deepEqual(stateDoc({ now: 1000, mode: 'on', rows: POOLED, state, marks: [], queued: [], decided, knobs, load: 2, github, events: [], deploy }).deploy, deploy);
  const back = JSON.parse(JSON.stringify(doc));
  assert.equal(back.rows.length, POOLED.length);
  // Dry mode marks a parked row's clock Infinity; the document carries null, not a string.
  const dry = stateDoc({ now: 1000, mode: 'dry', rows: POOLED, state: { ...state, 'pool-e1': { ...state['pool-e1'], idleSince: Number.POSITIVE_INFINITY } }, marks: [], queued: [], decided: { start: [], park: [], room: [], held: 0, queue: [] }, knobs, load: 0, github, events: [] });
  assert.equal(dry.rows.find((r) => r.name === 'pool-e1').idleSince, null);
  // A park that makes room under the cap is told apart from an idle park.
  const roomDoc = stateDoc({ now: 1000, mode: 'on', rows: POOLED, state, marks: [], queued: [], decided: { start: [], park: ['pool-e1'], room: ['pool-e1'], held: 2, queue: [] }, knobs, load: 12, github, events: [] });
  assert.equal(roomDoc.rows.find((r) => r.name === 'pool-e1').tick, 'park-room');
  assert.equal(roomDoc.held, 2);
});

test('deployRecord: the installed commit when the file holds one, this start, and restart only when a module on disk is newer than it', () => {
  const sha = '4515cdb1327289f7968971763e5a1b7a7e264cf7';
  assert.deepEqual(deployRecord({ ref: `${sha}\n`, installedAt: 1000.6, startedAt: 2000, codeAt: 1000.6 }), { ref: sha, installedAt: 1001, startedAt: 2000, restart: false });
  assert.deepEqual(deployRecord({ ref: null, installedAt: null, startedAt: 2000, codeAt: null }), { ref: null, installedAt: null, startedAt: 2000, restart: false }, 'before any deploy writes the file');
  assert.equal(deployRecord({ ref: 'main', installedAt: 1000, startedAt: 2000, codeAt: null }).ref, null, 'a file that is not a commit is no commit');
  assert.equal(deployRecord({ ref: sha, installedAt: 3000, startedAt: 2000, codeAt: 3000 }).restart, true, 'a module copied after the start: the code running is older than the code on disk');
  assert.equal(deployRecord({ ref: sha, installedAt: 3000, startedAt: 2000, codeAt: 1500 }).restart, false, 'the ref file alone being newer is not a restart: the modules did not change');
});

test('readDeploy: the ref file and the modules from disk; a missing file reads as nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pitlane-deploy-'));
  const refFile = join(dir, 'pitlane.ref');
  const mod = join(dir, 'gha-ondemand.mjs');
  assert.deepEqual(readDeploy(5000, { refFile, modules: [mod] }), { ref: null, installedAt: null, startedAt: 5000, restart: false });
  const sha = 'b'.repeat(40);
  writeFileSync(refFile, `${sha}\n`);
  writeFileSync(mod, '// code\n');
  const later = readDeploy(Date.now() + 60_000, { refFile, modules: [mod] });
  assert.equal(later.ref, sha);
  assert.ok(Math.abs(later.installedAt - Date.now()) < 60_000, 'installedAt is the ref file mtime');
  assert.equal(later.restart, false, 'started after the copy');
  const earlier = readDeploy(Date.now() - 60_000, { refFile, modules: [mod] });
  assert.equal(earlier.restart, true, 'started before the copy: a restart is pending');
});

test('recent: the event is stamped and kept with the last hour, newest last, at most max', () => {
  const now = 10 * 3600000;
  let events = [];
  events = recent(events, { kind: 'kick', repo: 'askalf/ci' }, now - 3600001);
  events = recent(events, { kind: 'start', row: 'pool-e1' }, now - 10);
  events = recent(events, { kind: 'park', row: 'pool-e1' }, now);
  assert.deepEqual(events.map((e) => e.kind), ['start', 'park'], 'the kick from over an hour before the last event is gone');
  assert.deepEqual(events.map((e) => e.at), [now - 10, now]);
  let many = [];
  for (let i = 0; i < 310; i += 1) many = recent(many, { kind: 'kick', job: i }, now + i, { max: 300 });
  assert.equal(many.length, 300);
  assert.equal(many[0].job, 10, 'the oldest go first');
});

test('writeState writes the document whole, by rename, and leaves no .tmp behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pitlane-state-'));
  const path = join(dir, 'dispatcher.json');
  writeState(path, { at: 1, rows: [] });
  writeState(path, { at: 2, rows: [{ name: 'pool-e1' }] });
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { at: 2, rows: [{ name: 'pool-e1' }] });
  assert.deepEqual(readdirSync(dir), ['dispatcher.json']);
});

test('writeState: the document names repositories and rows, so it is 0640 to the reader group it is given and 0600 with none', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'pitlane-state-')), 'dispatcher.json');
  const gid = process.getgid?.() ?? 0;
  writeState(path, { at: 1 }, gid);
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o640);
    assert.equal(statSync(path).gid, gid);
  }
  writeState(path, { at: 2 }, null);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { at: 2 });
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('the idle clock runs only for a unit that is active with no job: an activating unit (its mint step) is never idle, so it is never parked mid-mint', () => {
  const now = 1000;
  assert.equal(idleClock(null, { raw: 'active', active: true, busy: false }, now), now, 'first seen idle: the clock starts now');
  assert.equal(idleClock(400, { raw: 'active', active: true, busy: false }, now), 400, 'still idle: the clock keeps its start');
  assert.equal(idleClock(400, { raw: 'active', active: true, busy: true }, now), null, 'a job ends the stretch');
  assert.equal(idleClock(400, { raw: 'activating', active: true, busy: false }, now), null, 'a pool row parked 45 s after a start has its mint step killed by the stop');
  assert.equal(idleClock(null, { raw: 'deactivating', active: true, busy: false }, now), null, 'a stop under way is not idle either');
  assert.equal(idleClock(400, { raw: 'inactive', active: false, busy: false }, now), null);
  // The plan reads the clock: an activating pool row with no idle start is not parked, however long it has been that way.
  const state = { 'pool-e1': { raw: 'activating', active: true, busy: false, idleSince: null, claimed: null } };
  assert.deepEqual(plan(POOLED, state, [], { now: now + 10 * POOL_IDLE_MS, idleMs: 600000 }).park, []);
  const settled = { 'pool-e1': { raw: 'active', active: true, busy: false, idleSince: now, claimed: null } };
  assert.deepEqual(plan(POOLED, settled, [], { now: now + POOL_IDLE_MS, idleMs: 600000 }).park, ['pool-e1']);
});

const MANIFEST = `
# comment
host-ops repo:askalf/shop 1 root /root/actions-runner-host-ops ops adopt
oss-1 org:sprayberry-code 1 gha-oss /srv/gha/oss-1 self-hosted,Linux,X64,oss,breaker ephemeral
app-exec-e1 repo:askalf/app 1 gha-exec /srv/gha/app-exec-e1 self-hosted,Linux,X64,app-exec ephemeral
app-exec-e2 repo:askalf/app 1 gha-exec /srv/gha/app-exec-e2 self-hosted,Linux,X64,app-exec ephemeral
dario-redline-e1 repo:askalf/dario 1 gha-redline /srv/gha/dario-redline-e1 self-hosted,Linux,X64,redline ephemeral
`;
const rows = managedRows(MANIFEST);
const MIN = 60000;
const job = (repo, ...labels) => ({ repo, labels: ['self-hosted', ...labels] });

test('only repository-scoped ephemeral rows are managed', () => {
  assert.deepEqual(rows.map((r) => r.name), ['app-exec-e1', 'app-exec-e2', 'dario-redline-e1']);
  assert.equal(rows[0].unit, 'gha-ephemeral-first-party@app-exec-e1.service');
  assert.equal(rows[2].unit, unitFor('gha-redline', 'dario-redline-e1'));
});

test('an org row is watched, never managed: listed with its unit, read-only, in the state document', () => {
  const watched = watchedRows(MANIFEST);
  assert.deepEqual(watched.map((r) => [r.name, r.org, r.unit]), [['oss-1', 'sprayberry-code', unitFor('gha-oss', 'oss-1')]]);
  assert.ok(!rows.some((r) => r.name === 'oss-1'), 'the same row is not managed');
  const decided = { start: [], park: [], room: [], held: 0, queue: [] };
  const doc = stateDoc({ now: 0, mode: 'on', rows, state: {}, marks: [], queued: [], decided, knobs: { warm: [] }, load: 0, github: null, events: [], watched: watched.map((r) => ({ ...r, raw: 'active', active: true, busy: true, held: false })) });
  assert.deepEqual(doc.watched, [{ name: 'oss-1', org: 'sprayberry-code', tier: '1', unit: unitFor('gha-oss', 'oss-1'), labels: ['self-hosted', 'linux', 'x64', 'oss', 'breaker'], raw: 'active', busy: true, held: false }]);
  assert.deepEqual(stateDoc({ now: 0, mode: 'on', rows, state: {}, marks: [], queued: [], decided, knobs: { warm: [] }, load: 0, github: null, events: [] }).watched, [], 'no org rows read: an empty list, not a guess');
  assert.equal(stateDoc({ now: 0, mode: 'on', rows, state: {}, marks: [], queued: [], decided, knobs: { warm: [] }, load: 0, github: null, events: [], watched: [{ name: 'oss-2', org: 'sprayberry-code', tier: '1', unit: 'u', labels: [] }] }).watched[0].raw, 'unknown', 'a unit not read is unknown');
});

test('a build row (root) runs under the build template and is managed like any other ephemeral row', () => {
  assert.equal(unitFor('root', 'app-build-e1'), 'gha-ephemeral-build@app-build-e1.service');
  const withBuild = managedRows(`${MANIFEST}
app-build-e1 repo:askalf/app build root /srv/gha/app-build-e1 self-hosted,Linux,X64,app-build ephemeral
`);
  const row = withBuild.find((r) => r.name === 'app-build-e1');
  assert.ok(row, 'the build row is managed');
  assert.equal(row.unit, 'gha-ephemeral-build@app-build-e1.service');
  const r = plan(withBuild, {}, [job('askalf/app', 'app-build')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r, { start: ['app-build-e1'], park: [], room: [], held: 0, queue: [] });
});

test('a queued job starts one stopped row of its repository whose labels cover it', () => {
  const state = {};
  const r = plan(rows, state, [job('askalf/app', 'app-exec')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r, { start: ['app-exec-e1'], park: [], room: [], held: 0, queue: [] });
});

test('a queued job an idle running listener can take starts nothing', () => {
  const state = { 'app-exec-e2': { active: true, busy: false, idleSince: 0 } };
  const r = plan(rows, state, [job('askalf/app', 'app-exec')], { now: 60 * MIN, idleMs: 10 * MIN });
  assert.deepEqual(r, { start: [], park: [], room: [], held: 0, queue: [] });
});

test('two queued jobs with one idle listener start one more row', () => {
  const state = { 'app-exec-e1': { active: true, busy: false, idleSince: 0 } };
  const r = plan(rows, state, [job('askalf/app', 'app-exec'), job('askalf/app', 'app-exec')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['app-exec-e2']);
});

test('a job for labels no row covers, or for another repository, starts nothing', () => {
  const r = plan(rows, {}, [job('askalf/app', 'dario-exec'), job('askalf/cordon', 'app-exec'), job('askalf/app', 'Linux', 'app-exec', 'gpu')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, []);
});

test('labels match without regard to case', () => {
  const r = plan(rows, {}, [job('askalf/app', 'linux', 'x64', 'App-Exec')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['app-exec-e1']);
});

test('an idle listener parks after idleMs, not before; busy and warm ones never', () => {
  const state = {
    'app-exec-e1': { active: true, busy: false, idleSince: 0 },
    'app-exec-e2': { active: true, busy: true, idleSince: null },
    'dario-redline-e1': { active: true, busy: false, idleSince: 0 },
  };
  assert.deepEqual(plan(rows, state, [], { now: 9 * MIN, idleMs: 10 * MIN }).park, []);
  assert.deepEqual(plan(rows, state, [], { now: 10 * MIN, idleMs: 10 * MIN }).park, ['app-exec-e1', 'dario-redline-e1']);
  assert.deepEqual(plan(rows, state, [], { now: 10 * MIN, idleMs: 10 * MIN, warm: ['dario-redline-e1'] }).park, ['app-exec-e1']);
});

test('an idle listener a queued job will take is not parked', () => {
  const state = { 'app-exec-e1': { active: true, busy: false, idleSince: 0 } };
  const r = plan(rows, state, [job('askalf/app', 'app-exec')], { now: 60 * MIN, idleMs: 10 * MIN });
  assert.deepEqual(r, { start: [], park: [], room: [], held: 0, queue: [] });
});

test('a warm row found stopped is started, once, and not also given to a queued job', () => {
  const r = plan(rows, {}, [job('askalf/app', 'app-exec')], { now: 0, idleMs: 10 * MIN, warm: ['app-exec-e1'] });
  assert.deepEqual(r.start, ['app-exec-e1', 'app-exec-e2']);
});

test('a row whose repository could not be listed this tick is held, not parked', () => {
  const state = { 'app-exec-e1': { active: true, busy: false, idleSince: 0 }, 'dario-redline-e1': { active: true, busy: false, idleSince: 0 } };
  const r = plan(rows, state, [], { now: 60 * MIN, idleMs: 10 * MIN, hold: ['app-exec-e1'] });
  assert.deepEqual(r.park, ['dario-redline-e1']);
});

// The exec cap counts exec-tier rows across repositories; the redline row is read tier and never counts.
const CAPPED = managedRows(`
dario-exec-e1 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e1 self-hosted,Linux,X64,dario-exec ephemeral
dario-exec-e2 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e2 self-hosted,Linux,X64,dario-exec ephemeral
dario-exec-e3 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e3 self-hosted,Linux,X64,dario-exec ephemeral
cordon-exec-e1 repo:askalf/cordon exec gha-exec /srv/gha/cordon-exec-e1 self-hosted,Linux,X64,cordon-exec ephemeral
cordon-exec-e2 repo:askalf/cordon exec gha-exec /srv/gha/cordon-exec-e2 self-hosted,Linux,X64,cordon-exec ephemeral
dario-redline-e1 repo:askalf/dario read gha-redline /srv/gha/dario-redline-e1 self-hosted,Linux,X64,redline ephemeral
`);
const busy = { active: true, busy: true, idleSince: null };

test('no exec cap (0) starts a row for every queued job, as before', () => {
  const r = plan(CAPPED, {}, [job('askalf/dario', 'dario-exec'), job('askalf/dario', 'dario-exec'), job('askalf/cordon', 'cordon-exec')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['dario-exec-e1', 'dario-exec-e2', 'cordon-exec-e1']);
  assert.equal(r.held, 0);
});

test('the exec cap stops starts at the cap, across repositories, and counts the jobs it holds', () => {
  const state = { 'dario-exec-e1': busy };
  const queued = [job('askalf/dario', 'dario-exec'), job('askalf/cordon', 'cordon-exec'), job('askalf/cordon', 'cordon-exec')];
  const r = plan(CAPPED, state, queued, { now: 0, idleMs: 10 * MIN, execCap: 2 });
  assert.deepEqual(r.start, ['dario-exec-e2']);
  assert.equal(r.held, 2);
});

test('read-tier rows neither count toward the exec cap nor wait on it', () => {
  const state = { 'dario-exec-e1': busy, 'dario-exec-e2': busy };
  const r = plan(CAPPED, state, [job('askalf/dario', 'redline')], { now: 0, idleMs: 10 * MIN, execCap: 2 });
  assert.deepEqual(r.start, ['dario-redline-e1']);
  assert.equal(r.held, 0);
});

test('an idle warm listener holds no slot until it takes a job', () => {
  const state = { 'dario-exec-e1': { active: true, busy: false, idleSince: 0 }, 'cordon-exec-e1': busy };
  // dario-exec-e1 is warm and idle: one slot is used of two, so cordon's second job starts a row.
  let r = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], { now: 0, idleMs: 10 * MIN, warm: ['dario-exec-e1'], execCap: 2 });
  assert.deepEqual(r.start, ['cordon-exec-e2']);
  // Once the warm listener takes dario's job, the slot is spent and cordon's job waits.
  r = plan(CAPPED, state, [job('askalf/dario', 'dario-exec'), job('askalf/cordon', 'cordon-exec')], { now: 0, idleMs: 10 * MIN, warm: ['dario-exec-e1'], execCap: 2 });
  assert.deepEqual(r.start, []);
  assert.equal(r.held, 1);
});

test('while jobs wait on the cap, a cold idle exec listener is parked to make room, longest idle first', () => {
  const state = {
    'dario-exec-e1': busy,
    'dario-exec-e2': { active: true, busy: false, idleSince: 3 * MIN },
    'dario-exec-e3': { active: true, busy: false, idleSince: 1 * MIN },
  };
  const r = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 });
  assert.deepEqual(r.room, ['dario-exec-e3']);
  assert.deepEqual(r.park, ['dario-exec-e3']);
  assert.deepEqual(r.start, ['cordon-exec-e1']);
  assert.equal(r.held, 0);
});

test('a listener idle under pressureIdleMs, warm, or held is not parked for room, and the job waits', () => {
  const state = {
    'dario-exec-e1': { active: true, busy: false, idleSince: 0 },
    'dario-exec-e2': { active: true, busy: false, idleSince: 0 },
    'dario-exec-e3': { active: true, busy: false, idleSince: 5 * MIN - PRESSURE_IDLE_MS + 1 },
  };
  const opts = { now: 5 * MIN, idleMs: 10 * MIN, warm: ['dario-exec-e1'], hold: ['dario-exec-e2'], execCap: 2 };
  const r = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], opts);
  assert.deepEqual(r.room, []);
  assert.deepEqual(r.start, []);
  assert.equal(r.held, 1);
  assert.equal(r.soon, true, 'its slot is about to be free: look again soon');
  // A millisecond later it is parked, the start is planned, and there is nothing to look again for.
  const then = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], { ...opts, now: opts.now + 1 });
  assert.deepEqual([then.room, then.start, then.held, then.soon], [['dario-exec-e3'], ['cordon-exec-e1'], 0, undefined]);
});

test('soon: only for a cold listener that a waiting job cannot use and that will be parked for it', () => {
  const idle = (since) => ({ active: true, busy: false, idleSince: since });
  const soon = (state, extra = {}, jobs = [job('askalf/cordon', 'cordon-exec')]) => plan(CAPPED, state, jobs, { now: 5 * MIN, idleMs: 10 * MIN, execCap: 1, ...extra }).soon;
  assert.equal(soon({ 'dario-exec-e1': idle(5 * MIN) }), true);
  assert.equal(soon({ 'dario-exec-e1': idle(null) }), true, 'one that is starting holds its slot too');
  assert.equal(soon({ 'dario-exec-e1': busy }), undefined, 'a job that ends wakes the dispatcher itself');
  assert.equal(soon({ 'dario-exec-e1': busy, 'dario-exec-e2': idle(5 * MIN) }, { warm: ['dario-exec-e2'] }), undefined);
  assert.equal(soon({ 'dario-exec-e1': idle(5 * MIN) }, { hold: ['dario-exec-e1'] }), undefined);
  assert.equal(soon({ 'dario-exec-e1': idle(5 * MIN) }, { expected: [job('askalf/dario', 'dario-exec')] }), undefined, 'a job on its way may be handed to it');
  assert.equal(soon({ 'dario-exec-e1': idle(Number.POSITIVE_INFINITY) }), undefined, 'parked in a dry run');
  assert.equal(soon({ 'dario-exec-e1': idle(5 * MIN) }, { execCap: 2 }), undefined, 'nothing waits');
  // One over the cap of two, by a warm row that took a job. The listener that is ready to park brings the load back to
  // the cap and frees nothing for the job, so the one that is short of its time is waited for.
  const over = { 'dario-exec-e1': busy, 'dario-exec-e2': idle(0), 'dario-exec-e3': idle(5 * MIN) };
  const r = plan(CAPPED, over, [job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, warm: ['dario-exec-e1'], execCap: 2 });
  assert.deepEqual([r.room, r.start, r.held, r.soon], [['dario-exec-e2'], [], 1, true]);
  // With both ready, both are parked at once: one for the cap and one for the job.
  const both = plan(CAPPED, { ...over, 'dario-exec-e3': idle(1 * MIN) }, [job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, warm: ['dario-exec-e1'], execCap: 2 });
  assert.deepEqual([both.room, both.start, both.afterPark, both.excess, both.held, both.soon], [['dario-exec-e2', 'dario-exec-e3'], ['cordon-exec-e1'], ['cordon-exec-e1'], 1, 0, undefined]);
  assert.deepEqual(afterParks(CAPPED, both, new Set(), { load: 3, cap: 2 }).begin, ['cordon-exec-e1']);
  assert.deepEqual(afterParks(CAPPED, both, new Set(['dario-exec-e3']), { load: 3, cap: 2 }).begin, [], 'one that stayed up is the slot the start needed');
});

test('a listener is parked for a start, not for a job: two jobs that wait for one stopped row make room for one', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  const two = [job('askalf/d', 'd-exec'), job('askalf/d', 'd-exec')];
  const opts = { now: 5 * MIN, idleMs: 10 * MIN, warm: BUDGET_WARM };
  // Cap 3: a's warm row has a job, and three cold listeners are idle. The load is one over.
  const over = plan(BUDGET, { 'a-exec-e1': busy, 'b-exec-e1': idle, 'b-exec-e2': idle, 'c-exec-e1': idle }, two, { ...opts, execCap: 3 });
  assert.deepEqual([over.room.length, over.start, over.held], [2, ['d-exec-e1'], 1], 'one for the cap and one for d\'s row');
  // At the cap, one; and none for jobs whose rows are all up.
  assert.equal(plan(BUDGET, { 'b-exec-e1': idle, 'b-exec-e2': idle }, two, { ...opts, execCap: 2 }).room.length, 1);
  assert.deepEqual(plan(BUDGET, { 'd-exec-e1': busy, 'b-exec-e1': idle }, two, { ...opts, execCap: 2 }).room, []);
});

test('kickPlan: a repository is found whatever its case, with the labels of each row that has it', () => {
  const rows = managedRows(`
x-exec-e1 repo:Example/App exec gha-exec /srv/gha/x-exec-e1 self-hosted,Linux,X64,x-exec ephemeral
y-exec-e1 repo:example/app exec gha-exec /srv/gha/y-exec-e1 self-hosted,Linux,X64,y-exec ephemeral
pool-e1 pool:example exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64 ephemeral
`);
  for (const repo of ['example/app', 'Example/App', 'EXAMPLE/APP']) {
    assert.equal(kickPlan(rows, {}, job(repo, 'x-exec')).start, 'x-exec-e1', repo);
    assert.equal(kickPlan(rows, {}, job(repo, 'y-exec')).start, 'y-exec-e1', repo);
    // With its own row busy it goes to the pool, to a row that serves it already if one is idle.
    assert.deepEqual(kickPlan(rows, { 'y-exec-e1': busy }, job(repo, 'y-exec')), { queue: true, start: 'pool-e1', take: 'pool-e1' }, repo);
    const serves = { 'y-exec-e1': busy, 'pool-e1': { active: true, busy: false, idleSince: 0, claimed: 'example/app' } };
    assert.deepEqual(kickPlan(rows, serves, job(repo, 'y-exec')), { queue: true, start: null, take: 'pool-e1' }, repo);
  }
});

test('nothing is parked for room when the cap has room', () => {
  const state = { 'dario-exec-e2': { active: true, busy: false, idleSince: 0 } };
  const r = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 });
  assert.deepEqual(r.room, []);
  assert.deepEqual(r.park, []);
  assert.deepEqual(r.start, ['cordon-exec-e1']);
});

// ── the pool: rows of no repository, registered at each start for the job they claim (docs/pools.md) ──
const POOLED = managedRows(`
ci-exec-e1 repo:askalf/ci exec gha-exec /srv/gha/ci-exec-e1 self-hosted,Linux,X64,ci-exec ephemeral
dario-exec-e1 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e1 self-hosted,Linux,X64,dario-exec ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
pool-e2 pool:askalf exec gha-exec /srv/gha/pool-e2 self-hosted,Linux,X64,pool ephemeral
`);
const ciJob = { id: 101, repo: 'askalf/ci', labels: ['self-hosted', 'Linux', 'X64', 'ci-exec'] };
const idlePool = (claimed) => ({ active: true, busy: false, idleSince: 0, claimed });

test('a pool row is managed with no repository, under the first-party template, and is never a fit by labels', () => {
  const p = POOLED.find((r) => r.name === 'pool-e1');
  assert.equal(p.repo, null);
  assert.equal(p.pool, 'askalf');
  assert.equal(p.unit, 'gha-ephemeral-first-party@pool-e1.service');
  const r = plan(POOLED, {}, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['ci-exec-e1']);
  assert.deepEqual(r.queue, []);
});

test('a job whose repository rows are all busy goes to the pool: an entry, and one stopped pool row started', () => {
  const r = plan(POOLED, { 'ci-exec-e1': busy }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['pool-e1']);
  assert.deepEqual(r.queue, [ciJob]);
});

test('a stopped pool row whose unit systemd holds failed is the last pick, so one that will not start does not take every pool start', () => {
  const failed = { active: false, busy: false, idleSince: null, raw: 'failed' };
  let r = plan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': failed }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['pool-e2']);
  // With no other stopped pool row it is still tried: startUnit resets it, and a start that works ends the state.
  r = plan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': failed, 'pool-e2': idlePool('askalf/dario') }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['pool-e1']);
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': failed }, ciJob), { queue: true, start: 'pool-e2', take: 'pool-e2' });
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': failed, 'pool-e2': idlePool('askalf/dario') }, ciJob), { queue: true, start: 'pool-e1', take: 'pool-e1' });
});

test('a row the supervisor holds after a crash loop is never started: plan and kickPlan take the next one, warm or not', () => {
  const held = { active: false, busy: false, idleSince: null, raw: 'inactive', held: true };
  let r = plan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': held }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['pool-e2']);
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': held }, ciJob), { queue: true, start: 'pool-e2', take: 'pool-e2' });
  // Its repository's only row held: the job goes to the pool.
  r = plan(POOLED, { 'ci-exec-e1': held }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual([r.start, r.queue], [['pool-e1'], [ciJob]]);
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': held }, ciJob), { queue: true, start: 'pool-e1', take: 'pool-e1' });
  // Every pool row held too: nothing starts.
  const all = Object.fromEntries(POOLED.map((x) => [x.name, held]));
  assert.deepEqual(plan(POOLED, all, [ciJob], { now: 0, idleMs: 10 * MIN }).start, []);
  assert.deepEqual(kickPlan(POOLED, all, ciJob), { queue: true, start: null, take: null });
  // A warm row held is not started.
  assert.deepEqual(plan(POOLED, { 'dario-exec-e1': held }, [], { now: 0, idleMs: 10 * MIN, warm: ['dario-exec-e1'] }).start, []);
  // stateDoc says so per row, apart from `hold` (a failed listing).
  const doc = stateDoc({ now: 0, mode: 'on', rows: POOLED, state: { 'pool-e1': held }, marks: [], queued: [], decided: { start: [], park: [], room: [], held: 0, queue: [] }, knobs: { warm: [] }, load: 0, github: null, events: [] });
  assert.deepEqual(doc.rows.filter((x) => x.held).map((x) => [x.name, x.hold]), [['pool-e1', false]]);
});

test('park marks: a repository row\'s goes once its unit runs again; a pool row\'s, and one of a unit not managed here, stay', () => {
  const u = (name) => `gha-ephemeral-first-party@${name}.service`;
  const marks = [u('ci-exec-e1'), u('dario-exec-e1'), u('pool-e1'), u('pool-e2'), u('pool-e9'), 'gha-ephemeral-redline@dario-redline-e1.service'];
  const state = {
    'ci-exec-e1': { active: true, busy: false, idleSince: 0, raw: 'active' },
    'dario-exec-e1': { active: false, busy: false, idleSince: null, raw: 'inactive' },
    'pool-e1': { active: true, busy: true, idleSince: null, raw: 'active' },
    'pool-e2': { active: true, busy: false, idleSince: null, raw: 'activating' },
  };
  assert.deepEqual(clearedMarks(marks, POOLED, state), [u('ci-exec-e1')]);
  assert.deepEqual(clearedMarks(marks, POOLED, { ...state, 'dario-exec-e1': { ...state['dario-exec-e1'], raw: 'activating' } }), [u('ci-exec-e1'), u('dario-exec-e1')]);
});

test('a burst takes the repository row first, then one pool row per job left over', () => {
  const jobs = [ciJob, { ...ciJob, id: 102 }, { ...ciJob, id: 103 }, { ...ciJob, id: 104 }];
  const r = plan(POOLED, {}, jobs, { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['ci-exec-e1', 'pool-e1', 'pool-e2']);
  assert.deepEqual(r.queue.map((j) => j.id), [102, 103, 104]);
});

test('a running idle pool row claimed for the repository, or minting with no claim yet, takes the job; one claimed elsewhere does not', () => {
  let r = plan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': idlePool('askalf/ci') }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, []);
  assert.deepEqual(r.queue, [ciJob]);
  r = plan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': idlePool(null) }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, []);
  r = plan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': idlePool('askalf/dario') }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['pool-e2']);
});

test('no owner is built in: rows of any owner the manifest names are managed, and a pool serves its own owner\'s repositories only', () => {
  const two = managedRows(`
app-exec-e1 repo:example/app exec gha-exec /srv/gha/app-exec-e1 self-hosted,Linux,X64,app-exec ephemeral
ex-pool-e1 pool:example exec gha-exec /srv/gha/ex-pool-e1 self-hosted,Linux,X64,pool ephemeral
ci-exec-e1 repo:askalf/ci exec gha-exec /srv/gha/ci-exec-e1 self-hosted,Linux,X64,ci-exec ephemeral
al-pool-e1 pool:askalf exec gha-exec /srv/gha/al-pool-e1 self-hosted,Linux,X64,pool ephemeral
bad-1 repo:example exec gha-exec /srv/gha/bad-1 self-hosted,x ephemeral
bad-2 pool:example/app exec gha-exec /srv/gha/bad-2 self-hosted,x ephemeral
`);
  assert.deepEqual(two.map((r) => [r.name, r.repo, r.pool]), [
    ['app-exec-e1', 'example/app', null],
    ['ex-pool-e1', null, 'example'],
    ['ci-exec-e1', 'askalf/ci', null],
    ['al-pool-e1', null, 'askalf'],
  ], 'a scope of neither shape (repo: with no repository, pool: with one) is still skipped');
  const appJob = { id: 201, repo: 'example/app', labels: ['self-hosted', 'Linux', 'X64', 'app-exec'] };
  assert.deepEqual(plan(two, {}, [appJob], { now: 0, idleMs: 10 * MIN }).start, ['app-exec-e1']);
  // Its repository's row busy: the job goes to its own owner's pool, never to another owner's.
  let r = plan(two, { 'app-exec-e1': busy }, [appJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual([r.start, r.queue], [['ex-pool-e1'], [appJob]]);
  r = plan(two, { 'ci-exec-e1': busy }, [ciJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual([r.start, r.queue], [['al-pool-e1'], [ciJob]]);
  r = plan(two, { 'app-exec-e1': busy, 'ex-pool-e1': busy }, [appJob], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, [], 'its own pool busy: the other owner\'s idle pool row is not started for it');
  // An owner whose name another owner's starts with is not that owner.
  const near = { id: 202, repo: 'example-two/app', labels: ['self-hosted', 'Linux', 'X64', 'app-exec'] };
  assert.deepEqual(plan(two, {}, [near], { now: 0, idleMs: 10 * MIN }), { start: [], park: [], room: [], held: 0, queue: [] });
});

test('an App-only host: no token file is no token, and the App\'s token serves every owner it is installed on', async () => {
  const d = mkdtempSync(join(tmpdir(), 'token-file-'));
  assert.equal(fileToken(join(d, 'absent.env')), '', 'a missing file is no token, not a failed tick');
  writeFileSync(join(d, 'a.env'), 'OTHER=1\nGITHUB_TOKEN="ghp_fake"\n');
  assert.equal(fileToken(join(d, 'a.env')), 'ghp_fake');
  writeFileSync(join(d, 'b.env'), '# empty\n');
  assert.equal(fileToken(join(d, 'b.env')), '');
  assert.throws(() => fileToken(d), 'a path that is there but not readable as a file is still an error');
  const app = async (owner) => (owner === 'your-org' ? 'ghs_app' : '');
  const toks = await tokensByOwner(['your-org/your-repo', 'other/x'], fileToken(join(d, 'absent.env')), app);
  assert.deepEqual(toks.get('your-org'), { tok: 'ghs_app', source: 'app' });
  assert.deepEqual(toks.get('other'), { tok: '', source: 'GITHUB_TOKEN' }, 'an owner with neither has an empty token, which the tick names');
});

test('the shipped examples are managed as they stand: their owners are stand-ins, and nothing in them needs editing for the dispatcher', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.deepEqual(managedRows(read('./examples/minimal/runners.manifest')).map((r) => [r.name, r.repo]), [['app-exec-e1', 'your-org/your-repo']]);
  const full = read('./examples/runners.manifest');
  assert.deepEqual(managedRows(full).map((r) => [r.name, r.repo ?? `pool:${r.pool}`]), [
    ['app-exec-e1', 'example/app'],
    ['app-exec-e2', 'example/app'],
    ['pool-e1', 'pool:example'],
    ['pool-e2', 'pool:example'],
    ['app-redline-e1', 'example/app'],
    ['app-build-e1', 'example/app'],
  ]);
  assert.deepEqual(watchedRows(full).map((r) => r.name), ['oss-1', 'oss-read-1']);
});

test('a job of a repository the pool does not serve is not queued for it', () => {
  const r = plan(POOLED, {}, [{ id: 7, repo: 'other/x', labels: ['self-hosted', 'x'] }], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r, { start: [], park: [], room: [], held: 0, queue: [] });
});

test('the pool takes only what a plain exec row of the repository covers: not a label no row has, not the fix lane\'s jobs, not a build row\'s', () => {
  const rows = managedRows(`
ci-exec-e1 repo:askalf/ci exec gha-exec /srv/gha/ci-exec-e1 self-hosted,Linux,X64,ci-exec ephemeral
ci-fix-e1 repo:askalf/ci exec gha-exec /srv/gha/ci-fix-e1 self-hosted,Linux,X64,ci-fix ephemeral
ci-build-e1 repo:askalf/ci build root /srv/gha/ci-build-e1 self-hosted,Linux,X64,ci-build ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
`);
  const allBusy = { 'ci-exec-e1': busy, 'ci-fix-e1': busy, 'ci-build-e1': busy };
  const one = (labels) => plan(rows, allBusy, [{ id: 9, repo: 'askalf/ci', labels }], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(one(['self-hosted', 'ci-exec']).start, ['pool-e1']);
  assert.deepEqual(one(['self-hosted', 'gpu']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(one(['self-hosted', 'ci-fix']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(one(['self-hosted', 'ci-build']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(kickPlan(rows, allBusy, { id: 9, repo: 'askalf/ci', labels: ['self-hosted', 'ci-fix'] }), { queue: false, start: null, take: null });
});

test('the review lane stays on its own rows: its job waits for the review row, never the pool', () => {
  const rows = managedRows(`
app-exec-e1 repo:askalf/app exec gha-exec /srv/gha/app-exec-e1 self-hosted,Linux,X64,app-exec ephemeral
app-review-e1 repo:askalf/app exec gha-exec /srv/gha/app-review-e1 self-hosted,Linux,X64,app-review ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
`);
  const allBusy = { 'app-exec-e1': busy, 'app-review-e1': busy };
  const one = (labels) => plan(rows, allBusy, [{ id: 9, repo: 'askalf/app', labels }], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(one(['self-hosted', 'app-exec']).start, ['pool-e1'], 'the repository\'s plain jobs still reach the pool');
  assert.deepEqual(one(['self-hosted', 'app-review']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(kickPlan(rows, allBusy, { id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-review'] }), { queue: false, start: null, take: null });
  assert.deepEqual(plan(rows, {}, [{ id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-review'] }], { now: 0, idleMs: 10 * MIN }).start, ['app-review-e1']);
});

test('a Dependabot job stays on its own row: it waits for that row, never the pool', () => {
  const rows = managedRows(`
app-exec-e1 repo:askalf/app exec gha-exec /srv/gha/app-exec-e1 self-hosted,Linux,X64,app-exec ephemeral
app-deps-e1 repo:askalf/app exec gha-exec /srv/gha/app-deps-e1 self-hosted,Linux,X64,app-deps ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
`);
  const allBusy = { 'app-exec-e1': busy, 'app-deps-e1': busy };
  const one = (labels) => plan(rows, allBusy, [{ id: 9, repo: 'askalf/app', labels }], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(one(['self-hosted', 'app-exec']).start, ['pool-e1'], 'the repository\'s plain jobs still reach the pool');
  assert.deepEqual(one(['self-hosted', 'app-deps']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(kickPlan(rows, allBusy, { id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-deps'] }), { queue: false, start: null, take: null });
  assert.deepEqual(plan(rows, {}, [{ id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-deps'] }], { now: 0, idleMs: 10 * MIN }).start, ['app-deps-e1']);
});

test('a row that carries no-pool is not a plain row: a job only such rows cover waits for one, never the pool', () => {
  const rows = managedRows(`
app-ops-e1 repo:askalf/app exec gha-exec /srv/gha/app-ops-e1 self-hosted,Linux,X64,app-ops,no-pool ephemeral
app-ops-e2 repo:askalf/app exec gha-exec /srv/gha/app-ops-e2 self-hosted,Linux,X64,app-ops,no-pool ephemeral
other-exec-e1 repo:askalf/other exec gha-exec /srv/gha/other-exec-e1 self-hosted,Linux,X64,other-exec ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
`);
  const allBusy = { 'app-ops-e1': busy, 'app-ops-e2': busy, 'other-exec-e1': busy };
  const one = (repo, labels) => plan(rows, allBusy, [{ id: 9, repo, labels }], { now: 0, idleMs: 10 * MIN });
  const none = { start: [], park: [], room: [], held: 0, queue: [] };
  assert.deepEqual(one('askalf/other', ['self-hosted', 'other-exec']).start, ['pool-e1'], 'another repository\'s plain jobs still reach the pool');
  assert.deepEqual(one('askalf/app', ['self-hosted', 'app-ops']), none);
  assert.deepEqual(one('askalf/app', ['self-hosted', 'Linux', 'APP-OPS']), none, 'labels compare without case');
  assert.deepEqual(one('askalf/app', ['self-hosted']), none, 'a job that asks only for self-hosted, which the no-pool rows also cover, does not reach the pool through them');
  assert.deepEqual(one('askalf/app', ['self-hosted', 'Linux', 'X64']), none);
  for (const labels of [['self-hosted', 'app-ops'], ['self-hosted']]) {
    assert.deepEqual(kickPlan(rows, allBusy, { id: 9, repo: 'askalf/app', labels }), { queue: false, start: null, take: null }, labels.join(','));
  }
  assert.deepEqual(plan(rows, { 'app-ops-e1': busy }, [{ id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-ops'] }], { now: 0, idleMs: 10 * MIN }).start, ['app-ops-e2'], 'with a row free, it starts there');
});

test('a build-lane job stays on its own row, which has the lane\'s key and the run account: it waits for that row, never the pool', () => {
  const rows = managedRows(`
app-exec-e1 repo:askalf/app exec gha-exec /srv/gha/app-exec-e1 self-hosted,Linux,X64,app-exec ephemeral
app-buildlane-e1 repo:askalf/app exec gha-exec /srv/gha/app-buildlane-e1 self-hosted,Linux,X64,app-buildlane ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
`);
  const allBusy = { 'app-exec-e1': busy, 'app-buildlane-e1': busy };
  const one = (labels) => plan(rows, allBusy, [{ id: 9, repo: 'askalf/app', labels }], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(one(['self-hosted', 'app-exec']).start, ['pool-e1'], 'the repository\'s plain jobs still reach the pool');
  assert.deepEqual(one(['self-hosted', 'app-buildlane']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(kickPlan(rows, allBusy, { id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-buildlane'] }), { queue: false, start: null, take: null });
  assert.deepEqual(plan(rows, {}, [{ id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-buildlane'] }], { now: 0, idleMs: 10 * MIN }).start, ['app-buildlane-e1']);
});

test('a -solo job runs only on the rows that carry its label, never the pool; the row\'s other jobs still reach the pool', () => {
  const rows = managedRows(`
app-exec-e1 repo:askalf/app exec gha-exec /srv/gha/app-exec-e1 self-hosted,Linux,X64,app-exec,app-solo ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
`);
  const allBusy = { 'app-exec-e1': busy };
  const one = (labels) => plan(rows, allBusy, [{ id: 9, repo: 'askalf/app', labels }], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(one(['self-hosted', 'app-exec']).start, ['pool-e1'], 'a plain job of the same row still reaches the pool');
  assert.deepEqual(one(['self-hosted', 'app-solo']), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(one(['self-hosted', 'APP-SOLO']).queue, [], 'the label is matched without case, as GitHub does');
  assert.deepEqual(kickPlan(rows, allBusy, { id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-solo'] }), { queue: false, start: null, take: null });
  assert.deepEqual(plan(rows, {}, [{ id: 9, repo: 'askalf/app', labels: ['self-hosted', 'app-solo'] }], { now: 0, idleMs: 10 * MIN }).start, ['app-exec-e1'], 'with its row free, it starts there');
});

test('pool starts count against the exec cap and are held like any other; held jobs keep their entries', () => {
  const r = plan(POOLED, { 'ci-exec-e1': busy, 'dario-exec-e1': busy }, [ciJob, { ...ciJob, id: 102 }], { now: 0, idleMs: 10 * MIN, execCap: 3 });
  assert.deepEqual(r.start, ['pool-e1']);
  assert.equal(r.held, 1);
  assert.equal(r.queue.length, 2);
});

test('an idle pool row parks after poolIdleMs, long before idleMs, and is never warm', () => {
  const state = { 'pool-e1': idlePool('askalf/ci'), 'ci-exec-e1': { active: true, busy: false, idleSince: 0 } };
  assert.deepEqual(plan(POOLED, state, [], { now: 44000, idleMs: 10 * MIN }).park, []);
  assert.deepEqual(plan(POOLED, state, [], { now: 45000, idleMs: 10 * MIN }).park, ['pool-e1']);
});

// GitHub picks which idle listener a waiting job goes to. The plan counts one of them as taking it;
// the others that could be handed it must not be stopped while it waits (the job would wait out
// GitHub's hand-back, about 75 s, beside the listener that was kept).
const CI_LABELS = ['self-hosted', 'linux', 'x64', 'ci-exec'];
/** An idle pool row registered in `claimed` with `labels` (the labels of the job it claimed). */
const registeredPool = (claimed, labels = CI_LABELS) => ({ ...idlePool(claimed), claimedLabels: labels });

test('a pool row registered where a job waits is not parked, though an idle row of the repository is counted as taking the job', () => {
  const state = { 'pool-e1': registeredPool('askalf/ci'), 'ci-exec-e1': { active: true, busy: false, idleSince: 0 } };
  const opts = { now: 45000, idleMs: 10 * MIN, warm: ['ci-exec-e1'] };
  assert.deepEqual(plan(POOLED, state, [], opts).park, ['pool-e1'], 'nothing waits: it parks at its idle time');
  const r = plan(POOLED, state, [ciJob], opts);
  assert.deepEqual(r.park, [], 'GitHub may be handing it the job');
  assert.deepEqual(r.start, []);
  assert.deepEqual(r.queue, [], 'the repository\'s idle row is still the one counted for the job');
  // A pool row registered in another repository is not one GitHub can give this job to.
  assert.deepEqual(plan(POOLED, { ...state, 'pool-e1': registeredPool('askalf/dario') }, [ciJob], opts).park, ['pool-e1']);
  // Nor is it kept for a job its registration's labels do not cover, or when those labels are not known.
  const lane = { id: 102, repo: 'askalf/ci', labels: ['self-hosted', 'ci-fix'] };
  assert.deepEqual(plan(POOLED, state, [lane], opts).park, ['pool-e1']);
  assert.deepEqual(plan(POOLED, { ...state, 'pool-e1': idlePool('askalf/ci') }, [ciJob], opts).park, ['pool-e1']);
});

// A pool row registers with the labels of the job it claimed. One registered for a job that asked only
// for self-hosted cannot be handed a job that also asks for ci-exec: kept, it would hold the only exec
// slot every tick while the row that can run the job stays stopped.
test('a pool row whose registration does not cover the waiting job is still parked for room at the exec cap', () => {
  const state = { 'pool-e1': registeredPool('askalf/ci', ['self-hosted']) };
  const r = plan(POOLED, state, [ciJob], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 1 });
  assert.deepEqual(r.room, ['pool-e1']);
  assert.deepEqual(r.start, ['ci-exec-e1']);
  assert.deepEqual(r.afterPark, ['ci-exec-e1'], 'the start spends the slot the park frees');
  assert.equal(r.held, 0);
  // Registered with the labels the job asks for, GitHub may hand it the job: it is kept, and the job waits on the cap.
  const able = plan(POOLED, { 'pool-e1': registeredPool('askalf/ci') }, [ciJob], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 1 });
  assert.deepEqual(able.room, []);
  assert.deepEqual(able.park, []);
});

test('with two idle rows of a repository and one queued job, neither is parked, however long both have idled', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'app-exec-e1': idle, 'app-exec-e2': idle };
  assert.deepEqual(plan(rows, state, [], { now: 11 * MIN, idleMs: 10 * MIN }).park, ['app-exec-e1', 'app-exec-e2']);
  assert.deepEqual(plan(rows, state, [job('askalf/app', 'app-exec')], { now: 11 * MIN, idleMs: 10 * MIN }).park, []);
  // A job of another repository, or one their labels do not cover, keeps neither.
  assert.deepEqual(plan(rows, state, [job('askalf/dario', 'redline')], { now: 11 * MIN, idleMs: 10 * MIN }).park, ['app-exec-e1', 'app-exec-e2']);
  assert.deepEqual(plan(rows, state, [job('askalf/app', 'app-build')], { now: 11 * MIN, idleMs: 10 * MIN }).park, ['app-exec-e1', 'app-exec-e2']);
});

test('a job a webhook announced that the listing does not show yet keeps a listener from parking, and starts nothing', () => {
  const state = { 'pool-e1': registeredPool('askalf/ci'), 'ci-exec-e1': { active: true, busy: false, idleSince: 0 } };
  const r = plan(POOLED, state, [], { now: 11 * MIN, idleMs: 10 * MIN, expected: [ciJob] });
  assert.deepEqual(r.park, []);
  assert.deepEqual(r.start, []);
  assert.deepEqual(r.queue, []);
  // It takes no row either: with the repository's row stopped, the kick started it (kickPlan), not the plan.
  const off = plan(POOLED, {}, [], { now: 0, idleMs: 10 * MIN, expected: [ciJob] });
  assert.deepEqual(off.start, []);
  assert.deepEqual(off.queue, []);
});

test('an idle exec listener a waiting job may be handed is not parked to make room at the exec cap', () => {
  // The cap is full: dario's two idle rows hold two slots and cordon's job needs a third.
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'dario-exec-e1': idle, 'dario-exec-e2': idle, 'dario-exec-e3': busy };
  const opts = { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 };
  const before = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], opts);
  assert.deepEqual(before.room, ['dario-exec-e1'], 'no dario job waits: one idle row makes room');
  assert.deepEqual(before.afterPark, ['cordon-exec-e1'], 'and the start it makes room for waits for the park');
  // A dario job waits too. e1 is counted as taking it, and e2 may be the one GitHub hands it to.
  const r = plan(CAPPED, state, [job('askalf/dario', 'dario-exec'), job('askalf/cordon', 'cordon-exec')], opts);
  assert.deepEqual(r.room, []);
  assert.deepEqual(r.park, []);
  assert.equal(r.held, 1, 'cordon\'s job waits for a slot');
});

test('the review cap still parks an idle review listener a waiting review could reach: that park is the cap', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'dario-redline-e1': busy, 'dario-redline-e2': idle };
  const r = plan(REDLINED, state, [review('askalf/dario')], { now: 1000, idleMs: 10 * MIN, redlineCap: 1 });
  assert.deepEqual(r.room, ['dario-redline-e2']);
});

test('offeredRows: the idle listeners of a job\'s repository that cover it, and the pool rows registered there with labels that cover it', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'ci-exec-e1': idle, 'dario-exec-e1': idle, 'pool-e1': registeredPool('askalf/ci'), 'pool-e2': idlePool(null) };
  assert.deepEqual([...offeredRows(POOLED, state, [ciJob])].sort(), ['ci-exec-e1', 'pool-e1']);
  assert.deepEqual([...offeredRows(POOLED, state, [])], []);
  // A pool row registered with other labels, or with labels that are not known, is handed nothing.
  assert.deepEqual([...offeredRows(POOLED, { 'pool-e1': registeredPool('askalf/ci', ['self-hosted']) }, [ciJob])], []);
  assert.deepEqual([...offeredRows(POOLED, { 'pool-e1': idlePool('askalf/ci') }, [ciJob])], []);
  // A listener with a job, and a unit that is not running, are handed nothing.
  assert.deepEqual([...offeredRows(POOLED, { 'ci-exec-e1': busy, 'pool-e1': { active: false, busy: false, claimed: 'askalf/ci', claimedLabels: CI_LABELS } }, [ciJob])], []);
  // A webhook spells the repository as GitHub does, the manifest as it was typed.
  assert.deepEqual([...offeredRows(POOLED, state, [{ ...ciJob, repo: 'AskAlf/CI' }])].sort(), ['ci-exec-e1', 'pool-e1']);
});

test('an exec start is named in afterPark only when it spends a slot a room park frees', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  // Cap 3, two running (one idle and spare, one busy): cordon's first job takes the free slot, its second the one the park frees.
  const state = { 'dario-exec-e1': idle, 'dario-exec-e3': busy };
  const r = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec'), job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 });
  assert.deepEqual(r.room, ['dario-exec-e1']);
  assert.deepEqual(r.start, ['cordon-exec-e1', 'cordon-exec-e2']);
  assert.deepEqual(r.afterPark, ['cordon-exec-e2']);
  // No park, no afterPark: the answer has the shape it always had.
  assert.equal('afterPark' in plan(CAPPED, {}, [job('askalf/cordon', 'cordon-exec')], { now: 0, idleMs: 10 * MIN, execCap: 3 }), false);
});

// The tick's path past its parks: the plan, the parks that were kept, the starts that follow, the state
// file it publishes and the wake a job's end gives the jobs left waiting.
test('a kept room park leaves its start for the next tick: the state file counts the job as held, and a job that ends wakes the dispatcher', () => {
  const idle = { raw: 'active', active: true, busy: false, idleSince: 0 };
  const state = { 'dario-exec-e1': idle, 'dario-exec-e2': { ...busy, raw: 'active' }, 'dario-exec-e3': { ...busy, raw: 'active' } };
  const queued = [{ id: 1, ...job('askalf/cordon', 'cordon-exec') }];
  const decided = plan(CAPPED, state, queued, { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 });
  assert.deepEqual([decided.room, decided.start, decided.afterPark, decided.held], [['dario-exec-e1'], ['cordon-exec-e1'], ['cordon-exec-e1'], 0]);
  const publish = (done) => stateDoc({ now: 5 * MIN, mode: 'on', rows: CAPPED, state, marks: [], queued, decided: done, knobs: { pollSec: 30, idleMin: 10, execCap: 3, poolMax: 0, warm: [] }, load: 3, github: {}, events: [] });
  const tickOf = (doc, name) => doc.rows.find((r) => r.name === name).tick;

  // The park went through: the start follows it, nothing waits, and a job's end has nobody to wake the dispatcher for.
  const through = afterParks(CAPPED, decided, new Set());
  assert.deepEqual([through.begin, through.waits], [['cordon-exec-e1'], []]);
  assert.equal(publish(through.done).held, 0);
  assert.deepEqual([tickOf(publish(through.done), 'cordon-exec-e1'), tickOf(publish(through.done), 'dario-exec-e1')], ['start', 'park-room']);
  assert.equal(wakesOnEnd(through.done.held), false);

  // The park kept its listener (a job reached it, or one was announced for it): it still holds the slot.
  const kept = afterParks(CAPPED, decided, new Set(['dario-exec-e1']));
  assert.deepEqual([kept.begin, kept.waits], [[], ['cordon-exec-e1']]);
  const doc = publish(kept.done);
  assert.equal(doc.held, 1, 'the job whose start was left is published as held');
  assert.deepEqual([tickOf(doc, 'cordon-exec-e1'), tickOf(doc, 'dario-exec-e1')], [null, null], 'neither the start nor the park is reported as made');
  assert.equal(wakesOnEnd(kept.done.held), true, 'a job that ends wakes the dispatcher for it');
});

test('afterParks: parks pay off a load above the exec cap before any start', () => {
  // Cap 3 and four running: two idle, two busy. Two cordon jobs share the one stopped cordon row.
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'dario-exec-e1': idle, 'dario-exec-e2': idle, 'dario-exec-e3': busy, 'cordon-exec-e1': busy };
  const decided = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec'), job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 });
  assert.deepEqual([decided.room, decided.afterPark, decided.excess, decided.held], [['dario-exec-e1', 'dario-exec-e2'], ['cordon-exec-e2'], 1, 1]);
  // Both parks through: four less two is two running, and the start makes three.
  assert.deepEqual(afterParks(CAPPED, decided, new Set()).begin, ['cordon-exec-e2']);
  // One park kept: the other only brings the load down to the cap. A start would make four again.
  const one = afterParks(CAPPED, decided, new Set(['dario-exec-e2']));
  assert.deepEqual([one.begin, one.waits, one.done.held], [[], ['cordon-exec-e2'], 2]);
  // Under the cap there is nothing to pay off: with more parks than starts, a kept park costs no start.
  const under = { start: ['cordon-exec-e2'], park: ['dario-exec-e1', 'dario-exec-e2'], room: ['dario-exec-e1', 'dario-exec-e2'], held: 0, queue: [], afterPark: ['cordon-exec-e2'] };
  assert.deepEqual(afterParks(CAPPED, under, new Set(['dario-exec-e2'])).begin, ['cordon-exec-e2']);
  // A review row parked for room frees no exec slot.
  const review = { ...under, room: ['dario-redline-e1'], park: ['dario-redline-e1'] };
  assert.deepEqual(afterParks(CAPPED, review, new Set()).waits, ['cordon-exec-e2']);
});

test('afterParks: a row a kick started while the parks were out is neither started again nor counted as waiting', () => {
  const decided = { start: ['cordon-exec-e1', 'cordon-exec-e2'], park: ['dario-exec-e1', 'dario-exec-e2'], room: ['dario-exec-e1', 'dario-exec-e2'], held: 0, queue: [], afterPark: ['cordon-exec-e1', 'cordon-exec-e2'] };
  const started = (name) => name === 'cordon-exec-e2';
  // Its park was kept, so its start would have been left: the kick made it, and no job is held for it.
  const left = afterParks(CAPPED, decided, new Set(['dario-exec-e2']), { active: started });
  assert.deepEqual([left.begin, left.waits, left.done.held, left.done.start], [['cordon-exec-e1'], [], 0, ['cordon-exec-e1', 'cordon-exec-e2']]);
  // Both parks through: it is not started twice.
  assert.deepEqual(afterParks(CAPPED, decided, new Set(), { active: started }).begin, ['cordon-exec-e1']);
  // It keeps its place in the budget: a kick-started first row does not hand its slot to the second.
  const first = afterParks(CAPPED, decided, new Set(['dario-exec-e2']), { active: (name) => name === 'cordon-exec-e1' });
  assert.deepEqual([first.begin, first.waits], [[], ['cordon-exec-e2']]);
});

// The tick's exec budget, as the dispatcher carries it: what the tick leaves for the kick path, a kick's
// decision against it (kickStep) and the load with that decision in it (kickView), then the starts that
// waited for the parks (afterParks). Four repositories: a's row is warm, b's listeners are idle and cold, c's and d's are stopped.
const BUDGET = managedRows(`
a-exec-e1 repo:askalf/a exec gha-exec /srv/gha/a-exec-e1 self-hosted,Linux,X64,a-exec ephemeral
b-exec-e1 repo:askalf/b exec gha-exec /srv/gha/b-exec-e1 self-hosted,Linux,X64,b-exec ephemeral
b-exec-e2 repo:askalf/b exec gha-exec /srv/gha/b-exec-e2 self-hosted,Linux,X64,b-exec ephemeral
c-exec-e1 repo:askalf/c exec gha-exec /srv/gha/c-exec-e1 self-hosted,Linux,X64,c-exec ephemeral
c-exec-e2 repo:askalf/c exec gha-exec /srv/gha/c-exec-e2 self-hosted,Linux,X64,c-exec ephemeral
d-exec-e1 repo:askalf/d exec gha-exec /srv/gha/d-exec-e1 self-hosted,Linux,X64,d-exec ephemeral
`);
const BUDGET_WARM = ['a-exec-e1'];
/** One tick, then one kick while its parks are out, then the starts that waited: the rows holding an exec slot at the end. */
function tickThenKick(state, queued, kick, cap) {
  const promises = new Map();
  const t = tick(state, queued, promises, cap, 1000);
  const { step } = deliver(t.last, promises, { id: 900, ...kick }, cap, 1500);
  const { load, after, holders } = t.parked();
  return { decided: t.decided, fast: step.fast, load, after, holders };
}

test('a warm row given a listed job holds its slot in the kick path\'s count: a kick for another repository does not start a row in it', () => {
  // Cap 2. The listing shows a job for a (its warm idle row takes it) and one for c (its row is stopped); b's
  // idle listener is parked to make room for c's start, which waits for that park.
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'a-exec-e1': idle, 'b-exec-e1': idle };
  const r = tickThenKick(state, [job('askalf/a', 'a-exec'), job('askalf/c', 'c-exec')], job('askalf/d', 'd-exec'), 2);
  assert.deepEqual([r.decided.room, r.decided.afterPark, r.decided.warmTook], [['b-exec-e1'], ['c-exec-e1'], ['a-exec-e1']]);
  assert.equal(execLoad(BUDGET, state, BUDGET_WARM, r.decided.warmTook), 2, 'b\'s listener and the warm row with a listed job');
  assert.equal(execLoad(BUDGET, state, BUDGET_WARM), 1, 'the unit readings alone show one: the count a kick was given before');
  // d's job is announced while the park is out: the cap is full, so its row is not started; the tick that follows takes it.
  assert.deepEqual(r.fast, { queue: false, start: null, take: null });
  assert.deepEqual(r.after.begin, ['c-exec-e1']);
  assert.equal(r.holders, 2, 'a\'s warm row and c\'s start: within the cap');
});

test('a warm row that takes a kicked job while the parks are out takes its slot from the starts that waited for them', () => {
  // Cap 2, both slots held by b's idle listeners. Two jobs for c: both listeners are parked, both starts wait.
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'a-exec-e1': idle, 'b-exec-e1': idle, 'b-exec-e2': idle };
  const r = tickThenKick(state, [job('askalf/c', 'c-exec'), job('askalf/c', 'c-exec')], job('askalf/a', 'a-exec'), 2);
  assert.deepEqual([r.decided.room, r.decided.afterPark], [['b-exec-e1', 'b-exec-e2'], ['c-exec-e1', 'c-exec-e2']]);
  // a's job is announced while the parks are out and its warm idle row takes it: no start, one more slot holder.
  assert.deepEqual(r.fast, { queue: false, start: null, take: 'a-exec-e1' });
  assert.deepEqual([r.after.begin, r.after.waits, r.after.done.held], [['c-exec-e1'], ['c-exec-e2'], 1]);
  assert.equal(r.holders, 2, 'a\'s warm row and one of c\'s starts: within the cap');
  // With no kick both starts are made.
  const decided = r.decided;
  const quiet = afterParks(BUDGET, decided, new Set(), { load: execLoad(BUDGET, state, BUDGET_WARM), cap: 2 });
  assert.deepEqual([quiet.begin, quiet.waits], [['c-exec-e1', 'c-exec-e2'], []]);
  // A kick that started one of the waiting rows itself is in the load already, and is not charged twice.
  const own = afterParks(BUDGET, decided, new Set(), { load: 3, cap: 2, active: (name) => name === 'c-exec-e1' });
  assert.deepEqual([own.begin, own.waits], [['c-exec-e2'], []]);
  // No exec cap (0): there are no room parks then, and nothing here reads the load.
  assert.deepEqual(afterParks(BUDGET, decided, new Set(), { load: 9, cap: 0 }).begin, ['c-exec-e1', 'c-exec-e2']);
});

// A tick replaces the readings the kicks' view is made from, and neither its listing nor its unit readings show
// a job on its way to a row, so each kick's decision is kept by job id (a promise). These tests run the
// dispatcher's own sequence: a kick (kickStep) leaves its promise, a tick ends the promises that are over
// (endPromises) and plans on its readings with the rest on them (promisedView), and the kicks and the starts
// that waited for a park read what it left with the promises live at that moment (kickView).
const KEEP = 15000;
/** A kick as the handler takes it: the step, the promise it leaves when it took a row, and the row it started in `last`. */
function deliver(last, promises, job, cap, now, started = new Map()) {
  endPromises(promises, { now });
  const step = kickStep(last, job, { execCap: cap, redlineCap: 0, warm: BUDGET_WARM, promises, started });
  if (!step) return { step };
  last.state = step.state;
  if (step.fast.take) promises.set(job.id, { job, take: step.fast.take, start: Boolean(step.fast.start), queue: step.fast.queue, at: now });
  return { step };
}
/** A tick as the dispatcher runs it, from its readings, its listing (`queued`, and `running`, the ids in progress) and the jobs deliveries said have started. */
function tick(readings, queued, promises, cap, now, running = new Set(), rows = BUDGET, started = new Map()) {
  // The dispatcher reads every managed row's unit.
  const state = Object.fromEntries(rows.map((r) => [r.name, readings[r.name] ?? { active: false, busy: false, idleSince: null }]));
  const seen = runningView(state, started);
  endPromises(promises, { now, state: seen, running });
  const toPlan = queued.filter((j) => !promises.has(j.id) && !started.has(j.id));
  const decided = plan(rows, promisedView(seen, promises), toPlan, { now: 5 * MIN, idleMs: 10 * MIN, warm: BUDGET_WARM, execCap: cap });
  const late = new Set(decided.afterPark ?? []);
  const last = { rows, state: decided.start.filter((n) => !late.has(n)).reduce((v, n) => rowStarted(v, n), state), warmTook: decided.warmTook ?? [], listed: new Set([...toPlan.map((j) => j.id), ...running]) };
  // Every park goes through: the load then, the starts that waited for them, and the slot holders once those are made.
  const parked = () => {
    const { load, state: view } = kickView(last, promises, BUDGET_WARM, started);
    const after = afterParks(rows, decided, new Set(), { load, cap, active: (name) => Boolean(view[name]?.active) });
    return { load, after, holders: load - decided.room.length + after.begin.length };
  };
  return { decided, last, parked };
}
const start0 = (state, rows = BUDGET) => ({ rows, state, warmTook: [], listed: new Set() });
const loadOf = (last, promises, started) => kickView(last, promises, BUDGET_WARM, started).load;
/** What a job's in_progress delivery leaves: its promise over, and the runner that has it. */
const startsOn = (promises, id, runner) => { promises.delete(id); return new Map([[id, { at: 1500, runner }]]); };
const idleRow = { active: true, busy: false, idleSince: 0 };
const jobOf = (id, repo) => ({ id, ...job(`askalf/${repo}`, `${repo}-exec`) });

test('a webhook for a job the tick listed decides nothing: the warm row the listing gave it is not charged twice, and the start that waited for the park is made', () => {
  // Cap 2. The listing shows a's job (its warm idle row takes it) and c's (its row is stopped); b's idle
  // listener is parked to make room for c's start.
  const promises = new Map();
  const t = tick({ 'a-exec-e1': idleRow, 'b-exec-e1': idleRow }, [jobOf(11, 'a'), jobOf(12, 'c')], promises, 2, 1000);
  assert.deepEqual([t.decided.room, t.decided.afterPark, loadOf(t.last, promises)], [['b-exec-e1'], ['c-exec-e1'], 2]);
  // a's webhook arrives while the park is out, before a worker shows on its row.
  assert.equal(deliver(t.last, promises, jobOf(11, 'a'), 2, 1500).step, null, 'listed: its row and its slot are decided');
  assert.equal(promises.size, 0);
  const { after } = t.parked();
  assert.deepEqual([after.begin, after.waits], [['c-exec-e1'], []], 'the park went through and the start is made in that tick');
  // A job the listing did not show is decided: d's row needs a slot and the cap is full.
  assert.deepEqual(deliver(t.last, promises, jobOf(13, 'd'), 2, 1500).step.fast, { queue: false, start: null, take: null });
});

test('a warm row is one slot, whatever counts it: a listed job, a promise and the job a delivery says it has', () => {
  // Cap 3. The listing gives B a's warm row. A was promised b's idle listener, and GitHub gives A to the warm row.
  const promises = new Map([[14, { job: jobOf(14, 'a'), take: 'b-exec-e1', queue: false, at: 1000 }]]);
  const { decided, last } = tick({ 'a-exec-e1': idleRow, 'b-exec-e1': idleRow }, [jobOf(15, 'a')], promises, 3, 2000);
  assert.deepEqual([decided.warmTook, loadOf(last, promises)], [['a-exec-e1'], 2], 'the warm row and b\'s listener');
  const started = startsOn(promises, 14, 'a-exec-e1');
  assert.equal(loadOf(last, promises, started), 2, 'the warm row has A: still one slot');
  assert.equal(deliver(last, promises, jobOf(16, 'd'), 3, 2500, started).step.fast.start, 'd-exec-e1', 'the third slot is free');
  // Promised on top of a listed job, it is one slot as well.
  const both = new Map();
  const t = tick({ 'a-exec-e1': idleRow, 'b-exec-e1': idleRow }, [jobOf(17, 'a')], both, 3, 2000);
  assert.equal(deliver(t.last, both, jobOf(18, 'a'), 3, 2500).step.fast.take, 'a-exec-e1');
  assert.equal(loadOf(t.last, both), 2);
});

test('a queued webhook for a job a delivery said has started decides nothing, though its promise is over and its row is busy', () => {
  // a's warm row is busy with A; its second row is stopped and there is room for it.
  const last = start0({ 'a-exec-e1': busy }, PAIR);
  const A = jobOf(20, 'a');
  assert.equal(deliver(last, new Map(), A, 2, 2000, startsOn(new Map(), 20, 'a-exec-e1')).step, null);
  assert.equal(deliver(last, new Map(), A, 2, 2000).step.fast.start, 'a-exec-e2', 'what deciding it does');
});

test('a webhook the listing missed keeps its warm row promised across the tick: the starts that waited for the parks leave room for its job', () => {
  // Cap 2, both slots held by b's idle listeners. a's job is announced while the tick's listing is out:
  // the kick gives it to a's warm idle row, against the view the tick is about to replace.
  const readings = { 'a-exec-e1': idleRow, 'b-exec-e1': idleRow, 'b-exec-e2': idleRow };
  const promises = new Map();
  const before = start0(readings);
  const kick = deliver(before, promises, jobOf(21, 'a'), 2, 1000);
  assert.deepEqual([kick.step.fast, loadOf(before, promises)], [{ queue: false, start: null, take: 'a-exec-e1' }, 3]);
  // The tick: its listing shows two jobs for c and not a's; a's row still reads idle (no worker yet).
  const t = tick(readings, [jobOf(22, 'c'), jobOf(23, 'c')], promises, 2, 2000);
  const { load, after, holders } = t.parked();
  assert.equal(load, 3, 'b\'s two listeners and a\'s warm row, promised to the job on its way');
  // The plan counts the promised row: it starts one row for c's two jobs and holds the other.
  assert.deepEqual([t.decided.room, t.decided.start, t.decided.held], [['b-exec-e1', 'b-exec-e2'], ['c-exec-e1'], 1]);
  assert.deepEqual([after.begin, after.waits], [['c-exec-e1'], []]);
  assert.equal(holders, 2, 'a\'s warm row and one of c\'s starts: within the cap');
  assert.equal(readings['a-exec-e1'].busy, false, 'the readings are not changed: the state file shows what the units read');
  // With the promise forgotten, as it was, both starts were made: three slot holders.
  assert.equal(tick(readings, [jobOf(22, 'c'), jobOf(23, 'c')], new Map(), 2, 2000).parked().holders + 1, 3);
});

test('two jobs and one warm row: the row promised to the job a webhook announced is not given to a listed job as well, and is counted once', () => {
  // Cap 2. A's webhook promises a's warm row. The tick's listing misses A and shows B, which fits the same
  // row, and C, whose row is stopped; b's idle listener is parked to make room.
  const readings = { 'a-exec-e1': idleRow, 'b-exec-e1': idleRow };
  const promises = new Map();
  deliver(start0(readings), promises, jobOf(31, 'a'), 2, 1000);
  const t = tick(readings, [jobOf(32, 'a'), jobOf(33, 'c')], promises, 2, 2000);
  assert.equal(t.decided.warmTook, undefined, 'the row is A\'s: B is not given it');
  const { load, after, holders } = t.parked();
  assert.equal(load, 2, 'b\'s listener and a\'s warm row, once');
  assert.deepEqual([t.decided.room, after.begin, after.waits], [['b-exec-e1'], ['c-exec-e1'], []], 'the park went through and C\'s start is made');
  assert.equal(holders, 2);
});

test('a job a webhook promised a row that the listing shows running on another row: the promise is over, and its row holds no slot', () => {
  // Cap 2. A's webhook promises a's warm row; GitHub gives A to another listener, where the listing shows it
  // in progress. The warm row reads idle, as it is.
  const promises = new Map();
  deliver(start0({ 'a-exec-e1': idleRow, 'b-exec-e1': idleRow }), promises, jobOf(41, 'a'), 2, 1000);
  assert.equal(promises.size, 1);
  const readings = { 'a-exec-e1': idleRow, 'b-exec-e1': idleRow, 'b-exec-e2': { active: true, busy: true, idleSince: null } };
  const t = tick(readings, [jobOf(43, 'c')], promises, 2, 2000, new Set([41]));
  assert.equal(promises.size, 0);
  const { load, after } = t.parked();
  assert.equal(load, 2, 'the busy listener and the cold idle one: the warm row is free');
  assert.deepEqual([t.decided.room, after.begin, after.waits], [['b-exec-e1'], ['c-exec-e1'], []]);
});

// a's warm row with a second, stopped one beside it.
const PAIR = managedRows(`
a-exec-e1 repo:askalf/a exec gha-exec /srv/gha/a-exec-e1 self-hosted,Linux,X64,a-exec ephemeral
a-exec-e2 repo:askalf/a exec gha-exec /srv/gha/a-exec-e2 self-hosted,Linux,X64,a-exec ephemeral
`);

test('a webhook delivered again across a tick that misses its job decides nothing while the promise lasts, and gets the same idle row once it is over', () => {
  // Cap 2. A's webhook promises a's warm row; a's second row is stopped. The tick's listing misses A.
  const promises = new Map();
  const A = jobOf(51, 'a');
  const readings = { 'a-exec-e1': idleRow };
  assert.equal(deliver(start0(readings, PAIR), promises, A, 2, 1000).step.fast.take, 'a-exec-e1');
  const { last } = tick(readings, [], promises, 2, 2000, new Set(), PAIR);
  assert.equal(loadOf(last, promises), 1);
  // Decided again it would find its row taken and start the stopped sibling, for one job.
  assert.equal(deliver(last, promises, A, 2, 3000).step, null);
  assert.equal(deliver(last, promises, A, 2, 1000 + KEEP - 1).step, null);
  assert.deepEqual(promises.get(A.id), { job: A, take: 'a-exec-e1', start: false, queue: false, at: 1000 }, 'the decision and when it was made are kept');
  // A tick that lists it does not plan it either, and leaves it to its promise.
  const seen = tick(readings, [A], promises, 2, 4000, new Set(), PAIR);
  assert.deepEqual([seen.decided.start, seen.last.listed.has(A.id)], [[], false]);
  assert.equal(deliver(seen.last, promises, A, 2, 5000).step, null);
  // 15 s after the first delivery, with no tick in between, the row reads idle in the kicks' view and is given again.
  assert.deepEqual(deliver(seen.last, promises, A, 2, 1000 + KEEP).step.fast, { queue: false, start: null, take: 'a-exec-e1' });
  assert.equal(loadOf(seen.last, promises), 1);
});

test('kickView: a promise that ends leaves the view at once, and a row a kick started stays running in it', () => {
  // Cap 2. The warm row is promised to a's job, and d's row is started for d's.
  const promises = new Map();
  const last = start0({ 'a-exec-e1': idleRow });
  deliver(last, promises, jobOf(54, 'a'), 2, 1000);
  assert.equal(deliver(last, promises, jobOf(55, 'd'), 2, 1000).step.fast.start, 'd-exec-e1');
  assert.equal(loadOf(last, promises), 2);
  // c's job waits on the cap while both last, and has a slot once they are over: no tick was needed.
  assert.equal(deliver(last, promises, jobOf(56, 'c'), 2, 1000 + KEEP - 1).step.fast.start, null);
  endPromises(promises, { now: 1000 + KEEP });
  assert.equal(loadOf(last, promises), 1, 'd\'s row was started: an idle listener now, still a slot');
  assert.deepEqual(kickView(last, promises, BUDGET_WARM).state['d-exec-e1'], { active: true, busy: false, idleSince: null });
  assert.equal(deliver(last, promises, jobOf(56, 'c'), 2, 1000 + KEEP).step.fast.start, 'c-exec-e1');
  // The review slots are counted in the same view: a started review row holds one, promised or not.
  const REVIEW = managedRows('dario-redline-e1 repo:askalf/dario read gha-redline /srv/gha/dario-redline-e1 self-hosted,Linux,X64,redline ephemeral');
  assert.equal(kickView(start0(rowStarted({}, 'dario-redline-e1'), REVIEW), new Map(), []).redlineLoad, 1);
});

test('runningView: the row a delivery says has a job is busy and holds its slot, whichever row the job was promised, until the job has ended', () => {
  // Cap 2. A's webhook promises a's warm row, b's idle listener holds the other slot, and d's job waits.
  const at = () => {
    const promises = new Map();
    const last = start0({ 'a-exec-e1': idleRow, 'b-exec-e1': idleRow });
    deliver(last, promises, jobOf(57, 'a'), 2, 1000);
    assert.equal(deliver(last, promises, jobOf(58, 'd'), 2, 1500).step.fast.start, null);
    return { last, promises };
  };
  // On another row: the warm one is free, and d's job has the slot at its next delivery.
  const other = at();
  const moved = startsOn(other.promises, 57, 'b-exec-e1');
  const view = kickView(other.last, other.promises, BUDGET_WARM, moved);
  assert.deepEqual([view.state['a-exec-e1'].busy, view.state['b-exec-e1'].busy, view.load], [false, true, 1]);
  assert.equal(deliver(other.last, other.promises, jobOf(58, 'd'), 2, 2000, moved).step.fast.start, 'd-exec-e1');
  // On the promised row: it holds its slot without the promise, and gives it back when the job has ended.
  const own = at();
  const kept = startsOn(own.promises, 57, 'a-exec-e1');
  assert.equal(loadOf(own.last, own.promises, kept), 2);
  kept.set(57, { at: 1800, runner: null });
  assert.equal(loadOf(own.last, own.promises, kept), 1);
  // A runner that is no row here changes nothing, and neither does the view it is laid on.
  assert.equal(runningView(own.last.state, startsOn(new Map(), 57, 'elsewhere')), own.last.state);
  assert.equal(own.last.state['a-exec-e1'].busy, false);
});

test('a tick that reads the row of a started job before its worker is seen keeps the row\'s slot, and gives the row to no other job', () => {
  // Cap 1. A started on a's warm row while the tick's listing was out: the listing shows A queued, and B, which fits
  // the same row; the row still reads idle.
  const promises = new Map();
  const started = startsOn(promises, 41, 'a-exec-e1');
  const t = tick({ 'a-exec-e1': idleRow }, [jobOf(41, 'a'), jobOf(42, 'a')], promises, 1, 2000, new Set(), PAIR, started);
  assert.deepEqual([t.decided.start, t.decided.held, t.decided.warmTook], [[], 1, undefined], 'A is not planned, and B waits for the slot');
  assert.equal(loadOf(t.last, promises, started), 1);
  assert.equal(deliver(t.last, promises, jobOf(43, 'a'), 1, 2500, started).step.fast.start, null);
});

test('a job promised a listener that was parked after the tick its kick read: the tick that reads the row down starts it', () => {
  // d's row is cold: nothing but a job starts it.
  const promises = new Map();
  const D = jobOf(60, 'd');
  assert.deepEqual(deliver(start0({ 'd-exec-e1': idleRow }), promises, D, 2, 1000).step.fast, { queue: false, start: null, take: 'd-exec-e1' });
  assert.deepEqual(tick({ 'a-exec-e1': idleRow }, [D], promises, 2, 2000).decided.start, ['d-exec-e1']);
  // One the kick started is not started again by a tick that reads it before it is up, and holds its slot.
  const other = new Map();
  assert.equal(deliver(start0({ 'a-exec-e1': idleRow }), other, D, 2, 1000).step.fast.start, 'd-exec-e1');
  const early = tick({ 'a-exec-e1': idleRow }, [D], other, 2, 1100);
  assert.deepEqual([early.decided.start, loadOf(early.last, other)], [[], 1]);
});

test('a promised row the manifest drops: the promise is over and the tick plans its job on the row that is left', () => {
  const promises = new Map();
  const A = jobOf(59, 'a');
  const both = start0({ 'a-exec-e1': idleRow }, PAIR);
  assert.equal(deliver(both, promises, A, 2, 1000).step.fast.take, 'a-exec-e1');
  const left = PAIR.filter((r) => r.name === 'a-exec-e2');
  const t = tick({ 'a-exec-e1': idleRow }, [A], promises, 2, 2000, new Set(), left);
  assert.equal(promises.size, 0);
  assert.deepEqual(t.decided.start, ['a-exec-e2']);
});

test('endPromises and promisedView: a promise ends when its job is in progress, when its row reads busy or is gone, or 15 s after the delivery', () => {
  const A = jobOf(61, 'a');
  const made = () => new Map([[61, { job: A, take: 'a-exec-e1', queue: false, at: 1000 }]]);
  const idle = { 'a-exec-e1': idleRow };
  let p = made();
  endPromises(p, { now: 2000, state: idle });
  assert.equal(p.size, 1);
  assert.deepEqual(promisedView(idle, p)['a-exec-e1'], { active: true, busy: true, idleSince: null });
  assert.equal(execLoad(BUDGET, promisedView(idle, p), BUDGET_WARM), 1, 'the warm row holds a slot while the job is on its way');
  assert.equal(promisedView(idle, new Map()), idle, 'no promise: the readings as they are');
  p = made(); endPromises(p, { now: 2000, state: idle, running: new Set([61]) });
  assert.equal(p.size, 0, 'in progress, on this row or another');
  p = made(); endPromises(p, { now: 2000, state: { 'a-exec-e1': { active: true, busy: true, idleSince: null } } });
  assert.equal(p.size, 0, 'the row has a job: counted as it reads');
  p = made(); endPromises(p, { now: 2000, state: { 'b-exec-e1': idleRow } });
  assert.equal(p.size, 0, 'the row is not managed any more');
  // Down: an idle listener the kick took was parked after the tick it read, and nothing starts it. One the kick
  // started itself is on its way.
  const down = { 'a-exec-e1': { active: false, busy: false, idleSince: null } };
  p = made(); endPromises(p, { now: 2000, state: down });
  assert.equal(p.size, 0, 'taken as idle, and down');
  p = made(); p.get(61).start = true; endPromises(p, { now: 2000, state: down });
  assert.equal(p.size, 1, 'started by the kick, and not up yet');
  p = made(); endPromises(p, { now: 1000 + KEEP - 1 });
  assert.equal(p.size, 1, 'a kick has no readings of its own: only the time counts');
  endPromises(p, { now: 1000 + KEEP });
  assert.equal(p.size, 0);
  // A row a kick started after the readings reads stopped: promised, it is running and holds its slot.
  const started = promisedView({}, new Map([[62, { job: jobOf(62, 'd'), take: 'd-exec-e1', queue: false, at: 1000 }]]));
  assert.deepEqual([started['d-exec-e1'].active, execLoad(BUDGET, started, BUDGET_WARM)], [true, 1]);
  // A pool row carries the repository it was promised for.
  const pooled = promisedView({}, new Map([[63, { job: jobOf(63, 'a'), take: 'pool-e1', queue: true, at: 1000 }]]));
  assert.equal(pooled['pool-e1'].claimed, 'askalf/a');
});

test('afterParks: with a review cap, the plan\'s count of held exec jobs grows with the total', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'dario-exec-e1': idle, 'dario-exec-e2': busy, 'dario-exec-e3': busy };
  const decided = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3, redlineCap: 2 });
  assert.deepEqual(decided.heldBy, { exec: 0, redline: 0 });
  const kept = afterParks(CAPPED, decided, new Set(['dario-exec-e1']), { load: 3, cap: 3 });
  assert.deepEqual([kept.done.held, kept.done.heldBy], [1, { exec: 1, redline: 0 }]);
  // Without a review cap the plan has no breakdown, and none is made up.
  const plain = plan(CAPPED, state, [job('askalf/cordon', 'cordon-exec')], { now: 5 * MIN, idleMs: 10 * MIN, execCap: 3 });
  assert.equal('heldBy' in afterParks(CAPPED, plain, new Set(['dario-exec-e1']), { load: 3, cap: 3 }).done, false);
});

test('recentKicks: the jobs announced in the last 15 s, and the older ones dropped', () => {
  const kicks = new Map([[1, { job: { id: 1 }, at: 1000 }], [2, { job: { id: 2 }, at: 9000 }]]);
  assert.deepEqual(recentKicks(kicks, 1000 + KICK_KEEP_MS - 1).map((j) => j.id), [1, 2]);
  assert.deepEqual(recentKicks(kicks, 1000 + KICK_KEEP_MS).map((j) => j.id), [2]);
  assert.deepEqual([...kicks.keys()], [2]);
  assert.deepEqual(recentKicks(kicks, 9000 + KICK_KEEP_MS), []);
  assert.equal(kicks.size, 0);
});

test('kickPlan: an idle row of the repository takes the job; else the job is queued and one pool row starts, under the cap', () => {
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': { active: true, busy: false } }, ciJob), { queue: false, start: null, take: 'ci-exec-e1' });
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy }, ciJob), { queue: true, start: 'pool-e1', take: 'pool-e1' });
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': idlePool('askalf/ci') }, ciJob), { queue: true, start: null, take: 'pool-e1' });
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': idlePool(null) }, ciJob), { queue: true, start: null, take: 'pool-e1' });
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy, 'pool-e1': idlePool('askalf/dario') }, ciJob), { queue: true, start: 'pool-e2', take: 'pool-e2' });
  assert.deepEqual(kickPlan(POOLED, { 'ci-exec-e1': busy }, ciJob, { execCap: 1, load: 1 }), { queue: true, start: null, take: null });
  assert.deepEqual(kickPlan(POOLED, {}, { id: 7, repo: 'other/x', labels: ['self-hosted'] }), { queue: false, start: null, take: null });
});

test('kickPlan: a stopped row of the repository is started at the kick, before the pool, and held at the exec cap', () => {
  assert.deepEqual(kickPlan(CAPPED, { 'dario-exec-e1': busy }, job('askalf/dario', 'dario-exec')), { queue: false, start: 'dario-exec-e2', take: 'dario-exec-e2' });
  assert.deepEqual(kickPlan(CAPPED, { 'dario-exec-e1': busy }, job('askalf/dario', 'dario-exec'), { execCap: 2, load: 2 }), { queue: false, start: null, take: null });
  // The cap is the exec tier's: a read-tier row starts at the cap.
  assert.deepEqual(kickPlan(CAPPED, {}, job('askalf/dario', 'redline'), { execCap: 1, load: 1 }), { queue: false, start: 'dario-redline-e1', take: 'dario-redline-e1' });
  // A stopped row whose unit is held failed is the last pick, and still tried when it is the only one.
  const failed = { active: false, busy: false, idleSince: null, raw: 'failed' };
  assert.equal(kickPlan(CAPPED, { 'dario-exec-e1': busy, 'dario-exec-e2': failed }, job('askalf/dario', 'dario-exec')).start, 'dario-exec-e3');
  assert.equal(kickPlan(CAPPED, { 'dario-exec-e1': busy, 'dario-exec-e2': failed, 'dario-exec-e3': busy }, job('askalf/dario', 'dario-exec')).start, 'dario-exec-e2');
});

test('a burst of kicks: each job takes its own row, so none waits the listing (eight jobs of one repository, two started per tick otherwise)', () => {
  const rows = managedRows(`
dario-exec-e1 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e1 self-hosted,Linux,X64,dario-exec ephemeral
dario-exec-e2 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e2 self-hosted,Linux,X64,dario-exec ephemeral
dario-exec-e3 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e3 self-hosted,Linux,X64,dario-exec ephemeral
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64,pool ephemeral
pool-e2 pool:askalf exec gha-exec /srv/gha/pool-e2 self-hosted,Linux,X64,pool ephemeral
`);
  // The last tick's view: e1 warm and idle, e2 idle, the rest stopped.
  let state = { 'dario-exec-e1': { active: true, busy: false, idleSince: 0 }, 'dario-exec-e2': { active: true, busy: false, idleSince: 0 } };
  const taken = [];
  const started = [];
  for (let id = 1; id <= 6; id += 1) {
    const j = { id, repo: 'askalf/dario', labels: ['self-hosted', 'dario-exec'] };
    const fast = kickPlan(rows, state, j);
    taken.push(fast.take);
    if (fast.start) started.push(fast.start);
    state = promised(state, fast, j.repo);
  }
  assert.deepEqual(taken, ['dario-exec-e1', 'dario-exec-e2', 'dario-exec-e3', 'pool-e1', 'pool-e2', null]);
  assert.deepEqual(started, ['dario-exec-e3', 'pool-e1', 'pool-e2']);
  assert.equal(state['pool-e1'].claimed, 'askalf/dario');
  assert.equal(state['dario-exec-e3'].claimed, undefined);
});

test('promised: the row a kick took reads running and busy until the next view; no take leaves the view as it was', () => {
  const state = { 'ci-exec-e1': { active: true, busy: false, idleSince: 5 } };
  assert.deepEqual(promised(state, { queue: false, start: null, take: 'ci-exec-e1' }, 'askalf/ci'), { 'ci-exec-e1': { active: true, busy: true, idleSince: null } });
  assert.deepEqual(promised(state, { queue: true, start: 'pool-e1', take: 'pool-e1' }, 'askalf/ci')['pool-e1'], { active: true, busy: true, idleSince: null, claimed: 'askalf/ci' });
  assert.equal(promised(state, { queue: true, start: null, take: null }, 'askalf/ci'), state);
  assert.equal(state['ci-exec-e1'].busy, false);
});

test('POOL_MAX: limitPool keeps the first pool rows in manifest order; 0 turns the pool off, null keeps them all', () => {
  assert.deepEqual(limitPool(POOLED, 1).map((r) => r.name), ['ci-exec-e1', 'dario-exec-e1', 'pool-e1']);
  assert.deepEqual(limitPool(POOLED, null).map((r) => r.name), POOLED.map((r) => r.name));
  const off = limitPool(POOLED, 0);
  assert.deepEqual(plan(off, { 'ci-exec-e1': busy }, [ciJob], { now: 0, idleMs: 10 * MIN }), { start: [], park: [], room: [], held: 0, queue: [] });
  assert.deepEqual(kickPlan(off, { 'ci-exec-e1': busy }, ciJob), { queue: false, start: null, take: null });
});

test('endEntries: an entry a row claimed is not written again while the row comes up, and is once it has another job, is down or claimed another', () => {
  const rows = managedRows(`
pool-e1 pool:askalf exec gha-exec /srv/gha/pool-e1 self-hosted,Linux,X64 ephemeral
pool-e2 pool:askalf exec gha-exec /srv/gha/pool-e2 self-hosted,Linux,X64 ephemeral
`);
  const up = { active: true, busy: false, idleSince: null };
  const dir = mkdtempSync(join(tmpdir(), 'pool-entries-'));
  const file = (name) => join(dir, name);
  syncQueue(dir, [ciJob], 1000);
  const wrote = { at: 1000, ino: entryIno(dir, String(ciJob.id)) };
  assert.equal(Number.isInteger(wrote.ino), true);
  const kept = (state, now = 2000, entry = wrote, over = rows) => { const e = new Map([[ciJob.id, entry]]); endEntries(dir, e, over, (r) => state[r.name], { now }); return e.size === 1; };
  assert.equal(kept({}), true, 'nobody claimed it');
  assert.equal(kept({}, 1000 + KICK_KEEP_MS), false);
  // The second row claims it, as the mint step does, while the claims are read: its own was read a moment ago.
  const claiming = [rows[1], { ...rows[0], get name() { if (entryIno(dir, String(ciJob.id)) !== null) renameSync(file(String(ciJob.id)), file('.pool-e2')); return 'pool-e1'; } }];
  assert.equal(kept({ 'pool-e2': up }, 2000, wrote, claiming), true, 'claimed between the two looks: it was in the queue');
  assert.deepEqual(readdirSync(dir), ['.pool-e2']);
  assert.equal(kept({ 'pool-e2': up }), true);
  assert.equal(kept({ 'pool-e1': up, 'pool-e2': { ...up, busy: true } }), false, 'GitHub gave it a job, this one or another');
  assert.equal(kept({ 'pool-e1': up, 'pool-e2': { ...up, active: false } }), false);
  assert.equal(kept({ 'pool-e2': { ...up, busy: true } }, 2000, { at: 1000, ino: null }), true, 'claimed before its inode was read: who has it is not known');
  // It claims another job's entry later: the first is nobody's.
  syncQueue(dir, [{ ...ciJob, id: 555 }], 2000);
  renameSync(file('555'), file('.pool-e2'));
  assert.equal(kept({ 'pool-e2': up }), false);
});

test('syncQueue writes one entry per routed job by id, keeps them while routed, leaves claim files alone, and ages the rest out after 15 s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-queue-'));
  syncQueue(dir, [ciJob, { ...ciJob, id: 102 }, { id: 0, repo: 'askalf/ci', labels: [] }], Date.now());
  assert.deepEqual(readdirSync(dir).sort(), ['101', '102']);
  assert.equal(readFileSync(join(dir, '101'), 'utf8'), 'repo:askalf/ci self-hosted,Linux,X64,ci-exec\n');
  writeFileSync(join(dir, '.pool-e1'), 'repo:askalf/ci self-hosted,Linux,X64,ci-exec\n');
  syncQueue(dir, [ciJob], Date.now());
  assert.deepEqual(readdirSync(dir).sort(), ['.pool-e1', '101', '102']);
  syncQueue(dir, [ciJob], Date.now() + 16000);
  assert.deepEqual(readdirSync(dir).sort(), ['.pool-e1', '101']);
  // A kept id's entry stays past 15 s though the job is not routed, and one a row has claimed is not written again.
  syncQueue(dir, [{ ...ciJob, id: 103 }], Date.now() + 16000, [101, 104]);
  assert.deepEqual(readdirSync(dir).sort(), ['.pool-e1', '101', '103']);
  syncQueue(dir, [], Date.now() + 16000, []);
  assert.deepEqual(readdirSync(dir).sort(), ['.pool-e1']);
  assert.equal(claimOf(dir, 'pool-e1'), 'askalf/ci');
  assert.equal(claimOf(dir, 'pool-e2'), null);
  // The labels the row registered with, in lower case; none for no claim or a claim that names none.
  assert.deepEqual(claimLabels(dir, 'pool-e1'), ['self-hosted', 'linux', 'x64', 'ci-exec']);
  assert.equal(claimLabels(dir, 'pool-e2'), null);
  writeFileSync(join(dir, '.pool-e3'), 'repo:askalf/ci\n');
  assert.equal(claimLabels(dir, 'pool-e3'), null);
});

const found = (repo) => ({ queued: [job(repo, 'x')], taken: [`${repo}-busy`] });

test('one repository failing leaves the others listed', async () => {
  const r = await collectJobs(['askalf/a', 'askalf/b', 'askalf/c'], async (repo) => {
    if (repo === 'askalf/b') throw new Error('GitHub 404 on repos/askalf/b/actions/runs');
    return found(repo);
  }, { concurrency: 2 });
  assert.deepEqual(r.queued.map((j) => j.repo).sort(), ['askalf/a', 'askalf/c']);
  assert.deepEqual([...r.taken].sort(), ['askalf/a-busy', 'askalf/c-busy']);
  assert.deepEqual([...r.failed.keys()], ['askalf/b']);
  assert.equal(r.floor, null);
});

/** A job as GitHub lists it under a run. */
const listed = (o = {}) => ({ id: 71, run_id: 18000000001, run_attempt: 1, runner_id: 501, status: 'in_progress', labels: ['self-hosted', 'Linux', 'ci-exec'], runner_name: 'ci-exec-e1', created_at: '2026-10-15T19:00:00Z', started_at: '2026-10-15T19:00:07Z', ...o });

test('jobsOf: a run\'s queued jobs wait, and a job in progress names its runner and carries its queue wait with the ids its completed hook checks', () => {
  const r = jobsOf('askalf/ci', [
    listed(),
    listed({ id: 72, status: 'queued', runner_name: null, started_at: '2026-10-15T19:00:00Z' }),
    listed({ id: 73, status: 'completed' }),
    listed({ id: 74, labels: ['ubuntu-latest'], runner_name: 'GitHub Actions 3' }),
    listed({ id: 75, runner_name: 'ci-exec-e2', started_at: 'soon' }),
  ]);
  assert.deepEqual(r.queued, [{ id: 72, repo: 'askalf/ci', labels: ['self-hosted', 'Linux', 'ci-exec'] }]);
  assert.deepEqual(r.taken, ['ci-exec-e1', 'ci-exec-e2'], 'a job whose times do not parse still holds its runner');
  assert.deepEqual(r.started, [{ id: 71, repo: 'askalf/ci', runner: 'ci-exec-e1', labels: ['self-hosted', 'Linux', 'ci-exec'], startedAt: Date.parse('2026-10-15T19:00:07Z'), waitMs: 7000, runId: 18000000001, runAttempt: 1, runnerId: 501 }]);
});

test('tookJobs: the timing of each job one of the registrations took, in progress or finished; no other registration\'s job, no queued job, and none whose times do not parse', () => {
  const r = tookJobs('askalf/ci', [
    listed({ id: 71, status: 'completed', conclusion: 'success' }),
    listed({ id: 72, status: 'completed', conclusion: 'success', runner_id: 502, runner_name: 'ci-exec-e2' }),
    listed({ id: 73, runner_id: 503, runner_name: 'ci-exec-e3' }),
    listed({ id: 74, status: 'completed', conclusion: 'skipped', runner_id: 501, started_at: '2026-10-15T18:59:59Z' }),
    listed({ id: 75, status: 'queued', runner_id: 501, runner_name: null }),
    listed({ id: 76, runner_id: null }),
  ], new Set([501, 503]));
  assert.deepEqual(r.map((t) => [t.id, t.runner, t.runnerId, t.waitMs]), [[71, 'ci-exec-e1', 501, 7000], [73, 'ci-exec-e3', 503, 7000]]);
});

test('findUnseen: of the newest runs, each one not finished, or finished since, is read, every attempt\'s jobs, until no registration is left to find, between runs and between pages; a run finished before, or with no time, is not read; a request that fails throws', async () => {
  const since = Date.parse('2026-10-15T19:00:00Z');
  const done = (id, at) => ({ id, status: 'completed', updated_at: at });
  const runs = [done(9001, '2026-10-15T19:00:05Z'), done(9002, '2026-10-15T18:59:59Z'), done(9003), { id: 9004, status: 'in_progress', updated_at: '2026-10-15T18:00:00Z' }, done(9005, '2026-10-15T19:00:00Z'), done(9006, '2026-10-15T19:00:40Z')];
  // Each run's jobs, page by page.
  const jobs = {
    9001: [[listed({ id: 71, status: 'completed' }), listed({ id: 75, runner_id: 505, runner_name: 'ci-exec-e5' })]],
    9004: [[listed({ id: 76, runner_id: 506, runner_name: 'ci-exec-e6' })], [listed({ id: 72, runner_id: 502, runner_name: 'ci-exec-e2' })], [listed({ id: 77, runner_id: 507, runner_name: 'ci-exec-e7' })]],
    9005: [[listed({ id: 73, status: 'completed', runner_id: 503, runner_name: 'ci-exec-e3' })]],
  };
  const asked = [];
  const found = [];
  const shown = new Set();
  const list = async (path, key, most, onPage) => {
    if (path.endsWith('/runs')) {
      asked.push(`runs ${key} ${most}`);
      return runs;
    }
    const id = path.split('/').at(-2);
    for (const [i, page] of (jobs[id] ?? [[]]).entries()) {
      asked.push(`${id} ${path.split('?')[1]} ${key} ${most} page ${i + 1}`);
      if (onPage(page) === false) break;
    }
    return [];
  };
  const onFound = (ts) => { for (const t of ts) { shown.add(t.runnerId); found.push(t.id); } };
  const sought = (regs) => ({ regs: new Set(regs), since, left: () => regs.some((reg) => !shown.has(reg)) });
  await findUnseen('askalf/ci', sought([501, 502]), { list, onFound });
  assert.deepEqual(asked, ['runs workflow_runs 1', '9001 filter=all jobs 10 page 1', '9004 filter=all jobs 10 page 1', '9004 filter=all jobs 10 page 2']);
  assert.deepEqual(found, [71, 72]);
  // One registration is never found: every run to read is read, and the search ends.
  asked.length = 0;
  shown.clear();
  await findUnseen('askalf/ci', sought([503, 509]), { list, onFound });
  assert.deepEqual(asked.map((a) => a.split(' ')[0]), ['runs', '9001', '9004', '9004', '9004', '9005', '9006']);
  await assert.rejects(findUnseen('askalf/ci', sought([509]), { list: async (path) => { if (path.includes('/9004/')) throw new Error('GitHub 502'); return path.endsWith('/runs') ? runs : []; }, onFound }), /GitHub 502/);
});

test('unseenList: the search does not ask once its own token is within 200 requests of the rate floor, whatever another token has left, and the tick\'s listing still answers with that token; an answer that brings the token there stops the search before its next request; a search\'s answer under the floor does not stop a tick that lists with another token; above that it asks, with no page after the one that has the last job it looks for', async () => {
  const floor = /^\d+$/.test(String(process.env.RATE_FLOOR ?? '')) ? Number(process.env.RATE_FLOOR) : 1500;
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  // What each token has left; an answer to token A's request takes `spend` from it first.
  const left = { A: floor + 199, B: 1000000 };
  let spend = 0;
  // While set, the body of an answer to token B waits for it.
  let hold = null;
  const asked = [];
  const page1 = [listed({ id: 71, status: 'completed' }), ...Array.from({ length: 99 }, (_, i) => listed({ id: 100 + i, status: 'queued', runner_id: null, runner_name: null, started_at: null }))];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, { headers }) => {
    const u = new URL(url);
    const who = headers.Authorization.split(' ')[1];
    const jobs = u.pathname.endsWith('/jobs');
    asked.push(`${who} ${jobs ? `jobs ${u.searchParams.get('filter')} ${u.searchParams.get('page')}` : `runs ${u.searchParams.get('status') ?? 'newest'}`}`);
    if (who === 'A') left.A -= spend;
    const body = jobs ? { jobs: u.searchParams.get('page') === '1' ? page1 : [listed({ id: 72, runner_id: 502 })] }
      : { workflow_runs: u.searchParams.get('status') ? [] : [{ id: 9001, status: 'completed', updated_at: '2026-10-15T19:00:05Z' }] };
    const held = who === 'B' ? hold : null;
    return { ok: true, status: 200, headers: { get: (h) => (h === 'x-ratelimit-remaining' ? String(left[who]) : h === 'x-ratelimit-reset' ? reset : null) }, json: async () => { await held; return body; } };
  };
  try {
    const found = [];
    const shown = new Set();
    const sought = { regs: new Set([501]), since: Date.parse('2026-10-15T19:00:00Z'), left: () => !shown.has(501) };
    const onFound = (ts) => { for (const t of ts) { shown.add(t.runnerId); found.push(t.id); } };
    // A tick lists with A, 199 above the floor, and then with B, far above it: B's answer is the last one in.
    await repoJobs('askalf/ci', 'A', () => {});
    await repoJobs('askalf/ci', 'B', () => {});
    asked.length = 0;
    await assert.rejects(findUnseen('askalf/ci', sought, { list: unseenList('A'), onFound }), (err) => err instanceof RateFloorError && /200 left to the ticks/.test(err.message));
    assert.deepEqual(asked, [], 'the search asked for nothing with A');
    await repoJobs('askalf/ci', 'A', () => {});
    assert.deepEqual(asked, ['A runs queued', 'A runs in_progress'], 'the next listing answers with A');
    // A at 200 above the floor: the search asks once, the answer leaves A 199 above, and its next request is not made.
    left.A = floor + 200;
    await repoJobs('askalf/ci', 'A', () => {});
    asked.length = 0;
    spend = 1;
    await assert.rejects(findUnseen('askalf/ci', sought, { list: unseenList('A'), onFound }), RateFloorError);
    assert.deepEqual(asked, ['A runs newest']);
    assert.deepEqual(found, []);
    spend = 0;
    await repoJobs('askalf/ci', 'A', () => {});
    assert.deepEqual(asked.slice(1), ['A runs queued', 'A runs in_progress'], 'and the listing still answers with A');
    // A search's answer is not the balance the ticks stop at. A tick lists with B, far above the
    // floor. While the body of its first answer is still to come, a search asks with A, and the
    // answer says A is under the floor: the tick's next request is made all the same.
    left.A = floor + 300;
    await repoJobs('askalf/ci', 'A', () => {});
    let letBody;
    hold = new Promise((r) => { letBody = r; });
    asked.length = 0;
    const tick = repoJobs('askalf/ci', 'B', () => {});
    await new Promise((r) => setImmediate(r));
    hold = null;
    spend = 310;
    await assert.rejects(findUnseen('askalf/ci', sought, { list: unseenList('A'), onFound }), RateFloorError);
    spend = 0;
    letBody();
    await tick;
    assert.deepEqual(asked, ['B runs queued', 'A runs newest', 'B runs in_progress']);
    // B is far above the floor: the search asks, and for no page after the one with the job.
    asked.length = 0;
    await findUnseen('askalf/ci', sought, { list: unseenList('B'), onFound });
    assert.deepEqual(asked, ['B runs newest', 'B jobs all 1']);
    assert.deepEqual(found, [71]);
  } finally {
    // The other tests' answers carry no rate headers: leave the last answer far above the floor.
    await repoJobs('askalf/ci', 'B', () => {});
    globalThis.fetch = real;
  }
});

test('unseenJobs: a job a row took is looked for in its repository, named in any case, until it is shown; it presses while its row holds it, for soonMs; a search that ended gives it up keepMs after it was taken, unless it was found and not written; a delivery\'s repository drops its jobs unsaid, and oldMs drops any', () => {
  let t = 1000000;
  const u = unseenJobs({ keepMs: 600000, soonMs: 30000, slackMs: 60000, oldMs: 86400000, now: () => t });
  assert.equal(u.sought('Example/App'), null);
  u.took(501, { row: 'app-exec-e1', unit: 'x@app-exec-e1.service', repo: 'Example/App' });
  t += 5000;
  u.took(502, { row: 'app-exec-e2', unit: 'x@app-exec-e2.service', repo: 'Example/App' });
  u.took(601, { row: 'lib-exec-e1', unit: 'x@lib-exec-e1.service', repo: 'example/lib' });
  const s = u.sought('example/app');
  assert.deepEqual([[...s.regs], s.since, s.left()], [[501, 502], 1000000 - 60000, true]);
  assert.equal(u.sought('example/other'), null);
  // Pressing: the repository of a row that still holds its job, less than soonMs after it took it.
  const held = (...pairs) => new Map(pairs);
  assert.deepEqual([...u.pressing(held(['x@app-exec-e1.service', 501]))], ['example/app']);
  assert.deepEqual([...u.pressing(held(['x@other.service', 501]))], []);
  // A worker under another registration is another job: the one the row took before presses no more.
  assert.deepEqual([...u.pressing(held(['x@app-exec-e1.service', 503]))], []);
  // Each repository once; one whose row has let its job go is not among them.
  assert.deepEqual([...u.pressing(held(['x@app-exec-e1.service', 501], ['x@app-exec-e2.service', 502], ['x@lib-exec-e1.service', 601]))], ['example/app', 'example/lib']);
  assert.deepEqual([...u.pressing(held(['x@lib-exec-e1.service', 601]))], ['example/lib']);
  t = 1000000 + 29999;
  assert.deepEqual([...u.pressing(held(['x@app-exec-e1.service', 501]))], ['example/app']);
  t = 1000000 + 30000;
  assert.deepEqual([...u.pressing(held(['x@app-exec-e1.service', 501]))], []);
  assert.deepEqual([...u.pressing(held(['x@app-exec-e2.service', 502]))], ['example/app'], 'the second row took its job 5 s later');
  // Shown: looked for no more, and what was handed out says so.
  u.shown(501);
  assert.equal(s.left(), true);
  assert.deepEqual([...u.sought('example/app').regs], [502]);
  assert.equal(u.sought('example/app').since, 1005000 - 60000);
  u.shown(502);
  assert.equal(s.left(), false);
  assert.equal(u.sought('example/app'), null);
  // Given up: by a search that ended keepMs or more after the job was taken, and only the ones it searched for.
  u.took(503, { row: 'app-exec-e1', unit: 'x@app-exec-e1.service', repo: 'Example/App' });
  const took = t;
  t = took + 599999;
  assert.deepEqual(u.searched(new Set([503])), []);
  t = took + 600000;
  assert.deepEqual(u.searched(new Set([501, 777])), [], 'one shown long ago and one never taken');
  assert.deepEqual([...u.sought('example/app').regs], [503], 'no search for it has ended: still looked for');
  assert.deepEqual(u.searched(new Set([503])), [{ reg: 503, row: 'app-exec-e1', unit: 'x@app-exec-e1.service', repo: 'Example/App', at: took }]);
  assert.equal(u.sought('example/app'), null);
  assert.deepEqual([...u.sought('example/lib').regs], [601], 'older than keepMs and never searched: kept');
  // Found and not written: looked for again, and no search gives it up.
  u.unwritten(601);
  u.unwritten(777);
  assert.deepEqual(u.searched(new Set([601])), []);
  assert.deepEqual([...u.sought('example/lib').regs], [601]);
  // Covered: a delivery brings its jobs; dropped at once and not handed back.
  u.took(504, { row: 'app-exec-e1', unit: 'x@app-exec-e1.service', repo: 'Example/App' });
  assert.deepEqual(u.settle((repo) => repo === 'Example/App'), []);
  assert.equal(u.sought('example/app'), null);
  // Old: no listing records a job taken oldMs ago; dropped and handed back, searched or not.
  t = 1005000 + 86399999;
  assert.deepEqual(u.settle(() => false), []);
  t = 1005000 + 86400000;
  assert.deepEqual(u.settle(() => false), [{ reg: 601, row: 'lib-exec-e1', unit: 'x@lib-exec-e1.service', repo: 'example/lib', at: 1005000, unwritten: true }]);
  assert.equal(u.sought('example/lib'), null);
});

test('repoJobs: a run of two pages gives the queue and the runner names of both, and each page\'s started jobs before the next page is asked for', async () => {
  const page1 = [listed(), ...Array.from({ length: 99 }, (_, i) => listed({ id: 100 + i, status: 'queued', runner_name: null, started_at: null }))];
  const page2 = [listed({ id: 72, runner_name: 'ci-exec-e2', runner_id: 502 }), listed({ id: 300, status: 'queued', runner_name: null, started_at: null })];
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const page = u.searchParams.get('page');
    seen.push(`ask ${u.pathname.split('/').at(-1)} ${u.searchParams.get('status') ?? ''} ${page}`.replace(/ +/g, ' '));
    const body = u.pathname.endsWith('/runs')
      ? { workflow_runs: u.searchParams.get('status') === 'in_progress' ? [{ id: 9001 }] : [] }
      : { jobs: page === '1' ? page1 : page === '2' ? page2 : [] };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
  };
  try {
    const r = await repoJobs('askalf/ci', 'tok', (started) => seen.push(`started ${started.map((t) => t.id).join(',')}`));
    assert.equal(r.queued.length, 100);
    assert.deepEqual([r.queued[0].id, r.queued.at(-1).id], [100, 300]);
    assert.deepEqual(r.taken, ['ci-exec-e1', 'ci-exec-e2']);
    assert.deepEqual(seen, ['ask runs queued 1', 'ask runs in_progress 1', 'ask jobs 1', 'started 71', 'ask jobs 2', 'started 72']);
    // A later page that fails takes the answer with it, after the first page's started jobs were handed over.
    seen.length = 0;
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/jobs') && u.searchParams.get('page') === '2') return { ok: false, status: 502, headers: { get: () => null }, json: async () => ({}) };
      const body = u.pathname.endsWith('/runs') ? { workflow_runs: u.searchParams.get('status') === 'in_progress' ? [{ id: 9002 }] : [] } : { jobs: page1 };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
    };
    await assert.rejects(repoJobs('askalf/ci', 'tok', (started) => seen.push(`started ${started.map((t) => t.id).join(',')}`)), /GitHub 502/);
    assert.deepEqual(seen, ['started 71']);
  } finally { globalThis.fetch = real; }
});

test('unseenJobs: a job a listing showed before the watch saw its worker is not looked for; a registration shown is remembered for keepMs', () => {
  let t = 1000000;
  const u = unseenJobs({ keepMs: 600000, soonMs: 30000, slackMs: 60000, oldMs: 86400000, now: () => t });
  const row = { row: 'app-exec-e1', unit: 'x@app-exec-e1.service', repo: 'Example/App' };
  // The poll's listing recorded the job, then the watch saw the worker under that registration.
  u.shown(501);
  u.took(501, row);
  assert.equal(u.sought('Example/App'), null);
  assert.deepEqual([...u.pressing(new Map([['x@app-exec-e1.service', 501]]))], []);
  // Another registration's job is looked for as before, and found once: listings go on showing it.
  u.took(502, row);
  assert.deepEqual([...u.sought('Example/App').regs], [502]);
  u.shown(502);
  u.shown(502);
  assert.equal(u.sought('Example/App'), null);
  // Remembered for keepMs from its last showing, then forgotten at the next settle.
  u.shown(503);
  t += 599999;
  u.settle(() => false);
  u.took(503, row);
  assert.equal(u.sought('Example/App'), null);
  u.shown(504);
  t += 600000;
  assert.deepEqual(u.settle(() => false), []);
  u.took(504, row);
  assert.deepEqual([...u.sought('Example/App').regs], [504]);
  // From its last showing: a listing that shows the job again starts the keepMs again.
  u.shown(505);
  t += 300000;
  u.shown(505);
  t += 599999;
  u.settle(() => false);
  u.took(505, row);
  assert.deepEqual([...u.sought('Example/App').regs], [504]);
});

test('recordEnded: a finished job is recorded and closed; one still running, one not asked about, one whose request fails, one finished with no completion time, one answered with another job and one no longer kept when its answer comes stay as they are; one GitHub answers 404 for stays open and is put off; one that is gone (410) is closed with no outcome', async () => {
  const done = { id: 71, status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ci-exec'], runner_name: 'ci-exec-e1', created_at: '2026-10-15T19:00:00Z', started_at: '2026-10-15T19:00:03Z', completed_at: '2026-10-15T19:01:03Z', steps: [] };
  const fails = (status) => () => { throw Object.assign(new Error(`GitHub ${status} on x`), { status }); };
  const answers = {
    71: () => done, 72: () => ({ ...done, id: 72, status: 'in_progress', conclusion: null, completed_at: null }), 73: () => null,
    74: fails(502), 75: fails(404), 76: fails(410), 77: () => ({ ...done, id: 77, completed_at: null }),
    78: () => ({ ...done, id: 71 }), 79: () => ({ ...done, id: 79 }),
  };
  const outcomes = [];
  const closed = [];
  const absent = [];
  const lines = [];
  const asked = [];
  // 79 is kept when its request goes out and not when its answer is in; 80 is no longer kept before its request.
  const kept79 = [true, false];
  await recordEnded([71, 72, 73, 74, 75, 76, 77, 78, 79, 80].map((id) => ({ id, repo: 'askalf/ci', runner: 'ci-exec-e1' })), {
    ask: async (j) => { asked.push(j.id); return answers[j.id](); }, keeps: (id) => (id === 79 ? kept79.shift() : id !== 80), onOutcome: (e) => outcomes.push(e), close: (id, at) => closed.push([id, at]), absent: (id) => absent.push(id), log: (l) => lines.push(l),
  });
  assert.deepEqual(outcomes.map((e) => [e.id, e.repo, e.runner, e.class, e.waitMs, e.runMs]), [[71, 'askalf/ci', 'ci-exec-e1', 'success', 3000, 60000]]);
  assert.deepEqual(closed, [[71, Date.parse('2026-10-15T19:01:03Z')], [76, undefined]]);
  assert.deepEqual(absent, [75], 'a 404 closes nothing: a token that lost sight of a private repository gets one for a job that is there');
  assert.deepEqual(lines, [
    'outcome of job 74 in askalf/ci: GitHub 502 on x',
    'GitHub answered 404 for job 75 in askalf/ci: it is asked about again later',
    'job 76 in askalf/ci is gone from GitHub: no outcome for it',
    'outcome of job 77 in askalf/ci: GitHub shows it finished with no outcome to read',
    'outcome of job 78 in askalf/ci: GitHub answered with job 71',
  ]);
  assert.deepEqual(asked, [71, 72, 73, 74, 75, 76, 77, 78, 79]);
  // An outcome that cannot be written leaves its job open.
  const kept = [];
  await recordEnded([{ id: 71, repo: 'askalf/ci', runner: 'ci-exec-e1' }], { ask: async () => done, keeps: () => true, onOutcome: () => { throw new Error('disk full'); }, close: (id) => kept.push(id), log: (l) => lines.push(l) });
  assert.deepEqual(kept, []);
  assert.equal(lines.at(-1), 'outcome of job 71 in askalf/ci: disk full');
});

test('askable: a round asks only about the repositories the tick listed, under the manifest\'s spelling and the owner\'s token; one whose listing failed is left out', () => {
  const toks = new Map([['Example', { tok: 'a', source: 'app' }], ['other', { tok: 'b', source: 'pat' }]]);
  const map = askable(['Example/App', 'Example/lib', 'other/tool', 'none/x'], new Map([['Example/lib', 'GitHub 404 on repos/Example/lib/actions/runs']]), toks);
  assert.deepEqual([...map], [
    ['example/app', { repo: 'Example/App', tok: 'a' }],
    ['other/tool', { repo: 'other/tool', tok: 'b' }],
    ['none/x', { repo: 'none/x', tok: undefined }],
  ]);
});

test('oneAtATime: the caller is never held by a slow round, a second round does not start under the first, and a failed round is said and does not stop the next', async () => {
  let release;
  let started = 0;
  const said = [];
  const round = oneAtATime(() => { started += 1; return new Promise((resolve, reject) => { release = { resolve, reject }; }); }, (err) => said.push(err.message));
  // Each call returns at once, with the round still to answer.
  assert.equal(round(), true);
  assert.equal(round(), false);
  await new Promise((r) => setImmediate(r));
  assert.equal(started, 1);
  assert.equal(round(), false);
  release.reject(new Error('GitHub is down'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(said, ['GitHub is down']);
  assert.equal(round(), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(started, 2);
  release.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(round(), true);
});

test('oneAtATimeEach: each key has its own round: a slow one holds neither the caller nor another key\'s, a second for the same key does not start under the first, and a failed one is said with its key and does not stop the next', async () => {
  const release = {};
  const started = [];
  const said = [];
  const each = oneAtATimeEach((key, n) => { started.push([key, n]); return new Promise((resolve, reject) => { release[key] = { resolve, reject }; }); }, (err, key) => said.push([key, err.message]));
  assert.equal(each('a', 1), true);
  assert.equal(each('a', 2), false);
  assert.equal(each('b', 3), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, [['a', 1], ['b', 3]]);
  release.b.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(each('a', 4), false);
  assert.equal(each('b', 5), true);
  release.a.reject(new Error('GitHub is down'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(said, [['a', 'GitHub is down']]);
  assert.equal(each('a', 6), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, [['a', 1], ['b', 3], ['b', 5], ['a', 6]]);
});

test('rowsThatTook: a row took a job when its unit holds a worker it did not hold, or holds one under another registration with no look between the two that saw it without a worker; a pool row is told by its worker alone', () => {
  const rows = [
    { name: 'app-exec-e1', unit: 'u1', repo: 'example/app', pool: null },
    { name: 'app-exec-e2', unit: 'u2', repo: 'example/app', pool: null },
    { name: 'pool-e1', unit: 'u3', repo: null, pool: 'example' },
  ];
  const regs = { 'app-exec-e1': 501, 'app-exec-e2': 502, 'pool-e1': 901 };
  const regOf = (name) => regs[name] ?? null;
  // The first look: e1 and the pool row hold a worker. A pool row's registration is not read.
  let { held, took } = rowsThatTook(rows, new Set(['u1', 'u3']), new Map(), regOf);
  assert.deepEqual(took, [{ row: 'app-exec-e1', unit: 'u1', repo: 'example/app', reg: 501 }, { row: 'pool-e1', unit: 'u3', repo: null, reg: null }]);
  assert.deepEqual([...held], [['u1', 501], ['u3', null]]);
  // The same workers under the same registrations: no row took a job.
  ({ held, took } = rowsThatTook(rows, new Set(['u1', 'u3']), held, regOf));
  assert.deepEqual(took, []);
  assert.deepEqual([...held], [['u1', 501], ['u3', null]]);
  // e1 ended its job, registered again and took the next between two looks: a worker at both, a new registration.
  regs['app-exec-e1'] = 503;
  ({ held, took } = rowsThatTook(rows, new Set(['u1', 'u3']), held, regOf));
  assert.deepEqual(took, [{ row: 'app-exec-e1', unit: 'u1', repo: 'example/app', reg: 503 }]);
  assert.deepEqual([...held], [['u1', 503], ['u3', null]]);
  // e1 lets go and e2 takes a job; the row with no worker is not kept for the next look.
  ({ held, took } = rowsThatTook(rows, new Set(['u2', 'u3']), held, regOf));
  assert.deepEqual(took.map((t) => [t.row, t.reg]), [['app-exec-e2', 502]]);
  assert.deepEqual([...held], [['u2', 502], ['u3', null]]);
  // e1 holds a worker again, its registration file not readable: it took a job all the same.
  delete regs['app-exec-e1'];
  ({ took } = rowsThatTook(rows, new Set(['u1', 'u2', 'u3']), held, regOf));
  assert.deepEqual(took.map((t) => [t.row, t.reg]), [['app-exec-e1', null]]);
});

test('cgroupsOf: one systemctl show over several units gives each running unit its cgroup, whatever order the two properties come in', () => {
  const show = 'ControlGroup=/gha.slice/gha-exec.slice/gha-ephemeral-first-party@ci-exec-e1.service\nId=gha-ephemeral-first-party@ci-exec-e1.service\n\nControlGroup=\nId=gha-ephemeral-first-party@ci-exec-e2.service\n\nId=gha-ephemeral-build@deploy-b1.service\nControlGroup=/gha.slice/gha-build.slice/gha-ephemeral-build@deploy-b1.service\n';
  assert.deepEqual([...cgroupsOf(show)], [
    ['gha-ephemeral-first-party@ci-exec-e1.service', '/gha.slice/gha-exec.slice/gha-ephemeral-first-party@ci-exec-e1.service'],
    ['gha-ephemeral-build@deploy-b1.service', '/gha.slice/gha-build.slice/gha-ephemeral-build@deploy-b1.service'],
  ]);
  assert.equal(cgroupsOf('').size, 0);
});

test('the rate floor stops asking the repositories not yet asked', async () => {
  const asked = [];
  const r = await collectJobs(['askalf/a', 'askalf/b', 'askalf/c', 'askalf/d'], async (repo) => {
    asked.push(repo);
    if (repo === 'askalf/a') throw new RateFloorError('GitHub rate limit at 10 left (floor 1500); this tick stops asking');
    return found(repo);
  }, { concurrency: 1 });
  assert.deepEqual(asked, ['askalf/a']);
  assert.deepEqual([...r.failed.keys()], ['askalf/a', 'askalf/b', 'askalf/c', 'askalf/d']);
  assert.ok(r.floor instanceof RateFloorError);
});

test('no more than `concurrency` repositories are listed at once', async () => {
  let open = 0;
  let peak = 0;
  await collectJobs(['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `askalf/${x}`), async (repo) => {
    open += 1;
    peak = Math.max(peak, open);
    await new Promise((r) => setTimeout(r, 5));
    open -= 1;
    return found(repo);
  }, { concurrency: 4 });
  assert.equal(peak, 4);
});

/** A fake fetch: answers by method and path, and records each call. */
function fakeGitHub(answers) {
  const calls = [];
  const http = async (url, opts) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push({ method: opts.method, path, auth: opts.headers.Authorization });
    const a = answers[`${opts.method} ${path.split('?')[0]}`];
    if (a instanceof Error) throw a;
    if (!a) throw new Error(`unexpected ${opts.method} ${path}`);
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
  };
  return { http, calls };
}
const LIST = 'GET repos/askalf/ci/actions/runners';

test('an idle registration is removed before the stop', async () => {
  const gh = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 7, name: 'pool-e1', busy: false }] } }, 'DELETE repos/askalf/ci/actions/runners/7': { status: 204 } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: gh.http }), { outcome: 'released', id: 7 });
  assert.deepEqual(gh.calls.map((c) => c.method), ['GET', 'DELETE']);
  assert.equal(gh.calls[0].path, 'repos/askalf/ci/actions/runners?name=pool-e1&per_page=100');
  assert.equal(gh.calls[1].path, 'repos/askalf/ci/actions/runners/7');
  assert.ok(gh.calls.every((c) => c.auth === 'Bearer tk'));
});

test('a registration a job was announced for after the listing is left where it is: asked between the listing and the removal', async () => {
  const gh = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 7, name: 'pool-e1', busy: false }] } }, 'DELETE repos/askalf/ci/actions/runners/7': { status: 204 } });
  let asked = 0;
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: gh.http, keep: () => { asked += 1; assert.equal(gh.calls.length, 1, 'after the listing'); return true; } }), { outcome: 'wanted', id: 7 });
  assert.equal(asked, 1);
  assert.deepEqual(gh.calls.map((c) => c.method), ['GET']);
  // Not asked for a registration that is busy or gone: there is nothing to remove.
  const gone = fakeGitHub({ [LIST]: { status: 200, body: { runners: [] } } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: gone.http, keep: () => { throw new Error('not asked'); } }), { outcome: 'gone' });
});

test('a registration GitHub lists busy is kept, and nothing is removed', async () => {
  const gh = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 7, name: 'pool-e1', busy: true }] } } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: gh.http }), { outcome: 'busy', id: 7 });
  assert.deepEqual(gh.calls.map((c) => c.method), ['GET']);
});

test('a job assigned between the listing and the removal (HTTP 422) keeps the row', async () => {
  const gh = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 7, name: 'pool-e1', busy: false }] } }, 'DELETE repos/askalf/ci/actions/runners/7': { status: 422 } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: gh.http }), { outcome: 'busy', id: 7 });
});

test('a registration already gone is gone: not listed, or removed by the runner first (HTTP 404)', async () => {
  const none = fakeGitHub({ [LIST]: { status: 200, body: { runners: [] } } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: none.http }), { outcome: 'gone' });
  const raced = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 7, name: 'pool-e1', busy: false }] } }, 'DELETE repos/askalf/ci/actions/runners/7': { status: 404 } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: raced.http }), { outcome: 'gone', id: 7 });
});

test('only the exact name is removed: pool-e1 is never pool-e10', async () => {
  const gh = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 10, name: 'pool-e10', busy: false }] } } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: gh.http }), { outcome: 'gone' });
  assert.deepEqual(gh.calls.map((c) => c.method), ['GET']);
});

test('a failed listing, a refused removal or a network error is an error, never a removal claimed', async () => {
  const list = fakeGitHub({ [LIST]: { status: 403, body: {} } });
  const a = await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: list.http });
  assert.equal(a.outcome, 'error');
  assert.match(a.why, /GitHub 403 listing the runners of askalf\/ci/);
  const del = fakeGitHub({ [LIST]: { status: 200, body: { runners: [{ id: 7, name: 'pool-e1', busy: false }] } }, 'DELETE repos/askalf/ci/actions/runners/7': { status: 403 } });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: del.http }), { outcome: 'error', id: 7, why: 'GitHub 403 removing runner 7 from askalf/ci' });
  const net = fakeGitHub({ [LIST]: new Error('fetch failed') });
  assert.deepEqual(await releaseRegistration('askalf/ci', 'pool-e1', 'tk', { http: net.http }), { outcome: 'error', why: 'fetch failed' });
});

test('where a row is registered: its repository, or a pool row the repository it claimed; else none', () => {
  assert.equal(registeredIn({ name: 'ci-exec-e1', repo: 'askalf/ci' }, {}), 'askalf/ci');
  assert.equal(registeredIn({ name: 'pool-e1', pool: 'first-party' }, { 'pool-e1': { claimed: 'askalf/dario' } }), 'askalf/dario');
  assert.equal(registeredIn({ name: 'pool-e2', pool: 'first-party' }, { 'pool-e2': { claimed: null } }), null);
  assert.equal(registeredIn({ name: 'pool-e3', pool: 'first-party' }, {}), null);
  assert.equal(registeredIn({ name: 'pool-e4', pool: 'first-party' }, { 'pool-e4': { claimed: '../etc/passwd' } }), null);
  assert.equal(registeredIn({ name: 'pool-e5', pool: 'first-party' }, { 'pool-e5': { claimed: 'askalf/ci/actions' } }), null);
});

test('an App token is minted per permission set: the release token never stands in for the listing one', async () => {
  const asked = [];
  const run = async (_bin, args) => { asked.push(args.join(' ')); return `tok:${args.slice(1).join(',')}`; };
  const owner = `memo-test-${Date.now()}`;
  assert.equal(await appToken(owner, { run }), 'tok:-,actions=read');
  assert.equal(await appToken(owner, { run, ask: ['ci', 'administration=write'] }), 'tok:ci,administration=write');
  assert.equal(await appToken(owner, { run }), 'tok:-,actions=read', 'the listing token from the memo');
  assert.equal(await appToken(owner, { run, ask: ['ci', 'administration=write'] }), 'tok:ci,administration=write', 'the release token from the memo');
  assert.deepEqual(asked, [`${owner} - actions=read`, `${owner} ci administration=write`]);
});

// ---- the Redline cap -------------------------------------------------------------------------------
// Review rows (read tier, label redline) have a ceiling of their own, counted apart from the exec rows;
// the fleet status rows (read tier, label fleet-status) are under neither cap.
const REDLINED = managedRows(`
dario-exec-e1 repo:askalf/dario exec gha-exec /srv/gha/dario-exec-e1 self-hosted,Linux,X64,dario-exec ephemeral
dario-redline-e1 repo:askalf/dario read gha-redline /srv/gha/dario-redline-e1 self-hosted,Linux,X64,redline ephemeral
dario-redline-e2 repo:askalf/dario read gha-redline /srv/gha/dario-redline-e2 self-hosted,Linux,X64,redline ephemeral
dario-redline-e3 repo:askalf/dario read gha-redline /srv/gha/dario-redline-e3 self-hosted,Linux,X64,redline ephemeral
cordon-redline-e1 repo:askalf/cordon read gha-redline /srv/gha/cordon-redline-e1 self-hosted,Linux,X64,redline ephemeral
cordon-redline-e2 repo:askalf/cordon read gha-redline /srv/gha/cordon-redline-e2 self-hosted,Linux,X64,redline ephemeral
dario-status-e1 repo:askalf/dario read gha-redline /srv/gha/dario-status-e1 self-hosted,Linux,X64,fleet-status ephemeral
`);
const review = (repo) => job(repo, 'redline');

test('no redline cap (0) starts a row for every queued review, as before', () => {
  const r = plan(REDLINED, {}, [review('askalf/dario'), review('askalf/dario'), review('askalf/dario'), review('askalf/cordon')], { now: 0, idleMs: 10 * MIN });
  assert.deepEqual(r.start, ['dario-redline-e1', 'dario-redline-e2', 'dario-redline-e3', 'cordon-redline-e1']);
  assert.equal(r.held, 0);
  assert.equal('heldBy' in r, false, 'the answer keeps its old shape without a cap');
});

test('the redline cap stops review starts at the cap, across repositories, and says how many it holds', () => {
  const state = { 'dario-redline-e1': busy };
  const queued = [review('askalf/dario'), review('askalf/cordon'), review('askalf/cordon')];
  const r = plan(REDLINED, state, queued, { now: 0, idleMs: 10 * MIN, redlineCap: 2 });
  assert.deepEqual(r.start, ['dario-redline-e2']);
  assert.equal(r.held, 2);
  assert.deepEqual(r.heldBy, { exec: 0, redline: 2 });
});

test('the redline cap and the exec cap are separate: neither holds the other, and status rows are under neither', () => {
  const state = { 'dario-exec-e1': busy, 'dario-redline-e1': busy };
  // Exec at its cap of 1 does not hold a review; redline at its cap of 1 does not hold an exec job or a status job.
  let r = plan(REDLINED, { 'dario-exec-e1': busy }, [review('askalf/cordon')], { now: 0, idleMs: 10 * MIN, execCap: 1, redlineCap: 1 });
  assert.deepEqual(r.start, ['cordon-redline-e1']);
  r = plan(REDLINED, state, [job('askalf/dario', 'dario-exec'), job('askalf/dario', 'fleet-status')], { now: 0, idleMs: 10 * MIN, execCap: 2, redlineCap: 1 });
  assert.deepEqual(r.start, ['dario-status-e1']);
  assert.equal(r.held, 0);
  r = plan(REDLINED, state, [review('askalf/cordon')], { now: 0, idleMs: 10 * MIN, execCap: 2, redlineCap: 1 });
  assert.deepEqual(r.start, []);
  assert.deepEqual(r.heldBy, { exec: 0, redline: 1 });
});

test('an idle review listener is parked at once to make room while reviews wait at the cap, and not otherwise', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'dario-redline-e1': idle, 'cordon-redline-e1': busy };
  // dario's idle listener (idle 40 s) holds one of two slots; cordon's review needs a stopped cordon row.
  let r = plan(REDLINED, state, [review('askalf/cordon')], { now: 40000, idleMs: 10 * MIN, redlineCap: 2 });
  // Both slots held and a review waiting: the idle listener is scheduled for parking and nothing starts this tick; the review can start on a later tick, once the parked listener is seen stopped and its slot is free.
  assert.deepEqual(r.room, ['dario-redline-e1']);
  assert.deepEqual(r.park, ['dario-redline-e1']);
  assert.deepEqual(r.start, [], 'the replacement waits for the park');
  assert.equal(r.held, 1);
  // Under the cap nothing is parked early: the idle listener waits out its idle time.
  r = plan(REDLINED, state, [review('askalf/cordon')], { now: 40000, idleMs: 10 * MIN, redlineCap: 3 });
  assert.deepEqual(r.room, []);
  assert.deepEqual(r.park, []);
  assert.deepEqual(r.start, ['cordon-redline-e2']);
});

test('kickPlan: a review row starts at the kick under the redline cap and is held at it; the exec cap does not touch it', () => {
  const j = review('askalf/dario');
  assert.deepEqual(kickPlan(REDLINED, { 'dario-redline-e1': busy }, j, { redlineCap: 3, redlineLoad: 1 }), { queue: false, start: 'dario-redline-e2', take: 'dario-redline-e2' });
  assert.deepEqual(kickPlan(REDLINED, { 'dario-redline-e1': busy }, j, { redlineCap: 3, redlineLoad: 3 }), { queue: false, start: null, take: null });
  assert.deepEqual(kickPlan(REDLINED, { 'dario-redline-e1': busy }, j, { execCap: 1, load: 1 }), { queue: false, start: 'dario-redline-e2', take: 'dario-redline-e2' });
  assert.deepEqual(kickPlan(REDLINED, {}, job('askalf/dario', 'fleet-status'), { redlineCap: 1, redlineLoad: 1 }), { queue: false, start: 'dario-status-e1', take: 'dario-status-e1' });
});

test('a Redline row is never warm: warm names are ignored for it, and every running review listener holds a slot', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  // Two warm, running, idle review listeners at a cap of 1: both count, so another repository's review is not started
  // on top of them; they are parked at once, warm or not, and the review then has its slot.
  const state = { 'dario-redline-e1': idle, 'dario-redline-e2': idle };
  const r = plan(REDLINED, state, [review('askalf/cordon')], { now: 5000, idleMs: 10 * MIN, warm: ['dario-redline-e1', 'dario-redline-e2'], redlineCap: 1 });
  assert.deepEqual(r.room.sort(), ['dario-redline-e1', 'dario-redline-e2']);
  // The review's row is not started in the tick that parks the listeners: the next tick, which finds them gone, starts it.
  assert.deepEqual(r.start, []);
  assert.equal(r.held, 1);
  const next = plan(REDLINED, {}, [review('askalf/cordon')], { now: 10000, idleMs: 10 * MIN, redlineCap: 1 });
  assert.deepEqual(next.start, ['cordon-redline-e1']);
  // A warm name does not start a stopped review row either.
  let r2 = plan(REDLINED, {}, [], { now: 0, idleMs: 10 * MIN, warm: ['dario-redline-e1'], redlineCap: 1 });
  assert.deepEqual(r2.start, []);
  // Exec rows are still warm as before.
  r2 = plan(REDLINED, {}, [], { now: 0, idleMs: 10 * MIN, warm: ['dario-exec-e1'], redlineCap: 1 });
  assert.deepEqual(r2.start, ['dario-exec-e1']);
});

test('the default Redline cap is on when REDLINE_CAP is unset and sits inside the read slice\'s memory limit', () => {
  const slice = readFileSync(new URL('./gha-read.slice', import.meta.url), 'utf8');
  const gb = Number(/^MemoryMax=(\d+)G$/m.exec(slice)?.[1]);
  assert.ok(gb > 0, 'gha-read.slice sets MemoryMax in whole gigabytes');
  assert.ok(DEFAULT_REDLINE_CAP > 0, 'unset means capped');
  assert.ok(DEFAULT_REDLINE_CAP * REDLINE_ROW_MB <= gb * 1024, `${DEFAULT_REDLINE_CAP} busy review rows at ${REDLINE_ROW_MB} MB fit in ${gb}G`);
  assert.ok((DEFAULT_REDLINE_CAP + 1) * REDLINE_ROW_MB > gb * 1024, 'and it is the largest whole number that does');
  // The dispatcher reads it so: only a whole number replaces it, and 0 is the one off switch.
  const src = readFileSync(new URL('./gha-ondemand.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes('? Number(env.REDLINE_CAP) : DEFAULT_REDLINE_CAP;'), 'a REDLINE_CAP that is not a whole number is the default, not off');
});

test('two kicks cannot put two reviews on two idle listeners at a cap of one, warm or not', () => {
  const idle = { active: true, busy: false, idleSince: 0 };
  let state = { 'dario-redline-e1': idle, 'dario-redline-e2': idle };
  const j = review('askalf/dario');
  const first = kickPlan(REDLINED, state, j, { redlineCap: 1, redlineLoad: 2 });
  assert.equal(first.take, 'dario-redline-e1');
  state = promised(state, first, j.repo);
  // The first review holds its row; the second finds the cap spent although another listener sits idle.
  assert.deepEqual(kickPlan(REDLINED, state, j, { redlineCap: 1, redlineLoad: 2 }), { queue: false, start: null, take: null });
  // The tick's plan agrees: with one review running and a second waiting, the idle listener is not handed it.
  const r = plan(REDLINED, state, [j], { now: 5000, idleMs: 10 * MIN, warm: ['dario-redline-e2'], redlineCap: 1 });
  assert.deepEqual(r.start, []);
  assert.equal(r.held, 1);
});

test('idle review listeners above the cap are parked at once, with no review waiting, the oldest first; at or under the cap nothing is', () => {
  const idle = (since) => ({ active: true, busy: false, idleSince: since });
  const four = { 'dario-redline-e1': idle(100), 'dario-redline-e2': idle(300), 'dario-redline-e3': idle(200), 'cordon-redline-e1': idle(400) };
  let r = plan(REDLINED, four, [], { now: 1000, idleMs: 10 * MIN, redlineCap: 2 });
  assert.deepEqual(r.room, ['dario-redline-e1', 'dario-redline-e3'], 'two over the cap, the two idle longest');
  assert.deepEqual(r.park, r.room);
  assert.deepEqual(r.start, []);
  // A row with a job is never chosen, and a row held (its repository could not be listed) is left alone.
  r = plan(REDLINED, { ...four, 'dario-redline-e1': busy }, [], { now: 1000, idleMs: 10 * MIN, redlineCap: 2, hold: ['dario-redline-e3'] });
  assert.deepEqual(r.room, ['dario-redline-e2', 'cordon-redline-e1']);
  // At the cap, or with the cap off, nothing is parked early.
  assert.deepEqual(plan(REDLINED, four, [], { now: 1000, idleMs: 10 * MIN, redlineCap: 4 }).room, []);
  assert.deepEqual(plan(REDLINED, four, [], { now: 1000, idleMs: 10 * MIN }).room, []);
});

test('a lowered cap with one busy and one idle review row and no stopped row: the review waits, the idle listener is parked, and it is held', () => {
  // Cap 1; dario's three review rows: one with a job, one idle, one with a job too (no stopped row left to start).
  const idle = { active: true, busy: false, idleSince: 0 };
  const state = { 'dario-redline-e1': busy, 'dario-redline-e2': idle, 'dario-redline-e3': busy };
  const r = plan(REDLINED, state, [review('askalf/dario')], { now: 1000, idleMs: 10 * MIN, redlineCap: 1 });
  assert.deepEqual(r.start, []);
  assert.deepEqual(r.park, ['dario-redline-e2'], 'the excess idle listener leaves GitHub before it can be given the review');
  assert.deepEqual(r.room, ['dario-redline-e2']);
  assert.equal(r.held, 1, 'held, so the finish of a running review wakes the dispatcher');
  assert.deepEqual(r.heldBy, { exec: 0, redline: 1 });
});
