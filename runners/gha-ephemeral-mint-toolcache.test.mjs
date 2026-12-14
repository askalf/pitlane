// node --test runners/gha-ephemeral-mint-toolcache.test.mjs
// prune_tool_cache of gha-ephemeral-mint.sh: before the cycle's job can start, a row's own tool
// cache loses the tool versions none of whose files was read for PITLANE_TOOLCACHE_DAYS days, at
// most once a day. Run as bash against directories on disk, the way the timing tests run
// keep_worker_timing: no systemd, no runner. runuser is a stub that runs the command as this user.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(join(HERE, 'gha-ephemeral-mint.sh'), 'utf8');
const m = /^prune_tool_cache\(\) \{[\s\S]*?^\}$/m.exec(SCRIPT);
assert.ok(m, 'prune_tool_cache not found');
const FN = m[0];
const posix = (p) => p.replace(/\\/g, '/');
const CALL = '( trap - ERR; set +e; prune_tool_cache ) || true';
const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
// The owner stat reports for a directory this process makes, as the caches below are (Git Bash on
// Windows reports the user name). Not the checkout's: it can belong to another account.
const ME = spawnSync('bash', ['-c', 'stat -c %U "$1"', 'me', posix(mkdtempSync(join(tmpdir(), 'mint-toolcache-me-')))], { encoding: 'utf8' }).stdout.trim() || userInfo().username;

/** A tool version <tool>/<ver>/x64 with two files and the marker, every file last read `ageDays` ago. */
function version(cache, tool, ver, ageDays) {
  const arch = join(cache, tool, ver, 'x64');
  mkdirSync(join(arch, 'bin'), { recursive: true });
  const t = now() - ageDays * DAY;
  for (const f of [join(arch, 'bin', tool), join(arch, 'LICENSE'), join(cache, tool, ver, 'x64.complete')]) {
    writeFileSync(f, 'x');
    utimesSync(f, t, t);
  }
}

/** A tool cache root holding row `name`'s own cache, and the pool root the stamps go under. */
function setup(name = 'pool-e3') {
  const base = mkdtempSync(join(tmpdir(), 'mint-toolcache-'));
  const root = join(base, 'toolcache');
  const cache = join(root, name);
  mkdirSync(cache, { recursive: true });
  const pool = join(base, 'srv');
  mkdirSync(pool);
  return { base, root, cache, pool, stamp: join(pool, '.prune', name) };
}

/** Runs the call as the mint step does: set -Eeuo pipefail and an ERR trap that exits 255. */
function run(s, name = 'pool-e3', env = {}) {
  const vars = { GHA_TOOLCACHE: posix(s.root), RUNNER_TOOL_CACHE: posix(s.cache), ...env };
  const driver = [
    'set -Eeuo pipefail', "trap 'exit 255' ERR",
    `log() { printf 'gha-ephemeral-mint[%s]: %s\\n' "$NAME" "$*"; }`,
    'runuser() { shift 3; "$@"; }',
    FN,
    ...Object.entries(vars).map(([k, v]) => `export ${k}='${v}'`),
    `NAME='${name}'; POOL_ROOT='${posix(s.pool)}'; user='${env.ROW_USER ?? ME}'`,
    CALL, 'echo after',
  ].join('\n');
  return spawnSync('bash', ['-c', driver], { encoding: 'utf8' });
}
const has = (s, tool, ver) => existsSync(join(s.cache, tool, ver));

test('versions unused for more than the days and a day go, used ones stay, and the log names what went', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  version(s.cache, 'node', '24.22.1', 0);
  version(s.cache, 'Python', '3.13.18', 16);
  version(s.cache, 'Python', '3.11.18', 13);
  // relatime may not record a read within a day of the last one: 14 days and a half is not yet 14 for sure.
  version(s.cache, 'Python', '3.12.13', 14.5);
  const p = run(s);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(!has(s, 'node', '18.20.8'));
  assert.ok(!has(s, 'Python', '3.13.18'));
  assert.ok(has(s, 'node', '24.22.1'));
  assert.ok(has(s, 'Python', '3.11.18'));
  assert.ok(has(s, 'Python', '3.12.13'));
  assert.deepEqual(readdirSync(join(s.cache, 'node')), ['24.22.1'], 'nothing is left beside the versions');
  assert.match(p.stdout, /toolcache: removed, unused for 14 days: .*node\/18\.20\.8/);
  assert.match(p.stdout, /Python\/3\.13\.18/);
  assert.ok(p.stdout.trim().endsWith('after'));
  assert.ok(existsSync(s.stamp));
});

test('one file read recently keeps the whole version', () => {
  const s = setup();
  version(s.cache, 'go', '1.22.0', 40);
  const t = now();
  utimesSync(join(s.cache, 'go', '1.22.0', 'x64', 'bin', 'go'), t, t - 40 * DAY);
  run(s);
  assert.ok(has(s, 'go', '1.22.0'));
});

test('PITLANE_TOOLCACHE_DAYS sets the age', () => {
  const s = setup();
  version(s.cache, 'node', '20.20.2', 5);
  version(s.cache, 'node', '22.23.4', 2);
  run(s, 'pool-e3', { PITLANE_TOOLCACHE_DAYS: '3' });
  assert.ok(!has(s, 'node', '20.20.2'));
  assert.ok(has(s, 'node', '22.23.4'));
});

test('at most once a day: a stamp under a day old prunes nothing, an older one prunes', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  mkdirSync(dirname(s.stamp), { recursive: true });
  writeFileSync(s.stamp, '');
  run(s);
  assert.ok(has(s, 'node', '18.20.8'));
  const old = now() - 2 * DAY;
  utimesSync(s.stamp, old, old);
  run(s);
  assert.ok(!has(s, 'node', '18.20.8'));
  assert.ok(statSync(s.stamp).mtimeMs > (now() - 60) * 1000, 'the stamp is renewed');
});

test('only the row\'s own cache: a tier cache, another row\'s cache, or no cache is left alone', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  run(s, 'pool-e3', { RUNNER_TOOL_CACHE: posix(join(s.base, 'toolcache-exec')) });
  run(s, 'pool-e4', { RUNNER_TOOL_CACHE: posix(s.cache) });
  run(s, 'pool-e3', { RUNNER_TOOL_CACHE: '' });
  assert.ok(has(s, 'node', '18.20.8'));
  assert.ok(!existsSync(join(s.pool, '.prune')), 'no stamp when nothing was pruned');
});

test('a cache another account owns, PITLANE_TOOLCACHE_PRUNE=off, or a bad day count prunes nothing', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  run(s, 'pool-e3', { ROW_USER: 'gx-someone-else' });
  run(s, 'pool-e3', { PITLANE_TOOLCACHE_PRUNE: 'off' });
  // A day count too large for the arithmetic would wrap the cutoff into the future.
  for (const d of ['0', '-3', '14d', '1.5', '10000', '200000000000000']) {
    const p = run(s, 'pool-e3', { PITLANE_TOOLCACHE_DAYS: d });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /is not a whole number of days from 1 to 9999; not pruned/);
  }
  assert.ok(has(s, 'node', '18.20.8'));
});

test('a symlink the job left is never followed: its target stays', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const s = setup();
  const outside = join(s.base, 'outside');
  version(outside, 'node', '18.20.8', 30);
  symlinkSync(join(outside, 'node'), join(s.cache, 'node'));
  mkdirSync(join(s.cache, 'Python'));
  symlinkSync(join(outside, 'node', '18.20.8'), join(s.cache, 'Python', '3.9.0'));
  run(s);
  assert.ok(existsSync(join(outside, 'node', '18.20.8', 'x64', 'bin', 'node')));
  assert.ok(existsSync(join(outside, 'node', '18.20.8', 'x64.complete')));
});

// Both need a mode bit that holds: root passes it, and Git Bash on Windows does not keep it.
const MODES = process.platform === 'win32' ? 'mode bits do not hold on Windows' : process.getuid?.() === 0 && 'root passes mode bits';

test('a version that cannot be renamed out of the way stays whole, marker and files', { skip: MODES }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const tool = join(s.cache, 'node');
  chmodSync(tool, 0o555);
  try {
    const p = run(s);
    assert.equal(p.status, 0, p.stderr);
    assert.ok(existsSync(join(tool, '18.20.8', 'x64.complete')), 'the marker stays');
    assert.ok(existsSync(join(tool, '18.20.8', 'x64', 'bin', 'node')), 'and so do the files it vouches for');
    assert.doesNotMatch(p.stdout, /removed/);
  } finally {
    chmodSync(tool, 0o755);
  }
});

test('a directory a job left without write permission does not leave a half-removed version where setup-* looks', { skip: MODES }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  chmodSync(join(s.cache, 'node', '18.20.8', 'x64', 'bin'), 0o555);
  const p = run(s);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(!has(s, 'node', '18.20.8'));
  assert.deepEqual(readdirSync(join(s.cache, 'node')), [], 'the renamed copy is deleted too');
  assert.match(p.stdout, /removed, unused for 14 days: node\/18\.20\.8/);
});

test('a version with a file it cannot read stays: that file\'s access time says nothing of its use', { skip: MODES }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const f = join(s.cache, 'node', '18.20.8', 'x64', 'LICENSE');
  chmodSync(f, 0o000);
  try {
    run(s);
  } finally {
    chmodSync(f, 0o644);
  }
  assert.ok(has(s, 'node', '18.20.8'));
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')));
});

test('what an earlier removal left is deleted at the next prune and not named as removed', () => {
  const s = setup();
  const left = join(s.cache, 'node', '.pitlane-prune.16.20.2');
  mkdirSync(join(left, 'x64'), { recursive: true });
  writeFileSync(join(left, 'x64', 'node'), 'x');
  version(s.cache, 'node', '24.22.1', 0);
  const p = run(s);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(!existsSync(left));
  assert.ok(has(s, 'node', '24.22.1'));
  assert.doesNotMatch(p.stdout, /removed/);
});

test('a version find cannot read all of keeps: a used file may be in the part it could not read', { skip: MODES }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const bin = join(s.cache, 'node', '18.20.8', 'x64', 'bin');
  const t = now();
  utimesSync(join(bin, 'node'), t, t);
  chmodSync(bin, 0o000);
  try {
    run(s);
  } finally {
    chmodSync(bin, 0o755);
  }
  assert.ok(has(s, 'node', '18.20.8'));
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')));
});

test('a failure inside it never stops the start: the mint step goes on under its ERR trap', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  writeFileSync(join(s.pool, '.prune'), 'a file where the stamp directory goes');
  const p = run(s);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout.trim().split('\n').pop(), 'after');
});

test('the call runs before the timing digest and the reset, in a subshell with the ERR trap and errexit off', () => {
  const at = SCRIPT.indexOf(`${CALL}\n( trap - ERR; set +e; keep_worker_timing ) || true\n`);
  assert.ok(at > 0, 'call not found right before the timing call');
  assert.ok(at > SCRIPT.indexOf('chmod 1770 "$dir"'), 'after the instance directory is made');
  assert.ok(at < SCRIPT.indexOf('# ── token (read here, root only)'), 'before the token is read, so before the job can start');
});
