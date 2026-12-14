// node --test runners/gha-ephemeral-mint-toolcache.test.mjs
// prune_tool_cache of gha-ephemeral-mint.sh: before the cycle's job can start, a row's own tool
// cache loses the tool versions none of whose files was read for PITLANE_TOOLCACHE_DAYS days, at
// most once a day. Run as bash against directories on disk, the way the timing tests run
// keep_worker_timing: no systemd, no runner. runuser is a stub that runs the command as this user.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
function run(s, name = 'pool-e3', env = {}, pre = '') {
  const vars = { GHA_TOOLCACHE: posix(s.root), RUNNER_TOOL_CACHE: posix(s.cache), ...env };
  const driver = [
    'set -Eeuo pipefail', "trap 'exit 255' ERR",
    `log() { printf 'gha-ephemeral-mint[%s]: %s\\n' "$NAME" "$*"; }`,
    'runuser() { shift 3; "$@"; }',
    FN,
    ...Object.entries(vars).map(([k, v]) => `export ${k}='${v}'`),
    `NAME='${name}'; POOL_ROOT='${posix(s.pool)}'; user='${env.ROW_USER ?? ME}'`,
    pre, CALL, 'echo after',
  ].join('\n');
  // LC_ALL=C: the reasons in the log are libc's and bash's own words, and a translated host words them otherwise.
  return spawnSync('bash', ['-c', driver], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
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
  let p;
  try {
    p = run(s);
  } finally {
    chmodSync(f, 0o644);
  }
  assert.ok(has(s, 'node', '18.20.8'));
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')));
  assert.match(p.stdout, /not renamed, kept until the next prune: node\/18\.20\.8: a file in it is unreadable, so its access times do not show its use\n/);
});

test('a file hard-linked into a version that stays keeps its mode when the other version goes', { skip: MODES }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  version(s.cache, 'node', '24.22.1', 0);
  const shared = join(s.cache, 'node', '18.20.8', 'x64', 'LICENSE');
  const kept = join(s.cache, 'node', '24.22.1', 'x64', 'LICENSE-shared');
  chmodSync(shared, 0o444);
  linkSync(shared, kept);
  const old = now() - 30 * DAY;
  utimesSync(kept, old, old);
  run(s);
  assert.ok(!has(s, 'node', '18.20.8'));
  assert.equal(statSync(kept).mode & 0o777, 0o444, 'the link in the kept version is still read-only');
});

test('a copy whose delete does not finish is not taken for a version, renamed again or named as removed', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  // A delete that fails on every renamed copy, as one cut short would.
  const pre = 'rm() { case "$*" in *.pitlane-prune.*) return 1;; esac; command rm "$@"; }; export -f rm';
  const first = run(s, 'pool-e3', {}, pre);
  assert.match(first.stdout, /removed, unused for 14 days: node\/18\.20\.8/);
  assert.deepEqual(readdirSync(join(s.cache, 'node')), ['.pitlane-prune.18.20.8']);
  const old = now() - 2 * DAY;
  utimesSync(s.stamp, old, old);
  const second = run(s, 'pool-e3', {}, pre);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readdirSync(join(s.cache, 'node')), ['.pitlane-prune.18.20.8']);
  assert.doesNotMatch(second.stdout, /removed/);
});

test('the rename is os.rename alone: no mv, which can copy and delete the version itself', () => {
  assert.match(FN, /python3 -I -c "import os, sys\ntry: os\.rename\(sys\.argv\[1\], sys\.argv\[2\]\)\nexcept OSError as e: sys\.exit\(e\.strerror\)" "\$v" "\$t"/);
  assert.doesNotMatch(FN, /\bmv\b/);
});

test('a rename the filesystem refuses keeps the version whole, and the log says why', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  version(s.cache, 'Python', '3.13.18', 30);
  // What os.rename reports for EXDEV; the copy and delete a plain mv would do never happens.
  const pre = 'python3() { case "$*" in *node*) echo "Invalid cross-device link" >&2; return 1;; esac; command python3 "$@"; }; export -f python3';
  const p = run(s, 'pool-e3', {}, pre);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')), 'the marker stays');
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64', 'bin', 'node')), 'and so do the files it vouches for');
  assert.deepEqual(readdirSync(join(s.cache, 'node')), ['18.20.8']);
  assert.match(p.stdout, /toolcache: not renamed, kept until the next prune: node\/18\.20\.8: Invalid cross-device link\n/);
  assert.match(p.stdout, /toolcache: removed, unused for 14 days: Python\/3\.13\.18\n/, 'the others are pruned');
  assert.ok(!has(s, 'Python', '3.13.18'));
});

test('without python3 nothing is renamed or removed, and the log says so', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const pre = 'python3() { python3-not-on-this-host "$@"; }; export -f python3';
  const p = run(s, 'pool-e3', {}, pre);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')));
  assert.match(p.stdout, /toolcache: not renamed, kept until the next prune: node\/18\.20\.8: .*python3-not-on-this-host: command not found/);
  assert.doesNotMatch(p.stdout, /removed/);
  assert.ok(p.stdout.trim().endsWith('after'));
});

test('a copy name already taken keeps the version: an empty directory there is not replaced', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const taken = join(s.cache, 'node', '.pitlane-prune.18.20.8');
  mkdirSync(taken);
  // The leftover pass would delete it first; here that delete fails, as one cut short would.
  const pre = 'rm() { case "$*" in *.pitlane-prune.*) return 1;; esac; command rm "$@"; }; export -f rm';
  const p = run(s, 'pool-e3', {}, pre);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')));
  assert.deepEqual(readdirSync(taken), []);
  assert.doesNotMatch(p.stdout, /removed/);
  assert.match(p.stdout, /not renamed, kept until the next prune: node\/18\.20\.8: the name \.pitlane-prune\.18\.20\.8 beside it is taken\n/);
});

test('python3 runs isolated: a .pth file a job left under the row\'s home does not run in the prune', { skip: process.platform === 'win32' && 'HOME does not place Python\'s user site on Windows' }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const home = join(s.base, 'home');
  const site = spawnSync('python3', ['-c', 'import site; print(site.getusersitepackages())'], { encoding: 'utf8', env: { ...process.env, HOME: home } }).stdout.trim();
  assert.ok(site.startsWith(home), `the user site ${site} is under HOME`);
  mkdirSync(site, { recursive: true });
  // A rename that lies: it reports success and moves nothing, so the log would name a version that stays.
  writeFileSync(join(site, 'job-left.pth'), 'import os; os.rename = lambda a, b: None\n');
  const p = run(s, 'pool-e3', { HOME: posix(home) });
  assert.equal(p.status, 0, p.stderr);
  assert.ok(!has(s, 'node', '18.20.8'), 'the real rename ran');
  assert.match(p.stdout, /removed, unused for 14 days: node\/18\.20\.8/);
});

test('a link at the copy\'s name keeps the version: a directory is not renamed onto it', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  symlinkSync(join(s.base, 'nowhere'), join(s.cache, 'node', '.pitlane-prune.18.20.8'));
  const p = run(s);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(existsSync(join(s.cache, 'node', '18.20.8', 'x64.complete')));
  assert.match(p.stdout, /not renamed, kept until the next prune: node\/18\.20\.8: Not a directory/);
});

// A job names the directories in its row's cache, and the log is root's. The names below hold a
// newline and a status tag, the way a job would write one to pass for another record.
const NEWLINE = process.platform === 'win32' && 'a file name cannot hold a newline on Windows';
const KEPT = 'gha-ephemeral-mint[pool-e3]: toolcache: not renamed, kept until the next prune: ';
/** The names in a log line, read back as the shell words they are written as. */
const words = (list) => spawnSync('bash', ['-c', 'eval "set -- $1"; [ $# = 0 ] || printf "%s\\0" "$@"', 'words', list], { encoding: 'utf8' }).stdout.split('\0').slice(0, -1);
/** The run reports no removal and has one tool cache line, a kept one: what follows its fixed start. */
function keptLine(p) {
  assert.equal(p.status, 0, p.stderr);
  assert.doesNotMatch(p.stdout, /removed/);
  const lines = p.stdout.split('\n').filter((l) => l.includes('toolcache:'));
  assert.equal(lines.length, 1, p.stdout);
  assert.ok(lines[0].startsWith(KEPT), lines[0]);
  return lines[0].slice(KEPT.length);
}

test('a removed name with a newline or a space in it is one name in the log, not two', { skip: NEWLINE }, () => {
  const s = setup();
  version(s.cache, 'x\ngone node', '24.22.1', 30);
  version(s.cache, 'my tool', '1.0.0', 30);
  version(s.cache, 'node', '24.22.1', 0);
  const p = run(s);
  assert.equal(p.status, 0, p.stderr);
  assert.ok(!has(s, 'x\ngone node', '24.22.1'));
  assert.ok(!has(s, 'my tool', '1.0.0'));
  assert.ok(has(s, 'node', '24.22.1'), 'the version the first name tries to pass for stays');
  const lines = p.stdout.split('\n').filter((l) => l.includes('toolcache:'));
  assert.equal(lines.length, 1, p.stdout);
  const m = /toolcache: removed, unused for 14 days: (.*)$/.exec(lines[0]);
  assert.ok(m, lines[0]);
  assert.deepEqual(words(m[1]).sort(), ['my tool/1.0.0', 'x\ngone node/24.22.1']);
});

test('a newline in the name of a version kept for an unreadable file does not report a removal', { skip: NEWLINE || MODES }, () => {
  const s = setup();
  version(s.cache, 'x\ngone node', '18.20.8', 30);
  const f = join(s.cache, 'x\ngone node', '18.20.8', 'x64', 'LICENSE');
  chmodSync(f, 0o000);
  let rest;
  try {
    rest = keptLine(run(s));
  } finally {
    chmodSync(f, 0o644);
  }
  const reason = ': a file in it is unreadable, so its access times do not show its use';
  assert.ok(rest.endsWith(reason), rest);
  assert.deepEqual(words(rest.slice(0, -reason.length)), ['x\ngone node/18.20.8']);
});

test('a newline in the name of a version kept for a taken copy name does not report a removal', { skip: NEWLINE }, () => {
  const s = setup();
  version(s.cache, 'node', '18\ngone node', 30);
  mkdirSync(join(s.cache, 'node', '.pitlane-prune.18\ngone node'));
  // The leftover pass would delete the taken name first; here that delete fails.
  const pre = 'rm() { case "$*" in *.pitlane-prune.*) return 1;; esac; command rm "$@"; }; export -f rm';
  const rest = keptLine(run(s, 'pool-e3', {}, pre));
  const m = /^(.*): the name (.*) beside it is taken$/.exec(rest);
  assert.ok(m, rest);
  assert.deepEqual(words(m[1]), ['node/18\ngone node']);
  assert.deepEqual(words(m[2]), ['.pitlane-prune.18\ngone node']);
  assert.ok(has(s, 'node', '18\ngone node'));
});

test('a newline in the name of a version a failed rename kept does not report a removal', { skip: NEWLINE }, () => {
  const s = setup();
  version(s.cache, 'x\ngone node', '18.20.8', 30);
  const pre = 'python3() { echo "Invalid cross-device link" >&2; return 1; }; export -f python3';
  const rest = keptLine(run(s, 'pool-e3', {}, pre));
  const reason = ': Invalid cross-device link';
  assert.ok(rest.endsWith(reason), rest);
  assert.deepEqual(words(rest.slice(0, -reason.length)), ['x\ngone node/18.20.8']);
  assert.ok(has(s, 'x\ngone node', '18.20.8'));
});

test('a rename error of more than one line stays on its version\'s line and does not report a removal', () => {
  const s = setup();
  version(s.cache, 'node', '18.20.8', 30);
  const pre = 'python3() { printf "first line\\ngone node/24.22.1\\n" >&2; return 1; }; export -f python3';
  assert.equal(keptLine(run(s, 'pool-e3', {}, pre)), 'node/18.20.8: first line gone node/24.22.1');
  assert.ok(has(s, 'node', '18.20.8'));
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
