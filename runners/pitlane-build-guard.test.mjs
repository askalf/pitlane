// node --test runners/pitlane-build-guard.test.mjs
// The root rows' job-started hook in bash with stub logger, systemctl and sleep on PATH: it kills only a stub parent.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, 'pitlane-build-guard.sh');
const SRC = readFileSync(GUARD, 'utf8');
const LIST = 'askalf/app main web-deploy.yml\naskalf/dario master compat-test-self-hosted.yml\n';
// The bootstrap deploy, as a host's environment file sets it (PITLANE_BUILD_BOOTSTRAP).
const BOOTSTRAP = 'askalf/app main host-deploy.yml';
// LIST with the bootstrap deploy on it, as a host's list has it, so a refusal below is for the reason
// under test and not for a line the list lacks.
const WITH_DEPLOY = `${LIST}${BOOTSTRAP}\n`;
const EXAMPLE = readFileSync(join(HERE, 'examples', 'runners.build-allow'), 'utf8');
const EXAMPLE_ENV = readFileSync(join(HERE, 'examples', 'pitlane-build.env'), 'utf8');
const HINT = 'This runner runs only the workflows on its list, each on the branch the list names for it, if it names one: any other job stops here, before its first step.';
const linux = { skip: process.platform !== 'linux' && 'the walk to the worker reads /proc' };

/** The GITHUB_* values the runner gives the hook for a job of `file` in `repo` on `branch`. */
function job({ repo = 'askalf/app', branch = 'main', file = 'web-deploy.yml', event = 'workflow_dispatch' } = {}) {
  return {
    GITHUB_EVENT_NAME: event,
    GITHUB_REPOSITORY: repo,
    GITHUB_REF: `refs/heads/${branch}`,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/${file}@refs/heads/${branch}`,
  };
}

/**
 * Run the guard for a job with `vars` (an undefined value leaves that variable unset). `list` is the allow
 * list (null: no file, 'link': a symlink to LIST), `bootstrap` the bootstrap deploy (null: unset),
 * `cgroup` the line it reads as its own cgroup (by default a unit no host has), and
 * `parent: true` runs it under a stub worker named pl-test-worker (Linux only). Otherwise the worker it looks
 * for is a name no process has, so a refusal never reaches the Runner.Worker of a CI job running this test.
 * Returns the outcome, the output and what the stubs saw, or null when the box cannot make a symlink.
 */
const TIP = 'a'.repeat(40);
function guard(vars, { list = LIST, bootstrap = BOOTSTRAP, cgroup = '0::/system.slice/pl-no-such-unit.service', parent = false, row = 'app-build-e1', rule, ruleMode = 0o640, inUnit = false, unitPids = [], idFails = false, liveDefault = undefined, liveTip = TIP, groups = 'gx-test' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-')).split(sep).join('/');
  mkdirSync(`${dir}/bin`);
  for (const name of ['logger', 'systemctl', 'sleep']) writeFileSync(`${dir}/bin/${name}`, `#!/bin/sh\necho "$*" >> '${dir}/${name}.calls'\n`, { mode: 0o755 });
  // Groups of the test's own account would decide its Redline class wherever the suite runs: a stand-in.
  writeFileSync(`${dir}/bin/id`, idFails ? '#!/bin/sh\necho gx-test\nexit 1\n' : `#!/bin/sh\necho ${groups}\n`, { mode: 0o755 });
  // GitHub's live answer for a Redline row (curl reads its token from stdin): null, no answer.
  if (liveDefault !== undefined) {
    writeFileSync(`${dir}/meta.env`, 'REDLINE_METADATA_TOKEN=tok_ok\n');
    writeFileSync(`${dir}/bin/curl`, liveDefault === null ? '#!/bin/sh\ncat >/dev/null\nexit 22\n'
      : liveDefault === 'body-then-fail' ? `#!/bin/sh\ncat >/dev/null\necho '{"data":{"repository":{"defaultBranchRef":{"name":"main","target":{"oid":"${TIP}"}}}}}'\nexit 18\n`
      : `#!/bin/sh\ngrep -q 'Bearer tok_ok' || exit 22\ncase "$*" in *'defaultBranchRef{name target{oid}}'*'"o":"askalf","n":"app"'*'/graphql'*) echo '{"data":{"repository":{"defaultBranchRef":{"name":"${liveDefault}","target":{"oid":"${liveTip}"}}}}}' ;; *) exit 22 ;; esac\n`, { mode: 0o755 });
  }
  if (list === 'link') {
    writeFileSync(`${dir}/real-allow`, LIST);
    try { symlinkSync(`${dir}/real-allow`, `${dir}/allow`); } catch { rmSync(dir, { recursive: true, force: true }); return null; }   // no symlink right on this box
  } else if (list !== null) {
    writeFileSync(`${dir}/allow`, list);
  }
  writeFileSync(`${dir}/cgroup`, `${cgroup}\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|PITLANE_|RUNNER_)/.test(k)));
  Object.assign(env, {
    PATH: `${dir}/bin:${process.env.PATH}`,
    PITLANE_BUILD_ALLOW: `${dir}/allow`,
    PITLANE_REDLINE_META_ENV: `${dir}/meta.env`,
    PITLANE_CGROUP: `${dir}/cgroup`,
    // A row's refusal kills every pid of its unit's cgroup.procs under this root: always the stand-in,
    // never the host's /sys/fs/cgroup, which as root would kill the host unit the cgroup line names.
    PITLANE_CGROUP_ROOT: `${dir}/cg`,
    PITLANE_RUNNER_WORKER: parent ? 'pl-test-worker' : 'pl-no-such-proc',
    RUNNER_NAME: row,
  });
  if (bootstrap !== null) env.PITLANE_BUILD_BOOTSTRAP = bootstrap;
  if (rule !== undefined) {
    env.PITLANE_ROW_ALLOW_FILE = `${dir}/rule`;
    if (rule === 'link') {
      writeFileSync(`${dir}/real-rule`, 'askalf/app main web-deploy.yml\n');
      try { symlinkSync(`${dir}/real-rule`, `${dir}/rule`); } catch { rmSync(dir, { recursive: true, force: true }); return null; }
    } else if (rule !== 'missing') {
      writeFileSync(`${dir}/rule`, rule, { mode: ruleMode });
    }
  }
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete env[k]; else env[k] = v;
  let r;
  if (inUnit) {
    // The job's process that runs the hook, in the row's unit (its pid in the stand-in cgroup.procs),
    // and the step it would run after the hook.
    const procs = `${dir}/cg${cgroup.slice(3)}/cgroup.procs`;
    mkdirSync(dirname(procs), { recursive: true });
    writeFileSync(procs, unitPids.map((p) => `${p}\n`).join(''));
    writeFileSync(`${dir}/pl-job-step`, `#!/bin/bash\necho $$ >> '${procs}'\nbash -e "$1"\necho step-ran\n`, { mode: 0o755 });
    r = spawnSync(`${dir}/pl-job-step`, [GUARD], { env, encoding: 'utf8' });
  } else if (parent) {
    // A shebang script's process name is the script's file name, as Runner.Worker's is its binary's.
    writeFileSync(`${dir}/pl-test-worker`, '#!/bin/bash\nbash -e "$1"\necho "guard-exit=$?"\n', { mode: 0o755 });
    r = spawnSync(`${dir}/pl-test-worker`, [GUARD], { env, encoding: 'utf8' });
  } else {
    r = spawnSync('bash', ['-e', GUARD], { env, encoding: 'utf8' });
  }
  const calls = (name) => (existsSync(`${dir}/${name}.calls`) ? readFileSync(`${dir}/${name}.calls`, 'utf8') : '');
  // cgroupRoot is the root the guard was launched with, standIn this call's own: a test compares them.
  const res = { status: r.status, signal: r.signal, text: `${r.stdout}${r.stderr}`, logger: calls('logger'), systemctl: calls('systemctl'), sleep: calls('sleep'), cgroupRoot: env.PITLANE_CGROUP_ROOT, standIn: `${dir}/cg` };
  rmSync(dir, { recursive: true, force: true });
  return res;
}

/** The job ran: one line on the run page and one in the journal, no wait and nothing killed. */
function assertRan(r, line, what = line) {
  assert.equal(r.status, 0, `${what}: ${r.text}`);
  assert.equal(r.text, `pitlane build guard: ${line}\n`, what);
  assert.equal(r.logger, `-t pitlane-build-guard -- app-build-e1: ran: ${line.replace(/ (is on|runs without) .*$/, '')}\n`, what);
  assert.equal(r.sleep, '', what);
  assert.equal(r.systemctl, '', what);
}

/** The job was refused: `reason` (a string, or a RegExp it matches) as the error annotation, the hint, the journal line and the 5 s wait. */
function assertRefused(r, reason, what = String(reason)) {
  assert.equal(r.status, 1, `${what}: ${r.text}`);
  const [first, second = ''] = r.text.split('\n');
  const said = first.replace(/^::error title=pitlane build guard::/, '');
  assert.notEqual(said, first, `${what}: no error annotation: ${r.text}`);
  if (reason instanceof RegExp) assert.match(said, reason, what); else assert.equal(said, reason, what);
  assert.equal(second, HINT, `${what}: ${r.text}`);
  assert.equal(r.logger, `-t pitlane-build-guard -- app-build-e1: refused: ${said}\n`, what);
  assert.equal(r.sleep, '5\n', what);
}

const notListed = (repo, file, branch) => `${repo} ${file} on ${branch} is not on this runner's list`;
/** A job of the build lane's own event, a workflow dispatch. */
const rd = (o = {}) => job({ event: 'workflow_dispatch', ...o });
const notEvent = (event) => `a ${event} job never runs on this runner: only push, schedule and workflow_dispatch jobs do`;

test('a listed workflow runs on its branch for a dispatch, a schedule or a push', () => {
  for (const event of ['workflow_dispatch', 'schedule', 'push']) {
    assertRan(guard(job({ event })), `askalf/app web-deploy.yml on main (${event}) is on this runner's list`, event);
  }
  const dario = job({ repo: 'askalf/dario', branch: 'master', file: 'compat-test-self-hosted.yml', event: 'push' });
  assertRan(guard(dario), "askalf/dario compat-test-self-hosted.yml on master (push) is on this runner's list");
});

test('the bootstrap deploy runs with no list, a symlinked list or a list without it', () => {
  const floor = job({ file: 'host-deploy.yml' });
  const line = 'askalf/app host-deploy.yml on main (workflow_dispatch) runs without the list: it is the deploy that installs it';
  assertRan(guard(floor, { list: null }), line, 'no list');
  assertRan(guard(floor), line, 'a list without it');
  const linked = guard(floor, { list: 'link' });
  if (linked !== null) assertRan(linked, line, 'a symlinked list');
  assertRan(guard({ ...floor, GITHUB_EVENT_NAME: 'push' }, { list: null }), line.replace('workflow_dispatch', 'push'), 'a push');
});

test('the bootstrap deploy\'s workflow from another branch or repository, or for another event, is refused like any job', () => {
  assertRefused(guard(job({ file: 'host-deploy.yml', branch: 'fix' }), { list: WITH_DEPLOY }), notListed('askalf/app', 'host-deploy.yml', 'fix'));
  assertRefused(guard(job({ repo: 'askalf/dario', file: 'host-deploy.yml' }), { list: WITH_DEPLOY }), notListed('askalf/dario', 'host-deploy.yml', 'main'));
  assertRefused(guard(job({ file: 'host-deploy.yml', event: 'pull_request' }), { list: null }), notEvent('pull_request'));
});

test('a job for any event but push, schedule and workflow_dispatch is refused before the list is read', () => {
  for (const event of ['pull_request', 'pull_request_target', 'workflow_run', 'repository_dispatch', 'issue_comment', 'merge_group', 'release']) {
    assertRefused(guard(job({ event }), { list: WITH_DEPLOY }), notEvent(event), event);
  }
  // A fork's pull request on the public dario names the base repository and a pull ref.
  const fork = {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REPOSITORY: 'askalf/dario',
    GITHUB_REF: 'refs/pull/12/merge',
    GITHUB_WORKFLOW_REF: 'askalf/dario/.github/workflows/compat-test-self-hosted.yml@refs/pull/12/merge',
  };
  assertRefused(guard(fork, { list: WITH_DEPLOY }), notEvent('pull_request'), 'a fork pull request');
});

test('a tag, another branch, an unlisted workflow or another repository is refused', () => {
  const tag = { ...job(), GITHUB_REF: 'refs/tags/v1', GITHUB_WORKFLOW_REF: 'askalf/app/.github/workflows/web-deploy.yml@refs/tags/v1' };
  assertRefused(guard(tag), 'GITHUB_REF is not a branch', 'a tag');
  assertRefused(guard(job({ branch: 'feature/x' })), notListed('askalf/app', 'web-deploy.yml', 'feature/x'));
  assertRefused(guard(job({ file: 'evil.yml' })), notListed('askalf/app', 'evil.yml', 'main'));
  assertRefused(guard(job({ repo: 'askalf/cordon' })), notListed('askalf/cordon', 'web-deploy.yml', 'main'));
  assertRefused(guard(job({ repo: 'askalf/dario', file: 'compat-test-self-hosted.yml' })), notListed('askalf/dario', 'compat-test-self-hosted.yml', 'main'));
});

test('a workflow ref that is not a workflow file of the job\'s repository on its ref is refused', () => {
  const other = 'GITHUB_WORKFLOW_REF is not a workflow of askalf/app on main';
  const notFile = 'GITHUB_WORKFLOW_REF does not name a workflow file of askalf/app';
  for (const [what, wref, reason] of [
    ['another repository', 'askalf/cordon/.github/workflows/web-deploy.yml@refs/heads/main', other],
    ['another branch', 'askalf/app/.github/workflows/web-deploy.yml@refs/heads/feature', other],
    ['a pull ref', 'askalf/app/.github/workflows/web-deploy.yml@refs/pull/3/merge', other],
    ['outside .github/workflows', 'askalf/app/ci/web-deploy.yml@refs/heads/main', other],
    ['empty', '', other],
    ['a subdirectory', 'askalf/app/.github/workflows/sub/web-deploy.yml@refs/heads/main', notFile],
    ['a second ref', 'askalf/app/.github/workflows/web-deploy.yml@refs/heads/main@refs/heads/main', notFile],
    ['not a workflow file', 'askalf/app/.github/workflows/web-deploy.sh@refs/heads/main', notFile],
  ]) {
    assertRefused(guard({ ...job(), GITHUB_WORKFLOW_REF: wref }, { list: WITH_DEPLOY }), reason, what);
  }
});

test('a job with any of its four values unset is refused', () => {
  for (const [name, reason] of [
    ['GITHUB_EVENT_NAME', 'GITHUB_EVENT_NAME is not an event name'],
    ['GITHUB_REPOSITORY', 'GITHUB_REPOSITORY is not a repository name'],
    ['GITHUB_REF', 'GITHUB_REF is not a branch'],
    ['GITHUB_WORKFLOW_REF', 'GITHUB_WORKFLOW_REF is not a workflow of askalf/app on main'],
  ]) {
    assertRefused(guard({ ...job(), [name]: undefined }, { list: WITH_DEPLOY }), reason, name);
  }
});

test('the run page names no file, path or account of the host: dario\'s run pages are public', () => {
  for (const r of [guard(job()), guard(job({ file: 'evil.yml' }), { list: null }), guard(job({ event: 'pull_request' }))]) {
    assert.doesNotMatch(r.text, /root|\/etc|\/opt|askalf\/pitlane|build-allow|ops-tier|\/allow\b/, r.text);
  }
});

test('a value of the wrong shape is refused and never printed, so no line of the output is a job\'s workflow command', () => {
  for (const [what, vars, reason] of [
    ['an event in capitals', { GITHUB_EVENT_NAME: 'Push' }, 'GITHUB_EVENT_NAME is not an event name'],
    ['a second line in the event', { GITHUB_EVENT_NAME: 'push\n::notice::injected' }, 'GITHUB_EVENT_NAME is not an event name'],
    ['a second line in the repository', { GITHUB_REPOSITORY: 'askalf/app\n::notice::injected' }, 'GITHUB_REPOSITORY is not a repository name'],
    [
      'a workflow command in the branch',
      { GITHUB_REF: 'refs/heads/::notice::injected', GITHUB_WORKFLOW_REF: 'askalf/app/.github/workflows/web-deploy.yml@refs/heads/::notice::injected' },
      'GITHUB_REF is not a branch',
    ],
    ['a workflow command in the file', { GITHUB_WORKFLOW_REF: 'askalf/app/.github/workflows/::notice::injected.yml@refs/heads/main' }, 'GITHUB_WORKFLOW_REF does not name a workflow file of askalf/app'],
  ]) {
    const r = guard({ ...job(), ...vars }, { list: WITH_DEPLOY });
    assertRefused(r, reason, what);
    assert.doesNotMatch(`${r.text}${r.logger}`, /injected/, what);
  }
  const named = guard(job(), { row: 'row\n::notice::injected' });
  assert.equal(named.status, 0, named.text);
  assert.equal(named.logger, "-t pitlane-build-guard -- ?: ran: askalf/app web-deploy.yml on main (workflow_dispatch)\n", 'a runner name that is not a row name');
});

test('the list skips comments, blank lines and spacing; a line with a CR or a fourth field matches no job', () => {
  const ran = "askalf/app web-deploy.yml on main (workflow_dispatch) is on this runner's list";
  assertRan(guard(job(), { list: '# the list\n\n\taskalf/app \t main  web-deploy.yml   # a trailing comment\n' }), ran, 'spacing and comments');
  assertRan(guard(job(), { list: 'askalf/app main web-deploy.yml' }), ran, 'no final newline');
  for (const [what, list] of [
    ['a CR', 'askalf/app main web-deploy.yml\r\n'],
    ['a fourth field', 'askalf/app main web-deploy.yml extra\n'],
    ['the fields out of order', 'askalf/app web-deploy.yml main\n'],
    ['a commented line', '# askalf/app main web-deploy.yml\n'],
  ]) {
    assertRefused(guard(job(), { list }), notListed('askalf/app', 'web-deploy.yml', 'main'), what);
  }
});

test('with no list, or a symlinked one, only the bootstrap deploy runs', () => {
  for (const list of [null, 'link']) {
    const r = guard(job(), { list });
    if (r === null) continue;
    assertRefused(r, `${notListed('askalf/app', 'web-deploy.yml', 'main')} (the list is missing or not a plain file, so only the bootstrap deploy runs)`, String(list));
  }
});

test('with no bootstrap set the host deploy needs its line like any job, and with no list no job runs', () => {
  const floor = job({ file: 'host-deploy.yml' });
  const none = ' (the list is missing or not a plain file, so no job runs)';
  assertRefused(guard(floor, { bootstrap: null }), notListed('askalf/app', 'host-deploy.yml', 'main'), 'a list without it');
  assertRan(guard(floor, { bootstrap: null, list: WITH_DEPLOY }), "askalf/app host-deploy.yml on main (workflow_dispatch) is on this runner's list", 'a list with it');
  assertRefused(guard(floor, { bootstrap: null, list: null }), `${notListed('askalf/app', 'host-deploy.yml', 'main')}${none}`, 'no list');
  assertRefused(guard(job(), { bootstrap: '', list: null }), `${notListed('askalf/app', 'web-deploy.yml', 'main')}${none}`, 'set empty');
});

test('a bootstrap of any other shape names no job: it counts as unset', () => {
  const floor = job({ file: 'host-deploy.yml' });
  const refused = `${notListed('askalf/app', 'host-deploy.yml', 'main')} (the list is missing or not a plain file, so no job runs)`;
  for (const [what, bootstrap] of [
    ['double spacing', 'askalf/app  main host-deploy.yml'],
    ['a leading space', ` ${BOOTSTRAP}`],
    ['a CR', `${BOOTSTRAP}\r`],
    ['a second line', `${BOOTSTRAP}\naskalf/app main web-deploy.yml`],
    ['a fourth field', `${BOOTSTRAP} extra`],
    ['the fields out of order', 'askalf/app host-deploy.yml main'],
    ['quoted', `"${BOOTSTRAP}"`],
    ['a glob', 'askalf/app main *'],
    ['no repository owner', 'app main host-deploy.yml'],
  ]) {
    assertRefused(guard(floor, { bootstrap, list: null }), refused, what);
  }
});

test('with no worker among its parents a refusal kills its build unit, and never another unit', () => {
  const unit = 'gha-ephemeral-build@app-build-e1.service';
  const r = guard(job({ file: 'evil.yml' }), { cgroup: `0::/gha.slice/gha-build.slice/${unit}` });
  assertRefused(r, notListed('askalf/app', 'evil.yml', 'main'));
  assert.equal(r.systemctl, `kill --signal=SIGKILL -- ${unit}\n`);
  for (const cgroup of [
    '0::/system.slice/pl-no-such-unit.service',
    '0::/gha.slice/gha-exec.slice/gha-ephemeral-first-party@pitlane-exec-e1.service',
    '0::/gha.slice/gha-build.slice/gha-ephemeral-build@x;y.service',
    '',
  ]) {
    const other = guard(job({ file: 'evil.yml' }), { cgroup });
    assert.equal(other.status, 1, cgroup);
    assert.equal(other.systemctl, '', cgroup);
  }
});

test('a refusal kills the worker that started the guard, after the wait, so no step of the job runs', linux, () => {
  const r = guard(job({ file: 'evil.yml' }), { parent: true });
  assert.equal(r.signal, 'SIGKILL', r.text);
  assert.ok(r.text.startsWith(`::error title=pitlane build guard::${notListed('askalf/app', 'evil.yml', 'main')}\n`), r.text);
  assert.doesNotMatch(r.text, /guard-exit=/, 'the worker went on after the guard');
  assert.equal(r.sleep, '5\n');
  assert.equal(r.systemctl, '');
});

test('a listed job leaves the worker running', linux, () => {
  const r = guard(job(), { parent: true });
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /^guard-exit=0$/m);
});

test('a rule row runs its build lane\'s workflow_dispatch job alone: a push, a schedule or any other event is refused', () => {
  const RULE = 'askalf/app main web-deploy.yml\n';
  for (const event of ['push', 'schedule', 'repository_dispatch', 'pull_request', 'pull_request_target', 'workflow_run']) {
    assertRefused(guard(job({ event }), { rule: RULE }), `a ${event} job never runs on this runner: only its one workflow_dispatch job does`, event);
  }
});

test('a row whose drop-in names its rule file runs that file\'s one job alone: the list and the bootstrap deploy are not read', () => {
  const RULE = 'askalf/app main web-deploy.yml\n';
  assertRan(guard(rd(), { list: null, rule: RULE }), "askalf/app web-deploy.yml on main (workflow_dispatch) is on this runner's list", 'its job, with no list at all');
  assertRefused(guard(rd({ file: 'other.yml' }), { list: 'askalf/app main other.yml\n', rule: RULE }), notListed('askalf/app', 'other.yml', 'main'), 'a job the list names');
  const [brepo, bbranch, bfile] = BOOTSTRAP.split(' ');
  assertRefused(guard(rd({ repo: brepo, branch: bbranch, file: bfile }), { rule: RULE }), notListed(brepo, bfile, bbranch), 'the bootstrap deploy');
});

test('a fix row\'s rule names no branch: its repository\'s fix workflow runs when it is dispatched, at whatever branch, and no other job does', () => {
  const RULE = 'askalf/app - redline-fix.yml\n';
  // The fix row's account, as the system gives it its groups.
  const fix = { rule: RULE, groups: 'gx-test gha-fix gha-review-broker' };
  for (const branch of ['main', 'feat/x', 'dependabot/npm_and_yarn/non-major-1']) {
    assertRan(guard(rd({ file: 'redline-fix.yml', branch }), { ...fix, list: null }), `askalf/app redline-fix.yml on ${branch} (workflow_dispatch) is on this runner's list`, branch);
  }
  // A branch whose name has a character outside the guard's shape is a branch too: its job runs, and the name is not printed.
  const unshown = 'a branch whose name is not shown';
  for (const branch of ['fix/issue-#123', 'release/1.2+patch']) {
    assertRan(guard(rd({ file: 'redline-fix.yml', branch }), { ...fix, list: null }), `askalf/app redline-fix.yml on ${unshown} (workflow_dispatch) is on this runner's list`, branch);
    assertRefused(guard(rd({ file: 'ci.yml', branch }), fix), notListed('askalf/app', 'ci.yml', unshown), `another workflow on ${branch}`);
    // A rule that names a branch takes no such name.
    assertRefused(guard(rd({ branch }), { rule: 'askalf/app main web-deploy.yml\n' }), 'GITHUB_REF is not a branch', `a rule with a branch, on ${branch}`);
  }
  assertRefused(guard({ ...rd({ file: 'redline-fix.yml' }), GITHUB_REF: 'refs/tags/v1+x' }, fix), 'GITHUB_REF is not a branch', 'a tag');
  for (const event of ['pull_request', 'pull_request_target', 'push', 'schedule']) {
    assertRefused(guard(job({ file: 'redline-fix.yml', branch: 'feat/x', event }), fix), `a ${event} job never runs on this runner: only its one workflow_dispatch job does`, event);
  }
  assertRefused(guard(rd({ file: 'ci.yml', branch: 'feat/x' }), fix), notListed('askalf/app', 'ci.yml', 'feat/x'), 'another workflow of the repository');
  assertRefused(guard(rd({ repo: 'askalf/other', file: 'redline-fix.yml' }), fix), notListed('askalf/other', 'redline-fix.yml', 'main'), 'another repository');
  // A rule that names a branch still holds its job to that branch, in the fix lane's group too.
  assertRefused(guard(rd({ branch: 'next' }), { ...fix, rule: 'askalf/app main web-deploy.yml\n' }), notListed('askalf/app', 'web-deploy.yml', 'next'), 'a rule with a branch');
  // An account outside the fix lane's group reads `-` as a branch's name: the fix rule left for it admits nothing.
  assertRefused(guard(rd({ file: 'redline-fix.yml' }), { rule: RULE }), notListed('askalf/app', 'redline-fix.yml', 'main'), 'an account not in gha-fix');
  assertRefused(guard(rd({ file: 'redline-fix.yml' }), { rule: RULE, idFails: true }), notListed('askalf/app', 'redline-fix.yml', 'main'), 'groups unreadable');
  // Never on a Redline row, whatever rule its listener handed on: its review runs on the default branch alone.
  const red = { PITLANE_REDLINE_ROW: '1', PITLANE_REDLINE_RULE: 'askalf/app - redline.yml', GITHUB_WORKFLOW_SHA: TIP };
  assertRefused(guard({ ...rd({ file: 'redline.yml' }), ...red }, { ...fix, list: null, rule: 'askalf/app - redline.yml\n', liveDefault: 'main' }), notListed('askalf/app', 'redline.yml', 'main'), 'a Redline row');
  // And a row that is not a Redline row runs no redline.yml by such a rule.
  assertRefused(guard(rd({ file: 'redline.yml' }), { ...fix, list: null, rule: 'askalf/app - redline.yml\n' }), notListed('askalf/app', 'redline.yml', 'main'), 'a redline.yml rule with no branch');
});

test('a probe row runs each job its rule file lists, for a push, a schedule or a dispatch, and no other job', () => {
  const RULE = 'askalf/app main probe-a.yml\naskalf/app next probe-b.yml\n';
  // The probe row's account, as the system gives it its groups.
  const probe = { rule: RULE, groups: 'gx-test gha-probe', list: null };
  for (const event of ['push', 'schedule', 'workflow_dispatch']) {
    assertRan(guard(job({ file: 'probe-a.yml', event }), probe), `askalf/app probe-a.yml on main (${event}) is on this runner's list`, `the first line, ${event}`);
    assertRan(guard(job({ file: 'probe-b.yml', branch: 'next', event }), probe), `askalf/app probe-b.yml on next (${event}) is on this runner's list`, `the second line, ${event}`);
  }
  for (const event of ['pull_request', 'pull_request_target', 'repository_dispatch', 'workflow_run']) {
    assertRefused(guard(job({ file: 'probe-a.yml', event }), probe), notEvent(event), event);
  }
  // A line's branch is its job's branch: no line is read for another.
  assertRefused(guard(job({ file: 'probe-a.yml', branch: 'next', event: 'push' }), probe), notListed('askalf/app', 'probe-a.yml', 'next'), 'the first line\'s file on the second line\'s branch');
  assertRefused(guard(job({ file: 'other.yml', event: 'schedule' }), probe), notListed('askalf/app', 'other.yml', 'main'), 'an unlisted workflow');
  assertRefused(guard(job({ repo: 'askalf/other', file: 'probe-a.yml', event: 'schedule' }), probe), notListed('askalf/other', 'probe-a.yml', 'main'), 'another repository');
  assertRefused(guard({ ...job({ file: 'probe-a.yml', event: 'push' }), GITHUB_REF: 'refs/tags/v1' }, probe), 'GITHUB_REF is not a branch', 'a tag');
  // The host's list and the bootstrap deploy are root rows': a probe row reads neither.
  assertRefused(guard(job({ event: 'schedule' }), { ...probe, list: LIST }), notListed('askalf/app', 'web-deploy.yml', 'main'), 'a job only the host\'s list names');
  const [brepo, bbranch, bfile] = BOOTSTRAP.split(' ');
  assertRefused(guard(job({ repo: brepo, branch: bbranch, file: bfile }), probe), notListed(brepo, bfile, bbranch), 'the bootstrap deploy');
  // A line of another shape names no job: the fix lane's `-`, a fourth field, a CR, a comment.
  for (const [what, rule] of [
    ['a line with no branch', 'askalf/app - probe-a.yml\n'],
    ['a fourth field', 'askalf/app main probe-a.yml extra\n'],
    ['a CR', 'askalf/app main probe-a.yml\r\n'],
    ['a comment', '# askalf/app main probe-a.yml\n'],
    ['an empty file', ''],
  ]) {
    assertRefused(guard(job({ file: 'probe-a.yml', event: 'schedule' }), { ...probe, rule }), notListed('askalf/app', 'probe-a.yml', 'main'), what);
  }
  // A line that is not the last still counts when the last has no newline.
  assertRan(guard(job({ file: 'probe-b.yml', branch: 'next', event: 'push' }), { ...probe, rule: RULE.trimEnd() }), "askalf/app probe-b.yml on next (push) is on this runner's list", 'a last line with no newline');
  // A redline.yml line is never a probe row's: a review runs on a Redline row alone.
  assertRefused(guard(job({ file: 'redline.yml', event: 'workflow_dispatch' }), { ...probe, rule: 'askalf/app main redline.yml\n' }), notListed('askalf/app', 'redline.yml', 'main'), 'a redline.yml line');
  // No rule file, a link or an unreadable one: no job.
  assertRefused(guard(job({ file: 'probe-a.yml', event: 'schedule' }), { ...probe, rule: 'missing' }), notListed('askalf/app', 'probe-a.yml', 'main'), 'no rule file');
  const linked = guard(job({ event: 'schedule' }), { ...probe, rule: 'link' });
  if (linked) assertRefused(linked, notListed('askalf/app', 'web-deploy.yml', 'main'), 'a linked rule file');
});

test('only an account in the probe lane\'s group reads its rule file that way: any other reads one line and runs a dispatch alone', () => {
  const RULE = 'askalf/app main probe-a.yml\naskalf/app next probe-b.yml\n';
  const only = (event) => `a ${event} job never runs on this runner: only its one workflow_dispatch job does`;
  // An account outside the group: the first line alone, and a dispatch alone.
  assertRan(guard(rd({ file: 'probe-a.yml' }), { rule: RULE, list: null }), "askalf/app probe-a.yml on main (workflow_dispatch) is on this runner's list", 'the first line, outside the group');
  assertRefused(guard(rd({ file: 'probe-b.yml', branch: 'next' }), { rule: RULE }), notListed('askalf/app', 'probe-b.yml', 'next'), 'the second line, outside the group');
  assertRefused(guard(job({ file: 'probe-a.yml', event: 'schedule' }), { rule: RULE }), only('schedule'), 'a schedule, outside the group');
  // Groups that cannot be read: no job at all.
  assertRefused(guard(job({ file: 'probe-a.yml', event: 'push' }), { rule: RULE, idFails: true }), only('push'), 'a push, groups unreadable');
  assertRefused(guard(rd({ file: 'probe-a.yml' }), { rule: RULE, idFails: true }), notListed('askalf/app', 'probe-a.yml', 'main'), 'a dispatch, groups unreadable');
  // A Redline row is never a probe row, whatever other group its account has.
  for (const [what, vars, groups] of [
    ['its listener says so', { PITLANE_REDLINE_ROW: '1' }, 'gx-test gha-probe'],
    ['its account is in the review keys\' group', {}, 'gx-test gha-probe gha-redline'],
  ]) {
    assertRefused(guard({ ...job({ file: 'probe-a.yml', event: 'schedule' }), ...vars }, { rule: RULE, groups }), only('schedule'), `a schedule on a Redline row: ${what}`);
    assertRefused(guard({ ...rd({ file: 'probe-b.yml', branch: 'next' }), ...vars }, { rule: RULE, groups }), notListed('askalf/app', 'probe-b.yml', 'next'), `the second line on a Redline row: ${what}`);
  }
});

test("on a Redline row the rule that admits a job must be the very redline.yml rule its listener verified, on the default branch GitHub gives at job start", () => {
  const red = { PITLANE_REDLINE_ROW: '1', PITLANE_REDLINE_RULE: 'askalf/app main redline.yml', GITHUB_WORKFLOW_SHA: TIP };
  assertRan(guard({ ...rd({ file: 'redline.yml' }), ...red }, { list: null, rule: 'askalf/app main redline.yml\n', liveDefault: 'main' }), "askalf/app redline.yml on main (workflow_dispatch) is on this runner's list", 'its review');
  // The workflow's commit must be the default branch's tip now: an older revision (a rerun), no sha,
  // or no tip answer runs nothing.
  for (const [why, sha, liveTip] of [['an older revision', 'b'.repeat(40), TIP], ['no workflow sha', undefined, TIP], ['no tip answer', TIP, '']]) {
    assertRefused(guard({ ...rd({ file: 'redline.yml' }), ...red, GITHUB_WORKFLOW_SHA: sha }, { list: null, rule: 'askalf/app main redline.yml\n', liveDefault: 'main', liveTip }), "a Redline job runs only its repository's default branch at the tip GitHub gives now", why);
  }
  // GitHub's default now is another branch (a dispatch queued, or rerun, from before it moved), or no answer, or no token: no job.
  for (const [why, liveDefault] of [['default moved since the event', 'next'], ['no answer', null], ['a whole answer, then a failed transfer', 'body-then-fail']]) {
    assertRefused(guard({ ...rd({ file: 'redline.yml' }), ...red }, { list: null, rule: 'askalf/app main redline.yml\n', liveDefault }), "a Redline job runs only on its repository's default branch as GitHub gives it now", why);
  }
  assertRefused(guard({ ...rd({ file: 'redline.yml' }), ...red }, { list: null, rule: 'askalf/app main redline.yml\n' }), "a Redline job needs its repository's default branch from GitHub, and this runner has no token to ask with", 'no token');
  assertRefused(guard({ ...rd(), ...red }, { list: null, rule: 'askalf/app main web-deploy.yml\n' }), notListed('askalf/app', 'web-deploy.yml', 'main'), 'a build rule put in its place');
  // And a row that is not a Redline row refuses a redline.yml rule put in place of its own.
  assertRefused(guard(rd({ file: 'redline.yml' }), { list: null, rule: 'askalf/app main redline.yml\n' }), notListed('askalf/app', 'redline.yml', 'main'), 'a build row given a Redline rule');
  // Groups that cannot be read admit neither class.
  assertRefused(guard(rd({ file: 'redline.yml' }), { list: null, rule: 'askalf/app main redline.yml\n', idFails: true }), notListed('askalf/app', 'redline.yml', 'main'), 'a Redline rule, groups unreadable');
  assertRefused(guard(rd(), { list: null, rule: 'askalf/app main web-deploy.yml\n', idFails: true }), notListed('askalf/app', 'web-deploy.yml', 'main'), 'a build rule, groups unreadable');
  // Another redline.yml rule put in place of the verified one, or the default branch moved since: no job.
  // (GitHub says release is the default now, so only the rule decides)
  assertRefused(guard({ ...rd({ file: 'redline.yml', branch: 'release' }), ...red }, { list: null, rule: 'askalf/app release redline.yml\n', liveDefault: 'release' }), notListed('askalf/app', 'redline.yml', 'release'), 'a replaced Redline rule');
  // With no event file at all (the runner writes it after this hook), the live answer decides.
  assertRan(guard({ ...rd({ file: 'redline.yml' }), ...red, GITHUB_EVENT_PATH: '/nonexistent/event.json' }, { list: null, rule: 'askalf/app main redline.yml\n', liveDefault: 'main' }), "askalf/app redline.yml on main (workflow_dispatch) is on this runner's list", 'no event file');
  // Not a Redline row: the same build rule runs its job.
  assertRan(guard(rd(), { list: null, rule: 'askalf/app main web-deploy.yml\n' }), "askalf/app web-deploy.yml on main (workflow_dispatch) is on this runner's list", 'a build row');
});

test('a rule file that is missing, empty, a symlink or unreadable, or a line of another shape, lets no job run', () => {
  const refused = notListed('askalf/app', 'web-deploy.yml', 'main');
  for (const rule of ['missing', 'link', '', 'askalf/app main\n', 'askalf/app main web-deploy.yml extra\n', 'askalf/app main web-deploy.sh\n', 'askalf/app main web-deploy.yml\r\n']) {
    const r = guard(rd(), { rule });
    if (!r) continue;   // no symlink right on this box
    assertRefused(r, refused, `a rule ${JSON.stringify(rule)}`);
  }
  assertRefused(guard({ ...rd(), PITLANE_ROW_ALLOW_FILE: '' }), refused, 'a rule file named as empty');
  if (process.getuid?.() !== 0) assertRefused(guard(rd(), { rule: 'askalf/app main web-deploy.yml\n', ruleMode: 0o000 }), refused, 'an unreadable rule');
});

test('a refusal on a rule row outside a runner unit is launched with the test\'s own cgroup root, never the host\'s', () => {
  // Its refusal reads the unit's cgroup.procs under that root and kills what it lists: under the host's
  // /sys/fs/cgroup, as root, that would be the host unit the cgroup line names.
  const r = guard(rd({ file: 'evil.yml' }), { rule: 'askalf/app main web-deploy.yml\n', cgroup: '0::/system.slice/pl-no-such-unit.service' });
  assertRefused(r, notListed('askalf/app', 'evil.yml', 'main'));
  assert.equal(r.cgroupRoot, r.standIn, 'launched with the stand-in root');
});

test('with no worker among its parents, a refusal on a rule row kills every process of its own unit: the listener and the rest, and the job\'s, so no step after the hook runs', linux, async () => {
  const unit = 'gha-ephemeral-first-party@app-build-e1.service';
  // Two other processes of the unit (a listener, a child of the job), and the job's own after them.
  const others = [spawn('/bin/sleep', ['30'], { stdio: 'ignore' }), spawn('/bin/sleep', ['30'], { stdio: 'ignore' })];
  const ended = others.map((c) => new Promise((resolve) => c.on('exit', (code, signal) => resolve(signal))));
  let r;
  try {
    r = guard(rd({ file: 'evil.yml' }), { rule: 'askalf/app main web-deploy.yml\n', cgroup: `0::/gha.slice/${unit}`, inUnit: true, unitPids: others.map((c) => c.pid) });
    const signals = await Promise.all(ended.map((e) => Promise.race([e, new Promise((resolve) => setTimeout(() => resolve('alive'), 3000))])));
    assert.deepEqual(signals, ['SIGKILL', 'SIGKILL'], 'every other process of the unit was killed');
  } finally {
    for (const c of others) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  }
  assert.equal(r.signal, 'SIGKILL', `the process that ran the hook was killed: ${r.text}`);
  assert.doesNotMatch(r.text, /step-ran/, 'no step ran after the hook');
  assert.ok(r.text.startsWith(`::error title=pitlane build guard::${notListed('askalf/app', 'evil.yml', 'main')}\n`), r.text);
  assert.equal(r.systemctl, '', 'no systemd call: a job account cannot make one');
  assert.equal(r.sleep, '5\n', 'after the wait');
  // A listed job: the process goes on to its step.
  const ok = guard(rd(), { rule: 'askalf/app main web-deploy.yml\n', cgroup: `0::/gha.slice/${unit}`, inUnit: true });
  assert.equal(ok.signal, null, ok.text);
  assert.match(ok.text, /^step-ran$/m);
  // A root build row (no rule file) does not kill its unit's processes itself: systemd does that.
  const rootRow = guard(rd({ file: 'evil.yml' }), { cgroup: `0::/gha.slice/${unit}`, inUnit: true });
  assert.equal(rootRow.signal, null, rootRow.text);
  assert.match(rootRow.text, /^step-ran$/m);
});

test('the example list: three fields a line, no CR, no line twice, and each runs', () => {
  assert.ok(!EXAMPLE.includes('\r'));
  const lines = EXAMPLE.split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  assert.ok(lines.length > 1);
  assert.equal(new Set(lines.map((l) => l.split(/\s+/).join(' '))).size, lines.length, 'a line twice');
  for (const line of lines) {
    const [repo, branch, file, ...rest] = line.split(/\s+/);
    assert.equal(rest.length, 0, line);
    assert.match(repo, /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, line);
    assert.match(branch, /^[A-Za-z0-9._/-]+$/, line);
    assert.match(file, /^[A-Za-z0-9._-]+\.ya?ml$/, line);
    const r = guard(job({ repo, branch, file, event: 'push' }), { list: EXAMPLE });
    assert.equal(r.status, 0, `${line}: ${r.text}`);
  }
});

test('the build rows read the bootstrap from an optional settings file, and the example\'s is a deploy of the example list', () => {
  const unit = readFileSync(join(HERE, 'gha-ephemeral-build@.service'), 'utf8');
  assert.match(unit, /^EnvironmentFile=-\/etc\/askalf\/pitlane-build\.env$/m, 'optional: a host without it runs every job by the list');
  assert.ok(!EXAMPLE_ENV.includes('\r'));
  const set = EXAMPLE_ENV.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(set.length, 1, 'one setting');
  const m = /^PITLANE_BUILD_BOOTSTRAP="([^"]*)"$/.exec(set[0]);
  assert.ok(m, set[0]);
  const [repo, branch, file] = m[1].split(' ');
  const deploy = job({ repo, branch, file, event: 'push' });
  assertRan(guard(deploy, { bootstrap: m[1], list: null }), `${repo} ${file} on ${branch} (push) runs without the list: it is the deploy that installs it`);
  assertRan(guard(deploy, { bootstrap: null, list: EXAMPLE }), `${repo} ${file} on ${branch} (push) is on this runner's list`, 'and the example list has it, as a host\'s does');
});

test('the defaults are the host\'s: the deployed list, no bootstrap, the runner\'s worker and the guard\'s own cgroup; it waits before it kills', () => {
  assert.match(SRC, /^allow="\$\{PITLANE_BUILD_ALLOW:-\/etc\/askalf\/runners\.build-allow\}"$/m);
  assert.match(SRC, /^bootstrap="\$\{PITLANE_BUILD_BOOTSTRAP:-\}"$/m);
  assert.doesNotMatch(SRC, /[A-Za-z0-9-]+\/[A-Za-z0-9._-]+ [A-Za-z0-9._/-]+ [A-Za-z0-9._-]+\.ya?ml/, 'the bootstrap deploy is configuration, not code');
  assert.match(SRC, /^worker="\$\{PITLANE_RUNNER_WORKER:-Runner\.Worker\}"$/m);
  assert.ok(SRC.includes('<"${PITLANE_CGROUP:-/proc/self/cgroup}"'));
  assert.ok(SRC.indexOf('sleep 5') < SRC.indexOf('kill -KILL'));
  assert.ok(SRC.indexOf('sleep 5') < SRC.indexOf('systemctl kill'));
});
