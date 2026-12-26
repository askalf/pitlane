// node --test runners/pitlane-waits.test.mjs
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { jobTiming, startedJob } from './pitlane-kick.mjs';
import { ABSENT_RETRY_MS, RECORD_KEEP_MS, ROTATE_BYTES, TARGETS, appendPrivate, badgeDoc, fmtWait, hourly, jobRecorder, makePrivate, ownJobRecords, percentile, privateDir, privateMode, publicStats, readWaits, readerGid, recordWait, regsDir, summarize, summaryText, writeJobRecord, writePrivate, writePublic, registrationOf } from './pitlane-waits.mjs';

const body = (o = {}) => JSON.stringify({
  action: 'in_progress',
  repository: { full_name: 'askalf/dario' },
  workflow_job: { labels: ['self-hosted', 'Linux'], runner_name: 'dario-exec-e1', created_at: '2026-10-15T19:00:00Z', started_at: '2026-10-15T19:00:03Z', ...o },
});

test('jobTiming: a started self-hosted job gives its queue wait', () => {
  const t = jobTiming('workflow_job', body());
  assert.deepEqual([t.repo, t.runner, t.waitMs], ['askalf/dario', 'dario-exec-e1', 3000]);
});

test('jobTiming: queued, completed, hosted, other events and bad times give nothing', () => {
  assert.equal(jobTiming('workflow_job', body().replace('in_progress', 'queued')), null);
  assert.equal(jobTiming('workflow_job', body().replace('in_progress', 'completed')), null);
  assert.equal(jobTiming('workflow_job', body({ labels: ['ubuntu-latest'] })), null);
  assert.equal(jobTiming('push', body()), null);
  assert.equal(jobTiming('workflow_job', 'not json'), null);
  assert.equal(jobTiming('workflow_job', body({ started_at: '2026-10-15T18:59:00Z' })), null);
  assert.equal(jobTiming('workflow_job', body({ started_at: null })), null);
});

test('percentile is nearest rank', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(s, 50), 5);
  assert.equal(percentile(s, 90), 9);
  assert.equal(percentile(s, 100), 10);
  assert.equal(percentile([], 50), null);
});

test('record, read back, and summarize inside the window', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'waits-')), 'sub', 'waits.jsonl');
  const now = 10 * 3600000;
  for (const [at, repo, waitMs] of [[now - 1000, 'askalf/dario', 2000], [now - 2000, 'askalf/dario', 4000], [now - 3000, 'askalf/ci', 90000], [now - 5 * 3600000, 'askalf/ci', 500000]]) {
    recordWait(file, { startedAt: at, repo, runner: 'r', waitMs });
  }
  appendFileSync(file, '{"at": 1, "repo"\n');
  const s = summarize(readWaits(file), now, 3600000);
  assert.equal(s.all.n, 3);
  assert.equal(s.all.max, 90000);
  assert.deepEqual([s.repos['askalf/dario'].n, s.repos['askalf/dario'].p50], [2, 2000]);
  assert.equal(s.repos['askalf/ci'].p90, 90000);
});

test('the file rotates past its size cap and both halves are read', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'waits-')), 'waits.jsonl');
  writeFileSync(file, `${'{"at":5,"repo":"askalf/ci","waitMs":1}\n'.repeat(Math.ceil(ROTATE_BYTES / 36) + 10)}`);
  recordWait(file, { startedAt: 9, repo: 'askalf/ci', runner: 'r', waitMs: 2 });
  const all = readWaits(file);
  assert.ok(all.length > 1000);
  assert.equal(all.at(-1).waitMs, 2);
});

test('an empty record summarizes to nulls, not zeros', () => {
  const s = summarize([], 1000, 500);
  assert.deepEqual(s.all, { n: 0, p50: null, p90: null, max: null });
});

test('jobTiming carries the run id and attempt, or null for a value that is not an integer', () => {
  const t = jobTiming('workflow_job', body({ run_id: 18000000001, run_attempt: 2 }));
  assert.deepEqual([t.runId, t.runAttempt], [18000000001, 2]);
  const u = jobTiming('workflow_job', body({ run_id: '18000000001', run_attempt: 1.5 }));
  assert.deepEqual([u.runId, u.runAttempt], [null, null]);
});

test('a started job reads the same from its delivery and from a listing, and carries its job id and its registration (null when not an integer)', () => {
  const job = { id: 71, run_id: 18000000001, run_attempt: 2, runner_id: 501, labels: ['self-hosted', 'Linux'], runner_name: 'dario-exec-e1', created_at: '2026-10-15T19:00:00Z', started_at: '2026-10-15T19:00:03Z' };
  const fromListing = startedJob('askalf/dario', job);
  assert.deepEqual(fromListing, { id: 71, repo: 'askalf/dario', runner: 'dario-exec-e1', labels: ['self-hosted', 'Linux'], startedAt: Date.parse('2026-10-15T19:00:03Z'), waitMs: 3000, runId: 18000000001, runAttempt: 2, runnerId: 501 });
  assert.deepEqual(jobTiming('workflow_job', body(job)), fromListing);
  assert.equal(jobTiming('workflow_job', body()).id, null);
  assert.equal(startedJob('askalf/dario', { ...job, id: '71' }).id, null);
  assert.equal(startedJob('askalf/dario', { ...job, runner_id: null }).runnerId, null);
  assert.equal(startedJob('askalf/dario', { ...job, labels: ['ubuntu-latest'] }), null);
  assert.equal(startedJob(undefined, job), null);
});

test('fmtWait is whole seconds, minutes past two', () => {
  for (const [ms, text] of [[0, 'under 1 s'], [499, 'under 1 s'], [2049, '2 s'], [16000, '16 s'], [119400, '119 s'], [119600, '2 min 0 s'], [125000, '2 min 5 s']]) {
    assert.equal(fmtWait(ms), text, String(ms));
  }
  for (const bad of [-1, NaN, null, undefined, Infinity]) assert.equal(fmtWait(bad), '');
});

const POSIX = process.platform !== 'win32';
/** A temp record dir and rows root holding row r1; returns both and the record a job on r1 gets. */
function jobDirs() {
  const base = mkdtempSync(join(tmpdir(), 'jobs-'));
  const rows = join(base, 'rows');
  mkdirSync(join(rows, 'r1'), { recursive: true });
  return { base, dir: join(base, 'jobs'), rows };
}
const started = (o = {}) => ({ repo: 'o/r', runner: 'r1', waitMs: 2049, runId: 18000000001, runAttempt: 1, runnerId: 501, ...o });
/** What a row's mint step leaves before its registration's job: the registration's id (gha-isolation.test.mjs holds the mint step to this). */
function minted(dir, runner, runnerId) {
  mkdirSync(regsDir(dir), { recursive: true });
  writeFileSync(join(regsDir(dir), runner), `${runnerId}\n`);
}

test('writeJobRecord writes the job of the row\'s current registration, once, readable by the row group only', () => {
  const { dir, rows } = jobDirs();
  // No registration left for the row: it was minted before the mint step left one. Nothing is made.
  assert.equal(writeJobRecord(dir, rows, started()), null);
  assert.equal(existsSync(dir), false);
  minted(dir, 'r1', 501);
  const file = writeJobRecord(dir, rows, started());
  assert.equal(file, join(dir, 'r1'));
  assert.equal(readFileSync(file, 'utf8'), '18000000001 1 2049 2 s\n501\n');
  if (POSIX) {
    assert.equal(statSync(file).mode & 0o777, 0o640);
    assert.equal(statSync(file).gid, statSync(join(rows, 'r1')).gid);
    assert.equal(statSync(dir).mode & 0o777, 0o711);
  }
  // Written: the same job seen again changes nothing, and is not written a second time.
  assert.equal(writeJobRecord(dir, rows, started()), null);
  assert.equal(writeJobRecord(dir, rows, started({ runId: 18000000009, waitMs: 5 })), null);
  assert.equal(readFileSync(file, 'utf8'), '18000000001 1 2049 2 s\n501\n');
  assert.deepEqual(readdirSync(dir), ['r1']);
});

test('two jobs in a row on one row: the first, seen late, never replaces the second\'s record, before the second is seen or after', () => {
  const { dir, rows } = jobDirs();
  const first = started();
  const second = started({ runnerId: 502, waitMs: 125000 });   // the same run and attempt
  minted(dir, 'r1', 501);
  writeJobRecord(dir, rows, first);
  minted(dir, 'r1', 502);
  // The second job has not been seen. The first one's record stays as it is: the hook reads its registration (pitlane-job-summary.test.mjs).
  assert.equal(writeJobRecord(dir, rows, first), null);
  assert.equal(readFileSync(join(dir, 'r1'), 'utf8'), '18000000001 1 2049 2 s\n501\n');
  assert.ok(writeJobRecord(dir, rows, second));
  assert.equal(readFileSync(join(dir, 'r1'), 'utf8'), '18000000001 1 125000 2 min 5 s\n502\n');
  assert.equal(writeJobRecord(dir, rows, first), null);
  assert.equal(readFileSync(join(dir, 'r1'), 'utf8'), '18000000001 1 125000 2 min 5 s\n502\n');
  // A registration file that names none (the mint answer carried no id) takes no record.
  minted(dir, 'r1', '-');
  assert.equal(writeJobRecord(dir, rows, second), null);
  assert.equal(writeJobRecord(dir, rows, started({ runnerId: 503 })), null);
});

/** A recorder over a fresh record dir, rows root (r1, its current registration 501) and waits file, on a clock the test moves. */
function recorderDirs() {
  const { base, dir, rows } = jobDirs();
  minted(dir, 'r1', 501);
  const waits = join(base, 'run', 'waits.jsonl');
  const clock = { now: Date.parse('2026-10-15T19:00:10Z') };
  const make = () => jobRecorder({ waits, jobs: dir, rowsRoot: rows, gid: null, now: () => clock.now });
  return { base, dir, rows, waits, clock, make, row: () => readFileSync(join(dir, 'r1'), 'utf8') };
}
/** A started job on r1 as a delivery or a listing gives it. */
const seenJob = (id, secondsAgo, o = {}) => started({ id, runId: 18000000000 + id, startedAt: Date.parse('2026-10-15T19:00:10Z') - secondsAgo * 1000, ...o });

test('jobRecorder: a job its delivery and a listing both show gets one wait entry, with its id, and one row record', () => {
  const d = recorderDirs();
  const rec = d.make();
  const a = seenJob(71, 5);
  assert.equal(rec.ran(71), false);
  rec.record(a);
  rec.record(a);
  assert.deepEqual(readWaits(d.waits).map((e) => [e.job, e.runner, e.waitMs]), [[71, 'r1', 2049]]);
  // It has had its runner, for this process and for the next one, which reads the wait on file.
  assert.deepEqual([rec.ran(71), d.make().ran(71), rec.ran(72)], [true, true, false]);
  assert.equal(d.row(), '18000000071 1 2049 2 s\n501\n');
  // A timing with no job id cannot be told from itself: an entry every time, as before ids were kept.
  rec.record(seenJob(null, 4));
  rec.record(seenJob(null, 4));
  assert.equal(readWaits(d.waits).length, 3);
  assert.equal(readWaits(d.waits).at(-1).job, undefined);
});

test('jobRecorder: after a restart a job with an entry gets no second one, by its id or, for an entry from before ids were kept, by its repository, runner and start; a job with none is recorded', () => {
  const d = recorderDirs();
  const a = seenJob(71, 5);
  d.make().record(a);
  d.make().record(a);
  // By its id: this sighting names no runner, so nothing else about it matches the entry.
  d.make().record({ ...a, runner: null });
  assert.equal(readWaits(d.waits).length, 1);
  // An entry as it was written before ids were kept, for a job still running.
  const b = seenJob(72, 3);
  appendFileSync(d.waits, `${JSON.stringify({ at: b.startedAt, repo: b.repo, runner: b.runner, waitMs: b.waitMs })}\n`);
  const after = d.make();
  after.record(b);
  assert.equal(readWaits(d.waits).length, 2);
  // Not the same start, runner or repository: another job.
  after.record(seenJob(73, 2));
  after.record(seenJob(74, 3, { runner: 'r2' }));
  after.record(seenJob(75, 3, { repo: 'o/other' }));
  assert.deepEqual(readWaits(d.waits).map((e) => e.job), [71, undefined, 73, 74, 75]);
  // A job that started before this process did and has no entry is recorded: nothing else will.
  d.make().record(seenJob(76, 600));
  assert.equal(readWaits(d.waits).at(-1).job, 76);
  // An entry from before ids were kept spells its repository as the delivery did, GitHub's way; the
  // listing that shows the job after the restart spells it the manifest's way. One job, one entry.
  const c = seenJob(77, 3, { runner: 'r3', repo: 'example/lib' });
  appendFileSync(d.waits, `${JSON.stringify({ at: c.startedAt, repo: 'Example/Lib', runner: c.runner, waitMs: c.waitMs })}\n`);
  const later = d.make();
  later.record(c);
  later.record({ ...c, repo: 'EXAMPLE/LIB' });
  assert.deepEqual(readWaits(d.waits).filter((e) => e.runner === 'r3').map((e) => [e.repo, e.job]), [['Example/Lib', undefined]]);
});

test('jobRecorder: a write that fails is done at the job\'s next sighting, before or after a restart, and the one that succeeded is not repeated', () => {
  const d = recorderDirs();
  const rec = d.make();
  const a = seenJob(71, 5);
  // The waits file cannot be made: its directory's name is taken by a file. The row record is still written.
  writeFileSync(join(d.base, 'run'), '');
  assert.throws(() => rec.record(a));
  assert.equal(d.row(), '18000000071 1 2049 2 s\n501\n');
  rmSync(join(d.base, 'run'));
  rec.record(a);
  rec.record(a);
  assert.equal(readWaits(d.waits).length, 1);
  // The row record cannot be written: its temp file's name is taken by a directory. The wait entry is written, once.
  minted(d.dir, 'r1', 502);
  const b = seenJob(72, 2, { runnerId: 502 });
  mkdirSync(join(d.dir, `r1.${process.pid}.tmp`));
  assert.throws(() => rec.record(b));
  assert.throws(() => rec.record(b));
  assert.equal(readWaits(d.waits).length, 2);
  assert.equal(d.row(), '18000000071 1 2049 2 s\n501\n', 'the last job\'s record is still there');
  rmSync(join(d.dir, `r1.${process.pid}.tmp`), { recursive: true });
  // After a restart the entry is known and the record is still to write: the next listing writes it.
  const after = d.make();
  for (const t of after.listed([b])) after.record(t);
  assert.equal(readWaits(d.waits).length, 2);
  assert.equal(d.row(), '18000000072 1 2049 2 s\n502\n');
});

test('jobRecorder: an older job seen late, in this process or after a restart, gets its wait entry and never the row\'s current record', () => {
  const d = recorderDirs();
  const rec = d.make();
  const older = seenJob(71, 9);
  minted(d.dir, 'r1', 502);
  const newer = seenJob(72, 1, { runnerId: 502 });
  rec.record(newer);
  rec.record(older);
  assert.equal(d.row(), '18000000072 1 2049 2 s\n502\n');
  assert.deepEqual(readWaits(d.waits).map((e) => e.job), [72, 71]);
  d.make().record(seenJob(70, 20, { runnerId: 500 }));
  assert.equal(d.row(), '18000000072 1 2049 2 s\n502\n');
});

test('jobRecorder: a listing records a job with an id that started inside the day; ids a day old are dropped whatever order the jobs were seen in', () => {
  const d = recorderDirs();
  const rec = d.make();
  const a = seenJob(71, 5);
  const dayOld = seenJob(69, RECORD_KEEP_MS / 1000);
  assert.deepEqual(rec.listed([a, dayOld, seenJob(null, 5)]), [a], 'not one that started a day ago, or with no id');
  // A newer start first, then an older one seen late: the older id still goes first.
  const late = seenJob(70, RECORD_KEEP_MS / 1000 - 60);
  rec.record(a);
  rec.record(late);
  assert.equal(readWaits(d.waits).length, 2);
  d.clock.now += 11 * 60000;
  rec.record(a);
  assert.equal(readWaits(d.waits).length, 2, 'inside the day: still known');
  assert.deepEqual(rec.listed([late]), [], 'the job is a day old now: the listing leaves it alone');
  rec.record(late);
  assert.equal(readWaits(d.waits).length, 3, 'its id went: a delivery sent again a day on gets an entry, as before ids were kept');
});

/** A recorder that keeps the jobs still to ask about in a file, as the dispatcher's does. */
function askingDirs() {
  const d = recorderDirs();
  const openFile = join(d.base, 'state', 'open-jobs.json');
  const lines = [];
  const make = (o = {}) => jobRecorder({ waits: d.waits, jobs: d.dir, rowsRoot: d.rows, gid: null, now: () => d.clock.now, openFile, log: (l) => lines.push(l), ...o });
  return { ...d, openFile, lines, make, onDisk: () => JSON.parse(readFileSync(openFile, 'utf8')) };
}
const gone = () => false;

test('jobRecorder: a job recorded on a row of this host is asked about once its row has let it go, and not again once closed', () => {
  const d = askingDirs();
  const rec = d.make();
  const a = seenJob(71, 5);
  rec.record(a);
  // The row still runs it: its listener is the registration that took it, and holds a worker.
  assert.deepEqual(rec.ended(() => true), []);
  // The worker is gone, under the same registration.
  assert.deepEqual(rec.ended((row) => row !== 'r1'), [{ id: 71, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: a.startedAt }]);
  // The row's next listener holds a job: a worker, under another registration.
  minted(d.dir, 'r1', 502);
  assert.deepEqual(rec.ended(() => true).map((j) => j.id), [71]);
  // Asked about until it is closed; a listing that still shows it does not open it again.
  rec.close(71);
  assert.deepEqual(rec.ended(gone), []);
  rec.record(a);
  assert.deepEqual(rec.ended(gone), []);
  // Never asked about: a job on a runner that is no row here, one with no id, one with no registration.
  rec.record(seenJob(72, 4, { runner: 'elsewhere-7' }));
  rec.record(seenJob(null, 3));
  rec.record(seenJob(73, 2, { runnerId: null }));
  assert.deepEqual(rec.ended(gone), []);
  assert.deepEqual(d.lines, []);
});

test('jobRecorder: the jobs still to ask about are on disk at each change, root\'s alone, and a restart reads them back: an open job is still asked about, a closed one is not', () => {
  const d = askingDirs();
  const first = d.make();
  first.record(seenJob(71, 9));
  first.record(seenJob(72, 5));
  assert.deepEqual(d.onDisk().map((j) => j.id), [71, 72]);
  if (POSIX) assert.equal(statSync(d.openFile).mode & 0o777, 0o600);
  // 71 has its outcome; 72 is gone from GitHub. Both are closed the same way.
  first.close(71);
  assert.deepEqual(d.onDisk(), [{ id: 72, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: seenJob(72, 5).startedAt }]);
  assert.deepEqual(d.make().ended(gone).map((j) => j.id), [72]);
  first.close(72);
  assert.deepEqual(d.onDisk(), []);
  assert.deepEqual(d.make().ended(gone), []);
});

test('jobRecorder: a job whose wait an older dispatcher recorded is opened at its next listing, with no second wait entry, and is still asked about after another restart', () => {
  const d = askingDirs();
  // The dispatcher from before the jobs were kept: the wait entry and the row record, nothing else.
  jobRecorder({ waits: d.waits, jobs: d.dir, rowsRoot: d.rows, gid: null, now: () => d.clock.now }).record(seenJob(71, 9));
  assert.equal(existsSync(d.openFile), false);
  const upgraded = d.make();
  assert.deepEqual(upgraded.ended(gone), []);
  for (const t of upgraded.listed([seenJob(71, 9)])) upgraded.record(t);
  assert.equal(readWaits(d.waits).length, 1);
  // The job ends and leaves the listing; the dispatcher restarts before it has asked.
  assert.deepEqual(d.make().ended(gone).map((j) => j.id), [71]);
});

test('jobRecorder: a file that is damaged, or holds a job without every field, reads as none of those jobs; one that started a day ago is not read back', () => {
  const d = askingDirs();
  mkdirSync(join(d.base, 'state'), { recursive: true });
  writeFileSync(d.openFile, '{"not":"a list"');
  assert.deepEqual(d.make().ended(gone), []);
  const at = seenJob(71, 9).startedAt;
  writeFileSync(d.openFile, JSON.stringify([
    { id: 71, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: at },
    { id: 72, repo: 'o/r', runner: '../r1', runnerId: 501, startedAt: at },
    { id: 73, repo: 7, runner: 'r1', runnerId: 501, startedAt: at },
    { id: 74, repo: 'o/r', runner: 'r1', startedAt: at },
    { id: 75, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: at - RECORD_KEEP_MS },
    null,
  ]));
  assert.deepEqual(d.make().ended(gone).map((j) => j.id), [71]);
});

test('jobRecorder: a file that is there and cannot be read on start is said and left as it is: the jobs seen from then on are asked about and never written over it, and the next start reads it', { skip: !POSIX || process.getuid() === 0 ? 'needs a file its owner cannot read' : false }, () => {
  const d = askingDirs();
  d.make().record(seenJob(71, 9));
  chmodSync(d.openFile, 0o000);
  const rec = d.make();
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /the jobs still to ask about were not read from .*open-jobs\.json \(.*EACCES.*\): the file is left as it is for the next start/);
  rec.record(seenJob(72, 5));
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [72]);
  rec.close(72);
  chmodSync(d.openFile, 0o600);
  assert.deepEqual(d.onDisk().map((j) => j.id), [71]);
  assert.deepEqual(d.make().ended(gone).map((j) => j.id), [71]);
  assert.equal(d.lines.length, 1);
});

test('jobRecorder: a write of the jobs still to ask about that fails is said, and the job is asked about all the same', () => {
  const d = askingDirs();
  // The file cannot be replaced: a directory is where its temp file goes.
  mkdirSync(`${d.openFile}.tmp`, { recursive: true });
  const rec = d.make();
  rec.record(seenJob(71, 5));
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /the jobs still to ask about were not written to .*open-jobs\.json \(.+\): a restart now would start from what the file held before; the write is tried again until it goes through$/);
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [71]);
});

test('jobRecorder: a write of the jobs still to ask about that failed is tried again at each look, with no change to the set, and said once', () => {
  const d = askingDirs();
  mkdirSync(`${d.openFile}.tmp`, { recursive: true });
  const rec = d.make();
  rec.record(seenJob(71, 5));
  // The job is in the set, so the listings that show it again write nothing of their own.
  rec.record(seenJob(71, 5));
  rec.listed([]);
  rec.ended(gone);
  assert.equal(existsSync(d.openFile), false);
  assert.equal(d.lines.length, 1, 'said at the first failure, not at each try');
  // The disk takes the write again: the next look writes the set, though nothing in it changed.
  rmSync(`${d.openFile}.tmp`, { recursive: true });
  rec.ended(gone);
  assert.deepEqual(d.onDisk().map((j) => j.id), [71]);
  assert.match(d.lines[1], /the jobs still to ask about are written to .*open-jobs\.json again/);
  assert.equal(d.lines.length, 2);
  // A restart after the job ended, before its outcome was asked for, still has it to ask about.
  assert.deepEqual(d.make().ended(gone).map((j) => j.id), [71]);
  // Each of the three looks tries the write: a sighting of the job already in the set, a listing
  // with no job, a round.
  for (const look of [(r) => r.record(seenJob(71, 5)), (r) => r.listed([]), (r) => r.ended(gone)]) {
    const e = askingDirs();
    mkdirSync(`${e.openFile}.tmp`, { recursive: true });
    const r = e.make();
    r.record(seenJob(71, 5));
    rmSync(`${e.openFile}.tmp`, { recursive: true });
    look(r);
    assert.equal(e.onDisk().some((j) => j.id === 71), true);
  }
});

test('jobRecorder: a job GitHub answered 404 for stays open: left alone for ten minutes, then asked about again, and at once after a restart', () => {
  const d = askingDirs();
  const rec = d.make();
  const a = seenJob(71, 5);
  rec.record(a);
  rec.record(seenJob(72, 4));
  rec.absent(71);
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [72]);
  assert.equal(rec.keeps(71), true, 'still a job to record an outcome for');
  d.clock.now += ABSENT_RETRY_MS - 1;
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [72]);
  d.clock.now += 1;
  assert.deepEqual(rec.ended(gone), [{ id: 71, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: a.startedAt }, { id: 72, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: a.startedAt + 1000 }]);
  // Each 404 leaves it for another ten minutes; the wait is not on disk, and a restart asks at once.
  rec.absent(71);
  rec.close(72);
  assert.deepEqual(rec.ended(gone), []);
  assert.deepEqual(d.onDisk(), [{ id: 71, repo: 'o/r', runner: 'r1', runnerId: 501, startedAt: a.startedAt }]);
  assert.deepEqual(d.make().ended(gone).map((j) => j.id), [71]);
  // Its 24 h end it all the same, and a job that is not open is not opened by a 404.
  rec.absent(99);
  d.clock.now = a.startedAt + RECORD_KEEP_MS;
  assert.deepEqual(rec.ended(gone), []);
  assert.equal(rec.keeps(71), false);
  assert.deepEqual(d.onDisk(), []);
  assert.deepEqual(d.lines, []);
});

test('jobRecorder: a repository whose deliveries arrive is not asked about from then on, and the jobs kept for it are dropped, on disk too', () => {
  const d = askingDirs();
  const covered = new Set();
  const rec = d.make({ asks: (repo) => !covered.has(repo) });
  rec.record(seenJob(71, 5));
  rec.record(seenJob(72, 4, { repo: 'o/other' }));
  covered.add('o/r');
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [72]);
  assert.deepEqual(d.onDisk().map((j) => j.id), [72]);
  rec.record(seenJob(74, 3));
  // Asked again, the repository has neither job: one was dropped, the other never kept.
  covered.clear();
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [72]);
});

test('jobRecorder: a job that passes 24 h between two sweeps is not asked about, and an answer that comes after its 24 h is not kept for it', () => {
  const d = askingDirs();
  const day = RECORD_KEEP_MS / 1000;
  // Two jobs a minute short of a day old when the dispatcher starts; the sweep ran at the start.
  d.make().record(seenJob(71, day - 60));
  d.make().record(seenJob(72, day - 60));
  const rec = d.make();
  assert.deepEqual(rec.ended(() => true), []);
  assert.deepEqual(rec.ended(gone).map((j) => j.id), [71, 72]);
  assert.equal(rec.keeps(71), true);
  // Two minutes on, well inside the ten between sweeps: both are a day old.
  d.clock.now += 120000;
  assert.equal(rec.keeps(71), false);
  assert.deepEqual(d.onDisk().map((j) => j.id), [72]);
  assert.deepEqual(rec.ended(gone), []);
  assert.deepEqual(d.onDisk(), []);
  // A job that is not open is not kept either.
  assert.equal(rec.keeps(73), false);
});

test('jobRecorder: a listing alone drops what is a day old: the id, and the job still to ask about, on disk too', () => {
  const d = askingDirs();
  const rec = d.make();
  const a = seenJob(71, 5);
  rec.record(a);
  const t0 = d.clock.now;
  d.clock.now = t0 + RECORD_KEEP_MS + 600000;
  assert.deepEqual(rec.listed([a]), []);
  assert.deepEqual(d.onDisk(), []);
  // Back before that sweep, so no call below can run another.
  d.clock.now = t0;
  assert.deepEqual(rec.ended(gone), []);
  rec.record(a);
  assert.equal(readWaits(d.waits).length, 2);
});

test('ownJobRecords gives a record its row group and mode again, root-only for a row that is gone, and leaves a write in progress alone', () => {
  const { dir, rows } = jobDirs();
  mkdirSync(join(rows, 'r2'), { recursive: true });
  minted(dir, 'r1', 501);
  minted(dir, 'r2', 501);
  assert.ok(writeJobRecord(dir, rows, started()));
  assert.ok(writeJobRecord(dir, rows, started({ runner: 'r2' })));
  // A record written before its row had a group of its own: readable by a group the row no longer has, here by everyone.
  chmodSync(join(dir, 'r1'), 0o644);
  // A record of a row whose directory is gone, and a temp file beside the records.
  writeFileSync(join(dir, 'gone'), '18000000003 1 10 under 1 s\n', { mode: 0o644 });
  writeFileSync(join(dir, 'r2.123.tmp'), '', { mode: 0o644 });
  const n = ownJobRecords(dir, rows);
  if (POSIX) {
    assert.equal(n, 2);
    assert.equal(statSync(join(dir, 'r1')).mode & 0o777, 0o640);
    assert.equal(statSync(join(dir, 'r1')).gid, statSync(join(rows, 'r1')).gid);
    assert.equal(statSync(join(dir, 'r2')).mode & 0o777, 0o640);
    assert.equal(statSync(join(dir, 'gone')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'r2.123.tmp')).mode & 0o777, 0o644);
    // Nothing left to change: a second pass changes nothing.
    assert.equal(ownJobRecords(dir, rows), 0);
  }
  assert.equal(ownJobRecords(join(dir, 'missing'), rows), 0);
});

test('writeJobRecord writes nothing for a name that is not a row, a row that is not a directory, no run id or no registration', () => {
  const { base, dir, rows } = jobDirs();
  writeFileSync(join(rows, 'plain'), '');
  for (const name of ['r1', 'r2', 'plain', 'link']) minted(dir, name, 501);
  for (const [what, t] of [
    ['a path', started({ runner: '../r1' })],
    ['a dot name', started({ runner: '.hidden' })],
    ['no row directory', started({ runner: 'r2' })],
    ['a file, not a directory', started({ runner: 'plain' })],
    ['no run id', started({ runId: null })],
    ['no attempt', started({ runAttempt: null })],
    ['no wait', started({ waitMs: NaN })],
    ['no registration', started({ runnerId: null })],
  ]) {
    assert.equal(writeJobRecord(dir, rows, t), null, what);
  }
  let linked = true;
  try { symlinkSync(join(base, 'elsewhere'), join(rows, 'link'), 'dir'); mkdirSync(join(base, 'elsewhere')); } catch { linked = false; }   // no symlink right on this box
  if (linked) assert.equal(writeJobRecord(dir, rows, started({ runner: 'link' })), null, 'a symlinked row');
  assert.equal(existsSync(dir), false);
});

const AT = Date.parse('2026-10-30T23:00:00Z');
const stats = (waits, outcomes) => publicStats(waits, outcomes, AT);

test('publicStats keeps the 24 h totals and nothing that names a repository or a row', () => {
  const s = stats({ n: 1240, p50: 2049, p90: 16000, max: 90000 }, { n: 1300, classes: { success: 1300 }, suspect: { n: 0, rate: 0, runners: { r1: 0 } } });
  assert.deepEqual(s, { at: '2026-10-30T23:00:00.000Z', window: '24h', jobs: 1240, queueWaitMs: { p50: 2049, p90: 16000 }, targets: TARGETS, finished: 1300, runnerSuspect: 0, ran: null, runMs: { p50: null, p90: null }, feltMs: { p50: null, p90: null } });
  assert.deepEqual(stats(undefined, undefined), { at: '2026-10-30T23:00:00.000Z', window: '24h', jobs: 0, queueWaitMs: { p50: null, p90: null }, targets: TARGETS, finished: null, runnerSuspect: null, ran: null, runMs: { p50: null, p90: null }, feltMs: { p50: null, p90: null } });
});

test('publicStats carries run and felt time from the outcome record, and every key a reader had before', () => {
  const out = { n: 1300, classes: { success: 1300 }, suspect: { n: 2, rate: 2 / 1300, runners: { r1: 2 } }, runMs: { n: 1290, p50: 18000, p90: 74000 }, waitMs: { n: 1290, p50: 2000, p90: 28000 }, feltMs: { n: 1290, p50: 28000, p90: 102000 } };
  const s = stats({ n: 1240, p50: 2049, p90: 16000, max: 90000 }, out);
  assert.equal(s.ran, 1290);
  assert.deepEqual(s.runMs, { p50: 18000, p90: 74000 });
  assert.deepEqual(s.feltMs, { p50: 28000, p90: 102000 });
  // The keys the profile's board and the run-page line read keep their names and shapes.
  for (const k of ['at', 'window', 'jobs', 'queueWaitMs', 'targets', 'finished', 'runnerSuspect']) assert.ok(k in s, k);
  assert.deepEqual(s.queueWaitMs, { p50: 2049, p90: 16000 });
  assert.equal(s.runnerSuspect, 2);
  // An outcome summary from before felt time existed still gives run time, and null for felt.
  const old = stats({ n: 1, p50: 1000, p90: 1000 }, { n: 1, suspect: { n: 0 }, runMs: { n: 1, p50: 5000, p90: 5000 } });
  assert.deepEqual([old.runMs.p50, old.feltMs.p50], [5000, null]);
});

test('hourly splits the day into hour buckets ending now, oldest first; publicStats carries the hour and the buckets with no repository name', () => {
  const now = 48 * 3600000;
  const entries = [
    { at: now - 30 * 60000, repo: 'a/b', waitMs: 2000 }, { at: now - 90 * 60000, repo: 'a/b', waitMs: 60000 },
    { at: now - 23.5 * 3600000, repo: 'c/d', waitMs: 1000 }, { at: now - 25 * 3600000, repo: 'c/d', waitMs: 9000 },
    // Stamped 30 s ahead of the reader's clock: inside the hour's totals, so inside the newest bucket too.
    { at: now + 30000, repo: 'a/b', waitMs: 2000 },
    // 90 s ahead: outside both.
    { at: now + 90000, repo: 'a/b', waitMs: 999000 },
  ];
  const h = hourly(entries, now);
  assert.equal(h.length, 24);
  assert.deepEqual(h[23], { from: now - 3600000, n: 2, p50: 2000, p90: 2000 });
  assert.equal(summarize(entries, now, 3600000).all.n, h[23].n, 'the last hour and the newest bucket count the same records');
  assert.equal(h.reduce((n, b) => n + b.n, 0), summarize(entries, now, 24 * 3600000).all.n, 'the buckets together are the day');
  assert.deepEqual(h[22], { from: now - 2 * 3600000, n: 1, p50: 60000, p90: 60000 });
  assert.deepEqual(h[0], { from: now - 24 * 3600000, n: 1, p50: 1000, p90: 1000 });
  assert.ok(h.slice(1, 22).every((b) => b.n === 0 && b.p50 === null && b.p90 === null));
  const s = publicStats({ n: 4, p50: 2000, p90: 60000, max: 60000 }, null, now, { lastHour: summarize(entries, now, 3600000).all, hours: h });
  assert.deepEqual(s.lastHour, { jobs: 2, p50: 2000, p90: 2000 });
  assert.equal(s.hours.length, 24);
  assert.deepEqual(s.hours[23], { from: new Date(now - 3600000).toISOString(), jobs: 2, p50: 2000, p90: 2000 });
  assert.deepEqual(s.hours[5], { from: new Date(now - 19 * 3600000).toISOString(), jobs: 0, p50: null, p90: null });
  assert.doesNotMatch(JSON.stringify(s), /a\/b|c\/d/);
  assert.equal('lastHour' in publicStats({ n: 1, p50: 1, p90: 1 }, null, now), false);
});

test('publicStats carries the record\'s days as six fields each, and no days key without them', () => {
  const day = { day: '2026-11-02', jobs: 1500, p50: 2000, p90: 15000, runP50: 18000, runnerSuspect: 1, runners: { 'leak-exec-e1': 1 } };
  const s = publicStats({ n: 1, p50: 1, p90: 1 }, null, AT, { days: [day] });
  assert.deepEqual(s.days, [{ day: '2026-11-02', jobs: 1500, p50: 2000, p90: 15000, runP50: 18000, runnerSuspect: 1 }]);
  assert.doesNotMatch(JSON.stringify(s), /leak/);
  assert.equal('days' in publicStats({ n: 1, p50: 1, p90: 1 }, null, AT), false);
});

test('badgeDoc is CI measured: the median start and the median run, colored by the start targets', () => {
  const badge = (p50, p90, n = 10, run = 18200) => badgeDoc(stats({ n, p50, p90 }, { n, suspect: { n: 0 }, runMs: { n, p50: run, p90: run } }));
  assert.deepEqual(badge(2049, 16000), { schemaVersion: 1, label: 'CI measured', cacheSeconds: 300, message: 'start 2 s · run 18 s', color: 'brightgreen' });
  assert.equal(badge(400, 900).message, 'start under 1 s · run 18 s');
  assert.equal(badge(2049, 16000, 10, 125000).message, 'start 2 s · run 2 min 5 s');
  // No run number yet (no finished jobs, or an older outcome summary): the start alone.
  assert.equal(badgeDoc(stats({ n: 10, p50: 2049, p90: 16000 }, null)).message, 'start 2 s');
  // The colour reads the start only: a long run does not turn a fast start yellow.
  assert.equal(badge(2049, 16000, 10, 3600000).color, 'brightgreen');
  assert.equal(badge(3000, 40000).color, 'green');
  assert.equal(badge(9000, 40000).color, 'yellow');
  assert.equal(badge(20000, 60000).color, 'orange');
  assert.deepEqual([badge(null, null, 0).message, badge(null, null, 0).color], ['no jobs in 24 h', 'lightgrey']);
});

test('summaryText is the 24 h half of the run-page line', () => {
  assert.equal(summaryText(stats({ n: 1240, p50: 2049, p90: 16000 })), 'p50 2 s, p90 16 s across 1,240 jobs');
  assert.equal(summaryText(stats({ n: 1, p50: 400, p90: 400 })), 'p50 under 1 s, p90 under 1 s across 1 job');
  assert.equal(summaryText(stats({ n: 0, p50: null, p90: null })), '');
});

test('writePublic writes the three files whole, with no repository-shaped name in them', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'public-')), 'public');
  const s = stats({ n: 1240, p50: 2049, p90: 16000 }, { n: 1300, suspect: { n: 2 } });
  writePublic(dir, s);
  assert.deepEqual(readdirSync(dir).sort(), ['badge.json', 'stats.json', 'summary.txt']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'stats.json'), 'utf8')), s);
  assert.equal(JSON.parse(readFileSync(join(dir, 'badge.json'), 'utf8')).message, 'start 2 s');
  assert.equal(readFileSync(join(dir, 'summary.txt'), 'utf8'), 'p50 2 s, p90 16 s across 1,240 jobs\n');
  for (const f of readdirSync(dir)) {
    assert.doesNotMatch(readFileSync(join(dir, f), 'utf8'), /\//, f);
    if (POSIX) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o644, f);
  }
});

// The private state files (docs/isolation.md, Host state files). The group is this process's own, so
// the chown needs no root; the modes are POSIX only (Windows keeps a read-only bit and no group).
const OWN_GID = process.getgid?.() ?? 0;
const mode = (p) => statSync(p).mode & 0o777;
const privateTmp = () => mkdtempSync(join(tmpdir(), 'pitlane-private-'));
// A file from before this change: 0644 whatever the umask.
const worldReadable = (p, text = '') => { writeFileSync(p, text); chmodSync(p, 0o644); };

test('readerGid: a plain number is the group; empty, signed, fractional or anything else is none', () => {
  assert.equal(readerGid('1001'), 1001);
  assert.equal(readerGid('0'), 0);
  for (const v of [null, '', 'abc', '-1', '1.5', ' 1001', '1001x', '12345678901']) assert.equal(readerGid(v), null, String(v));
  assert.equal(privateMode(1001), 0o640);
  assert.equal(privateMode(null), 0o600);
});

test('writePrivate replaces the file whole at 0640 to the reader group, or 0600 with none, past a temp file a crash left', () => {
  const dir = privateTmp();
  const path = join(dir, 'status.json');
  worldReadable(`${path}.tmp`, 'left by a crash');
  writePrivate(path, 'one\n', OWN_GID);
  assert.equal(readFileSync(path, 'utf8'), 'one\n');
  writePrivate(path, 'two\n', OWN_GID);
  assert.equal(readFileSync(path, 'utf8'), 'two\n');
  assert.deepEqual(readdirSync(dir), ['status.json'], 'no temp file is left beside it');
  const alone = join(dir, 'held-mark');
  writePrivate(alone, 'x\n', null);
  if (POSIX) {
    assert.equal(mode(path), 0o640);
    assert.equal(statSync(path).gid, OWN_GID);
    assert.equal(mode(alone), 0o600);
  }
});

test('writePrivate gives the group its read bit back under a umask that takes it at create', { skip: !POSIX }, () => {
  const old = process.umask(0o077);
  try {
    const path = join(privateTmp(), 'metrics.prom');
    writePrivate(path, 'm 1\n', OWN_GID);
    assert.equal(mode(path), 0o640);
  } finally {
    process.umask(old);
  }
});

test('appendPrivate tightens a file from before the change at its next append and keeps what it held', () => {
  const dir = privateTmp();
  const path = join(dir, 'waits.jsonl');
  worldReadable(path, 'old\n');
  appendPrivate(path, 'new\n', OWN_GID);
  assert.equal(readFileSync(path, 'utf8'), 'old\nnew\n');
  const fresh = join(dir, 'outcomes-2026-10-31.jsonl');
  appendPrivate(fresh, 'a\n', null);
  appendPrivate(fresh, 'b\n', null);
  assert.equal(readFileSync(fresh, 'utf8'), 'a\nb\n');
  if (POSIX) {
    assert.equal(mode(path), 0o640);
    assert.equal(statSync(path).gid, OWN_GID);
    assert.equal(mode(fresh), 0o600);
  }
});

test('makePrivate tightens the files that are there and skips the ones that are not; privateDir sets the mode on a directory already there', () => {
  const dir = privateTmp();
  const state = join(dir, 'dispatcher.json');
  worldReadable(state, '{}');
  makePrivate([state, join(dir, 'waits.jsonl.1')], OWN_GID);
  assert.equal(readFileSync(state, 'utf8'), '{}');
  const run = join(dir, 'run');
  mkdirSync(run);
  if (POSIX) chmodSync(run, 0o755);
  privateDir(run, 0o711);
  privateDir(join(run, 'held'), 0o700);
  if (POSIX) {
    assert.equal(mode(state), 0o640);
    assert.equal(mode(run), 0o711);
    assert.equal(mode(join(run, 'held')), 0o700);
  }
});

test('recordWait writes the waits private, and the rotated half keeps its mode', () => {
  const dir = join(privateTmp(), 'run');
  const file = join(dir, 'waits.jsonl');
  recordWait(file, { startedAt: 1, repo: 'askalf/ci', runner: 'r', waitMs: 2 }, OWN_GID);
  if (POSIX) {
    assert.equal(mode(file), 0o640);
    assert.equal(mode(dir), 0o711, 'a directory it makes lists nothing to a job');
  }
  appendFileSync(file, `${'{"at":5,"repo":"askalf/ci","waitMs":1}\n'.repeat(Math.ceil(ROTATE_BYTES / 36) + 10)}`);
  recordWait(file, { startedAt: 9, repo: 'askalf/ci', runner: 'r', waitMs: 3 }, null);
  assert.equal(readWaits(file).at(-1).waitMs, 3);
  if (POSIX) {
    assert.equal(mode(`${file}.1`), 0o640);
    assert.equal(mode(file), 0o600);
  }
});

test('registrationOf: the id the mint step left for the row, and null for no file or anything that is not one id on a line', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'reg-of-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'regs'));
  const jobs = join(base, 'jobs');
  writeFileSync(join(base, 'regs', 'ci-exec-e1'), '47440\n');
  assert.equal(registrationOf(jobs, 'ci-exec-e1'), 47440);
  assert.equal(registrationOf(jobs, 'ci-exec-e2'), null);
  for (const text of ['', '47440', '0\n', '47440\n47441\n', 'abc\n', ' 47440\n', '-5\n']) {
    writeFileSync(join(base, 'regs', 'ci-exec-e1'), text);
    assert.equal(registrationOf(jobs, 'ci-exec-e1'), null, JSON.stringify(text));
  }
});
