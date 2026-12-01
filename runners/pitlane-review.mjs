// pitlane-review: Redline's review of a fix before its push, for a fix row's job (docs/run-accounts.md,
// "The review door").
//
//   client:  pitlane-review                       the runner's account, through /opt/askalf/pitlane-review
//   broker:  node pitlane-review.mjs --broker <i>  pitlane-review, started by systemd per connection
//
// The client is what askalf/ci's fix lane names as FIX_REVIEW_VIA: it takes the pack that
// `local.mjs pack` writes on stdin, prints the review on stdout and exits 0 (approve), 1 (request
// changes) or 2 (no review, for any reason). It connects to the broker's socket
// (root:gha-review-broker 0660), sends the pack and closes its side. The broker runs as its own
// account, pitlane-review, never root. It learns who is asking from the connection itself, finds that
// account's row in the deployed runner lists (handed to it by systemd, LoadCredential=), checks that
// the row is listed with `review` and that the asking process is in that row's running runner, takes
// the row's one lock and counts its reviews this hour, keeps the pack in a fresh temporary directory,
// and runs the host's review (/opt/askalf/redline-local.sh) on it from a fixed environment. Only that
// command's stdout and its exit status go back; its stderr goes to the journal.
//
// The wire: the client sends the pack's bytes and ends its side of the connection. The broker sends
// frames of one type byte, a 4-byte big-endian length and the payload (pitlane-runas.mjs's): 'o'
// stdout, and last 'x', the status as JSON {"code":n} or {"error":"..."}. A connection that ends
// without a status is no review.
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, constants as fsConstants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync,
} from 'node:fs';
import { createConnection, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FrameReader, HOST as RUNAS_HOST, MAX_FRAME, frame, inUnit, instancePeer, isolatedAccount, parseIsolated, parseManifest, runnerUnitOf, showUnit,
} from './pitlane-runas.mjs';

export const BROKER_SOCKET = '/run/pitlane-review/broker.sock';
/** The host's own review of a pack, which its deploy installs: exit 0, 1 or 2, as the client's. */
export const REVIEW_COMMAND = '/opt/askalf/redline-local.sh';
/** The broker's own directory (StateDirectory=pitlane-review): the rows' locks and counts, and the review's checkout of askalf/ci. */
export const STATE_DIR = '/var/lib/pitlane-review';
/** The largest pack: the fix lane's own limit and redline-local.sh's (512 MiB). */
export const MAX_PACK = 512 * 1024 * 1024;
/** Reviews a row may start in any hour; past it every request is refused until one ages out. */
export const REVIEWS_PER_HOUR = 6;
export const HOUR_MS = 60 * 60 * 1000;
/** The whole pack must arrive within this long of the connection. */
export const PACK_MS = 120_000;
/** The client's status for anything that is not a review: the same as redline-local.sh's. */
export const NO_REVIEW = 2;
/** flock's status when the row's lock is held: no other status of flock means that. */
export const LOCK_BUSY = 75;
export const FLOCK = '/usr/bin/flock';
/**
 * The review's environment, besides the row's repository (reviewEnv). redline-local.sh takes its
 * env file, prompt and the rest from its own defaults; only its working directory moves to the
 * broker's own, since this account cannot write root's.
 */
export const REVIEW_ENV = Object.freeze({
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LANG: 'C.UTF-8',
  HOME: '/nonexistent',
  REDLINE_LOCAL_STATE: `${STATE_DIR}/redline-local`,
});

/**
 * The review's whole environment for a row: REVIEW_ENV and the row's repository as
 * REDLINE_LOCAL_REPO, so the host's review refuses a pack of any other repository (askalf/ci
 * local.mjs) and an approval goes on record for this one only. Pure.
 */
export const reviewEnv = (row) => ({ ...REVIEW_ENV, REDLINE_LOCAL_REPO: row.repo });

const ACCOUNT = /^gx-[a-z0-9][a-z0-9-]*$/;
const ROW = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The build lane's key file group (gha-runners-apply.sh BUILDLANE_GROUP). */
const BUILDLANE_GROUP = 'gha-buildlane';

/**
 * The row an account may ask for reviews for, from the deployed lists: exactly one row of
 * runners.isolated has this account and the word `review`, and is not in the build lane's key file
 * group, and exactly one manifest row of that name is ephemeral, of one repository (repo:owner/repo),
 * not labelled <repo>-buildlane, and in /srv/gha/<row>. A build-lane row holds no fix; it is told by
 * that label or that group, not by `runas`, so a fix row may have a run account too. Returns
 * { row, account, repo } (repo as owner/name); throws with the reason. Pure.
 */
export function rowForReview({ isolated, manifest }, account) {
  if (!ACCOUNT.test(account)) throw new Error('only a fix row\'s runner account may ask for a review');
  const listed = parseIsolated(isolated);
  if (listed.some((r) => r.words.includes('review') && isolatedAccount(r) === null)) throw new Error('a review row of runners.isolated names no single account');
  const mine = listed.filter((r) => isolatedAccount(r) === account);
  if (mine.length !== 1) throw new Error(`${account} is not the account of exactly one listed row`);
  const { row, words } = mine[0];
  if (!words.includes('review')) throw new Error(`${row} is not listed with review`);
  if (words.includes(`groups=${BUILDLANE_GROUP}`)) throw new Error(`${row} is a build-lane row, which holds no fix to review`);
  if (!ROW.test(row)) throw new Error('the listed row has no name a path can carry');
  const lines = parseManifest(manifest).filter((m) => m.name === row);
  if (lines.length !== 1) throw new Error(`${row} is not exactly one row of the manifest`);
  const m = lines[0];
  if (m.mode !== 'ephemeral') throw new Error(`${row} is not an ephemeral row`);
  const scope = /^repo:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_][A-Za-z0-9._-]*)$/.exec(m.scope);
  if (!scope || scope[2] === '.' || scope[2] === '..') throw new Error(`${row} is not a repo: row of one repository`);
  if (m.labels.split(',').includes(`${scope[2]}-buildlane`)) throw new Error(`${row} is a build-lane row, which holds no fix to review`);
  if (m.dir !== `/srv/gha/${row}`) throw new Error(`${row} is not in its own directory`);
  return { row, account, repo: `${scope[1]}/${scope[2]}` };
}

/**
 * The host's view, as the broker reads it. The runner lists are root's (0640), so systemd hands them
 * over at each connection (LoadCredential=isolated, =manifest); the rest any account may read.
 */
export const HOST = {
  /** A process's /proc/<pid>/cgroup text, or '' when it is gone. */
  cgroupOf: RUNAS_HOST.cgroupOf,
  /** The account name of a uid, or null. */
  nameOf: RUNAS_HOST.nameOf,
  /** The runner unit's state and control group, as systemd reports them. */
  runnerOf: (unit) => showUnit(unit, ['ActiveState', 'ControlGroup']),
  /** The deployed runner lists' text; throws when systemd handed none over or either cannot be read. */
  lists: (env = process.env) => {
    const dir = env.CREDENTIALS_DIRECTORY;
    if (!dir || !isAbsolute(dir)) throw new Error('the runner lists were not handed to the broker');
    try {
      return { isolated: readFileSync(join(dir, 'isolated'), 'utf8'), manifest: readFileSync(join(dir, 'manifest'), 'utf8') };
    } catch (e) { throw new Error(`the runner lists cannot be read (${e.code || e.message})`); }
  },
};

/**
 * Who is asking: the peer (systemd's reading of the connection) must be a gx- account whose row the
 * deployed lists give (rowForReview), a process in that row's runner unit, named by its own cgroup and
 * running, inside the unit's own control group as systemd reports it. pitlane-runas's admission, less
 * what concerns a run account. Read at every connection, so a row taken off the lists, or off
 * `review`, is refused at its next one. Returns the row ({ row, account, repo }); throws with the reason.
 */
export function admitReview(instance, host = HOST) {
  const { pid, uid } = instancePeer(instance);
  const account = host.nameOf(uid);
  if (!account || !ACCOUNT.test(account)) throw new Error('only a fix row\'s runner account may ask for a review');
  const row = rowForReview(host.lists(), account);
  const cgroup = host.cgroupOf(pid);
  const unit = runnerUnitOf(cgroup, row.row);
  if (!unit) throw new Error('only a process of the row\'s runner may ask for a review');
  const runner = host.runnerOf(unit);
  if (runner.ActiveState !== 'active') throw new Error('the row\'s runner is not running');
  if (!inUnit(cgroup, runner.ControlGroup)) throw new Error('only a process of the row\'s runner may ask for a review');
  return row;
}

// ---------- the row's lock and count ----------

/**
 * The row's one lock, taken without waiting: the descriptor that holds it, or null when another
 * connection holds it. flock(1) takes the lock on the open file this process passes it, and the
 * lock stays with that open file after flock exits; it goes when this process closes the file or
 * ends, however it ends. Throws when the lock can be neither taken nor found held.
 */
export function lockRow(dir, row, io = {}) {
  const fs = { open: openSync, close: closeSync, mkdir: mkdirSync, run: spawnSync, ...io };
  fs.mkdir(join(dir, 'locks'), { recursive: true, mode: 0o700 });
  const fd = fs.open(join(dir, 'locks', `${row}.lock`), fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
  const r = fs.run(FLOCK, ['--nonblock', '--conflict-exit-code', String(LOCK_BUSY), '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 10_000 });
  if (r.status === 0) return fd;
  fs.close(fd);
  if (r.status === LOCK_BUSY) return null;
  throw new Error('the row\'s review lock could not be taken');
}

/** The starts (ms) of `starts` within the hour before `now`. Pure. */
export const startsInWindow = (starts, now) => starts.filter((t) => Number.isInteger(t) && t > now - HOUR_MS && t <= now);

const countPath = (dir, row) => join(dir, 'counts', `${row}.json`);

/**
 * The starts of the row's reviews on record, as a list of ms: [] when there is no record. A record
 * that is a link, over 64 KiB or not a list of integers throws, so a row whose count cannot be read
 * is refused rather than counted from nothing.
 */
export function readStarts(dir, row) {
  let fd;
  try {
    fd = openSync(countPath(dir, row), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new Error(`the row's review count cannot be read (${e.code || e.message})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 65536) throw new Error('the row\'s review count is not a small file');
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < buf.length) { const got = readSync(fd, buf, n, buf.length - n, n); if (got === 0) break; n += got; }
    let starts;
    try { starts = JSON.parse(buf.subarray(0, n).toString('utf8')); } catch { starts = null; }
    if (!Array.isArray(starts) || !starts.every((t) => Number.isInteger(t))) throw new Error('the row\'s review count is not a list of times');
    return starts;
  } finally { closeSync(fd); }
}

/** The row's starts on record, replaced whole: written to a file of its own, then renamed over the record. */
export function writeStarts(dir, row, starts) {
  mkdirSync(join(dir, 'counts'), { recursive: true, mode: 0o700 });
  const tmp = join(dir, 'counts', `.${row}.${process.pid}.${Date.now()}`);
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(starts)); } finally { closeSync(fd); }
  try { renameSync(tmp, countPath(dir, row)); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

// ---------- the broker ----------

/**
 * The broker, on one connection (`sock`, half-open allowed: the client ends its side when the pack is
 * sent). `admitted` is { row } (the row admitReview gave), or { error }. In order: the row's lock (one review of
 * a row at a time), its count (at most `perHour` started in any hour), the pack into a fresh
 * temporary directory (at most `maxPack` bytes, within `packMs`), then `command` with the pack on
 * stdin, reviewEnv(row) and nothing else as its environment, its stdout framed back and its stderr to
 * `stderr` (the journal). The status is the command's exit code, or { error } for every refusal.
 * The pack and the lock go as the answer is sent. Whatever the client sends after the answer is read
 * and dropped until it closes, so its writes never meet a closed connection. While the review runs,
 * an empty output frame goes to the client every `aliveMs`: a client that went away (its side was
 * already ended, so nothing else says so) fails that write, and `leave` then ends this process,
 * and systemd stops the review with it. Resolves once the connection is done.
 */
export function broker(sock, {
  admitted, stateDir = STATE_DIR, command = REVIEW_COMMAND, perHour = REVIEWS_PER_HOUR, maxPack = MAX_PACK, packMs = PACK_MS,
  lock = lockRow, now = Date.now, spawnImpl = spawn, tmpRoot = tmpdir(), stderr = 'inherit', log = () => {}, leave = () => process.exit(0),
  graceMs = 5000, aliveMs = 5000,
}) {
  return new Promise((resolve) => {
    let answered = false;
    let settled = false;
    let held = null;
    let work = null;
    let packFd = null;
    let child = null;
    let late = null;
    let alive = null;
    // The pack and the row's lock: gone once the connection is answered, or once its client is.
    const letGo = () => {
      if (late) { clearTimeout(late); late = null; }
      if (alive) { clearInterval(alive); alive = null; }
      if (packFd !== null) { try { closeSync(packFd); } catch { /* closed */ } packFd = null; }
      if (work) { rmSync(work, { recursive: true, force: true }); work = null; }
      if (held !== null) { try { closeSync(held); } catch { /* closed */ } held = null; }
    };
    const settle = () => { if (settled) return; settled = true; letGo(); resolve(); };
    const answer = (s) => {
      if (answered) return;
      answered = true;
      log(s.error ? `refused: ${s.error}` : `the review ended with status ${s.code}`);
      if (!sock.destroyed && !sock.writableEnded) sock.end(frame('x', JSON.stringify(s)));
      letGo();
      // The client still sending is read to its end; one that never closes is let go after the grace.
      sock.resume();
      setTimeout(() => { sock.destroy(); settle(); }, graceMs).unref?.();
    };
    sock.on('error', () => {});
    sock.on('close', () => {
      if (!answered) {
        answered = true;
        log('the client went away before the answer');
        if (child) child.kill('SIGKILL');
        settle();
        leave();
        return;
      }
      settle();
    });
    if (admitted.error) return answer({ error: admitted.error });
    const { row } = admitted.row;
    const env = reviewEnv(admitted.row);
    try {
      held = lock(stateDir, row);
    } catch (e) { return answer({ error: e.message }); }
    if (held === null) return answer({ error: 'a review of this row is already running' });
    let starts;
    try { starts = startsInWindow(readStarts(stateDir, row), now()); } catch (e) { return answer({ error: e.message }); }
    if (starts.length >= perHour) return answer({ error: `the row has had its ${perHour} reviews in the last hour` });
    // The pack is kept, never read here, in a directory made for this connection alone.
    work = mkdtempSync(join(tmpRoot, 'pitlane-review-'));
    const packPath = join(work, 'pack.tar');
    packFd = openSync(packPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    let size = 0;
    late = setTimeout(() => answer({ error: 'no whole pack came in time' }), packMs);
    sock.on('data', (chunk) => {
      if (answered) return;
      size += chunk.length;
      if (size > maxPack) return answer({ error: `the pack is over ${maxPack} bytes` });
      writeSync(packFd, chunk);
    });
    sock.on('end', () => {
      if (answered) return;
      clearTimeout(late);
      closeSync(packFd);
      packFd = null;
      if (size === 0) return answer({ error: 'no pack came' });
      // Counted as it starts, under the lock, so two connections cannot both take the last one.
      try { writeStarts(stateDir, row, [...starts, now()]); } catch (e) { return answer({ error: `the row's review count could not be written (${e.code || e.message})` }); }
      const input = openSync(packPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        child = spawnImpl(command, [], { cwd: stateDir, env, stdio: [input, 'pipe', stderr] });
      } catch (e) {
        closeSync(input);
        return answer({ error: `the review could not be started (${e.code || e.message})` });
      }
      closeSync(input);
      log(`a review of ${row} started (${size} bytes)`);
      alive = setInterval(() => { if (!answered && !sock.destroyed) sock.write(frame('o', Buffer.alloc(0))); }, aliveMs);
      // A slow client holds the review's output back rather than this process's memory filling.
      child.stdout.on('data', (data) => {
        let ok = true;
        for (let i = 0; i < data.length; i += MAX_FRAME) if (!answered && !sock.destroyed) ok = sock.write(frame('o', data.subarray(i, i + MAX_FRAME))) && ok;
        if (!ok) { child.stdout.pause(); sock.once('drain', () => child.stdout.resume()); }
      });
      child.on('error', (e) => answer({ error: `the review could not be started (${e.code || e.message})` }));
      child.on('close', (code, signal) => answer(signal || code === null ? { error: 'the review did not finish' } : { code }));
    });
  });
}

// ---------- the client ----------

/** The client's exit code for a status frame's payload: 0 and 1 as they are, anything else no review. Pure. */
export function exitCode(status) {
  const code = status && typeof status === 'object' ? status.code : null;
  return code === 0 || code === 1 ? code : NO_REVIEW;
}

/**
 * The client: connects to `path`, sends what `input` gives (at most `maxPack` bytes) and ends its
 * side, writes each 'o' frame to `out`, and resolves with the exit code. Never rejects: no broker, a
 * broken stream, a refusal, a pack over the limit, any frame but 'o' and 'x', or a connection that
 * ends with no status resolves NO_REVIEW, with the reason on `err`. What `input` still holds when
 * the answer comes is left to the caller to read (main reads it to its end).
 */
export function runClient({ path, input = process.stdin, out = process.stdout, err = process.stderr, connect = createConnection, maxPack = MAX_PACK }) {
  return new Promise((resolve) => {
    let done = false;
    let size = 0;
    const sock = connect({ path, allowHalfOpen: true });
    const finish = (code, why) => {
      if (done) return;
      done = true;
      if (why) err.write(Buffer.from(`pitlane-review: ${why}\n`));
      input.unpipe(sock);
      input.off('data', count);
      sock.destroy();
      resolve(code);
    };
    const count = (chunk) => {
      size += chunk.length;
      if (size > maxPack) finish(NO_REVIEW, `the pack is over ${maxPack} bytes`);
    };
    const reader = new FrameReader();
    sock.on('connect', () => {
      input.on('data', count);
      input.pipe(sock);
    });
    sock.on('data', (chunk) => {
      let frames;
      try { frames = reader.push(chunk); } catch (e) { return finish(NO_REVIEW, e.message); }
      for (const f of frames) {
        if (f.type === 'o') { out.write(f.payload); continue; }
        if (f.type !== 'x') return finish(NO_REVIEW, 'the broker sent something that is not the review');
        let status = null;
        try { status = JSON.parse(f.payload.toString('utf8')); } catch { /* not a status */ }
        if (status && typeof status.error === 'string') return finish(NO_REVIEW, `no review: ${status.error.slice(0, 300)}`);
        if (status && Number.isInteger(status.code)) return finish(exitCode(status), status.code > 1 ? `the review ended with status ${status.code}` : '');
        return finish(NO_REVIEW, 'the status frame is not one');
      }
    });
    sock.on('error', (e) => finish(NO_REVIEW, `cannot reach the broker (${e.code || e.message})`));
    sock.on('close', () => finish(NO_REVIEW, 'the connection ended without a status'));
  });
}

async function main(args) {
  if (args[0] === '--broker') {
    // fd 0 is the connection (StandardInput=socket, Accept=yes); who is asking is read before it.
    let admitted;
    try { admitted = { row: admitReview(args[1]) }; } catch (e) { admitted = { error: e.message }; }
    const sock = new Socket({ fd: 0, readable: true, writable: true, allowHalfOpen: true });
    const log = (line) => process.stderr.write(`pitlane-review ${args[1]}: ${line}\n`);
    await broker(sock, { admitted, log });
    process.exit(0);
  }
  if (args.length) { process.stderr.write('usage: pitlane-review < pack\n'); process.exitCode = NO_REVIEW; return; }
  process.exitCode = await runClient({ path: process.env.PITLANE_REVIEW_SOCKET || BROKER_SOCKET });
  // The rest of the pack, when the answer came first, is read and dropped: the command that writes
  // it never meets a closed pipe, and this process ends once it is all read.
  process.stdin.on('data', () => {});
  process.stdin.resume();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
