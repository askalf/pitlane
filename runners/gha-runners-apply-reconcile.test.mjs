// node --test runners/gha-runners-apply-reconcile.test.mjs
// gha-runners-apply.sh's reconcile as a whole, under the script's own `set -euo pipefail`: every
// function of the script, a temporary manifest, unit directory and lists, and a systemd stand-in
// that keeps its state across applies. Accounts: `id` reads the fixture's user list, `getent`
// reports no group and lists the fixture's users as the account database, and useradd and groupadd
// only log.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** `s` as a regular expression that matches it and nothing else. */
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SCRIPT = readFileSync(join(HERE, 'gha-runners-apply.sh'), 'utf8');
const posixOnly = { skip: process.platform === 'win32' ? 'bash and its stand-ins' : false };

/** Every function of the script: a one-line one, or one whose body ends at a line that is just `}`. */
function functions() {
  const out = [];
  const lines = SCRIPT.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^[a-z_][a-z0-9_]*\(\) \{/.test(lines[i])) continue;
    if (/\}(\s+#.*)?$/.test(lines[i]) && !/\{\s*(#.*)?$/.test(lines[i])) { out.push(lines[i]); continue; }
    const start = i;
    while (i < lines.length && lines[i] !== '}') i++;
    out.push(lines.slice(start, i + 1).join('\n'));
  }
  return out.join('\n');
}
/** The script's settings, from its top, each still overridable by its GHA_ variable. */
const SETTINGS = SCRIPT.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).join('\n');

const ROW = 'app-exec-e1';
const UNIT = `gha-ephemeral@${ROW}.service`;
/** A second row, after the first in the manifest. */
const ROW2 = 'web-exec-e1';
const UNIT2 = `gha-ephemeral@${ROW2}.service`;

/**
 * A host: the manifest with two ephemeral repo: rows, their directories, the token file (named by
 * GHA_REPO_ENV, as the mint step reads it) and the template, and stand-ins; removed when `t` ends.
 * systemctl keeps root/enabled and root/active: `enable` fails when root/enablefail
 * names the unit; `start` (and `enable --now`) fails when root/startfail does, leaving an automatic
 * restart pending (root/restarting); `disable` fails when root/disablefail does.
 */
function host(t) {
  const root = mkdtempSync(join(tmpdir(), 'reconcile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const units = join(root, 'units'); mkdirSync(units);
  const bin = join(root, 'bin'); mkdirSync(bin);
  const dir = join(root, 'srv', ROW); mkdirSync(dir, { recursive: true });
  const dir2 = join(root, 'srv', ROW2); mkdirSync(dir2, { recursive: true });
  const calls = join(root, 'calls');
  for (const f of ['calls', 'enabled', 'active', 'restarting', 'users']) writeFileSync(join(root, f), '');
  writeFileSync(join(root, 'users'), 'gha-oss\n');
  writeFileSync(join(units, 'gha-ephemeral@.service'), '# template\n');
  for (const s of ['gha.slice', 'gha-read.slice', 'gha-exec.slice', 'gha-build.slice']) writeFileSync(join(units, s), '# slice\n');
  writeFileSync(join(root, 'manifest'), `# name scope tier user dir labels mode\n${ROW} repo:askalf/app exec gha-oss ${dir} self-hosted,app-exec ephemeral\n${ROW2} repo:askalf/web exec gha-oss ${dir2} self-hosted,web-exec ephemeral\n`);
  writeFileSync(join(root, 'isolated'), '');
  writeFileSync(join(root, 'cpu'), '');
  writeFileSync(join(root, 'repo.env'), 'GH_REPO_RUNNER_TOKEN=x\n');
  const logs = (name) => `#!/usr/bin/env bash\nprintf '${name} %s\\n' "$*" >> '${calls}'\n`;
  writeFileSync(join(bin, 'systemctl'), `${logs('systemctl')}u="\${@: -1}"
case "$1" in
  is-enabled) grep -qxF -- "$u" '${root}/enabled'; exit $? ;;
  is-active) grep -qxF -- "$u" '${root}/active'; exit $? ;;
  enable) grep -qxF -- "$u" '${root}/enablefail' 2>/dev/null && exit 1; grep -qxF -- "$u" '${root}/enabled' || printf '%s\\n' "$u" >> '${root}/enabled'
    if [ "$2" = --now ]; then grep -qxF -- "$u" '${root}/startfail' 2>/dev/null && { printf '%s\\n' "$u" >> '${root}/restarting'; exit 1; }; printf '%s\\n' "$u" >> '${root}/active'; fi; exit 0 ;;
  disable) grep -qxF -- "$u" '${root}/disablefail' 2>/dev/null && exit 1; grep -vxF -- "$u" '${root}/enabled' > '${root}/e.n'; mv -f '${root}/e.n' '${root}/enabled'
    if [ "$2" = --now ]; then for f in active restarting; do grep -vxF -- "$u" '${root}/'$f > '${root}/f.n' || true; mv -f '${root}/f.n' '${root}/'$f; done; fi; exit 0 ;;
  restart) [ -e '${bin}/systemctl-restart-fails' ] && exit 1; exit 0 ;;
  start) grep -qxF -- "$u" '${root}/startfail' 2>/dev/null && { printf '%s\\n' "$u" >> '${root}/restarting'; exit 1; }; grep -qxF -- "$u" '${root}/active' || printf '%s\\n' "$u" >> '${root}/active'; exit 0 ;;
  show) echo 0; exit 0 ;;
  list-units) [ -f '${root}/listfail' ] && exit 1; [ -f '${root}/listunits' ] || exit 0; while read -r lu lrest; do [[ "$lu" == $u ]] && echo "$lu $lrest"; done < '${root}/listunits'; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  // id -Gn, with root/idgnfail, prints what it found and still fails, as it does on a group it cannot resolve.
  writeFileSync(join(bin, 'id'), `#!/usr/bin/env bash\ngrep -qx -- "\${@: -1}" '${root}/users' || exit 1\necho 2000\n[ "$1" = -Gn ] && [ -e '${root}/idgnfail' ] && exit 1\nexit 0\n`, { mode: 0o755 });
  for (const n of ['useradd', 'groupadd', 'systemd-analyze']) writeFileSync(join(bin, n), `${logs(n)}exit 0\n`, { mode: 0o755 });
  // chown: logs; for a rule's temporary file (.<row>.XXXXXX in the rules directory), records the
  // group it gives as that row's, which the stand-in stat then reports.
  writeFileSync(join(bin, 'chown'), `${logs('chown')}f="\${@: -1}"; case "$f" in '${root}/rules/.'*) n=\${f##*/}; n=\${n#.}; n=\${n%.*}; printf '%s' "\${1#*:}" > '${root}/group-of-'"$n" ;; esac\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'install'), `${logs('install')}[ "$1" = -d ] && mkdir -p -- "\${@: -1}"\nexit 0\n`, { mode: 0o755 });
  // stat for a rule: root and the group the stand-in chown last gave it (root/group-of-<row>; none
  // given, no group), its real mode; anything else is the real stat's.
  const realStat = spawnSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'stat'), `#!/usr/bin/env bash\nf="\${@: -1}"\ncase "$f" in '${root}/rules/'*) [ -e "$f" ] || exit 1; n=\${f##*/}; g=$(cat '${root}/group-of-'"$n" 2>/dev/null || echo nogroup); printf 'root %s %s\\n' "$g" "$(${realStat} -c %a -- "$f")"; exit 0 ;; esac\nexec ${realStat} "$@"\n`, { mode: 0o755 });
  // getent passwd lists the fixture's users (the run accounts' step reads it); a group is never found.
  writeFileSync(join(bin, 'getent'), `${logs('getent')}if [ "$1 $#" = "passwd 1" ]; then while read -r u; do printf '%s:x:2000:1000::/:/usr/sbin/nologin\\n' "$u"; done < '${root}/users'; exit 0; fi\nexit 2\n`, { mode: 0o755 });
  // cat: for the list, with root/catfail, writes its first line and fails, as a read error partway would.
  writeFileSync(join(bin, 'cat'), `#!/usr/bin/env bash\nif [ -e '${root}/catfail' ] && [ "\${@: -1}" = '${root}/isolated' ]; then head -n 1 -- "\${@: -1}"; exit 1; fi\nexec /bin/cat "$@"\n`, { mode: 0o755 });
  const script = (extra = '', flag = '') => `set -euo pipefail
export GHA_APPLY_LOCK_DIR='${root}/lockdir' GHA_APPLY_LOCK_WAIT="\${GHA_APPLY_LOCK_WAIT:-600}" GHA_BUILDLANE_RULES='${root}/rules' GHA_MANIFEST='${root}/manifest' GHA_ISOLATED='${root}/isolated' GHA_CPU='${root}/cpu' GHA_POOL_ROOT='${root}/srv' GHA_TOOLCACHE='${root}/cache' GHA_PARK_DIR='${root}/park' GHA_REPO_ENV='${root}/repo.env'
${SETTINGS}
UNIT_DIR='${units}'
# The run accounts' revoked marks go in the fixture, never under the host's /run.
RUNAS_REVOKED='${root}/revoked'
${functions()}
# Not this test's: the token check (it asks GitHub) and a running job.
token_sees() { return 0; }
busy() { return 1; }
${extra}
reconcile apply ${flag}`;
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const apply = (extra = '', flag = '') => spawnSync('bash', ['-c', script(extra, flag)], { env, encoding: 'utf8' });
  /** apply in the background: resolves to its status and output. */
  const applyLater = (extra = '') => new Promise((resolve) => {
    const c = spawn('bash', ['-c', script(extra)], { env });
    let out = '';
    c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { out += b; });
    c.on('close', (status) => resolve({ status, out }));
  });
  const lines = (f) => readFileSync(join(root, f), 'utf8').split('\n').filter(Boolean);
  return { root, units, apply, applyLater, calls: () => readFileSync(calls, 'utf8'), enabled: () => lines('enabled'), active: () => lines('active'), restarting: () => lines('restarting'), write: (f, t) => writeFileSync(join(root, f), t) };
}

test('a row whose runner starts is enabled and running, and a second apply leaves it so', posixOnly, (t) => {
  const h = host(t);
  const r = h.apply();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`ENABLE  ${reEscape(UNIT)}`));
  assert.deepEqual(h.enabled(), [UNIT, UNIT2]);
  assert.deepEqual(h.active(), [UNIT, UNIT2]);
  // Again, and again with --restart-idle: the healthy runners are read as enabled and nothing of
  // theirs is enabled, started, stopped or restarted.
  for (const flag of ['', '--restart-idle']) {
    const mark = h.calls().length;
    const again = h.apply('', flag);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /ok {6}gha-ephemeral@app-exec-e1\.service enabled/);
    assert.doesNotMatch(h.calls().slice(mark), /systemctl (enable|disable|start|stop|restart) /, `apply ${flag}: nothing started, stopped or restarted`);
  }
});

test('with --parked a repository row is enabled under a park mark and not started, and a later apply --restart-idle leaves it stopped', posixOnly, (t) => {
  const h = host(t);
  const r = h.apply('ENABLE_PARKED=1');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`ENABLE  ${reEscape(UNIT)} \\(parked`));
  assert.deepEqual(h.enabled(), [UNIT, UNIT2]);
  assert.deepEqual(h.active(), [], 'nothing is started');
  for (const u of [UNIT, UNIT2]) assert.ok(existsSync(join(h.root, 'park', u)), `${u} has its park mark`);
  // The drop-ins this run wrote wait for each row's next start: the idle restart pass finds the row
  // stopped and starts nothing.
  const again = h.apply('ENABLE_PARKED=1', '--restart-idle');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(h.active(), [], 'and the idle restart pass starts nothing either');
  assert.doesNotMatch(h.calls(), /^systemctl (start|restart) /m);
  // Without the option the same two rows are started (the test above); the option reaches the
  // script's setting only through --parked on plan or apply.
  assert.match(SCRIPT, /^ENABLE_PARKED=0\b/m);
  assert.match(SCRIPT, /case "\$cmd" in plan\|apply\) for arg in "\$@"; do case "\$arg" in --restart-idle\) restart=\$arg ;; --parked\) ENABLE_PARKED=1 ;; esac; done ;; esac/);
});

test('a runner whose first start fails has its enable undone, the rows after it still have their turn, apply fails, and the next apply starts it', posixOnly, (t) => {
  const h = host(t);
  h.write('startfail', `${UNIT}\n`);
  const first = h.apply();
  assert.equal(first.status, 1, 'apply fails');
  assert.match(first.stdout, /ERR {5}gha-ephemeral@app-exec-e1\.service did not start; it is stopped and its enable undone, so the next apply tries it again/);
  assert.deepEqual(h.enabled(), [UNIT2], 'not left enabled, so it does not read as done; the row after it started');
  assert.deepEqual(h.active(), [UNIT2]);
  assert.deepEqual(h.restarting(), [], 'and stopped, so its automatic restart does not start it meanwhile');
  h.write('startfail', '');
  const second = h.apply();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /ENABLE {2}gha-ephemeral@app-exec-e1\.service/, 'the second apply takes it from the start');
  assert.deepEqual(h.active(), [UNIT2, UNIT]);
  // An enable that cannot be undone says what to run.
  const k = host(t);
  k.write('startfail', `${UNIT}\n`); k.write('disablefail', `${UNIT}\n`);
  const stuck = k.apply();
  assert.equal(stuck.status, 1);
  assert.match(stuck.stdout, /did not start, and could not be stopped and disabled: run systemctl disable --now gha-ephemeral@app-exec-e1\.service/);
  // An enable that fails has started nothing: a unit already running (started by hand) is left alone,
  // even when this apply changed its drop-in and --restart-idle would restart it; the next row starts.
  const e = host(t);
  e.write('users', 'gha-oss\ngx-app-exec-e1\n'); e.write('isolated', `${ROW} groups=none\n`);
  e.write('active', `${UNIT}\n`); e.write('enablefail', `${UNIT}\n`);
  const enableFail = e.apply('', '--restart-idle');
  assert.equal(enableFail.status, 1);
  assert.match(enableFail.stdout, /ISOLATE gha-ephemeral@app-exec-e1\.service/, 'its drop-in changed in this apply');
  assert.match(enableFail.stdout, /ERR {5}gha-ephemeral@app-exec-e1\.service could not be enabled; nothing was started, stopped or restarted/);
  assert.ok(e.active().includes(UNIT), 'the running unit is left running');
  assert.doesNotMatch(e.calls(), /systemctl (disable|stop|start|restart) .*app-exec-e1/);
  assert.ok(e.active().includes(UNIT2), 'the row after it still started');
  assert.ok(existsSync(join(e.root, 'lockdir', 'restart', UNIT)), 'its restart is kept for a later apply');
  // The enable fixed: no drop-in changes now, the start leaves the running unit as it was, and the
  // idle pass restarts it, so it runs as its own account; an apply after that leaves it alone.
  e.write('enablefail', '');
  const mark = e.calls().length;
  const retry = e.apply('', '--restart-idle');
  assert.equal(retry.status, 0, retry.stdout + retry.stderr);
  assert.doesNotMatch(retry.stdout, /ISOLATE/, 'no drop-in changed in the retry');
  assert.match(retry.stdout, /pending gha-ephemeral@app-exec-e1\.service: a restart an earlier apply did not do/);
  assert.deepEqual(e.calls().slice(mark).split('\n').filter((l) => /^systemctl restart /.test(l)), [`systemctl restart ${UNIT}`], 'restarted on the retry, and only it');
  assert.ok(!existsSync(join(e.root, 'lockdir', 'restart', UNIT)), 'and no longer pending');
  const mark2 = e.calls().length;
  assert.equal(e.apply('', '--restart-idle').status, 0);
  assert.doesNotMatch(e.calls().slice(mark2), /systemctl (enable|disable|start|stop|restart) /, 'left alone thereafter');
});

test('a restart an apply queued and did not do (no --restart-idle, a job running) is done by a later apply --restart-idle once the runner has no job, then never again', posixOnly, (t) => {
  const h = host(t);
  assert.equal(h.apply().status, 0);
  h.write('users', `gha-oss\ngx-${ROW2}\n`);
  h.write('isolated', `${ROW2} groups=none\n`);
  const plain = h.apply();
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /ISOLATE gha-ephemeral@web-exec-e1\.service/);
  assert.doesNotMatch(h.calls(), /systemctl restart /, 'without --restart-idle nothing restarts');
  const restarts = (from) => h.calls().slice(from).split('\n').filter((l) => /^systemctl restart /.test(l));
  // A job running: deferred, and still pending.
  const m1 = h.calls().length;
  const working = h.apply('busy() { return 0; }', '--restart-idle');
  assert.equal(working.status, 0, working.stdout + working.stderr);
  assert.match(working.stdout, /defer {3}gha-ephemeral@web-exec-e1\.service: job running/);
  assert.deepEqual(restarts(m1), []);
  // No job: restarted, though neither apply since the first changed a drop-in.
  const m2 = h.calls().length;
  const idle = h.apply('', '--restart-idle');
  assert.equal(idle.status, 0, idle.stdout + idle.stderr);
  assert.deepEqual(restarts(m2), [`systemctl restart ${UNIT2}`]);
  const m3 = h.calls().length;
  assert.equal(h.apply('', '--restart-idle').status, 0);
  assert.deepEqual(restarts(m3), [], 'only once');
  // A drop-in that changes while a job runs: deferred by that same apply, done by the next one with no job.
  h.write('users', `gha-oss\ngx-${ROW}\ngx-${ROW2}\n`);
  h.write('isolated', `${ROW} groups=none\n${ROW2} groups=none\n`);
  const m4 = h.calls().length;
  const changedBusy = h.apply('busy() { return 0; }', '--restart-idle');
  assert.equal(changedBusy.status, 0, changedBusy.stdout + changedBusy.stderr);
  assert.match(changedBusy.stdout, /ISOLATE gha-ephemeral@app-exec-e1\.service[\s\S]*defer {3}gha-ephemeral@app-exec-e1\.service: job running/);
  assert.deepEqual(restarts(m4), []);
  const m5 = h.calls().length;
  assert.equal(h.apply('', '--restart-idle').status, 0);
  assert.deepEqual(restarts(m5), [`systemctl restart ${UNIT}`]);
  // A unit no row names any more loses its pending restart.
  const stray = join(h.root, 'lockdir', 'restart', 'gha-ephemeral@gone-e1.service');
  writeFileSync(stray, `${h.root}/srv/gone-e1\n`);
  assert.equal(h.apply().status, 0);
  assert.ok(!existsSync(stray));
});

test('an account= near the start of a list larger than the pipe buffer is found under pipefail', posixOnly, () => {
  const fns = functions();
  const filler = Array.from({ length: 6000 }, (_, i) => `filler-row-${i}-e1 groups=none`).join('\n');
  const list = `long-row-name-past-thirty-two-characters-e1 account=gx-short-e1\n${filler}\n`;
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-list-'));
  try {
    writeFileSync(join(dir, 'isolated'), list);
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nISOLATED_FILE='${join(dir, 'isolated')}'\n${fns}\nISOLATED_SNAP=$(cat -- "$ISOLATED_FILE")\nisolated_account long-row-name-past-thirty-two-characters-e1; echo; isolated_groups filler-row-0-e1`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split('\n').slice(0, 2), ['gx-short-e1', 'groups=none']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an idle runner that does not restart fails apply', posixOnly, (t) => {
  const h = host(t);
  assert.equal(h.apply().status, 0);
  h.write('users', 'gha-oss\ngx-web-exec-e1\n');
  h.write('isolated', `${ROW2} groups=none\n`);
  // The drop-in changes, so --restart-idle restarts the running unit; that restart fails.
  writeFileSync(join(h.root, 'bin', 'systemctl-restart-fails'), '');
  const r = h.apply('', '--restart-idle');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /ERR {5}gha-ephemeral@web-exec-e1\.service did not restart[\s\S]*apply failed/);
  // The next apply --restart-idle tries it again, with no drop-in changed.
  rmSync(join(h.root, 'bin', 'systemctl-restart-fails'));
  const mark = h.calls().length;
  const again = h.apply('', '--restart-idle');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(h.calls().slice(mark), /systemctl restart gha-ephemeral@web-exec-e1\.service/);
});

test('a missing or unreadable runners.isolated changes nothing: an isolated row keeps its drop-in', posixOnly, (t) => {
  const h = host(t);
  // An account= of its own and groups=none: a lookup that read another copy of the list would give
  // the default account and the tier's group, and the drop-in would differ.
  h.write('users', 'gha-oss\ngx-app-own\n');
  h.write('isolated', `${ROW} account=gx-app-own groups=none\n`);
  assert.equal(h.apply().status, 0);
  const dropin = join(h.units, `${UNIT}.d`, '20-isolated.conf');
  const before = readFileSync(dropin, 'utf8');
  assert.match(before, /^User=gx-app-own$/m);
  assert.doesNotMatch(before, /^SupplementaryGroups=/m);
  for (const [why, path] of [['missing', join(h.root, 'none')], ['a directory where the file should be', h.units]]) {
    const calls = h.calls().length;
    const res = h.apply(`ISOLATED_FILE='${path}'`);
    assert.equal(res.status, 1, why);
    assert.match(res.stderr, /is missing or cannot be read; nothing was changed \(an empty file means no row is isolated\)/, why);
    assert.ok(existsSync(dropin) && readFileSync(dropin, 'utf8') === before, `${why}: the drop-in is untouched`);
    assert.equal(h.calls().length, calls, `${why}: nothing was called`);
  }
  // A regular file whose read fails partway.
  h.write('catfail', '');
  const before2 = h.calls().length;
  const partial = h.apply();
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /is missing or cannot be read; nothing was changed/);
  assert.equal(readFileSync(dropin, 'utf8'), before, 'a read that failed partway changes nothing');
  assert.equal(h.calls().length, before2);
  rmSync(join(h.root, 'catfail'));
  // The list replaced after the read, during the first row's turn: the run keeps reading the first copy.
  const swap = `eval "orig_unit_for() $(declare -f unit_for | tail -n +2)"
unit_for() { if [ ! -e '${h.root}/swapped' ]; then : > '${h.root}/swapped'; printf '%s\\n' '${ROW2} groups=none' > '${h.root}/isolated'; fi; orig_unit_for "$@"; }`;
  const swapped = h.apply(swap);
  assert.equal(swapped.status, 0, swapped.stdout + swapped.stderr);
  assert.ok(existsSync(join(h.root, 'swapped')) && readFileSync(join(h.root, 'isolated'), 'utf8') === `${ROW2} groups=none\n`, 'the list really was replaced during the run');
  assert.equal(readFileSync(dropin, 'utf8'), before, 'the row the first read listed keeps its isolation, its own account and no group: membership, account and groups all come from the first read');
  // Not left as it was by a hold: the row finished its turn as the first read's account.
  assert.match(swapped.stdout, /ok {6}gha-ephemeral@app-exec-e1\.service isolated as gx-app-own/);
  assert.doesNotMatch(swapped.stdout, /hold {4}gha-ephemeral@app-exec-e1/);
  assert.ok(!existsSync(join(h.units, `${UNIT2}.d`, '20-isolated.conf')), 'and a row only the new file lists is not isolated by this run');
  // An empty file that reads is no row isolated, and says so by taking the drop-in away.
  h.write('isolated', '');
  const empty = h.apply();
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /UNISOLATE gha-ephemeral@app-exec-e1\.service/);
});

const linuxOnly = { skip: process.platform !== 'linux' ? 'flock and stat -c are Linux\'s' : false };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('apply locks in a directory of its own account, 0700, and refuses one of another mode or a symlink', linuxOnly, (t) => {
  const h = host(t);
  const r = h.apply();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(statSync(join(h.root, 'lockdir')).mode & 0o777, 0o700);
  assert.ok(existsSync(join(h.root, 'lockdir', 'lock')));
  chmodSync(join(h.root, 'lockdir'), 0o755);
  const open = h.apply();
  assert.equal(open.status, 1);
  assert.match(open.stdout + open.stderr, /lockdir is not a directory of this account's own with mode 0700; nothing was changed/);
  // A symlink to a directory of the right mode is refused too.
  chmodSync(join(h.root, 'lockdir'), 0o700);
  renameSync(join(h.root, 'lockdir'), join(h.root, 'realdir'));
  symlinkSync(join(h.root, 'realdir'), join(h.root, 'lockdir'));
  const linked = h.apply();
  assert.equal(linked.status, 1);
  assert.match(linked.stdout + linked.stderr, /lockdir is not a directory of this account's own with mode 0700; nothing was changed/);
});

test('an apply waits for the one holding the lock, then reads the list as it is by then; one that waits too long changes nothing', linuxOnly, async (t) => {
  const h = host(t);
  mkdirSync(join(h.root, 'lockdir'), { mode: 0o700 });
  chmodSync(join(h.root, 'lockdir'), 0o700);
  const lock = join(h.root, 'lockdir', 'lock');
  const holder = spawn('flock', [lock, 'sleep', '3'], { stdio: 'ignore' });
  const held = new Promise((resolve) => holder.on('close', resolve));
  await sleep(500);
  const gaveUp = h.apply('GHA_APPLY_LOCK_WAIT=1; APPLY_LOCK_WAIT=1');
  assert.equal(gaveUp.status, 1);
  assert.match(gaveUp.stdout + gaveUp.stderr, /another apply holds \S+lockdir\/lock; nothing was changed/);
  assert.deepEqual(h.enabled(), [], 'nothing changed');
  // A second apply waits; the list changes while it waits, and it applies the list as changed.
  const later = h.applyLater();
  await sleep(500);
  h.write('users', `gha-oss\ngx-${ROW}\n`);
  h.write('isolated', `${ROW} groups=none\n`);
  await held;
  const done = await later;
  assert.equal(done.status, 0, done.out);
  assert.match(done.out, new RegExp(`ISOLATE ${reEscape(UNIT)} as gx-${ROW}`), 'it read the list after the lock');
});

test('one apply takes away the rule of a row taken off both lists, and of a row off the build lane, and keeps a build-lane row\'s', posixOnly, (t) => {
  const h = host(t);
  mkdirSync(join(h.root, 'rules'));
  // A row retired from the manifest and runners.isolated in the same change, a temporary file left
  // by an apply that stopped, and the rule of a row still listed with the key file's group.
  for (const f of ['retired-e1', '.retired-e1.Ab12Cd', ROW2]) writeFileSync(join(h.root, 'rules', f), 'example-org/old main build.yml\n');
  h.write('users', `gha-oss\ngx-${ROW2}\n`);
  h.write('isolated', `${ROW2} groups=gha-buildlane\n`);
  const r = h.apply();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /RULE- {3}\S+\/retired-e1: retired-e1 no longer has a workflow rule in the lists/);
  assert.ok(!existsSync(join(h.root, 'rules', 'retired-e1')), 'the retired row\'s rule is gone');
  assert.ok(!existsSync(join(h.root, 'rules', '.retired-e1.Ab12Cd')), 'and the stray temporary file');
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web main redline-build.yml\n', 'the build-lane row keeps a rule, its own');
  // A rule that cannot be removed fails apply.
  mkdirSync(join(h.root, 'rules', 'stuck-e1', 'inside'), { recursive: true });
  const stuck = h.apply();
  assert.equal(stuck.status, 1);
  assert.match(stuck.stdout, /ERR {5}\S+rules: its workflow rule \S+\/stuck-e1 could not be removed/);
});

test("a Redline row gets its repository's redline.yml on its dispatch= branch as its one job; one apply cannot give a rule fails apply, keeps its drop-in naming the missing rule, and stops nothing", posixOnly, (t) => {
  const h = host(t);
  mkdirSync(join(h.root, 'rules'));
  const manifest = readFileSync(join(h.root, 'manifest'), 'utf8');
  const redline = manifest.replace('self-hosted,web-exec ephemeral', 'self-hosted,Linux,X64,Redline ephemeral');
  h.write('manifest', redline);
  h.write('users', `gha-oss\ngx-${ROW2}\n`);
  const dropin = () => readFileSync(join(h.root, 'units', `${UNIT2}.d`, '20-isolated.conf'), 'utf8');
  const allow = `Environment=PITLANE_ROW_ALLOW_FILE=${join(h.root, 'rules', ROW2)}\n`;
  const failed = (r, why, label) => {
    assert.equal(r.status, 1, label);
    assert.match(r.stdout, why, label);
    assert.match(r.stdout, /ERR     \S+: .*its listener runs no job until that is fixed/, label);
    assert.ok(!existsSync(join(h.root, 'rules', ROW2)), `${label}: no rule`);
  };
  // Without the word, from a serving unit: apply fails, writes the drop-in naming the missing rule,
  // and stops nothing (the listener's own check keeps it from a job).
  h.write('enabled', `${UNIT2}\n`);
  h.write('active', `${UNIT2}\n`);
  h.write('isolated', `${ROW2} groups=gha-redline\n`);
  const mark = h.calls().length;
  failed(h.apply(), /a Redline row needs dispatch=/, 'no word');
  assert.ok(dropin().includes(allow), dropin());
  assert.doesNotMatch(h.calls().slice(mark), /systemctl (disable|stop) /, 'apply stops nothing');
  // In the keys' group without the label: the same.
  h.write('manifest', manifest);
  failed(h.apply(), /a Redline row needs dispatch=/, 'group, no label');
  // Unlabelled, groups=none, but its own account is in the keys' group on the host (the stand-in id
  // gives every known account the group 2000, made the keys' group here): a Redline row too.
  h.write('isolated', `${ROW2} groups=none\n`);
  failed(h.apply('REDLINE_GROUP=2000'), /a Redline row needs dispatch=/, 'its account in the group');
  h.write('isolated', `${ROW2} groups=none dispatch=main\n`);
  // (The other row's tier account is in that group too here, so only this row's own line is read.)
  assert.ok(!h.apply('REDLINE_GROUP=2000').stdout.includes(`ERR     ${UNIT2}`), 'and its word is taken');
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web main redline.yml\n');
  h.write('manifest', redline);
  // Its account also in the build lane's key group (the stand-in id's 2000, made that group here): no rule.
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=master\n`);
  failed(h.apply('BUILDLANE_GROUP=2000'), /its account gx-web-exec-e1 is in 2000/, 'both key groups');
  // A group lookup that prints and fails: no rule either.
  writeFileSync(join(h.root, 'idgnfail'), '');
  failed(h.apply(), /the groups of its account gx-web-exec-e1 cannot be read/, 'a failed lookup');
  rmSync(join(h.root, 'idgnfail'));
  // The word: its one rule, the drop-in names it.
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=master\n`);
  const r = h.apply();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web master redline.yml\n');
  assert.ok(dropin().includes(allow), dropin());
  // The metadata token's group, beside the keys' group, on a row with its rule only.
  assert.match(dropin(), /^SupplementaryGroups=gha-redline gha-redline-meta$/m);
  const again = h.apply();
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, /RULE|ERR/, 'a second apply leaves the rule as it is');
  // A rule changed under an unchanged drop-in (a new default branch) restarts the idle row, so its
  // listener verifies the new rule.
  // Clear any restart an earlier apply left pending, so only the rule change can queue one.
  assert.equal(h.apply('', '--restart-idle').status, 0);
  const before = h.calls().length;
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=main\n`);
  const moved = h.apply('', '--restart-idle');
  assert.equal(moved.status, 0, moved.stdout);
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web main redline.yml\n');
  assert.match(h.calls().slice(before), new RegExp(`systemctl restart ${UNIT2.replace(/[.@]/g, (c) => '\\' + c)}`));
  // And with no change, no restart.
  const still = h.calls().length;
  assert.equal(h.apply('', '--restart-idle').status, 0);
  assert.doesNotMatch(h.calls().slice(still), new RegExp(`systemctl restart ${UNIT2.replace(/[.@]/g, (c) => '\\' + c)}`));
  // A changed line that cannot be written (the sweep has taken the old one away by then) keeps the
  // row's restart: the apply that writes it has no old line to compare, and still restarts the row.
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=master\n`);
  const unwritten = h.apply('write_rule() { return 1; }', '--restart-idle');
  assert.equal(unwritten.status, 1, unwritten.stdout);
  assert.match(unwritten.stdout, /hold    \S+: its workflow rule \S+ could not be written/);
  assert.ok(!existsSync(join(h.root, 'rules', ROW2)), 'the old line is gone and the new one is not written');
  assert.ok(existsSync(join(h.root, 'lockdir', 'restart', UNIT2)), 'the restart is kept');
  const retried = h.calls().length;
  const written = h.apply('', '--restart-idle');
  assert.equal(written.status, 0, written.stdout);
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web master redline.yml\n');
  assert.match(h.calls().slice(retried), new RegExp(`systemctl restart ${UNIT2.replace(/[.@]/g, (c) => '\\' + c)}`));
  assert.ok(!existsSync(join(h.root, 'lockdir', 'restart', UNIT2)), 'and no longer kept');
  // A first rule that cannot be written keeps no restart: no running listener holds an older line.
  rmSync(join(h.root, 'rules', ROW2));
  const first = h.apply('write_rule() { return 1; }', '--restart-idle');
  assert.equal(first.status, 1, first.stdout);
  assert.ok(!existsSync(join(h.root, 'lockdir', 'restart', UNIT2)), 'a first rule keeps no restart');
  assert.equal(h.apply().status, 0);
  // A word apply cannot read, from the guarded row: the rule goes, the drop-in still names it.
  for (const [words, why] of [
    ['dispatch=', /dispatch= is not a branch name/],
    ['dispatch=master dispatch=main', /dispatch= is given 2 times/],
    ['dispatch=main..old', /dispatch=main\.\.old is not a branch name/],
    ['dispatch=release//2026', /is not a branch name/],
    ['dispatch=HEAD', /is not a branch name/],
    ['dispatch=-main', /is not a branch name/],
  ]) {
    h.write('isolated', `${ROW2} groups=gha-redline dispatch=master\n`);
    assert.equal(h.apply().status, 0, words);
    h.write('isolated', `${ROW2} groups=gha-redline ${words}\n`);
    failed(h.apply(), why, words);
    assert.ok(dropin().includes(allow), `the drop-in still names the rule (${words})`);
  }
  // A branch git takes that starts with an underscore is a branch.
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=_release/2026\n`);
  assert.equal(h.apply().status, 0);
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web _release/2026 redline.yml\n');
  // A rule that cannot be written (the rules directory is a file here) fails apply.
  rmSync(join(h.root, 'rules'), { recursive: true });
  writeFileSync(join(h.root, 'rules'), '');
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=main\n`);
  const nowrite = h.apply();
  assert.equal(nowrite.status, 1, nowrite.stdout);
  assert.match(nowrite.stdout, /hold    \S+: its workflow rule \S+ could not be written/);
  rmSync(join(h.root, 'rules'));
  mkdirSync(join(h.root, 'rules'));
  // A template it finds missing fails apply for a Redline row too.
  rmSync(join(h.root, 'units', 'gha-ephemeral@.service'));
  const notmpl = h.apply();
  assert.equal(notmpl.status, 1, notmpl.stdout);
  assert.match(notmpl.stdout, /MISSING template/);
  writeFileSync(join(h.root, 'units', 'gha-ephemeral@.service'), '# template\n');
  // Not a Redline row, a build-lane row, and an org row with the word.
  h.write('manifest', manifest);
  h.write('isolated', `${ROW2} groups=none dispatch=main\n`);
  failed(h.apply(), /dispatch= is for a Redline row/, 'no label, no group');
  h.write('manifest', redline);
  h.write('isolated', `${ROW2} groups=gha-buildlane dispatch=main\n`);
  failed(h.apply(), /a Redline row is given gha-buildlane/, 'build lane');
  const org = redline.replace(`${ROW2} repo:askalf/web`, `${ROW2} org:askalf`);
  h.write('manifest', org);
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=main\n`);
  failed(h.apply(), /a dispatch= row needs its repo: scope/, 'org row');
  // An org row without the word fails unless REDLINE_UNGUARDED_ROWS names it; then its drop-in marks
  // it. A repo row or a pool row named there still fails.
  h.write('isolated', `${ROW2} groups=gha-redline\n`);
  failed(h.apply(), /a Redline row needs dispatch=/, 'org row, not named');
  // The list names the row with its one org: the same row moved to another org is not the exception.
  failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:other-org'`), /a Redline row needs dispatch=/, 'named row, another org');
  const named = h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf'`);
  assert.equal(named.status, 0, named.stdout);
  assert.ok(dropin().includes('Environment=PITLANE_REDLINE_UNGUARDED=askalf\n'), dropin());
  assert.doesNotMatch(dropin(), /gha-redline-meta/, 'the org exception cannot read the metadata token');
  // Never on a build-lane or runas row.
  h.write('isolated', `${ROW2} groups=gha-buildlane\n`);
  failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf'`), /a Redline row is given gha-buildlane|is never a build-lane or runas row/, 'named org row, build lane');
  h.write('isolated', `${ROW2} groups=gha-redline runas=web\n`);
  failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf'`), /is never a build-lane or runas row/, 'named org row, upstream');
  h.write('isolated', `${ROW2} groups=gha-redline\n`);
  // The named org row with its account in the build lane's key group: no mark.
  failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf' BUILDLANE_GROUP=2000`), /its account gx-web-exec-e1 is in 2000/, 'named org row, both key groups');
  // Nor one whose account is in the metadata token's group (the stand-in id's 2000 made that group).
  failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf' REDLINE_META_GROUP=2000`), /never has an account in 2000/, 'named org row, metadata group');
  for (const [label, text] of [['repo row, named', redline], ['pool row, named', redline.replace(`${ROW2} repo:askalf/web`, `${ROW2} pool:askalf`)]]) {
    h.write('manifest', text);
    failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf'`), /a Redline row needs dispatch=/, label);
  }
  // The named org row must be isolated: its mark is in its drop-in.
  h.write('manifest', org);
  h.write('isolated', '');
  failed(h.apply(`REDLINE_UNGUARDED_ROWS='${ROW2}:askalf'`), /a Redline row needs dispatch=/, 'named org row, not isolated');
  // An ephemeral row whose persistent service is still installed is not reconciled, and apply fails.
  h.write('manifest', redline);
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=main\n`);
  const PERSIST = 'actions.runner.askalf-web.web-exec-e1.service';
  writeFileSync(join(h.root, 'units', PERSIST), '# persistent\n');
  const persisted = h.apply();
  assert.equal(persisted.status, 1, persisted.stdout);
  assert.match(persisted.stdout, /ERR     \S+: its persistent runner service is still installed \( actions\.runner\.askalf-web\.web-exec-e1\.service \); remove it/);
  rmSync(join(h.root, 'units', PERSIST));
  // Its unit file gone but its listener still running: still held. Once it is dead, the row goes on.
  h.write('listunits', `${PERSIST} loaded active running GitHub runner\n`);
  const live = h.apply();
  assert.equal(live.status, 1, live.stdout);
  assert.match(live.stdout, /its persistent runner service is still installed \( actions\.runner\.askalf-web\.web-exec-e1\.service \(running\) \)/);
  h.write('listunits', `${PERSIST} not-found inactive dead GitHub runner\n`);
  assert.doesNotMatch(h.apply().stdout, /persistent runner service/, 'a dead unit no longer holds the row');
  rmSync(join(h.root, 'listunits'));
  // A manager that cannot list its units holds the row too.
  writeFileSync(join(h.root, 'listfail'), '');
  const nolist = h.apply();
  assert.equal(nolist.status, 1, nolist.stdout);
  assert.match(nolist.stdout, /systemd could not list its units/);
  rmSync(join(h.root, 'listfail'));
  // A managed Redline row: apply fails and does not reconcile it (its persistent service is left as it is).
  h.write('manifest', redline.replace(/(self-hosted,Linux,X64,Redline) ephemeral/, '$1 managed'));
  h.write('isolated', `${ROW2} groups=gha-redline dispatch=main\n`);
  const managed = h.apply();
  assert.equal(managed.status, 1, managed.stdout);
  assert.match(managed.stdout, /ERR     \S+: a Redline row runs only as an ephemeral row; take it out of the manifest or make it ephemeral/);
  // register configures no Redline row, before anything is set up.
  const reg = h.apply(`register '${ROW2}' </dev/null`);
  assert.notEqual(reg.status, 0);
  assert.match(reg.stdout + reg.stderr, /is a Redline row, which runs only as an ephemeral row; register configures none/);
  // Nor a managed row without the label whose account is in the metadata token's group alone.
  h.write('manifest', manifest.replace(/(self-hosted,web-exec) ephemeral/, '$1 managed'));
  const regMeta = h.apply(`REDLINE_META_GROUP=2000; register '${ROW2}' </dev/null`);
  assert.notEqual(regMeta.status, 0);
  assert.match(regMeta.stdout + regMeta.stderr, /is a Redline row, which runs only as an ephemeral row; register configures none/);
});

test('a probe row\'s rule is the host\'s list\'s lines for its repository: written, rewritten when the list changes, and gone with the row held when the list has none', posixOnly, (t) => {
  const h = host(t);
  h.write('users', `gha-oss\ngx-${ROW2}\n`);
  h.write('isolated', `${ROW2} groups=gha-probe\n`);
  const allow = `PROBE_ALLOW='${join(h.root, 'allow')}'`;
  const rule = () => readFileSync(join(h.root, 'rules', ROW2), 'utf8');
  // The lines of its repository alone, as the guard reads a line, in the list's order, none twice.
  h.write('allow', [
    '# the host\'s workflows',
    'askalf/app main deploy.yml',
    'askalf/web main probe-a.yml   # a comment after it',
    '  askalf/web   next   probe-b.yml',
    'askalf/web main probe-a.yml',
    'askalf/web main redline.yml',
    'askalf/web main probe-c.yml extra',
    'askalf/web main probe-d.yml\r',
    'askalf/web ma!n probe-e.yml',
    'askalf/web main probe-f.txt',
    'askalf/website main probe-g.yml',
    '',
  ].join('\n'));
  const first = h.apply(allow);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /RULE {4}\S+\/web-exec-e1 for web-exec-e1/);
  assert.equal(rule(), 'askalf/web main probe-a.yml\naskalf/web next probe-b.yml\n');
  assert.equal(readFileSync(join(h.root, `group-of-${ROW2}`), 'utf8'), `gx-${ROW2}`, 'its account\'s group alone reads it');
  assert.match(readFileSync(join(h.units, `${UNIT2}.d`, '20-isolated.conf'), 'utf8'), /^SupplementaryGroups=gha-probe$/m);
  assert.ok(h.enabled().includes(UNIT2));
  const again = h.apply(allow);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, /RULE/, 'an unchanged rule is neither removed nor written again');
  // The list gains a line of its repository: the rule is written again with it.
  h.write('allow', 'askalf/web main probe-a.yml\naskalf/web next probe-b.yml\naskalf/web main probe-h.yaml\n');
  const more = h.apply(allow);
  assert.equal(more.status, 0, more.stdout + more.stderr);
  assert.equal(rule(), 'askalf/web main probe-a.yml\naskalf/web next probe-b.yml\naskalf/web main probe-h.yaml\n');
  // No line of its repository, no list, or a list that is a link: the rule goes and the row is held.
  for (const [what, set] of [
    ['no line of its repository', () => h.write('allow', 'askalf/app main deploy.yml\n')],
    ['no list', () => rmSync(join(h.root, 'allow'))],
    ['a linked list', () => { rmSync(join(h.root, 'allow')); h.write('real-allow', 'askalf/web main probe-a.yml\n'); symlinkSync(join(h.root, 'real-allow'), join(h.root, 'allow')); }],
  ]) {
    set();
    const held = h.apply(allow);
    assert.match(held.stdout, /hold {4}\S+: a probe row needs a line of its repository in \S+ for its workflow guard/, what);
    assert.ok(!existsSync(join(h.root, 'rules', ROW2)), `${what}: the rule is gone`);
    rmSync(join(h.root, 'allow'), { force: true });
    h.write('allow', 'askalf/web main probe-a.yml\n');
    assert.equal(h.apply(allow).status, 0, `${what}: back with a line`);
    assert.equal(rule(), 'askalf/web main probe-a.yml\n', what);
  }
  // Out of a repo: scope: held, with no rule.
  const manifest = readFileSync(join(h.root, 'manifest'), 'utf8');
  h.write('manifest', manifest.replace(`${ROW2} repo:askalf/web`, `${ROW2} org:askalf`));
  const scoped = h.apply(allow);
  assert.match(scoped.stdout, /RULE- {3}\S+\/web-exec-e1: web-exec-e1 no longer has a workflow rule in the lists[\s\S]*hold {4}\S+: a probe row needs its repo: scope/);
  assert.ok(!existsSync(join(h.root, 'rules', ROW2)));
});

test('a live build-lane row loses its rule when its scope stops being one repository, or its manifest line goes, and keeps it while both lists still give it', posixOnly, (t) => {
  const h = host(t);
  h.write('users', `gha-oss\ngx-${ROW2}\n`);
  h.write('active', `${UNIT2}\n`);
  // groups=gha-runas without the runas word: the sweep and the row's turn agree it is a build-lane row.
  h.write('isolated', `${ROW2} groups=gha-runas\n`);
  const first = h.apply();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web main redline-build.yml\n');
  const again = h.apply();
  assert.equal(again.status, 0);
  assert.doesNotMatch(again.stdout, /RULE/, 'an unchanged rule is neither removed nor written again');
  // Only its group changed: taken away, then written as the lists give it.
  h.write(`group-of-${ROW2}`, 'gx-other');
  const regrouped = h.apply();
  assert.match(regrouped.stdout, /RULE- {3}\S+\/web-exec-e1: web-exec-e1 holds a rule the lists no longer give it/);
  assert.equal(readFileSync(join(h.root, `group-of-${ROW2}`), 'utf8'), `gx-${ROW2}`, 'written again with the row account\'s group, by its chown');
  assert.doesNotMatch(h.apply().stdout, /RULE/, 'and left alone again once it is the lists\' own');
  // Out of a repo: scope, the isolation line kept: the rule goes before the row's turn holds it.
  const manifest = readFileSync(join(h.root, 'manifest'), 'utf8');
  h.write('manifest', manifest.replace(`${ROW2} repo:askalf/web`, `${ROW2} org:askalf`));
  const scoped = h.apply();
  assert.match(scoped.stdout, /RULE- {3}\S+\/web-exec-e1: web-exec-e1 no longer has a workflow rule in the lists[\s\S]*hold {4}\S+: a build-lane row needs its repo: scope/);
  assert.ok(!existsSync(join(h.root, 'rules', ROW2)));
  // Back on its repository, then off the manifest alone: the rule goes again.
  h.write('manifest', manifest);
  assert.equal(h.apply().status, 0);
  assert.ok(existsSync(join(h.root, 'rules', ROW2)));
  h.write('manifest', manifest.split('\n').filter((l) => !l.startsWith(`${ROW2} `)).join('\n'));
  const dropped = h.apply();
  assert.match(dropped.stdout, /RULE- {3}\S+\/web-exec-e1: web-exec-e1 no longer has a workflow rule in the lists/);
  assert.ok(!existsSync(join(h.root, 'rules', ROW2)));
  // A rule of another repository than the lists give: taken away, then written as theirs.
  h.write('manifest', manifest);
  writeFileSync(join(h.root, 'rules', ROW2), 'example-org/other main build.yml\n');
  const other = h.apply();
  assert.match(other.stdout, /RULE- {3}\S+\/web-exec-e1: web-exec-e1 holds a rule the lists no longer give it/);
  assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web main redline-build.yml\n');
  // Good rows followed by a bad one: nothing changes, neither a rule nor a row.
  const enabledBefore = h.enabled();
  h.write('manifest', `${manifest}bad row\n`);
  h.write('isolated', '');
  const bad = h.apply();
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /the manifest \S+ could not be read whole; nothing was changed/);
  assert.ok(existsSync(join(h.root, 'rules', ROW2)), 'no rule removed on a bad read');
  assert.deepEqual(h.enabled(), enabledBefore, 'and no row changed');
  assert.doesNotMatch(bad.stdout, /UNISOLATE|RULE-/);
  // A rule whose bytes differ only past its line (no final newline, or a blank line after it) is not the lists' one.
  h.write('manifest', manifest);
  h.write('isolated', `${ROW2} groups=gha-runas\n`);
  for (const text of ['askalf/web main redline-build.yml', 'askalf/web main redline-build.yml\n\n']) {
    writeFileSync(join(h.root, 'rules', ROW2), text);
    const r = h.apply();
    assert.match(r.stdout, /RULE- {3}\S+\/web-exec-e1: web-exec-e1 holds a rule the lists no longer give it/, JSON.stringify(text));
    assert.equal(readFileSync(join(h.root, 'rules', ROW2), 'utf8'), 'askalf/web main redline-build.yml\n');
  }
});
