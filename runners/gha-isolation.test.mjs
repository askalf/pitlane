// node --test runners/gha-isolation.test.mjs
// The per-row account functions of gha-runners-apply.sh and the mint step's use of the row's account,
// run in bash with stub useradd/install/id on PATH: no account is created and nothing needs root.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const APPLY = readFileSync(join(HERE, 'gha-runners-apply.sh'), 'utf8');
const MINT = readFileSync(join(HERE, 'gha-ephemeral-mint.sh'), 'utf8');
const fn = (re) => {
  const m = re.exec(APPLY);
  assert.ok(m, `not found: ${re}`);
  return m[0];
};
const PIECES = [
  fn(/^isolated_text\(\) \{[\s\S]*?^\}$/m),
  fn(/^is_isolated\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_groups\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_account\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_account_rows\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_dispatch\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_dispatch_words\(\) \{[\s\S]*?^\}$/m),
  fn(/^valid_branch\(\) \{[\s\S]*?^\}$/m),
  fn(/^redline_fields\(\) \{[\s\S]*?^\}$/m),
  fn(/^redline_row_of\(\) \{[\s\S]*?^\}$/m),
  fn(/^dispatch_rule\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_dropin\(\) \{[\s\S]*?^\}$/m),
  fn(/^running_uid\(\) \{[\s\S]*?^\}$/m),
  fn(/^moves_now\(\) \{[\s\S]*?^\}$/m),
  fn(/^write_dropin\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_runas\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_buildrunas\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_review\(\) \{[\s\S]*?^\}$/m),
  fn(/^write_rule\(\) \{[\s\S]*?^\}$/m),
  fn(/^drop_rule\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolated_keyrow\(\) \{[\s\S]*?^\}$/m),
  fn(/^isolate_row\(\) \{[\s\S]*?^\}$/m),
].join('\n');

/**
 * Run isolate_row in `mode` for `row`; `existing` accounts are known to id, `groups` to getent. With
 * `instDir` the instance directory is a real one in the temp dir, whose group stat reports as `dirGroup`;
 * `runningUid` is the uid the unit's main process runs as (null: the unit is not running). gha-exec is
 * uid 990 and each existing account 2001 on. Returns its log, the files it wrote and the commands stubs saw.
 */
function run({ mode, list, row = 'pitlane-exec-e1', existing = [], groups = [], groupaddFails = false, priorDropin = null, reuse = null, instDir = false, dirGroup = 'gha-exec', runningUid = null }) {
  const dir = reuse ?? mkdtempSync(join(tmpdir(), 'iso-'));
  const unitDir = join(dir, 'units'); mkdirSync(unitDir, { recursive: true });
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
  const seen = join(dir, 'seen.txt'); rmSync(seen, { force: true });
  // A command neither PIECES nor the stubs give: bash would read it as false in an `if` and the test
  // could pass while a branch is skipped, so each one is noted and fails the run.
  const missing = join(dir, 'missing.txt'); rmSync(missing, { force: true });
  const sh = (p) => p.split('\\').join('/');
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  stub('useradd', `echo "useradd $*" >> '${sh(seen)}'`);
  stub('install', `echo "install $*" >> '${sh(seen)}'; mkdir -p "$\{@: -1}"`);
  const uids = [['gha-exec', 990], ...existing.map((a, i) => [a, 2001 + i])];
  stub('id', `if [ "$1" = -u ]; then case "$2" in ${uids.map(([a, u]) => `${a}) echo ${u}; exit 0 ;;`).join(' ')} esac; exit 1; fi
case " ${existing.join(' ')} " in *" $1 "*) exit 0 ;; *) exit 1 ;; esac`);
  // The unit and its directory as systemd and the file system would report them; chown only records.
  stub('systemctl', `[ "$*" = "show -p MainPID --value $5" ] && echo ${runningUid === null ? 0 : 4242}`);
  stub('ps', `[ "$*" = "-o uid= -p 4242" ] && echo " ${runningUid}"`);
  stub('stat', `echo ${dirGroup}`);
  stub('chown', `echo "chown $*" >> '${sh(seen)}'`);
  stub('getent', `[ "$1" = group ] || exit 2; case " ${groups.join(' ')} " in *" $2 "*) exit 0 ;; *) exit 2 ;; esac`);
  stub('groupadd', `echo "groupadd $*" >> '${sh(seen)}'; exit ${groupaddFails ? 1 : 0}`);
  const iso = join(dir, 'runners.isolated');
  if (list !== null) writeFileSync(iso, list);
  const unit = `gha-ephemeral-first-party@${row}.service`;
  if (priorDropin !== null) { mkdirSync(join(unitDir, `${unit}.d`)); writeFileSync(join(unitDir, `${unit}.d`, '20-isolated.conf'), priorDropin); }
  const driver = [
    `UNIT_DIR='${sh(unitDir)}'; ISOLATED_FILE='${sh(iso)}'; ISO_DROPIN=20-isolated.conf; TOOLCACHE='${sh(dir)}/toolcache'; BUILDLANE_RULES='${sh(dir)}/rules'; REDLINE_GROUP=gha-redline; REDLINE_UNGUARDED_ROWS=''; REDLINE_META_GROUP=gha-redline-meta`,
    'log() { printf "%s\n" "$*"; }',
    `command_not_found_handle() { echo "$1" >> '${sh(missing)}'; return 127; }`,
    PIECES,
    'changed=0; to_restart=()',
    `isolate_row ${mode} '${row}' '${unit}' gha-exec '${instDir ? sh(join(dir, 'inst')) : `/srv/gha/${row}`}'`,
    'echo "changed=$changed restart=${to_restart[*]:-}"',
  ].join('\n');
  if (instDir) mkdirSync(join(dir, 'inst'), { recursive: true });
  const r = spawnSync('bash', ['-c', driver], { env: { ...process.env, PATH: `${sh(bin)}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.ok(!existsSync(missing), `isolate_row ran a command that is not there: ${existsSync(missing) ? readFileSync(missing, 'utf8') : ''}`);
  const dropin = join(unitDir, `${unit}.d`, '20-isolated.conf');
  return { dir, out: r.stdout.trim().split('\n'), err: r.stderr, dropin: existsSync(dropin) ? readFileSync(dropin, 'utf8') : null, seen: existsSync(seen) ? readFileSync(seen, 'utf8') : '' };
}

test('a row is isolated only when the list names it exactly; comments and blanks are ignored', () => {
  const list = '# header\n\npitlane-exec-e1   # first\n  other-row\n';
  assert.match(run({ mode: 'plan', list }).out.join('\n'), /ISOLATE .* as gx-pitlane-exec-e1/);
  assert.doesNotMatch(run({ mode: 'plan', list: list.replace('pitlane-exec-e1', 'pitlane-exec-e11') }).out.join('\n'), /ISOLATE/);
  assert.doesNotMatch(run({ mode: 'plan', list: '# pitlane-exec-e1\n' }).out.join('\n'), /ISOLATE/);
  assert.doesNotMatch(run({ mode: 'plan', list: null }).out.join('\n'), /ISOLATE/);
});

test('plan creates nothing; apply writes the drop-in, creates the account and cache, and queues the unit', () => {
  const p = run({ mode: 'plan', list: 'pitlane-exec-e1\n' });
  assert.equal(p.dropin, null);
  assert.equal(p.seen, '');
  assert.match(p.out.at(-1), /changed=1 restart=gha-ephemeral-first-party@pitlane-exec-e1.service\|\/srv\/gha\/pitlane-exec-e1/);
  const a = run({ mode: 'apply', list: 'pitlane-exec-e1\n' });
  assert.match(a.seen, /useradd --system --home-dir \/srv\/gha\/pitlane-exec-e1 --no-create-home --shell \/usr\/sbin\/nologin gx-pitlane-exec-e1/);
  assert.match(a.seen, /install -d -m 0755 -o gx-pitlane-exec-e1 -g gx-pitlane-exec-e1 .*toolcache\/pitlane-exec-e1/);
  for (const line of ['User=gx-pitlane-exec-e1', 'Group=gx-pitlane-exec-e1', 'SupplementaryGroups=gha-exec', 'Environment=GHA_ROW_ACCOUNT=gx-pitlane-exec-e1', 'ProtectProc=invisible']) {
    assert.ok(a.dropin.split('\n').includes(line), `drop-in lacks ${line}`);
  }
  assert.match(a.dropin, /^ReadWritePaths=$/m);
  assert.match(a.dropin, /^ReadWritePaths=\/srv\/gha\/pitlane-exec-e1 .*\/toolcache\/pitlane-exec-e1$/m);
  assert.doesNotMatch(a.dropin, /ProcSubset/);
});

test('an unchanged drop-in and an existing account change nothing', () => {
  const first = run({ mode: 'apply', list: 'pitlane-exec-e1\n' });
  const again = run({ mode: 'apply', list: 'pitlane-exec-e1\n', existing: ['gx-pitlane-exec-e1'], reuse: first.dir });
  assert.match(again.out.join('\n'), /ok .* isolated as gx-pitlane-exec-e1/);
  assert.match(again.out.at(-1), /changed=0/);
  assert.doesNotMatch(again.seen, /useradd/);
});

test('taking a row off the list removes its drop-in and queues a restart', () => {
  const r = run({ mode: 'apply', list: '# none\n', priorDropin: '[Service]\nUser=gx-pitlane-exec-e1\n' });
  assert.match(r.out.join('\n'), /UNISOLATE .* \(back to gha-exec\)/);
  assert.equal(r.dropin, null);
  assert.match(r.out.at(-1), /changed=1/);
  assert.match(run({ mode: 'plan', list: '# none\n' }).out.at(-1), /changed=0/);
});

test('a row joining the list keeps its directory while its unit still runs as the tier account; it moves once the unit is stopped', () => {
  const list = 'pitlane-exec-e1 groups=none\n';
  const busy = run({ mode: 'apply', list, existing: ['gx-pitlane-exec-e1'], instDir: true, runningUid: 990 });
  assert.match(busy.out.join('\n'), /later .*inst: gha-ephemeral-first-party@pitlane-exec-e1\.service still runs as uid 990; its mint step gives the directory to gx-pitlane-exec-e1/);
  assert.doesNotMatch(busy.seen, /chown/, 'a running job would lose its own directory');
  assert.ok(busy.dropin, 'the drop-in is still written, for the next start');
  const stopped = run({ mode: 'apply', list, existing: ['gx-pitlane-exec-e1'], instDir: true, runningUid: null });
  assert.match(stopped.seen, /^chown root:gx-pitlane-exec-e1 .*inst$/m);
  assert.match(stopped.out.join('\n'), /GROUP .*inst to gx-pitlane-exec-e1 \(was gha-exec\)/);
});

test('a row already running as its own account gets its directory back at once (a bootstrap reset it)', () => {
  const list = 'pitlane-exec-e1 groups=none\n';
  const r = run({ mode: 'apply', list, existing: ['gx-pitlane-exec-e1'], instDir: true, runningUid: 2001 });
  assert.match(r.seen, /^chown root:gx-pitlane-exec-e1 .*inst$/m);
  assert.doesNotMatch(r.out.join('\n'), /later/);
  const p = run({ mode: 'plan', list, existing: ['gx-pitlane-exec-e1'], instDir: true, runningUid: 2001 });
  assert.match(p.out.join('\n'), /GROUP /);
  assert.equal(p.seen, '', 'plan changes nothing');
});

test('a row leaving the list keeps its directory while its unit still runs as the row account', () => {
  const prior = '[Service]\nUser=gx-pitlane-exec-e1\n';
  const busy = run({ mode: 'apply', list: '# none\n', existing: ['gx-pitlane-exec-e1'], priorDropin: prior, instDir: true, dirGroup: 'gx-pitlane-exec-e1', runningUid: 2001 });
  assert.match(busy.out.join('\n'), /later .*still runs as uid 2001; its mint step gives the directory to gha-exec/);
  assert.doesNotMatch(busy.seen, /chown/);
  assert.equal(busy.dropin, null, 'the drop-in still goes, for the next start');
  const stopped = run({ mode: 'apply', list: '# none\n', existing: ['gx-pitlane-exec-e1'], priorDropin: prior, instDir: true, dirGroup: 'gx-pitlane-exec-e1', runningUid: null });
  assert.match(stopped.seen, /^chown root:gha-exec .*inst$/m);
});

test('an account name over 32 characters holds the row', () => {
  const row = 'a'.repeat(30);
  const r = run({ mode: 'apply', list: `${row}\n`, row });
  assert.match(r.out.join('\n'), /hold .*over 32 characters/);
  assert.equal(r.dropin, null);
});

test('an account= word names the row\'s account in place of gx-<row>, for a name over 32 characters', () => {
  const row = 'acme-marketing-site-redline-e1';
  assert.match(run({ mode: 'plan', list: `${row} groups=gha-redline\n`, row }).out.join('\n'), /hold .*gx-acme-marketing-site-redline-e1 is over 32 characters; give the row an account= word/);
  const r = run({ mode: 'apply', list: `${row} account=gx-acme-site-redline-e1 groups=gha-redline  # 33 characters as gx-<row>\n`, row, groups: ['gha-redline'] });
  assert.match(r.seen, /^useradd --system --home-dir \/srv\/gha\/acme-marketing-site-redline-e1 --no-create-home --shell \/usr\/sbin\/nologin gx-acme-site-redline-e1$/m);
  assert.match(r.dropin, /^User=gx-acme-site-redline-e1\nGroup=gx-acme-site-redline-e1\nSupplementaryGroups=gha-redline\nEnvironment=GHA_ROW_ACCOUNT=gx-acme-site-redline-e1$/m);
  assert.match(r.dropin, /^ReadWritePaths=\/srv\/gha\/acme-marketing-site-redline-e1 \S+\/toolcache\/acme-marketing-site-redline-e1$/m, 'the tool cache and directory keep the row\'s name');
  assert.match(r.out.join('\n'), /ISOLATE .* as gx-acme-site-redline-e1/);
});

test('an account= value that is not a gx- name, or is another listed row\'s account, holds the row', () => {
  for (const [list, why] of [
    ['pitlane-exec-e1 account=root\n', /account=root is not a gx- account name/],
    ['pitlane-exec-e1 account=\n', /account= is not a gx- account name/],
    ['pitlane-exec-e1 account=gx-Pool\n', /account=gx-Pool is not a gx- account name/],
    ['pitlane-exec-e1 account=gx-pool-e1\npool-e1 groups=none\n', /account gx-pool-e1 is also another listed row's/],
    ['pitlane-exec-e1 account=gx-x\npool-e1 account=gx-x\n', /account gx-x is also another listed row's/],
  ]) {
    const r = run({ mode: 'apply', list });
    assert.match(r.out.join('\n'), why, list);
    assert.equal(r.dropin, null, list);
    assert.doesNotMatch(r.seen, /useradd/, list);
  }
  assert.match(run({ mode: 'apply', list: 'pitlane-exec-e1 account=gx-pitlane-exec-e1\n' }).dropin, /^User=gx-pitlane-exec-e1$/m, 'naming the default account is allowed');
});

test('the mint step gives the directory and the JIT config to the unit\'s account, not the tier\'s', () => {
  const sub = MINT.indexOf('user="${GHA_ROW_ACCOUNT:-$user}"');
  assert.ok(sub > 0, 'mint does not read GHA_ROW_ACCOUNT');
  assert.ok(sub < MINT.indexOf('id "$user"'), 'the account is substituted after it is checked');
  assert.ok(sub < MINT.indexOf('chown "root:$user" "$dir"'));
  assert.ok(sub < MINT.indexOf('install -m 600 -o "$user" -g "$user"'));
});

test('the mint step waits for a busy registration of its own name to be released before it fails', () => {
  const wait = MINT.indexOf('while [ "$sbusy" = "true" ] && [ "$waited" -lt "$BUSY_WAIT_SECS" ]');
  assert.ok(wait > 0, 'mint does not wait on a busy registration');
  assert.ok(wait < MINT.indexOf('still registered and BUSY'), 'the wait comes before the refusal');
  assert.ok(MINT.indexOf('BUSY_WAIT_SECS="${BUSY_WAIT_SECS:-360}"') > 0, 'the wait is bounded');
  for (const unit of ['gha-ephemeral@.service', 'gha-ephemeral-read@.service', 'gha-ephemeral-write@.service', 'gha-ephemeral-redline@.service', 'gha-ephemeral-first-party@.service']) {
    assert.match(readFileSync(join(HERE, unit), 'utf8'), /^TimeoutStartSec=8min$/m, `${unit} gives the mint step time to wait`);
  }
});

test('the mint step removes a run-helper.sh another account left, every cycle, before the runner starts', () => {
  const rm = MINT.indexOf('rm -f -- "$dir/run-helper.sh"');
  assert.ok(rm > MINT.indexOf('-exec rm -rf -- {} +'), 'removed after the directory reset');
  assert.ok(rm < MINT.indexOf('pinned_ver='), 'removed whether or not the runner is laid out again');
});

test('the drop-in text is stable, so a row already applied is not restarted by a code change', () => {
  const a = run({ mode: 'apply', list: 'pitlane-exec-e1\n' });
  const cache = a.dropin.split('\n').find((l) => l.startsWith('Environment=RUNNER_TOOL_CACHE=')).split('=').slice(2).join('=');
  const iso = a.dropin.split('\n')[0].replace('# Managed by gha-runners-apply.sh from ', '').replace('. Do not edit here.', '');
  assert.equal(a.dropin, [
    `# Managed by gha-runners-apply.sh from ${iso}. Do not edit here.`,
    '[Service]', 'User=gx-pitlane-exec-e1', 'Group=gx-pitlane-exec-e1', 'SupplementaryGroups=gha-exec',
    'Environment=GHA_ROW_ACCOUNT=gx-pitlane-exec-e1', `Environment=RUNNER_TOOL_CACHE=${cache}`, `Environment=AGENT_TOOLSDIRECTORY=${cache}`,
    'ProtectProc=invisible', 'ReadWritePaths=', `ReadWritePaths=/srv/gha/pitlane-exec-e1 ${cache}`, '',
  ].join('\n'));
});

test('groups=none drops the tier group; any other row on the list keeps it', () => {
  const none = run({ mode: 'apply', list: 'pitlane-exec-e1 groups=none  # reads no key file\n' });
  assert.doesNotMatch(none.dropin, /SupplementaryGroups/);
  assert.match(none.dropin, /^User=gx-pitlane-exec-e1$/m);
  assert.match(run({ mode: 'apply', list: 'pitlane-exec-e1\n' }).dropin, /^SupplementaryGroups=gha-exec$/m);
  assert.match(run({ mode: 'apply', list: 'pitlane-exec-e1 \nother groups=none\n' }).dropin, /^SupplementaryGroups=gha-exec$/m);
  const after = run({ mode: 'apply', list: 'pitlane-exec-e1 groups=none\n', existing: ['gx-pitlane-exec-e1'], priorDropin: run({ mode: 'apply', list: 'pitlane-exec-e1\n' }).dropin });
  assert.match(after.out.at(-1), /changed=1/, 'a row that gains groups=none is rewritten');
});

test('groups=<group> puts that group in place of the tier group; apply creates it when the host has none', () => {
  const list = 'pitlane-exec-e1 groups=gha-review  # reads the review lane key file only\n';
  const p = run({ mode: 'plan', list });
  assert.match(p.out.join('\n'), /^\s*GROUP\+  gha-review for pitlane-exec-e1$/m);
  assert.doesNotMatch(p.seen, /groupadd/, 'plan creates no group');
  const a = run({ mode: 'apply', list });
  assert.match(a.seen, /^groupadd --system gha-review$/m);
  assert.match(a.dropin, /^SupplementaryGroups=gha-review$/m);
  assert.doesNotMatch(a.dropin, /gha-exec/, 'the tier group is gone, not added to');
  const have = run({ mode: 'apply', list, groups: ['gha-review'] });
  assert.doesNotMatch(have.seen, /groupadd/);
  assert.ok(!have.out.some((l) => l.includes('GROUP+')));
  assert.match(have.dropin, /^SupplementaryGroups=gha-review$/m);
  const moved = run({ mode: 'apply', list, existing: ['gx-pitlane-exec-e1'], groups: ['gha-review'], priorDropin: run({ mode: 'apply', list: 'pitlane-exec-e1\n' }).dropin });
  assert.match(moved.out.at(-1), /changed=1/, 'a row that moves from the tier group to its own is rewritten');
});

test('a groups= value that is not a group name, or a group apply cannot create, holds the row', () => {
  for (const bad of ['groups=', 'groups=Gha-fix', 'groups=gha;fix', 'groups=-x', `groups=g${'x'.repeat(32)}`]) {
    const r = run({ mode: 'apply', list: `pitlane-exec-e1 ${bad}\n` });
    assert.match(r.out.join('\n'), /^\s*hold    gha-ephemeral-first-party@pitlane-exec-e1\.service: groups=.* is not a group name$/m, bad);
    assert.equal(r.dropin, null, bad);
    assert.equal(r.seen, '', `${bad}: no account, group or cache is made`);
    assert.match(r.out.at(-1), /changed=0 restart=$/, bad);
  }
  const failed = run({ mode: 'apply', list: 'pitlane-exec-e1 groups=gha-review\n', groupaddFails: true });
  assert.match(failed.out.join('\n'), /^\s*hold    gha-ephemeral-first-party@pitlane-exec-e1\.service: could not create group gha-review$/m);
  assert.equal(failed.dropin, null);
  assert.match(failed.out.at(-1), /changed=0 restart=$/);
});

test('the mint step delivers the row file by rename from the root-only staging directory, before the JIT config', () => {
  const stage = MINT.indexOf('rowtmp="$STAGE/$NAME.row"');
  assert.ok(stage > 0, 'mint does not stage a row file');
  assert.ok(stage > MINT.indexOf('chmod 700 "$STAGE"'), 'staged only after the directory is root-only');
  const install = MINT.indexOf('install -m 400 -o "$user" -g "$user" /dev/stdin "$rowtmp"');
  assert.ok(install > stage && install > MINT.indexOf('user="${GHA_ROW_ACCOUNT:-$user}"'));
  const mv = MINT.indexOf('mv -f -- "$rowtmp" "$dir/.row"');
  assert.ok(mv > install, 'moved in with rename(2)');
  assert.ok(mv < MINT.indexOf('mv -f -- "$tmp" "$dir/.jitconfig"'), 'a .jitconfig implies a .row');
  assert.ok(mv > MINT.indexOf('-exec rm -rf -- {} +'), 'delivered after the directory reset');
  assert.ok(MINT.includes('[ "$dir" = "$POOL_ROOT/$NAME" ]'), 'the row directory is the unit\'s WorkingDirectory');
});

/**
 * Run the run step in a temp pool with a stub sleep and id. `rowFor(dir)` is the .row content (null: no file, 'link': a symlink to one).
 * `hook: 'exec'` points it at an executable job-completed hook; by default the hook path does not exist.
 * `guard` is the build guard ('exec', 'plain': not executable, 'link': a symlink to an executable one,
 * 'none': no file) and `uid` what the stub id prints: 0 is a root row.
 */
function runStep(rowFor, { hook = 'none', guard = 'none', uid = 1000, groups = 'gha-exec', env = {} } = {}) {
  const pool = mkdtempSync(join(tmpdir(), 'run-')).split(sep).join('/');
  const dir = `${pool}/r1`;
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'Runner.Listener'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho "RUNNER $*"\necho "HOOK=${ACTIONS_RUNNER_HOOK_JOB_COMPLETED-unset}"\necho "STARTED=${ACTIONS_RUNNER_HOOK_JOB_STARTED-unset}"\necho "ALLOW=${PITLANE_BUILD_ALLOW-unset}"\necho "BOOTSTRAP=${PITLANE_BUILD_BOOTSTRAP-unset}"\n', { mode: 0o755 });
  const hookPath = `${pool}/hook.sh`;
  if (hook === 'exec') writeFileSync(hookPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const guardPath = `${pool}/guard.sh`;
  if (guard === 'exec') writeFileSync(guardPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (guard === 'plain') writeFileSync(guardPath, 'exit 0\n', { mode: 0o644 });
  if (guard === 'link') {
    writeFileSync(`${pool}/real-guard.sh`, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    try { symlinkSync(`${pool}/real-guard.sh`, guardPath); } catch { rmSync(pool, { recursive: true, force: true }); return null; }   // no symlink right on this box
  }
  writeFileSync(join(dir, '.jitconfig'), 'jit-value');
  const row = rowFor(dir);
  if (row === 'link') {
    writeFileSync(join(pool, 'elsewhere'), `${dir} lbl\n`);
    try { symlinkSync(join(pool, 'elsewhere'), join(dir, '.row')); } catch { rmSync(pool, { recursive: true, force: true }); return null; }   // no symlink right on this box
  } else if (row !== null) {
    writeFileSync(join(dir, '.row'), row);
  }
  const stubs = join(pool, 'stubs');
  mkdirSync(stubs);
  writeFileSync(join(stubs, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // id -Gn: the process's groups (groups === null: they cannot be read); id -u: its uid.
  writeFileSync(join(stubs, 'id'), `#!/bin/sh\nif [ "$1" = -Gn ]; then ${groups === null ? 'exit 1' : `echo '${groups}'; exit 0`}; fi\necho ${uid}\n`, { mode: 0o755 });
  const r = spawnSync('bash', [join(HERE, 'gha-ephemeral-run.sh'), 'r1'], {
    env: {
      ...process.env, PATH: `${pool}/stubs:${process.env.PATH}`, GHA_POOL_ROOT: pool, GHA_MANIFEST: join(pool, 'no-such-manifest'),
      PITLANE_JOB_SUMMARY: hookPath, ACTIONS_RUNNER_HOOK_JOB_COMPLETED: '/inherited/hook', PITLANE_BUILD_GUARD: guardPath, ACTIONS_RUNNER_HOOK_JOB_STARTED: '/inherited/started',
      ...env,
    },
    encoding: 'utf8',
  });
  const res = { hookPath, guardPath, status: r.status, text: `${r.stdout}${r.stderr}`, rowLeft: existsSync(join(dir, '.row')), jitLeft: existsSync(join(dir, '.jitconfig')) };
  rmSync(pool, { recursive: true, force: true });
  return res;
}

test('the run step starts the runner from .row with no manifest on the host, and removes .row and .jitconfig', () => {
  const r = runStep((dir) => `${dir} lbl-a,lbl-b\n`);
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /RUNNER --jitconfig jit-value/);
  assert.match(r.text, /labels lbl-a,lbl-b/);
  assert.equal(r.rowLeft, false);
  assert.equal(r.jitLeft, false);
});

test('the run step fails closed when .row is missing, a symlink, or names another directory', () => {
  for (const [what, rowFor] of [
    ['missing', () => null],
    ['a symlink', () => 'link'],
    ['another directory', () => '/srv/gha/other lbl\n'],
    ['no labels', (dir) => `${dir}\n`],
    ['empty', () => ''],
  ]) {
    const r = runStep(rowFor);
    if (r === null) continue;
    assert.equal(r.status, 1, `${what}: ${r.text}`);
    assert.doesNotMatch(r.text, /RUNNER/, `${what}: the runner started`);
    assert.equal(r.jitLeft, true, `${what}: the JIT config was consumed`);
  }
});

test('the run step points the runner at the job-completed hook only when the hook is executable', () => {
  const on = runStep((dir) => `${dir} lbl\n`, { hook: 'exec' });
  assert.equal(on.status, 0, on.text);
  assert.ok(on.text.includes(`HOOK=${on.hookPath}\n`), on.text);
  const off = runStep((dir) => `${dir} lbl\n`);
  assert.equal(off.status, 0, off.text);
  assert.ok(off.text.includes('HOOK=unset\n'), off.text);
});

test('a fleet status row runs no job-completed hook; any other label keeps it, and an empty skip list gives every row the hook', () => {
  const hookOf = (r) => /HOOK=(\S+)/.exec(r.text)?.[1];
  const status = runStep((dir) => `${dir} self-hosted,Linux,X64,fleet-status\n`, { hook: 'exec' });
  assert.equal(status.status, 0, status.text);
  assert.equal(hookOf(status), 'unset', 'fleet-status skips the hook');
  const first = runStep((dir) => `${dir} fleet-status,self-hosted\n`, { hook: 'exec' });
  assert.equal(hookOf(first), 'unset', 'a skip label anywhere in the list');
  const near = runStep((dir) => `${dir} self-hosted,fleet-status-x,ci-exec\n`, { hook: 'exec' });
  assert.equal(hookOf(near), near.hookPath, 'a label that only starts like one keeps the hook');
  const exec = runStep((dir) => `${dir} self-hosted,Linux,X64,ci-exec\n`, { hook: 'exec' });
  assert.equal(hookOf(exec), exec.hookPath);
  const all = runStep((dir) => `${dir} self-hosted,fleet-status\n`, { hook: 'exec', env: { PITLANE_SUMMARY_SKIP_LABELS: '' } });
  assert.equal(hookOf(all), all.hookPath, 'an empty skip list gives every row the hook');
  const other = runStep((dir) => `${dir} self-hosted,ci-redline\n`, { hook: 'exec', env: { PITLANE_SUMMARY_SKIP_LABELS: 'ci-redline,docs' } });
  assert.equal(hookOf(other), 'unset', 'the skip list is the variable\'s, not a fixed label');
});

test('a root row points the runner at the build guard as its job-started hook; a job account\'s row never does', () => {
  const root = runStep((dir) => `${dir} lbl\n`, { guard: 'exec', uid: 0 });
  assert.equal(root.status, 0, root.text);
  assert.ok(root.text.includes(`STARTED=${root.guardPath}\n`), root.text);
  assert.doesNotMatch(root.text, /unchecked/);
  const user = runStep((dir) => `${dir} lbl\n`, { guard: 'exec' });
  assert.equal(user.status, 0, user.text);
  assert.ok(user.text.includes('STARTED=unset\n'), user.text);
  assert.doesNotMatch(user.text, /unchecked/);
});

test('a build-lane row (its drop-in names the file with the one job it runs) runs the build guard, and starts no listener without it', () => {
  const env = { PITLANE_ROW_ALLOW_FILE: '/srv/rules/app-build-e1', PITLANE_BUILD_BOOTSTRAP: 'example-org/ops main deploy.yml' };
  const r = runStep((dir) => `${dir} app-buildlane\n`, { guard: 'exec', uid: 1000, env });
  assert.equal(r.status, 0, r.text);
  assert.ok(r.text.includes(`STARTED=${r.guardPath}\n`), r.text);
  assert.ok(r.text.includes('BOOTSTRAP=unset\n'), 'and no bootstrap deploy runs there');
  for (const guard of ['none', 'plain', 'link']) {
    const n = runStep((dir) => `${dir} app-buildlane\n`, { guard, uid: 1000, env });
    if (!n) continue;   // no symlink right on this box
    assert.notEqual(n.status, 0, `${guard}: it does not register`);
    assert.doesNotMatch(n.text, /RUNNER --jitconfig/, guard);
    assert.match(n.text, /no build guard at .*: this row runs only its one workflow, so it starts no listener without it/, guard);
  }
});

test('a root row with no executable guard, or a symlinked one, runs its job unchecked and says so', () => {
  for (const guard of ['none', 'plain', 'link']) {
    const r = runStep((dir) => `${dir} lbl\n`, { guard, uid: 0 });
    if (r === null) continue;
    assert.equal(r.status, 0, `${guard}: ${r.text}`);
    assert.ok(r.text.includes('STARTED=unset\n'), `${guard}: ${r.text}`);
    assert.ok(r.text.includes(`no build guard at ${r.guardPath}: this root row runs its job unchecked`), `${guard}: ${r.text}`);
  }
});

test('the run step reads no file under /etc', () => {
  const code = readFileSync(join(HERE, 'gha-ephemeral-run.sh'), 'utf8').replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(code, /MANIFEST|\/etc\//);
});

/**
 * Run the mint step's steps 2 and 3 (remove_stale, mint and the 409 retry) with a stub gh on PATH.
 * `registered` is the stale registration GitHub holds for the name ('' for none, else "<status> <busy>");
 * `refuse` makes every mint fail with that message. Returns the gh calls, the outcome and the log.
 */
function mintSection({ registered = '', refuse = null, answer = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'mint-'));
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
  const sh = (p) => p.split('\\').join('/');
  const calls = join(dir, 'calls.txt');
  const reg = join(dir, 'registered');
  if (registered) writeFileSync(reg, registered);
  writeFileSync(join(bin, 'gh'), [
    '#!/usr/bin/env bash',
    `echo "$*" >> '${sh(calls)}'`,
    'case "$*" in',
    `  *generate-jitconfig*)`,
    refuse ? `    echo '${refuse}' >&2; exit 1 ;;` : `    if [ -f '${sh(reg)}' ]; then echo 'gh: Already exists - A runner with the name n1 already exists. (HTTP 409)' >&2; exit 1; fi; echo "\${MINT_ANSWER-4242 JITCONFIG}" ;;`,
    `  *"-X DELETE"*) rm -f '${sh(reg)}' ;;`,
    `  *actions/runners*) if [ -f '${sh(reg)}' ]; then echo "77 $(cat '${sh(reg)}')"; fi ;;`,
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  const start = MINT.indexOf('# ── 2. stale registration');
  const end = MINT.indexOf('unset GH_TOKEN RUNNER_TOKEN');
  assert.ok(start > 0 && end > start, 'steps 2 and 3 not found in the mint script');
  const driver = [
    'set -euo pipefail',
    'log() { printf "log: %s\\n" "$*"; }',
    'fail() { printf "fail: %s\\n" "$*"; exit 1; }',
    'api=repos/o/r; NAME=n1; labels=a,b; GH_RUNNER_GROUP_ID=1; BUSY_WAIT_SECS=0',
    MINT.slice(start, end),
    'echo "jit=$jit"',
    'echo "reg=$reg"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', driver], { env: { ...process.env, PATH: `${sh(bin)}:${process.env.PATH}`, ...(answer === null ? {} : { MINT_ANSWER: answer }) }, encoding: 'utf8' });
  const seen = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: r.stdout, calls: seen.map((c) => (c.includes('generate-jitconfig') ? 'mint' : c.includes('-X DELETE') ? 'delete' : 'list')) };
}

test('the mint step mints first: with no stale registration it makes one API call', () => {
  const r = mintSection({});
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, ['mint']);
  assert.match(r.out, /^jit=JITCONFIG$/m);
  assert.match(r.out, /^reg=4242$/m);
});

test('the mint step asks for the registration id with the config, and an answer without one still gives the config', () => {
  assert.ok(MINT.includes(`-q '"\\(.runner.id) \\(.encoded_jit_config)"'`));
  for (const answer of ['null JITCONFIG', 'JITCONFIG']) {
    const r = mintSection({ answer });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^jit=JITCONFIG$/m, answer);
    assert.match(r.out, /^reg=-$/m, answer);
  }
});

/**
 * Run the mint step's step 6 for row n1 against a temp pitlane directory and instance directory.
 * `before` is the registration file there (null: none) and `reg` the id step 3 read; `blocked` puts a
 * file where the pitlane directory goes. Returns the file after it, its mode and group, and the log.
 */
function mintRegSection({ before = null, reg = '4242', blocked = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'reg-')).split(sep).join('/');
  const pl = `${base}/pl`;
  mkdirSync(`${base}/n1`);
  if (blocked) writeFileSync(pl, '');
  else if (before !== null) { mkdirSync(`${pl}/regs`, { recursive: true }); writeFileSync(`${pl}/regs/n1`, before); }
  const start = MINT.indexOf("# ── 6. this registration, for its job's record");
  const end = MINT.indexOf('# ── end of step 6');
  assert.ok(start > 0 && end > start, 'step 6 is not in the mint script');
  assert.ok(end < MINT.indexOf('mv -f -- "$tmp" "$dir/.jitconfig"'), 'the registration is left before the config is delivered');
  const driver = ['set -euo pipefail', 'log() { printf "log: %s\\n" "$*"; }', `NAME=n1; reg=${reg}; dir='${base}/n1'`, MINT.slice(start, end), 'echo done'].join('\n');
  // chgrp is seen through: nothing here can give the file a group this account is not in, so the test reads what it was
  // asked for, and the mode the file has by then (the first step after it is made).
  mkdirSync(`${base}/bin`);
  writeFileSync(`${base}/bin/chgrp`, `#!/bin/sh\necho "$* mode $(stat -c %a "$2")" >> '${base}/chgrp.txt'\nexec "$(PATH="\${PATH#*:}" command -v chgrp)" "$@"\n`, { mode: 0o755 });
  const r = spawnSync('bash', ['-c', driver], { env: { ...process.env, PATH: `${base}/bin:${process.env.PATH}`, PITLANE_DIR: pl }, encoding: 'utf8' });
  const there = !blocked && existsSync(`${pl}/regs/n1`);
  const res = {
    status: r.status, out: `${r.stdout}${r.stderr}`,
    file: there ? readFileSync(`${pl}/regs/n1`, 'utf8') : null,
    left: !blocked && existsSync(`${pl}/regs`) ? readdirSync(`${pl}/regs`) : [],
    mode: there ? statSync(`${pl}/regs/n1`).mode & 0o777 : null,
    sameGroup: there ? statSync(`${pl}/regs/n1`).gid === statSync(`${base}/n1`).gid : null,
    chgrp: existsSync(`${base}/chgrp.txt`) ? readFileSync(`${base}/chgrp.txt`, 'utf8').replaceAll(base, '') : '',
    dirMode: !blocked && existsSync(`${pl}/regs`) ? statSync(`${pl}/regs`).mode & 0o777 : null,
  };
  rmSync(base, { recursive: true, force: true });
  return res;
}

test('the mint step leaves the new registration\'s id for the job\'s record, whole, in the row\'s group, on a host with none yet too', () => {
  for (const before of [null, '4241\n']) {
    const r = mintRegSection({ before });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.out, 'done\n');
    assert.equal(r.file, '4242\n', 'what writeJobRecord and the hook read as registration 4242');
    assert.deepEqual(r.left, ['n1']);
    assert.equal(r.sameGroup, true);
    assert.match(r.chgrp, /^--reference=\/n1 \/pl\/regs\/n1\.\d+\.tmp mode 600\n$/, 'the instance directory\'s group, before the file is moved in; the file is the owner\'s alone from the moment it is made');
    if (process.platform !== 'win32') assert.deepEqual([r.mode, r.dirMode], [0o640, 0o711]);
  }
  // No id in the mint answer: the file names none, so no record matches it.
  assert.equal(mintRegSection({ before: '4241\n', reg: '-' }).file, '-\n');
});

test('a registration that cannot be left does not stop the cycle, and the mint step says so', () => {
  const r = mintRegSection({ blocked: true });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^log: registration not left at .*\/pl\/regs\/n1: this job's run page leaves its queue wait out\ndone\n$/);
});

test('a name GitHub still holds is listed, removed and minted again, only after the 409', () => {
  const r = mintSection({ registered: 'offline false' });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, ['mint', 'list', 'delete', 'mint']);
  assert.match(r.out, /removed stale registration n1 \(id 77, was offline\)/);
  assert.match(r.out, /^jit=JITCONFIG$/m);
});

test('a busy registration of the name is still refused after the wait, and nothing is deleted', () => {
  const r = mintSection({ registered: 'online true' });
  assert.equal(r.status, 1, r.out);
  assert.ok(!r.calls.includes('delete'), r.calls.join(','));
  assert.match(r.out, /still registered and BUSY/);
});

test('a mint refused for any other reason fails without listing the registrations', () => {
  const r = mintSection({ refuse: 'gh: Resource not accessible by personal access token (HTTP 403)' });
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.calls, ['mint']);
  assert.match(r.out, /fail: JIT config request failed: gh: Resource not accessible/);
});

/**
 * Run the mint step's token section with a stub App token command answering `appExit` (and `appOut`).
 * `org` runs it for an org row of sprayberry-code (oss-write-1) with `lines` beside the token line.
 */
function tokenSection({ appExit, appOut = 'ghs_app', pat = 'pat_token', org = false, lines = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'mint-tok-'));
  const sh = (p) => p.split(String.fromCharCode(92)).join('/');
  const envf = join(dir, 'repo.env');
  const key = org ? 'GH_ORG_RUNNER_TOKEN' : 'GH_REPO_RUNNER_TOKEN';
  writeFileSync(envf, [...(pat ? [`${key}=${pat}`] : []), ...lines].map((l) => `${l}\n`).join(''));
  const ask = org ? 'sprayberry-code - organization_self_hosted_runners=write' : 'askalf dario administration=write';
  const app = join(dir, 'app-token');
  writeFileSync(app, `#!/usr/bin/env bash\n[ "$1 $2 $3" = "${ask}" ] || exit 9\necho ${appOut}\nexit ${appExit}\n`, { mode: 0o755 });
  const start = MINT.indexOf('# ── token (read here, root only)');
  const end = MINT.indexOf('export GH_TOKEN="$RUNNER_TOKEN"');
  assert.ok(start > 0 && end > start, 'token section not found in the mint script');
  const driver = [
    'set -euo pipefail',
    'log() { printf "log: %s\n" "$*"; }',
    'fail() { printf "fail: %s\n" "$*"; exit 1; }',
    org
      ? `ENV_FILE='${sh(envf)}'; token_key=GH_ORG_RUNNER_TOKEN; kind=org; target=sprayberry-code; GHA_APP_TOKEN='${sh(app)}'; NAME=oss-write-1; tier_user=gha-oss-write`
      : `ENV_FILE='${sh(envf)}'; token_key=GH_REPO_RUNNER_TOKEN; kind=repo; target=askalf/dario; GHA_APP_TOKEN='${sh(app)}'; NAME=dario-exec-e1; tier_user=gha-exec`,
    MINT.slice(start, end),
    'echo "token=$RUNNER_TOKEN source=$token_source"',
    'echo "group=$GH_RUNNER_GROUP_ID"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', driver], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: r.stdout };
}

test('the mint step uses the App token for the target owner when it has one', () => {
  const r = tokenSection({ appExit: 0 });
  assert.match(r.out, /^token=ghs_app source=app$/m, r.out);
  assert.doesNotMatch(r.out, /^log:/m);
});

test('with no App configured (exit 3) the mint step uses the token file, silently', () => {
  const r = tokenSection({ appExit: 3, appOut: '' });
  assert.match(r.out, /^token=pat_token source=GH_REPO_RUNNER_TOKEN$/m, r.out);
  assert.doesNotMatch(r.out, /^log:/m);
});

test('an App not installed on the account (exit 4) falls back to the token file, silently', () => {
  const r = tokenSection({ appExit: 4, appOut: '' });
  assert.match(r.out, /^token=pat_token source=GH_REPO_RUNNER_TOKEN$/m, r.out);
  assert.doesNotMatch(r.out, /^log:/m);
});

test('an App that fails to mint falls back to the token file and says so', () => {
  const r = tokenSection({ appExit: 1, appOut: '' });
  assert.match(r.out, /^token=pat_token source=GH_REPO_RUNNER_TOKEN$/m, r.out);
  assert.match(r.out, /no App token for askalf \(gha-app-token\.sh exit 1\)/);
});

test('neither an App token nor a token file: the mint step fails', () => {
  const r = tokenSection({ appExit: 3, appOut: '', pat: '' });
  assert.equal(r.status, 1);
  assert.match(r.out, /fail: GH_REPO_RUNNER_TOKEN empty/);
});

test('an org row asks the App for the org\'s self-hosted runners alone and uses its token', () => {
  const r = tokenSection({ appExit: 0, org: true, lines: ['GH_RUNNER_GROUP_ID_OSS_WRITE_1=7'] });
  assert.match(r.out, /^token=ghs_app source=app$/m, r.out);
  assert.match(r.out, /^group=7$/m);
  assert.doesNotMatch(r.out, /^(log|fail):/m);
});

test('an org row with the token line retired mints with the App and keeps its runner group', () => {
  const r = tokenSection({ appExit: 0, org: true, pat: '', lines: ['GH_RUNNER_GROUP_ID=3', 'GH_RUNNER_GROUP_ID_OSS_WRITE_1=7'] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^token=ghs_app source=app$/m, r.out);
  assert.match(r.out, /^group=7$/m);
});

test('an org row with no App on the org mints with GH_ORG_RUNNER_TOKEN, silently', () => {
  const r = tokenSection({ appExit: 4, appOut: '', org: true, lines: ['GH_RUNNER_GROUP_ID_OSS_WRITE_1=7'] });
  assert.match(r.out, /^token=pat_token source=GH_ORG_RUNNER_TOKEN$/m, r.out);
  assert.match(r.out, /^group=7$/m);
  assert.doesNotMatch(r.out, /^log:/m);
});

test('the token line retired and the App not installed on the org: the mint step names the install', () => {
  const r = tokenSection({ appExit: 4, appOut: '', org: true, pat: '', lines: ['GH_RUNNER_GROUP_ID_OSS_WRITE_1=7'] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /fail: GH_ORG_RUNNER_TOKEN empty in .* and no runner App is installed on sprayberry-code .*; install one there/);
});

/** The runner group the mint step picks for row `name` on account `tierUser`, from a token file holding `lines`. */
function groupSection({ name, tierUser, lines }) {
  const dir = mkdtempSync(join(tmpdir(), 'mint-grp-'));
  const sh = (p) => p.split(String.fromCharCode(92)).join('/');
  const envf = join(dir, 'org.env');
  writeFileSync(envf, ['GH_ORG_RUNNER_TOKEN=t', ...lines].join('\n') + '\n');
  const start = MINT.indexOf('RUNNER_TOKEN=$(grep -m1');
  const end = MINT.indexOf("# The runner GitHub App's installation token");
  assert.ok(start > 0 && end > start, 'group section not found in the mint script');
  const driver = [
    'set -euo pipefail',
    'fail() { printf "fail: %s\\n" "$*"; exit 1; }',
    `ENV_FILE='${sh(envf)}'; token_key=GH_ORG_RUNNER_TOKEN; NAME=${name}; tier_user=${tierUser}`,
    MINT.slice(start, end),
    'echo "group=$GH_RUNNER_GROUP_ID"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', driver], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: r.stdout };
}

test('an upstream write row registers only in the runner group its own key names', () => {
  const r = groupSection({ name: 'oss-write-1', tierUser: 'gha-oss-write', lines: ['GH_RUNNER_GROUP_ID=3', 'GH_RUNNER_GROUP_ID_OSS_WRITE_1=7'] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^group=7$/m);
});

test('an upstream write row with no group of its own is refused, never put in the Default or shared group', () => {
  for (const lines of [[], ['GH_RUNNER_GROUP_ID=3']]) {
    const r = groupSection({ name: 'oss-write-1', tierUser: 'gha-oss-write', lines });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /fail: oss-write-1 is an upstream write row and GH_RUNNER_GROUP_ID_OSS_WRITE_1 is not set/);
    assert.doesNotMatch(r.out, /^group=/m);
  }
});

test('an upstream exec row registers only in its own runner group, and with none is refused', () => {
  const r = groupSection({ name: 'oss-1', tierUser: 'gha-oss', lines: ['GH_RUNNER_GROUP_ID=3', 'GH_RUNNER_GROUP_ID_OSS_1=4'] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^group=4$/m);
  for (const lines of [[], ['GH_RUNNER_GROUP_ID=3'], ['GH_RUNNER_GROUP_ID_OSS_2=4']]) {
    const n = groupSection({ name: 'oss-1', tierUser: 'gha-oss', lines });
    assert.equal(n.status, 1, n.out);
    assert.match(n.out, /fail: oss-1 is an upstream exec row and GH_RUNNER_GROUP_ID_OSS_1 is not set/);
    assert.doesNotMatch(n.out, /^group=/m);
  }
});

test('a row group that is not a number is refused', () => {
  const r = groupSection({ name: 'oss-write-1', tierUser: 'gha-oss-write', lines: ['GH_RUNNER_GROUP_ID_OSS_WRITE_1=7;x'] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /is not a runner group id/);
});

test('other rows keep the shared group, or the Default one, unless they name their own', () => {
  assert.match(groupSection({ name: 'oss-read-1', tierUser: 'gha-oss-read', lines: ['GH_RUNNER_GROUP_ID=3'] }).out, /^group=3$/m);
  assert.match(groupSection({ name: 'oss-read-1', tierUser: 'gha-oss-read', lines: [] }).out, /^group=1$/m);
  assert.match(groupSection({ name: 'oss-read-1', tierUser: 'gha-oss-read', lines: ['GH_RUNNER_GROUP_ID_OSS_READ_1=9'] }).out, /^group=9$/m);
});

test('the box state no job may list or read (docs/isolation.md, Host state files): park marks 700, the run directory 0711, the files to the dashboard\'s group', () => {
  // The runner lists each directory above a job's _work before the job starts and fails it when one
  // refuses, so /srv/gha stays listable (755); at 711 every job on every row failed at start.
  assert.match(APPLY, /chmod 755 "\$POOL_ROOT"/, 'the runner can list each directory above _work');
  assert.doesNotMatch(APPLY, /chmod 711 "\$POOL_ROOT"/);
  for (const [name, text] of [['apply', APPLY], ['mint', MINT]]) {
    assert.match(text, /mkdir -p -m 700 "\$PARK_DIR"/, `${name} makes the park directory root's alone`);
    assert.doesNotMatch(text, /mkdir -p "\$PARK_DIR"/, `${name} makes the park directory at the umask's mode`);
  }
  const unit = (f) => readFileSync(join(HERE, f), 'utf8');
  assert.match(unit('pitlane-supervisor.service'), /^RuntimeDirectory=askalf\/pitlane$[\s\S]*^RuntimeDirectoryMode=0711$/m, 'systemd sets the mode at every start, even on a directory already there');
  // On a fresh boot /run is empty: public/ must exist before pitlane-public sets up its bind of it.
  assert.match(unit('pitlane-supervisor.service'), /^ExecStartPre=\/usr\/bin\/mkdir -p -m 0755 \/run\/askalf\/pitlane\/public$/m, 'the supervisor makes public/ before it counts as started');
  assert.match(unit('pitlane-public.service'), /^After=.*\bpitlane-supervisor\.service\b/m, 'the public server starts after the supervisor');
  assert.doesNotMatch(unit('pitlane-public.service'), /^ExecStartPre=.*mkdir/m, 'a mkdir in the public unit runs after its bind is set up');
  // The supervisor asks gha-app-token.sh for its tokens; under ProtectSystem=strict the helper's cache
  // in /run is read-only unless named, and a path that is not there yet cannot be named.
  assert.match(unit('pitlane-supervisor.service'), /^ProtectSystem=strict$/m);
  assert.match(unit('pitlane-supervisor.service'), /^ReadWritePaths=.*(?<= )\/run\/askalf-gha-app(?: |$)/m, 'the App helper can write its cache');
  assert.match(unit('pitlane-supervisor.service'), /^ExecStartPre=\+\/usr\/bin\/mkdir -p -m 0700 \/run\/askalf-gha-app$/m, 'the cache directory exists, root\'s alone, before the sandbox names it');
  assert.match(unit('pitlane-supervisor.service').match(/^ExecStartPre=.*$/m)[0], /^ExecStartPre=\+.* \/run\/askalf-gha-app$/, 'it is made first: a command without + runs in the sandbox, which fails while the path is missing');
  for (const f of ['pitlane-supervisor.service', 'gha-ondemand.service']) {
    assert.match(unit(f), /^Environment=PITLANE_READ_GID=1001$/m, `${f} gives the dashboard's group read`);
  }
});

test('an account in a lane\'s key file group, as its own groups say, starts no listener without a row rule, whatever its drop-in made of it', () => {
  for (const [groups, said] of [
    ['gha-buildlane', /this account is in gha-buildlane, which reads the build lane's key file, and its row names no workflow rule: it starts no listener/],
    ['gx-app-e1 gha-buildlane gha-runas', /this account is in gha-buildlane, which reads the build lane's key file, and its row names no workflow rule: it starts no listener/],
    ['gha-fix', /this account is in gha-fix, which reads the fix lane's key file, and its row names no workflow rule: it starts no listener/],
    ['gx-app-fix-e1 gha-fix gha-review-broker', /this account is in gha-fix, which reads the fix lane's key file, and its row names no workflow rule: it starts no listener/],
    ['gha-probe', /this account is in gha-probe, which reads the probe lane's key file, and its row names no workflow rule: it starts no listener/],
    ['gx-app-probe-e1 gha-probe', /this account is in gha-probe, which reads the probe lane's key file, and its row names no workflow rule: it starts no listener/],
  ]) {
    const r = runStep((dir) => `${dir} app-exec\n`, { guard: 'exec', uid: 1000, groups });
    assert.notEqual(r.status, 0, `${groups}: it does not start`);
    assert.doesNotMatch(r.text, /RUNNER --jitconfig/, groups);
    assert.match(r.text, said, groups);
  }
  const unread = runStep((dir) => `${dir} app-exec\n`, { guard: 'exec', uid: 1000, groups: null });
  assert.notEqual(unread.status, 0);
  assert.match(unread.text, /this account's groups could not be read/);
  // In the group with its rule: the guard runs. Not in it: the listener starts with no guard.
  const ruled = runStep((dir) => `${dir} app-buildlane\n`, { guard: 'exec', uid: 1000, groups: 'gha-buildlane', env: { PITLANE_ROW_ALLOW_FILE: '/srv/rules/app-build-e1' } });
  assert.equal(ruled.status, 0, ruled.text);
  assert.ok(ruled.text.includes(`STARTED=${ruled.guardPath}\n`), ruled.text);
  const fixRuled = runStep((dir) => `${dir} app-fix\n`, { guard: 'exec', uid: 1000, groups: 'gx-app-fix-e1 gha-fix', env: { PITLANE_ROW_ALLOW_FILE: '/srv/rules/app-fix-e1' } });
  assert.equal(fixRuled.status, 0, fixRuled.text);
  assert.ok(fixRuled.text.includes(`STARTED=${fixRuled.guardPath}\n`), fixRuled.text);
  const probeRuled = runStep((dir) => `${dir} app-probe\n`, { guard: 'exec', uid: 1000, groups: 'gx-app-probe-e1 gha-probe', env: { PITLANE_ROW_ALLOW_FILE: '/srv/rules/app-probe-e1' } });
  assert.equal(probeRuled.status, 0, probeRuled.text);
  assert.ok(probeRuled.text.includes(`STARTED=${probeRuled.guardPath}\n`), probeRuled.text);
  const plain = runStep((dir) => `${dir} app-exec\n`, { guard: 'exec', uid: 1000, groups: 'gx-app-e1 gha-fix-old gha-buildlane-old gha-probe-old' });
  assert.equal(plain.status, 0, plain.text);
  assert.ok(plain.text.includes('STARTED=unset\n'), plain.text);
  // Root's groups are not asked: a root row is guarded by its list.
  const rootRow = runStep((dir) => `${dir} app-exec\n`, { guard: 'exec', uid: 0, groups: 'root gha-buildlane' });
  assert.equal(rootRow.status, 0, rootRow.text);
});

test("a Redline row (in the review keys' group, or labelled redline) starts no listener without a row rule, but an org registration its drop-in marks a known exception", () => {
  for (const [row, groups] of [['app-redline', 'gha-redline'], ['app-redline', 'gx-app-redline-e1 gha-redline'], ['self-hosted,Linux,X64,Redline', 'gx-app-redline-e1']]) {
    const r = runStep((dir) => `${dir} ${row} repo\n`, { guard: 'exec', uid: 1000, groups });
    assert.notEqual(r.status, 0, `${row} ${groups}: it does not start`);
    assert.doesNotMatch(r.text, /RUNNER --jitconfig/, groups);
    assert.match(r.text, /(this account is in gha-redline, which reads the review's keys|this row is labelled redline), and its row names no workflow rule: it starts no listener/, groups);
  }
  // With its rule, a redline.yml one: the guard runs. A rule for another workflow, or one it cannot read, starts nothing.
  const rules = mkdtempSync(join(tmpdir(), 'redline-rules-'));
  try {
    writeFileSync(join(rules, 'red'), 'askalf/app main redline.yml\n');
    writeFileSync(join(rules, 'build'), 'askalf/app main build.yml\n');
    const ruled = runStep((dir) => `${dir} self-hosted,redline repo askalf/app main\n`, { guard: 'exec', uid: 1000, groups: 'gha-redline', env: { PITLANE_ROW_ALLOW_FILE: join(rules, 'red') } });
    assert.equal(ruled.status, 0, ruled.text);
    assert.ok(ruled.text.includes(`STARTED=${ruled.guardPath}\n`), ruled.text);
    for (const [label, file, groups, labels] of [['a build rule', 'build', 'gha-redline', 'self-hosted,app-buildlane'], ['a missing rule', 'none', 'gha-redline', 'self-hosted,redline']]) {
      const r = runStep((dir) => `${dir} ${labels} repo askalf/app main\n`, { guard: 'exec', uid: 1000, groups, env: { PITLANE_ROW_ALLOW_FILE: join(rules, file) } });
      assert.notEqual(r.status, 0, label);
      assert.match(r.text, /is not its repository's redline\.yml: it starts no listener/, label);
    }
    // The registration must be the rule's repository: a row whose scope or repository changed since its
    // rule was written starts nothing. And an account also in the build lane's key group starts nothing.
    for (const [label, rowTail, groups, why] of [
      ['an org registration', 'org askalf', 'gha-redline', /this registration \(org askalf\) is not the repository its rule names/],
      ['another repository', 'repo askalf/other', 'gha-redline', /this registration \(repo askalf\/other\) is not the repository its rule names/],
      ['no target', 'repo', 'gha-redline', /is not the repository its rule names/],
      ['both key groups', 'repo askalf/app main', 'gha-redline gha-buildlane', /this account is also in gha-buildlane: it starts no listener/],
      // The rule's branch must be the default branch GitHub gave the mint step this cycle.
      ['a default branch moved', 'repo askalf/app master', 'gha-redline', /its rule's branch \(main\) is not its repository's default branch \(master\)/],
      ['a default branch not known', 'repo askalf/app -', 'gha-redline', /is not its repository's default branch \(-\)/],
      ['no default branch field', 'repo askalf/app', 'gha-redline', /is not its repository's default branch/],
    ]) {
      const r = runStep((dir) => `${dir} self-hosted,redline ${rowTail}\n`, { guard: 'exec', uid: 1000, groups, env: { PITLANE_ROW_ALLOW_FILE: join(rules, 'red') } });
      assert.notEqual(r.status, 0, label);
      assert.match(r.text, why, label);
    }
  } finally { rmSync(rules, { recursive: true, force: true }); }
  // A Redline row never runs as root.
  const rootRed = runStep((dir) => `${dir} self-hosted,redline repo\n`, { guard: 'exec', uid: 0, groups: 'root' });
  assert.notEqual(rootRed.status, 0);
  assert.match(rootRed.text, /this row is labelled redline, and it runs as root, which a Redline row never does: it starts no listener/);
  // A failed group lookup refuses root too (it can print what it found and still fail).
  const rootUnread = runStep((dir) => `${dir} self-hosted,app-build repo\n`, { guard: 'exec', uid: 0, groups: null });
  assert.notEqual(rootUnread.status, 0);
  assert.match(rootUnread.text, /this account's groups could not be read/);
  // The exception: the drop-in's mark names the org, and only an org registration for that org takes it.
  const exempt = runStep((dir) => `${dir} self-hosted,redline org askalf\n`, { guard: 'exec', uid: 1000, groups: 'gha-redline', env: { PITLANE_REDLINE_UNGUARDED: 'askalf' } });
  // An account in the metadata token's group never runs without its rule, the exception's mark or not,
  // and without the redline label or gha-redline too.
  for (const [rowText, groups] of [['self-hosted,redline org askalf', 'gha-redline gha-redline-meta'], ['self-hosted,app-exec repo askalf/app', 'gx-app-e1 gha-redline-meta']]) {
    const r = runStep((dir) => `${dir} ${rowText}\n`, { guard: 'exec', uid: 1000, groups, env: { PITLANE_REDLINE_UNGUARDED: 'askalf' } });
    assert.notEqual(r.status, 0, groups);
    assert.match(r.text, /and its row names no workflow rule: it starts no listener/, groups);
  }
  // The two group names are fixed. A setting left over from when each had one, naming another group,
  // hides neither membership: an unlabelled account in either group still starts no listener without its rule.
  for (const [groups, env] of [
    ['gx-app-e1 gha-redline-meta', { PITLANE_REDLINE_META_GROUP: 'some-other-group' }],
    ['gx-app-e1 gha-redline', { PITLANE_REDLINE_GROUP: 'some-other-group' }],
  ]) {
    const r = runStep((dir) => `${dir} self-hosted,app-exec repo askalf/app\n`, { guard: 'exec', uid: 1000, groups, env });
    assert.notEqual(r.status, 0, groups);
    assert.match(r.text, /and its row names no workflow rule: it starts no listener/, groups);
  }
  assert.equal(exempt.status, 0, exempt.text);
  assert.ok(exempt.text.includes('STARTED=unset\n'), exempt.text);
  for (const [scope, mark] of [['repo askalf', 'askalf'], ['pool askalf', 'askalf'], ['', 'askalf'], ['org', 'askalf'], ['org other', 'askalf'], ['org askalf', '']]) {
    const r = runStep((dir) => `${dir} self-hosted,redline ${scope}\n`, { guard: 'exec', uid: 1000, groups: 'gha-redline', env: { PITLANE_REDLINE_UNGUARDED: mark } });
    assert.notEqual(r.status, 0, `scope ${scope || '(none)'}, mark ${mark}: it does not start`);
  }
  // Neither the group nor the label: an ordinary row starts.
  const plain = runStep((dir) => `${dir} self-hosted,app-exec repo\n`, { guard: 'exec', uid: 1000, groups: 'gx-app-e1' });
  assert.equal(plain.status, 0, plain.text);
});

test("the mint step asks GitHub for a Redline row's default branch only when its rule is a redline.yml one, and writes - when it cannot", () => {
  const start = MINT.indexOf("# ── 4. a Redline row's default branch");
  const end = MINT.indexOf('unset GH_TOKEN RUNNER_TOKEN');
  assert.ok(start > 0 && end > start, 'step 4 not found in the mint script');
  const run = ({ rule, scope = 'repo', answer = 'main', fails = false }) => {
    const dir = mkdtempSync(join(tmpdir(), 'mint4-'));
    const sh = (p) => p.split(sep).join('/');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), `#!/usr/bin/env bash\necho "$*" >> '${sh(dir)}/calls'\n${fails ? 'exit 1' : `echo '${answer}'`}\n`, { mode: 0o755 });
    if (rule) writeFileSync(join(dir, 'rule'), rule);
    const r = spawnSync('bash', ['-c', ['set -euo pipefail', `api=repos/askalf/app; scope_word=${scope}`, rule ? `PITLANE_ROW_ALLOW_FILE='${sh(dir)}/rule'` : '', MINT.slice(start, end), 'echo "default=$default_branch"'].join('\n')], { env: { ...process.env, PATH: `${sh(join(dir, 'bin'))}:${process.env.PATH}` }, encoding: 'utf8' });
    const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
    rmSync(dir, { recursive: true, force: true });
    return { out: r.stdout + r.stderr, status: r.status, calls };
  };
  let r = run({ rule: 'askalf/app main redline.yml\n' });
  assert.equal(r.status, 0, r.out); assert.match(r.out, /^default=main$/m); assert.match(r.calls, /^api repos\/askalf\/app -q .default_branch$/m);
  r = run({ rule: 'askalf/app main build.yml\n' });
  assert.match(r.out, /^default=-$/m); assert.equal(r.calls, '', 'no call for another rule');
  r = run({});
  assert.match(r.out, /^default=-$/m); assert.equal(r.calls, '', 'no call without a rule');
  r = run({ rule: 'askalf/org main redline.yml\n', scope: 'org' });
  assert.equal(r.calls, '', 'no call for an org registration');
  r = run({ rule: 'askalf/app main redline.yml\n', fails: true });
  assert.match(r.out, /^default=-$/m);
  r = run({ rule: 'askalf/app main redline.yml\n', answer: 'ma in' });
  assert.match(r.out, /^default=-$/m);
});
