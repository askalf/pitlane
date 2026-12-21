// node --test runners/pitlane-review.test.mjs
// The review door (docs/run-accounts.md, "The review door"): who may ask, the row's one lock and its
// count, the broker on a real unix socket with a stand-in review, the client, the units, install.sh,
// and apply's part. The socket, sh and flock tests run on Linux only.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FLOCK, HOST, HOUR_MS, LOCK_BUSY, MAX_PACK, NO_REVIEW, REVIEW_ENV, REVIEWS_PER_HOUR, admitReview, broker, exitCode, lockRow, readStarts, reviewEnv, rowForReview, runClient,
  startsInWindow, writeStarts,
} from './pitlane-review.mjs';
import { frame } from './pitlane-runas.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** `s` as a regular expression that matches it and nothing else. */
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SELF = join(HERE, 'pitlane-review.mjs');
const posixOnly = { skip: process.platform === 'win32' ? 'unix sockets and sh' : false };
const withFlock = { skip: process.platform === 'win32' || !existsSync(FLOCK) ? `needs ${FLOCK}` : false };
const ROW = 'app-fix-e1';
const ACCT = `gx-${ROW}`;
const UNIT = `gha-ephemeral-first-party@${ROW}.service`;
/** The deployed lists as install.sh puts them: the fix row listed with review, a build-lane row beside it. */
const LISTS = {
  isolated: `# isolated rows\n${ROW} groups=gha-fix review   # the fix lane\napp-buildlane-e1 groups=gha-buildlane runas\nother-e1 groups=none\n`,
  manifest: `# name scope tier user dir labels mode\n${ROW} repo:example-org/app exec gha-exec /srv/gha/${ROW} self-hosted,app-fix ephemeral\n`
    + 'app-buildlane-e1 repo:example-org/app exec gha-exec /srv/gha/app-buildlane-e1 self-hosted,app-buildlane ephemeral\n'
    + 'other-e1 repo:example-org/app exec gha-exec /srv/gha/other-e1 self-hosted,app-exec ephemeral\n',
};
const INSTANCE = '3-4242-1960';
const CG = `/gha.slice/gha-exec.slice/${UNIT}`;

// Whatever a test opens (a broker, a server, a child) is closed after it, passed or failed, so a
// failing check ends the file rather than leaving it waiting on an open socket.
const OPEN = new Set();
afterEach(async () => { for (const close of [...OPEN]) { OPEN.delete(close); await close(); } });
/** `p`, or a failure naming `what` once `ms` have passed without it. */
const within = (ms, p, what) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${what}: nothing within ${ms} ms`)), ms);
  p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

// ---------- who may ask ----------

test('a row comes from the deployed lists: listed with review, ephemeral, of one repository, in its own directory, and no build-lane row', () => {
  assert.deepEqual(rowForReview(LISTS, ACCT), { row: ROW, account: ACCT, repo: 'example-org/app' });
  const withIso = (isolated) => ({ ...LISTS, isolated });
  // A fix row with a run account may ask: runas does not make a build-lane row.
  assert.deepEqual(rowForReview(withIso(`${ROW} groups=gha-fix runas review\n`), ACCT), { row: ROW, account: ACCT, repo: 'example-org/app' });
  const withRow = (line) => ({ ...LISTS, manifest: LISTS.manifest.replace(new RegExp(`^${ROW} .*$`, 'm'), line) });
  for (const [why, lists, account, re] of [
    ['a run account', LISTS, 'gr-app-fix-e1', /only a fix row's runner account/],
    ['a tier account', LISTS, 'gha-exec', /only a fix row's runner account/],
    ['an account no row has', LISTS, 'gx-nobody-e1', /not the account of exactly one listed row/],
    ['a row listed without review', LISTS, 'gx-other-e1', /other-e1 is not listed with review/],
    ['a build-lane row listed with review and runas', withIso(`app-buildlane-e1 groups=gha-buildlane runas review\n${ROW} groups=gha-fix review\n`), 'gx-app-buildlane-e1', /build-lane row, which holds no fix/],
    ['a row in the build lane\'s key file group', withIso(`${ROW} groups=gha-buildlane review\n`), ACCT, /build-lane row, which holds no fix/],
    ['a build-lane row listed with review and no runas', withIso(`app-buildlane-e1 groups=gha-fix review\n${ROW} groups=gha-fix review\n`), 'gx-app-buildlane-e1', /build-lane row, which holds no fix/],
    ['a row labelled <repo>-buildlane', withRow(`${ROW} repo:example-org/app exec gha-exec /srv/gha/${ROW} self-hosted,app-buildlane ephemeral`), ACCT, /build-lane row, which holds no fix/],
    ['two lines for the account', withIso(`${ROW} groups=gha-fix review\n${ROW} groups=gha-fix review\n`), ACCT, /not the account of exactly one listed row/],
    ['a review row with two account= words', withIso(`${ROW} groups=gha-fix review\nx-e1 account=gx-a account=gx-b review\n`), ACCT, /names no single account/],
    ['a row the manifest lacks', { ...LISTS, manifest: '' }, ACCT, /not exactly one row of the manifest/],
    ['a persistent row', withRow(`${ROW} repo:example-org/app exec gha-exec /srv/gha/${ROW} self-hosted,app-fix persistent`), ACCT, /not an ephemeral row/],
    ['a pool row', withRow(`${ROW} pool:example-org exec gha-exec /srv/gha/${ROW} self-hosted,app-fix ephemeral`), ACCT, /not a repo: row of one repository/],
    ['a repository named ..', withRow(`${ROW} repo:example-org/.. exec gha-exec /srv/gha/${ROW} self-hosted,app-fix ephemeral`), ACCT, /not a repo: row of one repository/],
    ['a directory elsewhere', withRow(`${ROW} repo:example-org/app exec gha-exec /srv/gha/other self-hosted,app-fix ephemeral`), ACCT, /not in its own directory/],
    ['a manifest line that is not seven fields', { ...LISTS, manifest: `${LISTS.manifest}broken line\n` }, ACCT, /not seven fields/],
  ]) assert.throws(() => rowForReview(lists, account), re, why);
});

const fakeHost = (over = {}) => ({
  nameOf: (uid) => (uid === 1960 ? ACCT : uid === 1970 ? `gr-${ROW}` : uid === 1980 ? 'gx-other-e1' : uid === 0 ? 'root' : null),
  lists: () => LISTS,
  runnerOf: (u) => (u === UNIT ? { ActiveState: 'active', ControlGroup: CG } : { ActiveState: 'inactive', ControlGroup: '' }),
  cgroupOf: (pid) => (pid === 4242 ? `0::${CG}\n` : ''),
  ...over,
});

test('admission: a gx- account whose row is listed with review, from a process of that row\'s running runner', () => {
  assert.deepEqual(admitReview(INSTANCE, fakeHost()), { row: ROW, account: ACCT, repo: 'example-org/app' });
  assert.deepEqual(admitReview('3-4242-1960', fakeHost({ cgroupOf: () => `0::${CG}/job/step\n` })).row, ROW, 'below the runner\'s control group');
  for (const [why, instance, host, re] of [
    ['a name with no peer', 'x', fakeHost(), /no peer/],
    ['a run account', '3-4242-1970', fakeHost(), /only a fix row's runner account/],
    ['root', '3-4242-0', fakeHost(), /only a fix row's runner account/],
    ['an unknown uid', '3-4242-4000', fakeHost(), /only a fix row's runner account/],
    ['a row not listed with review', '3-4242-1980', fakeHost(), /not listed with review/],
    ['a row taken off review', INSTANCE, fakeHost({ lists: () => ({ ...LISTS, isolated: `${ROW} groups=gha-fix\n` }) }), /not listed with review/],
    ['lists that cannot be read', INSTANCE, fakeHost({ lists: () => { throw new Error('the runner lists cannot be read (ENOENT)'); } }), /lists cannot be read/],
    ['a peer in another row\'s runner', INSTANCE, fakeHost({ cgroupOf: () => '0::/gha.slice/gha-exec.slice/gha-ephemeral-first-party@other-e1.service\n' }), /only a process of the row's runner/],
    ['a runner that is not running', INSTANCE, fakeHost({ runnerOf: () => ({ ActiveState: 'deactivating', ControlGroup: CG }) }), /runner is not running/],
    ['a runner systemd cannot say', INSTANCE, fakeHost({ runnerOf: () => { throw new Error(`systemd could not say the state of ${UNIT}`); } }), /could not say/],
    ['a cgroup of the runner\'s name outside it', INSTANCE, fakeHost({ cgroupOf: () => `0::/user.slice/user-1960.slice/d/${UNIT}\n` }), /only a process of the row's runner/],
    ['a login as the row\'s account', INSTANCE, fakeHost({ cgroupOf: () => '0::/user.slice/user-0.slice/session-1.scope\n' }), /only a process of the row's runner/],
    ['a peer that is gone', INSTANCE, fakeHost({ cgroupOf: () => '' }), /only a process of the row's runner/],
  ]) assert.throws(() => admitReview(instance, host), re, why);
});

test('the runner lists come from the directory systemd hands over, and from nowhere else', () => {
  assert.throws(() => HOST.lists({}), /not handed to the broker/);
  assert.throws(() => HOST.lists({ CREDENTIALS_DIRECTORY: 'relative' }), /not handed to the broker/);
  const dir = mkdtempSync(join(tmpdir(), 'review-creds-'));
  assert.throws(() => HOST.lists({ CREDENTIALS_DIRECTORY: dir }), /lists cannot be read \(ENOENT\)/);
  writeFileSync(join(dir, 'isolated'), LISTS.isolated);
  writeFileSync(join(dir, 'manifest'), LISTS.manifest);
  assert.deepEqual(HOST.lists({ CREDENTIALS_DIRECTORY: dir }), LISTS);
});

// ---------- the row's lock and count ----------

test('the row\'s lock: one holder at a time, kept after flock exits, gone when its holder closes it', withFlock, () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-lock-'));
  const first = lockRow(dir, ROW);
  assert.equal(typeof first, 'number');
  assert.equal(lockRow(dir, ROW), null, 'a second is refused while the first is held');
  assert.equal(typeof lockRow(dir, 'other-e1'), 'number', 'another row\'s lock is its own');
  closeSync(first);
  const again = lockRow(dir, ROW);
  assert.equal(typeof again, 'number', 'free once the holder closed it');
  closeSync(again);
});

test('the lock: flock\'s busy status is held, any other failure is no lock at all', () => {
  const closed = [];
  const io = (status) => ({ open: () => 7, close: (fd) => closed.push(fd), mkdir: () => {}, run: (cmd, args, opts) => { assert.equal(cmd, FLOCK); assert.deepEqual(args, ['--nonblock', '--conflict-exit-code', String(LOCK_BUSY), '3']); assert.equal(opts.stdio[3], 7); return { status }; } });
  assert.equal(lockRow('/s', ROW, io(0)), 7);
  assert.equal(lockRow('/s', ROW, io(LOCK_BUSY)), null);
  assert.throws(() => lockRow('/s', ROW, io(1)), /could not be taken/);
  assert.throws(() => lockRow('/s', ROW, io(null)), /could not be taken/);
  assert.deepEqual(closed, [7, 7, 7], 'a lock not taken is closed');
});

test('the count: starts within the hour, kept whole; a record that cannot be read refuses rather than counts from nothing', posixOnly, () => {
  const now = 10 * HOUR_MS;
  assert.deepEqual(startsInWindow([now - HOUR_MS, now - HOUR_MS + 1, now - 1, now, now + 1, 1.5], now), [now - HOUR_MS + 1, now - 1, now]);
  const dir = mkdtempSync(join(tmpdir(), 'review-count-'));
  assert.deepEqual(readStarts(dir, ROW), [], 'no record is no review yet');
  writeStarts(dir, ROW, [1, 2, 3]);
  assert.deepEqual(readStarts(dir, ROW), [1, 2, 3]);
  assert.deepEqual(readdirSync(join(dir, 'counts')), [`${ROW}.json`], 'nothing left beside the record');
  writeFileSync(join(dir, 'counts', `${ROW}.json`), '{"not":"a list"}');
  assert.throws(() => readStarts(dir, ROW), /not a list of times/);
  writeFileSync(join(dir, 'counts', `${ROW}.json`), '[1, "2"]');
  assert.throws(() => readStarts(dir, ROW), /not a list of times/);
  writeFileSync(join(dir, 'counts', 'big.json'), `[${'1,'.repeat(40000)}1]`);
  assert.throws(() => readStarts(dir, 'big'), /not a small file/);
  writeFileSync(join(dir, 'elsewhere.json'), '[]');
  symlinkSync(join(dir, 'elsewhere.json'), join(dir, 'counts', 'linked.json'));
  assert.throws(() => readStarts(dir, 'linked'), /cannot be read \(ELOOP\)/, 'a link is not followed');
});

// ---------- the broker on a connection ----------

/**
 * A broker on a unix socket in a temporary directory, with a stand-in review: a script that writes
 * its environment and its stdin to files, prints `review text`, writes `REVIEW-STDERR` to stderr and
 * runs `tail` (default: exit 0). Its stderr goes to a file there, as the journal.
 */
async function brokerOn({ admitted = { row: rowForReview(LISTS, ACCT) }, tail = 'exit 0', lock, perHour, maxPack, packMs, now, aliveMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'review-broker-'));
  const path = join(dir, 'b.sock');
  const state = join(dir, 'state'); mkdirSync(state);
  const tmp = join(dir, 'tmp'); mkdirSync(tmp);
  const review = join(dir, 'review');
  writeFileSync(review, `#!/bin/sh\nenv > '${join(dir, 'env')}'\ncat > '${join(dir, 'got')}'\nprintf 'review text'\nprintf 'REVIEW-STDERR' >&2\n${tail}\n`, { mode: 0o755 });
  // The review's stderr goes to a file, as the unit's goes to the journal.
  const journal = join(dir, 'journal');
  const journalFd = openSync(journal, 'a');
  const left = { n: 0 };
  const logs = [];
  const socks = new Set();
  const server = createServer({ allowHalfOpen: true }, (sock) => {
    socks.add(sock);
    sock.on('close', () => socks.delete(sock));
    broker(sock, {
      admitted, stateDir: state, command: review, tmpRoot: tmp, stderr: journalFd, log: (l) => logs.push(l), leave: () => { left.n++; }, graceMs: 2000,
      ...(lock ? { lock } : {}), ...(perHour !== undefined ? { perHour } : {}), ...(maxPack !== undefined ? { maxPack } : {}), ...(packMs !== undefined ? { packMs } : {}), ...(now ? { now } : {}), ...(aliveMs ? { aliveMs } : {}),
    });
  });
  await new Promise((r) => server.listen(path, r));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    OPEN.delete(close);
    for (const s of socks) s.destroy();
    await new Promise((r) => server.close(() => r()));
    closeSync(journalFd);
  };
  OPEN.add(close);
  return {
    path, dir, state, tmp, left, logs, close,
    ran: () => existsSync(join(dir, 'env')),
    env: () => Object.fromEntries(readFileSync(join(dir, 'env'), 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])),
    got: () => readFileSync(join(dir, 'got')),
    journal: () => readFileSync(journal, 'utf8'),
  };
}

/** The client against `path` with `pack` on its input, collecting what it writes. */
async function client(path, pack, opts = {}) {
  const out = []; const err = [];
  const sink = (list) => Object.assign(new EventEmitter(), { write: (b) => { list.push(Buffer.from(b)); return true; } });
  const input = pack instanceof Readable ? pack : Readable.from(pack === null ? [] : [Buffer.from(pack)]);
  const code = await within(20_000, runClient({ path, input, out: sink(out), err: sink(err), ...opts }), 'the client\'s answer');
  return { code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') };
}

test('a review\'s stdout comes back and its status is the review\'s; the pack arrives whole; stderr goes to the journal alone', posixOnly, async () => {
  const b = await brokerOn();
  const pack = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
  const r = await client(b.path, pack);
  assert.deepEqual([r.code, r.out, r.err], [0, 'review text', '']);
  assert.ok(b.got().equals(pack), 'the pack the review read is the pack sent');
  assert.match(b.journal(), /REVIEW-STDERR/);
  assert.doesNotMatch(r.out + r.err, /REVIEW-STDERR/, 'nothing of stderr reaches the client');
  assert.deepEqual(readdirSync(b.tmp), [], 'the pack\'s directory is gone');
  assert.equal(readStarts(b.state, ROW).length, 1, 'the review is counted');
  const free = lockRow(b.state, ROW);
  assert.equal(typeof free, 'number', 'the row\'s lock went with the answer');
  closeSync(free);
  await b.close();
  for (const [tail, code, re] of [['exit 1', 1, /^$/], ['exit 2', NO_REVIEW, /the review ended with status 2/], ['exit 5', NO_REVIEW, /the review ended with status 5/], ['kill -9 $$', NO_REVIEW, /no review: the review did not finish/]]) {
    const c = await brokerOn({ tail });
    const x = await client(c.path, 'pack');
    assert.equal(x.code, code, tail);
    assert.match(x.err, re, tail);
    await c.close();
  }
});

test('the review runs from REVIEW_ENV and the row\'s repository and nothing else: no variable of the broker\'s own reaches it', posixOnly, async () => {
  process.env.PITLANE_REVIEW_TEST_SECRET = 'not-for-the-review';
  try {
    const b = await brokerOn();
    assert.equal((await client(b.path, 'pack')).code, 0);
    const env = b.env();
    for (const k of ['PITLANE_REVIEW_TEST_SECRET', 'CREDENTIALS_DIRECTORY']) assert.ok(!(k in env), k);
    for (const [k, v] of Object.entries(REVIEW_ENV)) assert.equal(env[k], v, k);
    assert.equal(env.REDLINE_LOCAL_REPO, 'example-org/app', 'the row\'s own repository, which the host\'s review holds the pack to');
    assert.deepEqual(reviewEnv(rowForReview(LISTS, ACCT)), { ...REVIEW_ENV, REDLINE_LOCAL_REPO: 'example-org/app' });
    // sh adds PWD, SHLVL and _ of its own; nothing else is there.
    assert.deepEqual(Object.keys(env).filter((k) => !(k in REVIEW_ENV) && k !== 'REDLINE_LOCAL_REPO' && !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(k)), []);
    assert.equal(env.PWD, b.state, 'it runs in the broker\'s own directory');
    await b.close();
  } finally { delete process.env.PITLANE_REVIEW_TEST_SECRET; }
});

test('the broker refuses before the review runs: a refused admission, a row whose review runs, the hour\'s count, a pack over the limit, no pack, a pack too slow', posixOnly, async () => {
  for (const [why, opts, pack, re] of [
    ['a refused admission', { admitted: { error: 'only a fix row\'s runner account may ask for a review' } }, 'pack', /no review: only a fix row's runner account/],
    ['a row whose review runs', { lock: () => null }, 'pack', /no review: a review of this row is already running/],
    ['a lock that cannot be taken', { lock: () => { throw new Error('the row\'s review lock could not be taken'); } }, 'pack', /lock could not be taken/],
    ['a pack over the limit', { maxPack: 10 }, 'x'.repeat(11), /no review: the pack is over 10 bytes/],
    ['no pack', {}, null, /no review: no pack came/],
  ]) {
    const b = await brokerOn(opts);
    const r = await client(b.path, pack);
    assert.equal(r.code, NO_REVIEW, why);
    assert.match(r.err, re, why);
    assert.equal(b.ran(), false, `${why}: the review never ran`);
    assert.deepEqual(readdirSync(b.tmp), [], `${why}: no pack is left`);
    await b.close();
  }
  // The hour's count: at the cap, refused; the same starts an hour old, run.
  const t = 100 * HOUR_MS;
  const full = await brokerOn({ perHour: 2, now: () => t });
  writeStarts(full.state, ROW, [t - 10, t - 5]);
  const capped = await client(full.path, 'pack');
  assert.equal(capped.code, NO_REVIEW);
  assert.match(capped.err, /the row has had its 2 reviews in the last hour/);
  assert.equal(full.ran(), false);
  writeStarts(full.state, ROW, [t - HOUR_MS - 10, t - HOUR_MS]);
  assert.equal((await client(full.path, 'pack')).code, 0, 'starts an hour old count no more');
  assert.deepEqual(readStarts(full.state, ROW), [t], 'the record keeps only the starts within the hour');
  await full.close();
  assert.equal(REVIEWS_PER_HOUR, 6);
  // A count that cannot be read refuses.
  const bad = await brokerOn();
  mkdirSync(join(bad.state, 'counts'));
  writeFileSync(join(bad.state, 'counts', `${ROW}.json`), 'nonsense');
  const r = await client(bad.path, 'pack');
  assert.equal(r.code, NO_REVIEW);
  assert.match(r.err, /not a list of times/);
  assert.equal(bad.ran(), false);
  await bad.close();
  // A pack that never ends is answered after its time.
  const slow = await brokerOn({ packMs: 200 });
  const never = new PassThrough();
  never.write('part of a pack');
  const s = await client(slow.path, never);
  assert.equal(s.code, NO_REVIEW);
  assert.match(s.err, /no whole pack came in time/);
  assert.equal(slow.ran(), false);
  never.destroy();
  await slow.close();
});

test('one review of a row at a time, by the real lock: a second connection while one runs is refused, and the next one after it runs', withFlock, async () => {
  const b = await brokerOn({ tail: 'sleep 1; exit 0' });
  const first = client(b.path, 'pack one');
  await new Promise((r) => setTimeout(r, 300));
  const second = await client(b.path, 'pack two');
  assert.equal(second.code, NO_REVIEW);
  assert.match(second.err, /a review of this row is already running/);
  assert.equal((await first).code, 0);
  assert.equal((await client(b.path, 'pack three')).code, 0, 'the lock went with the first connection');
  assert.equal(readStarts(b.state, ROW).length, 2, 'the refused one is not counted');
  await b.close();
});

test('a client that goes away before the answer ends the broker and its review', posixOnly, async () => {
  const b = await brokerOn({ tail: 'sleep 30', aliveMs: 100 });
  const { createConnection } = await import('node:net');
  const sock = createConnection({ path: b.path, allowHalfOpen: true });
  OPEN.add(async () => sock.destroy());
  await within(5000, new Promise((r) => sock.on('connect', r)), 'the connection');
  sock.end('pack');
  for (let i = 0; i < 50 && !b.ran(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(b.ran(), 'the review started');
  sock.destroy();
  for (let i = 0; i < 50 && b.left.n === 0; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(b.left.n, 1, 'the broker left');
  assert.ok(b.logs.includes('the client went away before the answer'));
  await b.close();
});

test('the client: no broker, a broker that ends without a status, a frame that is not the review, or a pack over its own limit is no review', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-client-'));
  const none = await client(join(dir, 'none.sock'), 'pack');
  assert.equal(none.code, NO_REVIEW);
  assert.match(none.err, /cannot reach the broker/);
  const serve = async (answer) => {
    const path = join(dir, `${Math.random()}.sock`);
    const socks = new Set();
    const server = createServer({ allowHalfOpen: true }, (sock) => { socks.add(sock); sock.on('error', () => {}); sock.resume(); sock.on('end', () => answer(sock)); });
    await new Promise((r) => server.listen(path, r));
    const close = () => { OPEN.delete(close); for (const x of socks) x.destroy(); return new Promise((r) => server.close(() => r())); };
    OPEN.add(close);
    return { path, close };
  };
  for (const [why, answer, re] of [
    ['no status', (s) => s.end(), /ended without a status/],
    ['a stderr frame', (s) => s.end(Buffer.concat([frame('e', 'secret'), frame('x', '{"code":0}')])), /not the review/],
    ['a status that is not one', (s) => s.end(frame('x', 'nope')), /the status frame is not one/],
  ]) {
    const s = await serve(answer);
    const r = await client(s.path, 'pack');
    assert.equal(r.code, NO_REVIEW, why);
    assert.match(r.err, re, why);
    assert.doesNotMatch(r.out, /secret/, why);
    await s.close();
  }
  const s = await serve((sock) => sock.end(frame('x', '{"code":0}')));
  const over = await client(s.path, 'x'.repeat(20), { maxPack: 10 });
  assert.equal(over.code, NO_REVIEW);
  assert.match(over.err, /the pack is over 10 bytes/);
  await s.close();
  assert.deepEqual([exitCode({ code: 0 }), exitCode({ code: 1 }), exitCode({ code: 2 }), exitCode({ code: 125 }), exitCode(null), exitCode({ code: '0' })], [0, 1, 2, 2, 2, 2]);
  assert.equal(MAX_PACK, 512 * 1024 * 1024, 'the fix lane\'s own limit');
});

test('the client executable reads the rest of the pack after an early answer, so the command writing it never meets a closed pipe', posixOnly, async () => {
  const b = await brokerOn({ admitted: { error: 'only a fix row\'s runner account may ask for a review' } });
  const child = spawn(process.execPath, [SELF], { env: { PATH: process.env.PATH, PITLANE_REVIEW_SOCKET: b.path }, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((r) => child.on('close', r));
  OPEN.add(async () => child.kill('SIGKILL'));
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const writeErrors = [];
  child.stdin.on('error', (e) => writeErrors.push(e.code));
  const chunk = Buffer.alloc(1024 * 1024, 1);
  // A write the child no longer takes ends in an error, not a drain: either ends the wait.
  for (let i = 0; i < 16 && !writeErrors.length; i++) {
    if (!child.stdin.write(chunk)) await within(20_000, new Promise((r) => { child.stdin.once('drain', r); child.stdin.once('error', r); child.stdin.once('close', r); }), 'the pack taken');
  }
  child.stdin.end();
  const code = await within(20_000, closed, 'the client\'s exit');
  assert.equal(code, NO_REVIEW);
  assert.match(err, /no review: only a fix row's runner account/);
  assert.deepEqual(writeErrors, [], 'every write of the pack was taken');
  await b.close();
  // Arguments are a usage error, and no review.
  const usage = spawnSync(process.execPath, [SELF, '--now'], { encoding: 'utf8', input: '' });
  assert.equal(usage.status, NO_REVIEW);
  assert.match(usage.stderr, /usage: pitlane-review < pack/);
});

// ---------- the units, install.sh and the shim ----------

test('the socket and service: one socket for gha-review-broker, its own account per connection with Redline\'s group, the lists handed over, small limits', () => {
  const sock = readFileSync(join(HERE, 'pitlane-review.socket'), 'utf8').split('\n');
  for (const k of ['ListenStream=/run/pitlane-review/broker.sock', 'SocketUser=root', 'SocketGroup=gha-review-broker', 'SocketMode=0660', 'Accept=yes']) assert.ok(sock.includes(k), k);
  const svc = readFileSync(join(HERE, 'pitlane-review@.service'), 'utf8').split('\n');
  for (const k of ['User=pitlane-review', 'Group=pitlane-review', 'SupplementaryGroups=gha-redline', 'StandardInput=socket', 'StandardOutput=journal', 'StandardError=journal',
    'LoadCredential=isolated:/etc/askalf/runners.isolated', 'LoadCredential=manifest:/etc/askalf/gha-runners.manifest',
    'ExecStart=/usr/bin/node /opt/askalf/pitlane-review.mjs --broker %i', 'StateDirectory=pitlane-review', 'StateDirectoryMode=0700', 'PrivateTmp=yes',
    'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict', 'ProtectHome=yes', 'KillMode=control-group', 'CollectMode=inactive-or-failed', 'RuntimeMaxSec=20min']) {
    assert.ok(svc.includes(k), k);
  }
  assert.ok(!svc.some((l) => /^User=root$/.test(l)), 'never root');
  // It reads the peer's /proc/<pid>/cgroup, which ProtectProc=invisible would hide.
  assert.ok(!svc.some((l) => l.startsWith('ProtectProc=')), 'the peer stays visible');
  // Writable: its own directories and, when the host made it, the record directory for the hold.
  assert.deepEqual(svc.filter((l) => l.startsWith('ReadWritePaths=')), ['ReadWritePaths=-/var/lib/askalf/redline-approved']);
});

test('install.sh carries the client, its shim and the units; the shim runs the client', () => {
  const code = /^CODE='\n([\s\S]*?)\n'$/m.exec(readFileSync(join(HERE, 'install.sh'), 'utf8'))[1];
  for (const [src, dst, mode] of [['pitlane-review.sh', '/opt/askalf/pitlane-review', '755'], ['pitlane-review.mjs', '/opt/askalf/pitlane-review.mjs', '644'],
    ['pitlane-review.socket', '/etc/systemd/system/pitlane-review.socket', '644'], ['pitlane-review@.service', '/etc/systemd/system/pitlane-review@.service', '644'],
    ['pitlane-runas.mjs', '/opt/askalf/pitlane-runas.mjs', '644']]) {
    assert.match(code, new RegExp(`^${reEscape(src)}\\s+${reEscape(dst)}\\s+${mode}$`, 'm'), src);
  }
  assert.match(readFileSync(join(HERE, 'pitlane-review.sh'), 'utf8'), /^exec \/usr\/bin\/node \/opt\/askalf\/pitlane-review\.mjs "\$@"$/m);
  // The broker imports the run account broker's admission from beside it.
  assert.match(readFileSync(SELF, 'utf8'), /^} from '\.\/pitlane-runas\.mjs';$/m);
});

// ---------- apply ----------

const SCRIPT = readFileSync(join(HERE, 'gha-runners-apply.sh'), 'utf8');
const fn = (name) => {
  const m = new RegExp(`^${name}\\(\\) \\{ .*\\}(\\s+#.*)?$`, 'm').exec(SCRIPT) ?? new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm').exec(SCRIPT);
  assert.ok(m, `not found: ${name}`);
  return m[0];
};
const PIECES = ['log', 'drop_rule', 'is_isolated', 'isolated_account', 'isolated_groups', 'isolated_account_rows', 'isolated_dispatch', 'isolated_dispatch_words', 'valid_branch', 'redline_fields', 'redline_row_of', 'dispatch_rule', 'isolated_dropin', 'running_uid', 'moves_now',
  'write_dropin', 'write_rule', 'isolated_keyrow', 'isolated_text', 'isolate_row', 'isolated_runas', 'isolated_buildrunas', 'isolated_review', 'review_rows', 'review_door']
  .map((n) => (n === 'log' ? "log() { printf '%s\\n' \"$*\"; }" : fn(n))).join('\n');

/**
 * A temporary host for apply's review door, with stand-ins for id, useradd, groupadd, getent and
 * systemctl. id: accounts in root/users exist (root/uids "<name> <uid>", else 2000; gid 1000;
 * root/groups adds a group; root/pgroups names another primary group). getent group finds a group in
 * root/groupsdb (groupadd adds one). systemctl: enable records a unit in root/enabled (--now makes it
 * active in root/active), is-enabled and is-active read them.
 */
function host(isolated) {
  const root = mkdtempSync(join(tmpdir(), 'review-host-'));
  const units = join(root, 'units'); mkdirSync(units);
  const bin = join(root, 'bin'); mkdirSync(bin);
  const calls = join(root, 'calls');
  for (const f of [calls, join(root, 'enabled'), join(root, 'active'), join(root, 'groupsdb')]) writeFileSync(f, '');
  writeFileSync(join(root, 'isolated'), isolated);
  for (const u of ['pitlane-review.socket', 'pitlane-review@.service']) writeFileSync(join(units, u), '# unit\n');
  writeFileSync(join(root, 'review.mjs'), '// broker\n');
  writeFileSync(join(root, 'runas.mjs'), '// runas\n');
  writeFileSync(join(root, 'client'), '#!/bin/sh\n', { mode: 0o755 });
  const logs = (name) => `#!/usr/bin/env bash\nprintf '${name} %s\\n' "$*" >> '${calls}'\n`;
  writeFileSync(join(bin, 'id'), `#!/usr/bin/env bash\nu="\${@: -1}"\ngrep -qx -- "$u" '${root}/users' 2>/dev/null || exit 1\ncase "$1" in\n  -u) uid=$(grep -- "^$u " '${root}/uids' 2>/dev/null | cut -d' ' -f2); echo "\${uid:-2000}" ;;\n  -g) echo 1000 ;;\n  -gn) pg=$(grep -- "^$u " '${root}/pgroups' 2>/dev/null | cut -d' ' -f2); echo "\${pg:-$u}" ;;\n  -G) extra=$(grep -- "^$u " '${root}/groups' 2>/dev/null | cut -d' ' -f2); echo "1000\${extra:+ $extra}" ;;\nesac\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'useradd'), `${logs('useradd')}printf '%s\\n' "\${@: -1}" >> '${root}/users'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'getent'), `${logs('getent')}[ "$1" = group ] || exit 2\ngrep -qx -- "$2" '${root}/groupsdb'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'groupadd'), `${logs('groupadd')}printf '%s\\n' "\${@: -1}" >> '${root}/groupsdb'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'chown'), logs('chown'), { mode: 0o755 });
  writeFileSync(join(bin, 'chmod'), logs('chmod'), { mode: 0o755 });
  writeFileSync(join(bin, 'install'), `${logs('install')}[ "$1" = -d ] && mkdir -p -- "\${@: -1}"\nexit 0\n`, { mode: 0o755 });
  // stat: what root/statsay names, else the owner, group and mode apply leaves the record directory with.
  writeFileSync(join(bin, 'stat'), `#!/usr/bin/env bash\ncat '${root}/statsay' 2>/dev/null || echo 'pitlane-review:gha-redline 2750'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'systemctl'), `${logs('systemctl')}case "$1" in
  is-enabled) grep -qxF -- "\${@: -1}" '${root}/enabled'; exit $? ;;
  is-active) grep -qxF -- "\${@: -1}" '${root}/active'; exit $? ;;
  enable) u="\${@: -1}"; printf '%s\\n' "$u" >> '${root}/enabled'; [ "$2" = --now ] && printf '%s\\n' "$u" >> '${root}/active'; exit 0 ;;
  show) echo 0; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  const sh = (body) => spawnSync('bash', ['-c', `set -uo pipefail\nUNIT_DIR='${units}'; ISOLATED_FILE='${root}/isolated'; POOL_ROOT=/srv/gha; TOOLCACHE='${root}/toolcache'\n`
    + `REVIEW_BROKER='${root}/review.mjs'; RUNAS_BROKER='${root}/runas.mjs'; REVIEW_CLIENT='${root}/client'; REVIEW_GROUP=gha-review-broker; REVIEW_ACCOUNT=pitlane-review; REDLINE_GROUP=gha-redline; REVIEW_RECORDS='${root}/records'\n`
    + `RUNAS_GROUP=gha-runas; ISO_DROPIN=20-isolated.conf; BUILDLANE_GROUP=gha-buildlane; BUILDLANE_WORKFLOW='main build.yml'; BUILDLANE_RULES='${root}/rules'; REDLINE_UNGUARDED_ROWS=''; REDLINE_META_GROUP=gha-redline-meta\n`
    + `changed=0; to_restart=()\n${PIECES}\n${body}`],
  { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  return { root, units, sh, callLog: () => readFileSync(calls, 'utf8'), write: (name, text) => writeFileSync(join(root, name), text) };
}
const step = (mode) => `review_door ${mode}; echo rc=$?`;

test('apply makes the review door\'s group, account and socket once a row is listed; a second apply changes nothing; no row, nothing', posixOnly, () => {
  const h = host(`${ROW} groups=gha-fix review\nother-e1 groups=none\n`);
  h.write('groupsdb', 'gha-redline\n');
  const plan = h.sh(step('plan'));
  assert.match(plan.stdout, /GROUP\+ {2}gha-review-broker for the review door's socket\n {2}USER {4}pitlane-review, the review door's account\nrc=0/);
  assert.doesNotMatch(h.callLog(), /useradd|groupadd|systemctl enable/, 'plan makes nothing');
  const r = h.sh(step('apply'));
  assert.match(r.stdout, /RECORDS \S+\/records \(pitlane-review:gha-redline 2750\)\n {2}LISTEN {2}pitlane-review\.socket \(the review door\)\nrc=0/);
  assert.match(h.callLog(), /^install -d -m 2750 -o pitlane-review -g gha-redline \S+\/records$/m, 'the record directory, the door\'s account\'s and Redline\'s group\'s');
  const calls = h.callLog().split('\n');
  const at = (line) => calls.indexOf(line);
  assert.ok(at('useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin pitlane-review') >= 0, h.callLog());
  assert.ok(at('groupadd --system gha-review-broker') >= 0 && at('groupadd --system gha-review-broker') < at('systemctl enable --now pitlane-review.socket'), 'the socket\'s group comes first');
  const again = h.sh(step('apply'));
  assert.equal(again.stdout, 'rc=0\n');
  // A record directory another owner or mode has: put back, before the socket.
  h.write('statsay', 'root:root 755\n');
  const back = h.sh(step('apply'));
  assert.match(back.stdout, /RECORDS \S+\/records back to pitlane-review:gha-redline 2750 \(was root:root 755\)\nrc=0/);
  assert.match(h.callLog(), /^chown pitlane-review:gha-redline \S+\/records$/m);
  assert.match(h.callLog(), /^chmod 2750 \S+\/records$/m);
  // A link where the record directory goes: never written through, and apply fails before the socket.
  const linked = host(`${ROW} groups=gha-fix review\n`);
  linked.write('groupsdb', 'gha-redline\n');
  mkdirSync(join(linked.root, 'elsewhere'));
  symlinkSync(join(linked.root, 'elsewhere'), join(linked.root, 'records'));
  const l = linked.sh(step('apply'));
  assert.match(l.stdout, /RECORDS \S+\/records \(pitlane-review:gha-redline 2750\)\n {2}ERR {5}\S+\/records could not be made\nrc=1/);
  assert.doesNotMatch(linked.callLog(), /^(install|chown|chmod) /m, 'nothing done to or through the link');
  assert.doesNotMatch(linked.callLog(), /systemctl enable/, 'no socket without the record directory');
  const none = host(`${ROW} groups=gha-fix\n`);
  assert.equal(none.sh(step('apply')).stdout, 'rc=0\n');
  assert.equal(none.callLog(), '', 'nothing asked of the host');
});

test('apply reports an account or a door the unit could not run, and fails', posixOnly, () => {
  const listed = `${ROW} groups=gha-fix review\n`;
  const ready = (h) => { h.write('users', 'pitlane-review\n'); h.write('groupsdb', 'gha-redline\ngha-review-broker\n'); return h; };
  for (const [why, make, re] of [
    ['root', () => { const h = ready(host(listed)); h.write('uids', 'pitlane-review 0\n'); return h; }, /pitlane-review is root or has no uid/],
    ['a group besides its own', () => { const h = ready(host(listed)); h.write('groups', 'pitlane-review 27\n'); return h; }, /has a group besides its own on file/],
    ['another primary group', () => { const h = ready(host(listed)); h.write('pgroups', 'pitlane-review gha-redline\n'); return h; }, /has a group besides its own on file/],
    ['no Redline group', () => { const h = ready(host(listed)); h.write('groupsdb', 'gha-review-broker\n'); return h; }, /gha-redline does not exist, so the review door's unit cannot start/],
  ]) {
    const r = make().sh(step('apply'));
    assert.match(r.stdout, re, why);
    assert.match(r.stdout, /ERR[\s\S]*rc=1/, why);
  }
  for (const v of ['REVIEW_CLIENT', 'REVIEW_BROKER', 'RUNAS_BROKER']) {
    const h = ready(host(listed));
    const r = h.sh(`${v}=/nowhere; ${step('apply')}`);
    assert.match(r.stdout, /the review door is not installed \(deploy it first\)[\s\S]*rc=1/, v);
    assert.doesNotMatch(h.callLog(), /systemctl enable/, `${v}: no socket without the door`);
  }
  const unread = host(listed);
  const r = unread.sh(`rm -f '${join(unread.root, 'isolated')}'; ${step('apply')}`);
  assert.match(r.stdout, /is missing or cannot be read, so the review door is not checked this time\nrc=1/);
});

test('a review row\'s runner gets gha-review-broker beside its lane\'s group, so it alone may reach the door', posixOnly, () => {
  const h = host(`${ROW} groups=gha-fix review\nother-fix-e1 groups=gha-fix\n`);
  h.write('users', `${ACCT}\ngx-other-fix-e1\n`);
  h.write('groupsdb', 'gha-fix\n');
  const dropin = (row) => readFileSync(join(h.units, `gha-ephemeral-first-party@${row}.service.d`, '20-isolated.conf'), 'utf8');
  const r = h.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app; isolate_row apply other-fix-e1 gha-ephemeral-first-party@other-fix-e1.service gha-exec /srv/gha/other-fix-e1 repo:example-org/other`);
  assert.match(r.stdout, /GROUP\+ {2}gha-review-broker for the review door's socket/);
  assert.match(dropin(ROW), /^SupplementaryGroups=gha-fix gha-review-broker$/m);
  assert.match(dropin('other-fix-e1'), /^SupplementaryGroups=gha-fix$/m, 'a row without review gets no such group');
  assert.match(dropin(ROW), /^Environment=PITLANE_ROW_ALLOW_FILE=\S+\/rules\/\S+$/m, 'a fix row keeps its own rule, with review or without');
  assert.match(dropin('other-fix-e1'), /^Environment=PITLANE_ROW_ALLOW_FILE=\S+\/rules\/other-fix-e1$/m);
  // Taken off review: the group goes with the next drop-in.
  h.write('isolated', `${ROW} groups=gha-fix\n`);
  h.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app`);
  assert.match(dropin(ROW), /^SupplementaryGroups=gha-fix$/m);
});

test('reconcile runs the review door\'s step after the run accounts and fails apply when it fails', () => {
  const body = /^reconcile\(\) \{[\s\S]*?^\}$/m.exec(SCRIPT)[0];
  assert.ok(body.indexOf('runas_accounts "$mode"') < body.indexOf('review_door "$mode"'), 'after the run accounts');
  assert.ok(body.indexOf('review_door "$mode"') < body.indexOf('rules_sweep "$mode"'), 'before any row\'s turn');
  assert.match(body, /\{ \[ "\$runas_failed" = 0 \] && \[ "\$review_failed" = 0 \] && \[ "\$failed" = 0 \]; \} \|\| \{ log "  ERR     apply failed"; return 1; \}/);
});
