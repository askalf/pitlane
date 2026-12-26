// node --test runners/gha-runners-apply.test.mjs
// token_sees from gha-runners-apply.sh, run against a stub `gh` on PATH: no network, no real token.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(join(HERE, 'gha-runners-apply.sh'), 'utf8');
const fn = (re) => {
  const m = re.exec(SCRIPT);
  assert.ok(m, `not found: ${re}`);
  return m[0];
};
const PIECES = [
  fn(/^scope_kind\(\).*$/m),
  fn(/^scope_target\(\).*$/m),
  fn(/^scope_app_token\(\) \{[\s\S]*?^\}$/m),
  fn(/^declare -A TOKEN_SEES=\(\)$/m),
  fn(/^token_sees\(\) \{[\s\S]*?^\}$/m),
].join('\n');

const SECRET = 'ghp_TESTSECRETVALUE0123456789';

/** Run token_sees for `scopes` in order with a gh stub that answers `ghOut` and exit `ghCode`; returns the codes and what gh saw. */
function run({ scopes, envText, ghOut, ghCode, app }) {
  const dir = mkdtempSync(join(tmpdir(), 'tokcheck-'));
  const env = join(dir, 'gha-repo.env');
  writeFileSync(env, envText);
  const calls = join(dir, 'calls.txt');
  const gh = join(dir, 'gh');
  writeFileSync(gh, `#!/usr/bin/env bash\nprintf 'ARGS:%s\\nTOKENENV:%s\\n' "$*" "\${GH_TOKEN:+set}" >> '${calls.replace(/\\/g, '/')}'\nprintf '%s\\n' '${ghOut}'\nexit ${ghCode}\n`, { mode: 0o755 });
  // The runner App's token helper: a stub that prints `app.token` and exits `app.code`, or none at all.
  const appCmd = join(dir, app ? 'gha-app-token.sh' : 'no-app').replace(/\\/g, '/');
  if (app) writeFileSync(appCmd, `#!/usr/bin/env bash\nprintf 'APP:%s\\n' "$*" >> '${calls.replace(/\\/g, '/')}'\nprintf '%s' '${app.token}'\nexit ${app.code}\n`, { mode: 0o755 });
  const driver = `${PIECES}\nfor s in ${scopes.map((s) => `'${s}'`).join(' ')}; do rc=0; token_sees "$s" '${env.replace(/\\/g, '/')}' || rc=$?; echo "$s=$rc"; done\n`;
  const r = spawnSync('bash', ['-c', driver], { env: { ...process.env, PATH: `${dir.replace(/\\/g, '/')}:${process.env.PATH}`, GHA_APP_TOKEN: appCmd }, encoding: 'utf8' });
  let called = '';
  try { called = readFileSync(calls, 'utf8'); } catch { /* gh never ran */ }
  return { out: r.stdout.trim().split('\n'), err: r.stderr, called };
}

const ENV = `GH_REPO_RUNNER_TOKEN="${SECRET}"\n`;

test('a token that can list the repository\'s runners sees it', () => {
  const r = run({ scopes: ['repo:askalf/pitlane'], envText: ENV, ghOut: '3', ghCode: 0 });
  assert.deepEqual(r.out, ['repo:askalf/pitlane=0']);
  assert.match(r.called, /ARGS:api repos\/askalf\/pitlane\/actions\/runners/);
});

test('a 404 or 403 means the token does not cover the repository', () => {
  assert.deepEqual(run({ scopes: ['repo:askalf/pitlane'], envText: ENV, ghOut: 'gh: Not Found (HTTP 404)', ghCode: 1 }).out, ['repo:askalf/pitlane=1']);
  assert.deepEqual(run({ scopes: ['repo:askalf/pitlane'], envText: ENV, ghOut: 'gh: Resource not accessible by personal access token (HTTP 403)', ghCode: 1 }).out, ['repo:askalf/pitlane=1']);
});

test('a rate limit or an unreadable error is not a reason to hold a row', () => {
  assert.deepEqual(run({ scopes: ['repo:askalf/pitlane'], envText: ENV, ghOut: 'gh: API rate limit exceeded (HTTP 403)', ghCode: 1 }).out, ['repo:askalf/pitlane=2']);
  assert.deepEqual(run({ scopes: ['repo:askalf/pitlane'], envText: ENV, ghOut: 'dial tcp: i/o timeout', ghCode: 1 }).out, ['repo:askalf/pitlane=2']);
});

test('a missing token key holds the row without calling GitHub; an unknown scope is not checked', () => {
  const r = run({ scopes: ['repo:askalf/pitlane'], envText: 'OTHER=1\n', ghOut: '3', ghCode: 0 });
  assert.deepEqual(r.out, ['repo:askalf/pitlane=1']);
  assert.equal(r.called, '');
  assert.deepEqual(run({ scopes: ['host:x'], envText: ENV, ghOut: '3', ghCode: 0 }).out, ['host:x=2']);
});

test('one GitHub call per scope per run, and the token is in the environment, never an argument', () => {
  const r = run({ scopes: ['repo:askalf/pitlane', 'repo:askalf/pitlane', 'repo:askalf/dario'], envText: ENV, ghOut: '3', ghCode: 0 });
  assert.deepEqual(r.out, ['repo:askalf/pitlane=0', 'repo:askalf/pitlane=0', 'repo:askalf/dario=0']);
  assert.equal((r.called.match(/^ARGS:/gm) ?? []).length, 2);
  assert.equal(r.called.includes(SECRET), false, 'the token appeared in gh\'s arguments');
  assert.equal((r.called.match(/TOKENENV:set/g) ?? []).length, 2);
});

test('the runner App is asked first, narrowed like the mint step, so a repository missing from the token file is seen', () => {
  const r = run({ scopes: ['repo:askalf/shop'], envText: 'OTHER=1\n', ghOut: '0', ghCode: 0, app: { token: 'ghs_APPTOKEN', code: 0 } });
  assert.deepEqual(r.out, ['repo:askalf/shop=0']);
  assert.match(r.called, /APP:askalf shop administration=write/);
  assert.equal(r.called.includes('ghs_APPTOKEN'), false, 'the App token appeared in gh\'s arguments');
});

test('an App that is not configured or not installed falls back to the token file', () => {
  for (const code of [3, 4]) {
    const r = run({ scopes: ['repo:askalf/pitlane'], envText: ENV, ghOut: '3', ghCode: 0, app: { token: '', code } });
    assert.deepEqual(r.out, ['repo:askalf/pitlane=0']);
    assert.match(r.called, /TOKENENV:set/);
  }
  const none = run({ scopes: ['repo:askalf/pitlane'], envText: 'OTHER=1\n', ghOut: '3', ghCode: 0, app: { token: '', code: 4 } });
  assert.deepEqual(none.out, ['repo:askalf/pitlane=1']);
});

test('a pool scope is seen without asking GitHub: it registers in the owner\'s repositories, each checked through its own rows', () => {
  const r = run({ scopes: ['pool:askalf'], envText: ENV, ghOut: '3', ghCode: 0 });
  assert.deepEqual(r.out, ['pool:askalf=0']);
  assert.equal(r.called, '');
});

test('an org row asks the App for the org\'s self-hosted runners', () => {
  const r = run({ scopes: ['org:sprayberry-code'], envText: '', ghOut: '1', ghCode: 0, app: { token: 'ghs_APPTOKEN', code: 0 } });
  assert.deepEqual(r.out, ['org:sprayberry-code=0']);
  assert.match(r.called, /APP:sprayberry-code - organization_self_hosted_runners=write/);
});

// ── status_token: the token `status` reads a scope's registrations with ──
const STATUS_PIECES = [
  fn(/^scope_kind\(\).*$/m),
  fn(/^scope_target\(\).*$/m),
  fn(/^scope_app_token\(\) \{[\s\S]*?^\}$/m),
  fn(/^status_token\(\) \{[\s\S]*?^\}$/m),
].join('\n');

/** status_token for `scope`, with `fileText` as the token file, GH_TOKEN as `ghToken`, and an App stub as in run(). */
function statusToken({ scope, fileText, ghToken, app }) {
  const dir = mkdtempSync(join(tmpdir(), 'statustok-'));
  const file = join(dir, 'token.env').replace(/\\/g, '/');
  writeFileSync(file, fileText);
  const calls = join(dir, 'calls.txt').replace(/\\/g, '/');
  const appCmd = join(dir, app ? 'gha-app-token.sh' : 'no-app').replace(/\\/g, '/');
  if (app) writeFileSync(appCmd, `#!/usr/bin/env bash\nprintf 'APP:%s\\n' "$*" >> '${calls}'\nprintf '%s' '${app.token}'\nexit ${app.code}\n`, { mode: 0o755 });
  const env = { ...process.env, GHA_APP_TOKEN: appCmd };
  delete env.GH_TOKEN;
  if (ghToken) env.GH_TOKEN = ghToken;
  const r = spawnSync('bash', ['-c', `set -euo pipefail\n${STATUS_PIECES}\nstatus_token '${scope}' '${file}'; echo "|rc=$?"`], { env, encoding: 'utf8' });
  let called = '';
  try { called = readFileSync(calls, 'utf8'); } catch { /* the App was not asked */ }
  return { out: r.stdout, called };
}

test('status reads each scope with GH_TOKEN when set, else the runner App\'s token, else GITHUB_TOKEN in the token file', () => {
  const file = 'GITHUB_TOKEN="ghp_FILE"\n';
  const app = { token: 'ghs_APP', code: 0 };
  assert.equal(statusToken({ scope: 'repo:askalf/ci', fileText: file, ghToken: 'ghp_ENV', app }).out, 'ghp_ENV|rc=0\n');
  const viaApp = statusToken({ scope: 'repo:askalf/ci', fileText: file, app });
  assert.equal(viaApp.out, 'ghs_APP|rc=0\n');
  assert.match(viaApp.called, /APP:askalf ci administration=write/);
  const org = statusToken({ scope: 'org:sprayberry-code', fileText: file, app });
  assert.equal(org.out, 'ghs_APP|rc=0\n');
  assert.match(org.called, /APP:sprayberry-code - organization_self_hosted_runners=write/);
  for (const code of [3, 4, 1]) assert.equal(statusToken({ scope: 'repo:askalf/ci', fileText: file, app: { token: '', code } }).out, 'ghp_FILE|rc=0\n', `App exit ${code}: the token file`);
  assert.equal(statusToken({ scope: 'repo:askalf/ci', fileText: file }).out, 'ghp_FILE|rc=0\n', 'no App helper on the host: the token file');
  assert.equal(statusToken({ scope: 'repo:askalf/ci', fileText: '#GITHUB_TOKEN=x\n', app: { token: '', code: 4 } }).out, '|rc=0\n', 'neither: nothing, and the row shows -');
});

test('status gives a pool scope no token: it has no list of its own', () => {
  const r = statusToken({ scope: 'pool:askalf', fileText: 'GITHUB_TOKEN=ghp_FILE\n', ghToken: 'ghp_ENV', app: { token: 'ghs_APP', code: 0 } });
  assert.equal(r.out, '|rc=0\n');
  assert.equal(r.called, '');
});

// ── pool_of / template_for / unit_for: which template a row's account picks ──
const TEMPLATE_PIECES = [
  fn(/^die\(\).*$/m),
  fn(/^scope_kind\(\).*$/m),
  fn(/^scope_target\(\).*$/m),
  fn(/^pool_of\(\) \{[\s\S]*?^\}$/m),
  fn(/^EPHEMERAL_TEMPLATES=.*$/m),
  fn(/^template_for\(\) \{[\s\S]*?^\}$/m),
  fn(/^unit_for\(\) \{[\s\S]*?^\}$/m),
].join('\n');

/** Run one of the pure mapping functions and return stdout, stderr and the exit code. */
function map(call) {
  const r = spawnSync('bash', ['-c', `${TEMPLATE_PIECES}\n${call}\n`], { encoding: 'utf8' });
  return { out: r.stdout.trim(), err: r.stderr.trim(), code: r.status };
}

test('each account picks its template; root is the build tier', () => {
  assert.equal(map('pool_of gha-oss').out, 'exec');
  assert.equal(map('pool_of gha-oss-read').out, 'read');
  assert.equal(map('pool_of gha-redline').out, 'redline');
  assert.equal(map('pool_of gha-exec').out, 'first-party');
  assert.equal(map('pool_of root').out, 'build');
  assert.equal(map('template_for gha-exec').out, 'gha-ephemeral-first-party@');
  assert.equal(map('template_for root').out, 'gha-ephemeral-build@');
});

test('an account with no template stops apply instead of guessing one', () => {
  const r = map('pool_of gha-nobody');
  assert.equal(r.code, 1);
  assert.match(r.err, /no ephemeral template for account gha-nobody/);
});

test('a root ephemeral row is a build-template instance; an adopted root row keeps its own unit name', () => {
  assert.equal(map('unit_for app-build-e1 repo:askalf/app ephemeral root').out, 'gha-ephemeral-build@app-build-e1.service');
  assert.equal(map('unit_for host-ops repo:askalf/shop adopt root').out, 'actions.runner.askalf-shop.host-ops.service');
});

test('the build template is in the retire list, so a row that leaves root loses its old unit', () => {
  assert.match(map('printf %s "$EPHEMERAL_TEMPLATES"').out, /(^| )gha-ephemeral-build@( |$)/);
});

test('the upstream write account has its own template, in the retire list, and is no other tier', () => {
  assert.equal(map('pool_of gha-oss-write').out, 'write');
  assert.equal(map('template_for gha-oss-write').out, 'gha-ephemeral-write@');
  assert.equal(map('unit_for oss-write-1 org:sprayberry-code ephemeral gha-oss-write').out, 'gha-ephemeral-write@oss-write-1.service');
  assert.match(map('printf %s "$EPHEMERAL_TEMPLATES"').out, /(^| )gha-ephemeral-write@( |$)/);
  const unit = readFileSync(join(HERE, 'gha-ephemeral-write@.service'), 'utf8');
  assert.match(unit, /^User=gha-oss-write$/m);
  assert.match(unit, /^Group=gha-oss-write$/m);
  assert.match(unit, /^Slice=gha-read\.slice$/m);
  assert.doesNotMatch(unit, /toolcache-(read|exec)/, 'a tool cache of its own');
});

test('apply holds a root row that runners.isolated names instead of isolating it', () => {
  assert.match(SCRIPT, /\[ "\$user" = root \] && is_isolated "\$name"[\s\S]{0,200}cannot be isolated/);
});

// ── the instance directory's group: the row's own account where the row is isolated ──
test('instance_dir_group is the isolated account when the row is listed and the account exists, else the tier account; bootstrap and apply set it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isodir-'));
  const listed = join(dir, 'runners.isolated').replace(/\\/g, '/');
  writeFileSync(listed, '# isolated rows\nci-exec-e1\npool-e12 groups=none\n');
  const pieces = [fn(/^isolated_text\(\) \{[\s\S]*?^\}$/m), fn(/^is_isolated\(\) \{[\s\S]*?^\}$/m), fn(/^isolated_account\(\) \{[\s\S]*?^\}$/m), fn(/^instance_dir_group\(\) \{[\s\S]*?^\}$/m)].join('\n');
  const driver = `${pieces}\nISOLATED_FILE='${listed}'\nid() { [ "$1" = gx-ci-exec-e1 ]; }\nfor r in ci-exec-e1 pool-e12 dario-exec-e1; do printf '%s=%s\\n' "$r" "$(instance_dir_group "$r" gha-exec)"; done\n`;
  const r = spawnSync('bash', ['-c', driver], { encoding: 'utf8' });
  assert.deepEqual(r.stdout.trim().split('\n'), ['ci-exec-e1=gx-ci-exec-e1', 'pool-e12=gha-exec', 'dario-exec-e1=gha-exec'], r.stderr);
  assert.match(SCRIPT, /grp=\$\(instance_dir_group "\$name" "\$user"\)\n\s*if \[ "\$\(stat -c %G "\$dir" 2>\/dev\/null\)" = "\$grp" \] \|\| moves_now "\$\(unit_for "\$name" "\$scope" "\$rmode" "\$user"\)" "\$grp" "\$dir"; then\n\s*chown "root:\$grp" "\$dir"\n\s*fi\n\s*chmod 1770 "\$dir"/, 'bootstrap gives a new or reset directory the row\'s group, and waits while the unit still runs as the other account');
  assert.match(SCRIPT, /\[ "\$\(stat -c %G "\$dir" 2>\/dev\/null\)" != "\$acct" \][\s\S]{0,240}chown "root:\$acct" "\$dir"/, 'apply moves an existing directory to the isolated account');
  assert.match(SCRIPT, /UNISOLATE[\s\S]{0,200}chown "root:\$tier_user" "\$dir"/, 'a row leaving the list goes back to the tier account');
});

/** install_pinned for 9.9.9 with a tarball holding `files`; curl copies it, chown is a no-op. `before` runs first; `unpack` replaces tar. */
function install({ files = { 'bin/Runner.Listener': '#!/bin/sh\n', 'run.sh': '#!/bin/sh\n' }, before = '', unpack = '', lock = ':' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'install-')).replace(/\\/g, '/');
  const body = [
    'set -euo pipefail',
    `cd '${dir}'; mkdir -p src/bin root`,
    ...Object.entries(files).map(([name, text]) => `printf '%s' '${text}' > 'src/${name}'; chmod 755 'src/${name}'`),
    'command tar -czf good.tgz -C src .',
    'printf \'9.9.9 %s\\n\' "$(sha256sum good.tgz | cut -d" " -f1)" > pin',
    'log() { printf \'%s\\n\' "$*"; }', fn(/^die\(\) .*$/m), 'chown() { :; }; ln() { :; }',
    'curl() { cp good.tgz "$3"; }',
    // A row that starts once the files are out and before install_pinned goes on would find what is in the version's place.
    `tar() { ${unpack || 'command tar "$@"'}; [ ! -e root/9.9.9/bin/Runner.Listener ] || echo "in place before it was whole"; }`,
    `flock() { ${lock}; }`, 'lock_dir() { mkdir -p locks; }; APPLY_LOCK_DIR=locks; APPLY_LOCK_WAIT=30',
    'INSTALL_ROOT=root; VERSION_FILE=pin', fn(/^pinned\(\) \{[\s\S]*?^\}$/m), fn(/^install_pinned\(\) \{[\s\S]*?^\}$/m), fn(/^unpack_pinned\(\) \{[\s\S]*?^\}$/m),
    before, 'install_pinned',
  ].join('\n');
  const r = spawnSync('bash', ['-c', body], { encoding: 'utf8', timeout: 60000 });
  const ls = spawnSync('bash', ['-c', `cd '${dir}/root' && find . -mindepth 1 | sort`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  return { status: r.status, out: r.stdout, err: r.stderr, ls };
}

test('a new runner version appears whole: nothing is in its place while it unpacks, and nothing is left beside it', () => {
  const r = install();
  assert.equal(r.status, 0, r.err);
  assert.doesNotMatch(r.out, /in place before/);
  assert.deepEqual(r.ls, ['./9.9.9', './9.9.9/bin', './9.9.9/bin/Runner.Listener', './9.9.9/run.sh']);
});

test('an unpack that fails, or brings no listener, changes nothing and says so', () => {
  for (const o of [{ unpack: 'command tar "$@"; return 1' }, { files: { 'run.sh': 'x' } }]) {
    const r = install(o);
    assert.equal(r.status, 1);
    assert.match(r.err, /runner 9\.9\.9 could not be unpacked; nothing changed/);
    assert.deepEqual(r.ls, []);
  }
});

test('a version left without its listener by an unpack that was cut short is replaced; an installed one is not touched', () => {
  assert.deepEqual(install({ before: 'mkdir -p root/9.9.9/externals; touch root/9.9.9/externals/half' }).ls, ['./9.9.9', './9.9.9/bin', './9.9.9/bin/Runner.Listener', './9.9.9/run.sh']);
  const kept = install({ before: 'mkdir -p root/9.9.9/bin; cp src/run.sh root/9.9.9/bin/Runner.Listener' });
  assert.match(kept.out, /runner 9\.9\.9 installed/);
  assert.deepEqual(kept.ls, ['./9.9.9', './9.9.9/bin', './9.9.9/bin/Runner.Listener']);
});

test('a command that fails inside the install ends it, and nothing after it runs', () => {
  const r = install({ before: 'mktemp() { return 1; }; curl() { echo "downloaded to $3"; }' });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.out, /downloaded|LINK/);
  assert.deepEqual(r.ls, []);
});

test('an install that waited for another one finds it done, downloads nothing and leaves it alone', () => {
  const r = install({ lock: 'mkdir -p root/9.9.9/bin; cp src/run.sh root/9.9.9/bin/Runner.Listener; touch root/9.9.9/theirs', before: 'curl() { echo downloaded; }' });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /installed by another run/);
  assert.doesNotMatch(r.out, /downloaded/);
  assert.deepEqual(r.ls, ['./9.9.9', './9.9.9/bin', './9.9.9/bin/Runner.Listener', './9.9.9/theirs']);
});

const hasFlock = spawnSync('bash', ['-c', 'command -v flock'], { encoding: 'utf8' }).status === 0;
test('two installs at once: one unpacks, the other waits for it, and the version is never taken away', { skip: hasFlock ? false : 'no flock here' }, () => {
  const r = install({ lock: 'command flock "$@"', unpack: 'sleep 1; command tar "$@"', before: [
    'install_pinned > first.txt 2>&1 & a=$!; install_pinned > second.txt 2>&1 & b=$!',
    // From the moment it is there, it stays there.
    'for i in $(seq 500); do [ ! -x root/9.9.9/bin/Runner.Listener ] || break; sleep 0.02; done; for i in $(seq 60); do [ -x root/9.9.9/bin/Runner.Listener ] || echo "taken away"; sleep 0.02; done',
    'ra=0; wait $a || ra=$?; rb=0; wait $b || rb=$?; cat first.txt second.txt; [ "$ra $rb" = "0 0" ]',
  ].join('\n') });
  assert.equal(r.status, 0, r.err);
  assert.doesNotMatch(r.out, /taken away/);
  assert.deepEqual([r.out.match(/INSTALL runner/g)?.length, r.out.match(/installed by another run/g)?.length], [1, 1]);
});

test('a row whose pinned version is not installed runs the one it has, if that is installed, and its layout is left alone', () => {
  const mint = readFileSync(join(HERE, 'gha-ephemeral-mint.sh'), 'utf8');
  // From the row's version to the end of the layout, as the mint step runs it.
  const piece = mint.slice(mint.indexOf('row_version() {'), mint.indexOf('# The copy must still be root'));
  assert.ok(piece.includes('cp -a "$INSTALL_ROOT/$ver/bin" "$dir/bin"'));
  /** One pass with `installed` versions, a row marked `row`, and `during` run as soon as the row's version is chosen. */
  const cycle = (installed, row, during = ':') => {
    const at = mkdtempSync(join(tmpdir(), 'pinned-')).replace(/\\/g, '/');
    const put = (v) => `mkdir -p root/${v}/bin root/${v}/externals; printf '#!/bin/sh\\n#${v}\\n' > root/${v}/bin/Runner.Listener; printf x > root/${v}/run.sh; printf x > root/${v}/a.template; chmod 755 root/${v}/bin/Runner.Listener`;
    const lay = (v) => `rm -rf row/bin row/externals; cp -a root/${v}/bin root/${v}/externals row/; printf '%s link\\n' ${v} > row/.pinned`;
    const body = ['set -Eeuo pipefail', `cd '${at}'; mkdir row`, ...installed.map(put), row === null ? ':' : (/^[\d.]+$/.test(row) && installed.includes(row) ? lay(row) : `printf '%s\\n' '${row}' > row/.pinned`),
      'INSTALL_ROOT=root; dir=row; pin=2.0.0; chown() { :; }; fail() { echo "FAIL $*"; exit 255; }', `log() { echo "$*"; case "$*" in "runner 2.0.0 is pinned"*) ${during.replace('PUT', put('2.0.0')).replace('LAY', lay('2.0.0'))} ;; esac; }`,
      piece, 'echo "runs $(tail -n 1 row/bin/Runner.Listener | tr -d "#") marked $(cat row/.pinned)"'].join('\n');
    const r = spawnSync('bash', ['-c', body], { encoding: 'utf8' });
    return r.stdout.trim().split('\n').at(-1) || r.stderr;
  };
  assert.equal(cycle(['1.0.0', '2.0.0'], '1.0.0'), 'runs 2.0.0 marked 2.0.0 copy');
  assert.equal(cycle(['1.0.0'], '1.0.0'), 'runs 1.0.0 marked 1.0.0 link', 'the pin is ahead of the install');
  assert.equal(cycle(['1.0.0'], '1.0.0', 'PUT; LAY'), 'runs 2.0.0 marked 2.0.0 link', 'an upgrade that finished meanwhile is not undone');
  for (const row of ['1.0.0', '../root/1.0.0 link', null]) {
    assert.match(cycle(row === '1.0.0' ? [] : ['1.0.0'], row), /^FAIL pinned runner 2\.0\.0 not installed/, String(row));
  }
});

test('upgrade restarts the idle rows without waiting for any of them, and leaves a busy one and a stopped one', () => {
  const body = ['set -euo pipefail', 'install_pinned() { :; }; layout_pool() { :; }; log() { echo "$*"; }', 'INSTALL_ROOT=root',
    'rows() { for n in idle busy off; do echo "$n repo:acme/a exec u /srv/$n l ephemeral"; done; echo "kept repo:acme/a exec u /srv/kept l adopt"; }',
    'unit_for() { echo "$1.service"; }; busy() { [ "$1" = /srv/busy ]; }',
    'systemctl() { if [ "$1" = is-active ]; then [ "${*: -1}" != off.service ]; else echo "systemctl $*"; fi; }',
    fn(/^upgrade\(\) \{[\s\S]*?^\}$/m), 'upgrade --restart-idle'].join('\n');
  const r = spawnSync('bash', ['-c', body], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n').map((l) => l.trim()), ['systemctl restart --no-block idle.service', 'restart idle.service (picks up current)', 'defer   busy.service: job running']);
});
