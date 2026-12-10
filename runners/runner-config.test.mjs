// node --test runners/runner-config.test.mjs
// runner-config.mjs against runners/examples/ (a consistent set) and against that set with one mistake at a time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ACCOUNTS, FILES, configProblems, readConfig, rows, isBranchName } from './runner-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLES = readConfig(join(HERE, 'examples'));

/** The example set with `file` changed by `edit` (text => text); returns its problems. */
function problemsWith(file, edit) {
  return configProblems({ ...EXAMPLES, [file]: edit(EXAMPLES[file]) });
}
/** Replace `a` in text exactly once. */
const swap = (a, b) => (t) => {
  assert.equal(t.split(a).length, 2, `the example text has ${JSON.stringify(a)} once`);
  return t.replace(a, b);
};
const add = (line) => (t) => `${t}${line}\n`;
/** One problem, at `file:line`, that matches `re`. */
function assertOne(problems, at, re) {
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.ok(problems[0].startsWith(`${at}: `), problems[0]);
  assert.match(problems[0], re);
}

test('the examples are a consistent set, and every file of the set is among them', () => {
  assert.deepEqual(configProblems(EXAMPLES), []);
  for (const f of FILES) assert.ok(rows(EXAMPLES[f]).length, `${f} has rows`);
  const manifest = rows(EXAMPLES['runners.manifest']).map((r) => r.words);
  assert.deepEqual([...new Set(manifest.map((r) => r[3]))].sort(), Object.keys(ACCOUNTS).filter((a) => a !== 'gha-oss-write').sort(), 'each account but the upstream write one has an example row');
});

test('rows() drops comments and blank lines and keeps line numbers', () => {
  assert.deepEqual(rows('# c\n\n  a  b # tail\nc\n').map((r) => [r.n, r.words]), [[3, ['a', 'b']], [4, ['c']]]);
});

test('the CLI checks runners/examples by default and exits 1 with a line per problem', () => {
  const ok = spawnSync(process.execPath, [join(HERE, 'runner-config.mjs')], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /consistent/);
  const dir = mkdtempSync(join(tmpdir(), 'runner-config-'));
  try {
    for (const f of FILES) writeFileSync(join(dir, f), EXAMPLES[f]);
    writeFileSync(join(dir, 'runners.cpu'), `${EXAMPLES['runners.cpu']}ghost cpus=2\n`);
    const bad = spawnSync(process.execPath, [join(HERE, 'runner-config.mjs'), dir], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^runners\.cpu:\d+: ghost is not a row of runners\.manifest$/m);
    assert.match(bad.stdout, /: 1 problem$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing file reads as empty, and an empty manifest is a problem', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-config-'));
  try {
    const texts = readConfig(dir);
    assert.deepEqual(Object.keys(texts), FILES);
    assert.ok(Object.values(texts).every((t) => t === ''));
    assert.deepEqual(configProblems(texts), ['runners.manifest:0: no rows']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest: columns, names, scopes, tiers, accounts, paths, labels and modes', () => {
  const m = 'runners.manifest';
  const row = 'oss-1            org:example-forks   exec   gha-oss      /srv/gha/oss-1            self-hosted,Linux,X64,oss        ephemeral';
  const cases = [
    [row.replace(' ephemeral', ''), /6 columns, not 7/],
    [row.replace('oss-1 ', '-oss-1'), /is not a runner name/],
    [row.replace('org:example-forks', 'user:example'), /scope user:example is not/],
    [row.replace('exec   gha-oss ', 'write  gha-oss '), /tier write is not read, exec or build/],
    [row.replace('gha-oss ', 'gha-ci  '), /no unit template runs as gha-ci/],
    [row.replace('exec   gha-oss ', 'read   gha-oss '), /gha-oss serves the exec tier, not read/],
    [row.replace('/srv/gha/oss-1 ', 'srv/gha/oss-1  '), /is not an absolute path/],
    [row.replace('self-hosted,Linux,X64,oss', 'Linux,X64,oss,self-hosted'), /labels do not start self-hosted,Linux,X64/],
    [row.replace('ephemeral', 'pinned'), /mode pinned is not ephemeral, adopt or managed/],
    [row.replace('ephemeral', 'adopt'), /an org row is ephemeral \(JIT\) only/],
  ];
  const at = rows(EXAMPLES[m]).find((r) => r.words[0] === 'oss-1').n;
  for (const [line, re] of cases) {
    const problems = problemsWith(m, swap(row, line)).filter((p) => p.startsWith(`${m}:`));
    assert.ok(problems.length >= 1, `${line}: no problem`);
    assert.ok(problems.some((p) => p.startsWith(`${m}:${at}: `) && re.test(p)), `${line}:\n${problems.join('\n')}`);
  }
});

test('manifest: a row twice, a build row that is not a repository\'s, an exec row with no cpu line', () => {
  const m = 'runners.manifest';
  const dup = rows(EXAMPLES[m]).find((r) => r.words[0] === 'pool-e1');
  assertOne(problemsWith(m, add(dup.raw)), `${m}:${rows(EXAMPLES[m]).at(-1).n + 1}`, /pool-e1 is listed twice/);
  assert.ok(problemsWith(m, swap('repo:example/app    build', 'pool:example        build')).some((p) => /a build row runs as root, so it serves one repository/.test(p)));
  const noCpu = 'app-exec-e3      repo:example/app    exec   gha-exec     /srv/gha/app-exec-e3      self-hosted,Linux,X64,app-exec   ephemeral';
  const problems = problemsWith(m, add(noCpu));
  assert.ok(problems.some((p) => /app-exec-e3 is retired and still in runners\.manifest/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /app-exec-e3 is an exec row with no runners\.cpu line/.test(p)), problems.join('\n'));
});

test('retired: a day, a reason, once, and not in the manifest', () => {
  const r = 'runners.retired';
  const n = rows(EXAMPLES[r]).at(-1).n + 1;
  assertOne(problemsWith(r, add('old-1 2026-13-40 gone')), `${r}:${n}`, /2026-13-40 is not a YYYY-MM-DD day/);
  assertOne(problemsWith(r, add('old-1 2026-01-02')), `${r}:${n}`, /old-1: no reason/);
  assertOne(problemsWith(r, add('app-exec-e3 2026-02-01 again')), `${r}:${n}`, /app-exec-e3 is retired twice/);
  // A row retired too early is also named where runners.cpu and runners.isolated still list it.
  assert.deepEqual(problemsWith(r, add('pool-e2 2026-02-01 folded')).map((p) => p.replace(/:\d+:/, ':')).sort(), [
    'runners.cpu: pool-e2 is retired',
    'runners.isolated: pool-e2 is retired',
    'runners.retired: pool-e2 is retired and still in runners.manifest',
  ]);
});

test('cpu: a known row once, cpus at least 1, a weight in range, and no retired row', () => {
  const c = 'runners.cpu';
  const n = rows(EXAMPLES[c]).at(-1).n + 1;
  assertOne(problemsWith(c, add('ghost cpus=2')), `${c}:${n}`, /ghost is not a row of runners\.manifest/);
  assertOne(problemsWith(c, add('app-exec-e3 cpus=2')), `${c}:${n}`, /app-exec-e3 is retired/);
  assertOne(problemsWith(c, add('pool-e1 cpus=2')), `${c}:${n}`, /pool-e1 is listed twice/);
  assertOne(problemsWith(c, swap('oss-1        cpus=2 weight=50', 'oss-1        cpus=0 weight=50')), `${c}:${n - 1}`, /cpus=0 is under 1/);
  assertOne(problemsWith(c, swap('oss-1        cpus=2 weight=50', 'oss-1        cpus=2 weight=20000')), `${c}:${n - 1}`, /weight=20000 is outside 1\.\.10000/);
  assertOne(problemsWith(c, swap('oss-1        cpus=2 weight=50', 'oss-1        cpus=2 nice=5')), `${c}:${n - 1}`, /nice=5 is not cpus=N or weight=W/);
});

test('isolated: a known row once, never root, a group name, and an account useradd takes that no other row has', () => {
  const i = 'runners.isolated';
  const n = rows(EXAMPLES[i]).at(-1).n + 1;
  assertOne(problemsWith(i, add('ghost groups=none')), `${i}:${n}`, /ghost is not a row of runners\.manifest/);
  assertOne(problemsWith(i, add('app-build-e1 groups=none')), `${i}:${n}`, /app-build-e1 runs as root and cannot be isolated/);
  assert.ok(problemsWith(i, add('pool-e1 groups=none')).some((p) => /pool-e1 is listed twice/.test(p)));
  assert.ok(problemsWith(i, add('app-exec-e3 groups=none')).some((p) => p.startsWith(`${i}:${n}: app-exec-e3 is retired`)));
  const longName = 'pool-e2          groups=none';
  assert.ok(problemsWith(i, swap(longName, 'pool-e2          groups=none account=gx-a-very-long-account-name-for-pool-e2')).some((p) => /over useradd's 32 characters/.test(p)));
  assert.ok(problemsWith(i, swap(longName, 'pool-e2          groups=none account=pool-e2')).some((p) => /account pool-e2 is not a gx- account name/.test(p)));
  assert.ok(problemsWith(i, swap(longName, 'pool-e2          groups=none account=gx-pool-e1')).some((p) => /account gx-pool-e1 is also pool-e1's/.test(p)));
  assert.ok(problemsWith(i, swap(longName, 'pool-e2          groups=Bad!')).some((p) => /groups=Bad! is not a group name/.test(p)));
  assert.ok(problemsWith(i, swap(longName, 'pool-e2          group=none')).some((p) => /group=none is not groups=, account=, dispatch=, runas, runas= or review/.test(p)));
});

test('isolated: runas on a build-lane row of one repository in its own directory, and on no other', () => {
  const i = 'runners.isolated';
  const m = 'runners.manifest';
  const at = (name) => rows(EXAMPLES[i]).find((r) => r.words[0] === name).n;
  const runas = swap('app-exec-e1      groups=none', 'app-exec-e1      groups=none runas');
  // app-exec-e1 as a build-lane row (its label <repo>-buildlane), optionally with its directory elsewhere.
  const asBuild = (dir = '/srv/gha/app-exec-e1') => EXAMPLES[m].replace(/^(app-exec-e1\s+\S+\s+\S+\s+\S+\s+)\S+(\s+)(\S+)/m, (_, head, sp, labels) => `${head}${dir}${sp}${labels.replace(/app-exec\b/, 'app-buildlane')}`);
  assert.notEqual(asBuild(), EXAMPLES[m]);
  const withRunas = (manifest) => configProblems({ ...EXAMPLES, [m]: manifest, [i]: runas(EXAMPLES[i]) });
  assert.deepEqual(withRunas(asBuild()), []);
  assert.ok(withRunas(EXAMPLES[m]).some((p) => p.startsWith(`${i}:${at('app-exec-e1')}: app-exec-e1: runas is for a build-lane row`)), 'not a build-lane row');
  assertOne(problemsWith(i, swap('pool-e1          groups=none', 'pool-e1          groups=none runas')), `${i}:${at('pool-e1')}`, /pool-e1: runas (needs a repo: row|is for a build-lane row)/);
  const problems = withRunas(asBuild('/opt/gha/app-exec-e1'));
  assert.ok(problems.some((p) => p.startsWith(`${i}:${at('app-exec-e1')}: app-exec-e1: runas needs the row's own directory, /srv/gha/app-exec-e1`)), problems.join('\n'));
});

test('isolated: runas=<repo> on an ephemeral row of that repository or its owner, in its own directory, never a build-lane row, and one run account word', () => {
  const i = 'runners.isolated';
  const m = 'runners.manifest';
  const at = (name) => rows(EXAMPLES[i]).find((r) => r.words[0] === name).n;
  const words = (w) => swap('app-exec-e1      groups=none', `app-exec-e1      groups=none ${w}`);
  const withWords = (w, manifest = EXAMPLES[m]) => configProblems({ ...EXAMPLES, [m]: manifest, [i]: words(w)(EXAMPLES[i]) });
  const line = (name) => `${i}:${at(name)}: ${name}: `;
  // app-exec-e1 is an ephemeral repo: row of example/app in /srv/gha/app-exec-e1.
  assert.deepEqual(withWords('runas=app'), []);
  const asOrg = EXAMPLES[m].replace(/^(app-exec-e1\s+)repo:example\/app/m, '$1org:example');
  assert.notEqual(asOrg, EXAMPLES[m]);
  assert.deepEqual(withWords('runas=lane', asOrg), [], 'an org row: any repository of the owner');
  for (const [w, manifest, re] of [
    ['runas=other', EXAMPLES[m], /runas=other needs an org: row or a repo: row of other/],
    ['runas=', EXAMPLES[m], /runas= names no repository/],
    ['runas=..', EXAMPLES[m], /runas= names no repository/],
    ['runas=a/b', EXAMPLES[m], /runas= names no repository/],
    ['runas runas=app', EXAMPLES[m], /more than one of runas and runas=/],
    ['runas=app runas=app', EXAMPLES[m], /more than one of runas and runas=/],
    ['runas=app', EXAMPLES[m].replace(/app-exec(\s+ephemeral)$/m, 'app-buildlane$1'), /runas= is not for a build-lane row/],
    ['runas=app', EXAMPLES[m].replace(/^(app-exec-e1\s+\S+\s+\S+\s+\S+\s+)\/srv\/gha\/app-exec-e1/m, '$1/opt/gha/app-exec-e1'), /runas= needs the row's own directory/],
    ['runas=app', EXAMPLES[m].replace(/app-exec(\s+)ephemeral$/m, 'app-exec$1adopt'), /runas= is for an ephemeral row/],
  ]) {
    const problems = withWords(w, manifest);
    assert.ok(problems.some((p) => p.startsWith(line('app-exec-e1')) && re.test(p)), `${w}: ${problems.join('\n')}`);
  }
  for (const groups of ['gha-buildlane', 'gha-runas']) {
    assert.ok(configProblems({ ...EXAMPLES, [i]: swap('app-exec-e1      groups=none', `app-exec-e1      groups=${groups} runas=app`)(EXAMPLES[i]) }).some((p) => /runas= is not for a build-lane row/.test(p)), groups);
  }
  assert.ok(withWords('runas=app', EXAMPLES[m].replace(/app-exec(\s+ephemeral)$/m, 'App-BuildLane$1')).some((p) => /runas= is not for a build-lane row/.test(p)), 'a build-lane label in another case');
});

test('isolated: account= once on a row', () => {
  const i = 'runners.isolated';
  const at = rows(EXAMPLES[i]).find((r) => r.words[0] === 'pool-e2').n;
  assertOne(problemsWith(i, swap('pool-e2          groups=none', 'pool-e2          groups=none account=gx-pool-a account=gx-pool-b')), `${i}:${at}`, /pool-e2: account= is given twice/);
});

test('isolated: runas on an ephemeral row only', () => {
  const i = 'runners.isolated';
  const m = 'runners.manifest';
  const at = rows(EXAMPLES[i]).find((r) => r.words[0] === 'app-exec-e1').n;
  // app-exec-e1 as an adopt build-lane row in its own directory: the mode is all runas finds wrong.
  const adopted = EXAMPLES[m].replace(/^(app-exec-e1\s+\S+\s+\S+\s+\S+\s+\S+\s+)(\S+)(\s+)ephemeral$/m, (_, head, labels, sp) => `${head}${labels.replace(/app-exec\b/, 'app-buildlane')}${sp}adopt`);
  assert.notEqual(adopted, EXAMPLES[m]);
  const runas = swap('app-exec-e1      groups=none', 'app-exec-e1      groups=none runas');
  assertOne(configProblems({ ...EXAMPLES, [m]: adopted, [i]: runas(EXAMPLES[i]) }), `${i}:${at}`, /app-exec-e1: runas is for an ephemeral row/);
});

test('isolated: runas on a repo: row only', () => {
  const i = 'runners.isolated';
  const at = rows(EXAMPLES[i]).find((r) => r.words[0] === 'pool-e1').n;
  assertOne(problemsWith(i, swap('pool-e1          groups=none', 'pool-e1          groups=none runas')), `${i}:${at}`, /pool-e1: runas needs a repo: row, whose workspace is one repository's/);
});

test('isolated: review on an ephemeral row of one repository in its own directory, and on no build-lane row', () => {
  const i = 'runners.isolated';
  const m = 'runners.manifest';
  const at = (name) => rows(EXAMPLES[i]).find((r) => r.words[0] === name).n;
  const review = (words) => swap('app-exec-e1      groups=none', `app-exec-e1      groups=none ${words}`);
  // app-exec-e1 is an ephemeral repo: row in /srv/gha/app-exec-e1, as a fix row is.
  assert.deepEqual(problemsWith(i, review('review')), []);
  assertOne(problemsWith(i, swap('pool-e1          groups=none', 'pool-e1          groups=none review')), `${i}:${at('pool-e1')}`, /pool-e1: review needs a repo: row, of one repository/);
  const withReview = (manifest, words = 'review') => configProblems({ ...EXAMPLES, [m]: manifest, [i]: review(words)(EXAMPLES[i]) });
  // A build-lane row, by its label or by runas, holds no fix.
  const asBuild = EXAMPLES[m].replace(/^(app-exec-e1\s+\S+\s+\S+\s+\S+\s+\S+\s+)(\S+)/m, (_, head, labels) => `${head}${labels.replace(/app-exec\b/, 'app-buildlane')}`);
  assert.notEqual(asBuild, EXAMPLES[m]);
  assert.ok(withReview(asBuild).some((p) => p.startsWith(`${i}:${at('app-exec-e1')}: app-exec-e1: review is not for a build-lane row, which holds no fix`)), 'labelled a build-lane row');
  assert.ok(withReview(asBuild, 'runas review').some((p) => /app-exec-e1: review is not for a build-lane row/.test(p)), 'labelled a build-lane row, with runas too');
  // runas alone makes no build-lane row for the review door (runas itself has rules of its own).
  assert.ok(!withReview(EXAMPLES[m], 'runas review').some((p) => /review is not for a build-lane row/.test(p)), 'runas on a row that is no build-lane row');
  const inKeyGroup = configProblems({ ...EXAMPLES, [i]: swap('app-exec-e1      groups=none', 'app-exec-e1      groups=gha-buildlane review')(EXAMPLES[i]) });
  assert.ok(inKeyGroup.some((p) => p.startsWith(`${i}:${at('app-exec-e1')}: app-exec-e1: review is not for a build-lane row, which holds no fix`)), 'in the build lane\'s key file group');
  const elsewhere = EXAMPLES[m].replace(/^(app-exec-e1\s+\S+\s+\S+\s+\S+\s+)\S+/m, (_, head) => `${head}/opt/gha/app-exec-e1`);
  assert.ok(withReview(elsewhere).some((p) => p.startsWith(`${i}:${at('app-exec-e1')}: app-exec-e1: review needs the row's own directory, /srv/gha/app-exec-e1`)), 'its own directory');
  const persistent = EXAMPLES[m].replace(/^(app-exec-e1\s.*\s)ephemeral$/m, '$1persistent');
  assert.notEqual(persistent, EXAMPLES[m]);
  assert.ok(withReview(persistent).some((p) => /app-exec-e1: review is for an ephemeral row/.test(p)), 'an ephemeral row');
});

test('isolated: an exec row on the tier account leaves its group, and a lane row keeps exactly its lane\'s', () => {
  const i = 'runners.isolated';
  const at = (name) => rows(EXAMPLES[i]).find((r) => r.words[0] === name).n;
  assertOne(problemsWith(i, swap('pool-e2          groups=none\n', '')), `runners.manifest:${rows(EXAMPLES['runners.manifest']).find((r) => r.words[0] === 'pool-e2').n}`, /pool-e2 runs as gha-exec, whose group opens every unisolated exec row's directory/);
  assertOne(problemsWith(i, swap('pool-e2          groups=none', 'pool-e2          groups=gha-exec')), `${i}:${at('pool-e2')}`, /pool-e2 keeps gha-exec's group/);
  assertOne(problemsWith(i, swap('pool-e2          groups=none', 'pool-e2')), `${i}:${at('pool-e2')}`, /pool-e2 keeps gha-exec's group/);
  assertOne(problemsWith(i, swap('oss-1            groups=gha-oss', 'oss-1            groups=none')), `${i}:${at('oss-1')}`, /oss-1 reads gha-oss's key files: give it groups=gha-oss/);
  assertOne(problemsWith(i, swap('app-redline-e1   groups=gha-redline', 'app-redline-e1   groups=gha-oss')), `${i}:${at('app-redline-e1')}`, /give it groups=gha-redline/);
  assertOne(problemsWith(i, swap('oss-read-1       groups=gha-oss-read\n', '')), `runners.manifest:${rows(EXAMPLES['runners.manifest']).find((r) => r.words[0] === 'oss-read-1').n}`, /oss-read-1 runs as gha-oss-read/);
});

test('isolated: a gha-redline row with no redline label (fleet status) holds no group, and a Redline row keeps its', () => {
  const row = 'app-status-e1    repo:example/app    read   gha-redline  /srv/gha/app-status-e1    self-hosted,Linux,X64,fleet-status ephemeral';
  const withRow = (isolatedLine) => configProblems({
    ...EXAMPLES,
    'runners.manifest': `${EXAMPLES['runners.manifest']}${row}
`,
    'runners.isolated': `${EXAMPLES['runners.isolated']}${isolatedLine}
`,
  });
  assert.deepEqual(withRow('app-status-e1    groups=none'), []);
  const last = rows(`${EXAMPLES['runners.isolated']}x
`).at(-1).n;
  assertOne(withRow('app-status-e1    groups=gha-redline'), `runners.isolated:${last}`, /app-status-e1 takes no redline job, so it reads none of gha-redline's key files: give it groups=none/);
  assertOne(withRow('app-status-e1'), `runners.isolated:${last}`, /give it groups=none/);
  // Managed, its service runs as gha-redline whatever its groups= says: a Redline row, refused as one.
  const managed = configProblems({ ...EXAMPLES, 'runners.manifest': `${EXAMPLES['runners.manifest']}${row.replace(/ephemeral$/, 'managed')}\n`, 'runners.isolated': `${EXAMPLES['runners.isolated']}app-status-e1    groups=none\n` });
  assert.ok(managed.some((p) => /app-status-e1 is a Redline row, which runs only as an ephemeral row/.test(p)), managed.join('\n'));
  // The Redline row itself still needs its lane's group.
  assertOne(problemsWith('runners.isolated', swap('app-redline-e1   groups=gha-redline', 'app-redline-e1   groups=none')), `runners.isolated:${rows(EXAMPLES['runners.isolated']).find((r) => r.words[0] === 'app-redline-e1').n}`, /app-redline-e1 reads gha-redline's key files: give it groups=gha-redline/);
});

test('isolated: dispatch= names a branch, once, on an ephemeral Redline row of one repository', () => {
  const i = 'runners.isolated';
  const at = (name) => rows(EXAMPLES[i]).find((r) => r.words[0] === name).n;
  const line = 'app-redline-e1   groups=gha-redline dispatch=main';
  const red = (words) => swap(line, `app-redline-e1   groups=gha-redline ${words}`);
  assert.deepEqual(problemsWith(i, red('dispatch=main')), []);
  assert.deepEqual(problemsWith(i, red('dispatch=release/2026')), []);
  assertOne(problemsWith(i, red('dispatch=main dispatch=master')), `${i}:${at('app-redline-e1')}`, /dispatch= is given twice/);
  assertOne(problemsWith(i, red('dispatch=ma~in')), `${i}:${at('app-redline-e1')}`, /dispatch=ma~in is not a branch name/);
  assertOne(problemsWith(i, red('dispatch=')), `${i}:${at('app-redline-e1')}`, /is not a branch name/);
  for (const bad of ['release//2026', 'main..old', 'x.lock', 'main.', '/main', 'main/', '-main', 'HEAD', 'a/.b']) {
    assertOne(problemsWith(i, red(`dispatch=${bad}`)), `${i}:${at('app-redline-e1')}`, /is not a branch name/);
  }
  assert.ok(problemsWith(i, swap(line, 'app-redline-e1   groups=gha-buildlane dispatch=main')).some((p) => /dispatch= is not for a build-lane row/.test(p)));
  // The word is required on a Redline row (a row in gha-redline without the label is refused as such
  // already: give it groups=none).
  assertOne(problemsWith(i, red('')), `${i}:${at('app-redline-e1')}`, /app-redline-e1 is a Redline row and needs dispatch=/);
  // A copied exec row given the keys' group without the label: no other check names it, this one does.
  assertOne(problemsWith(i, swap('app-exec-e1      groups=none', 'app-exec-e1      groups=gha-redline')), `${i}:${at('app-exec-e1')}`, /app-exec-e1 is a Redline row and needs dispatch=/);
  // A Redline row is only ever ephemeral: its listener checks its rule at every start.
  const managed = configProblems({ ...EXAMPLES, 'runners.manifest': EXAMPLES['runners.manifest'].replace(/^(app-redline-e1 .*)ephemeral$/m, '$1managed') });
  assert.ok(managed.some((p) => /app-redline-e1 is a Redline row, which runs only as an ephemeral row/.test(p)), managed.join('\n'));
  // The org exception is never a build-lane or runas row.
  const org = configProblems({ ...EXAMPLES, 'runners.manifest': `${EXAMPLES['runners.manifest']}oss-lane-redline-e1 org:sprayberry-code read gha-redline /srv/gha/oss-lane-redline-e1 self-hosted,Linux,X64,redline ephemeral\n`, 'runners.isolated': `${EXAMPLES['runners.isolated']}oss-lane-redline-e1 groups=gha-runas\n` });
  assert.ok(org.some((p) => /oss-lane-redline-e1 is in REDLINE_UNGUARDED_ROWS and is never a build-lane or runas row/.test(p)), org.join('\n'));
  const orgUp = configProblems({ ...EXAMPLES, 'runners.manifest': `${EXAMPLES['runners.manifest']}oss-lane-redline-e1 org:sprayberry-code read gha-redline /srv/gha/oss-lane-redline-e1 self-hosted,Linux,X64,redline ephemeral\n`, 'runners.isolated': `${EXAMPLES['runners.isolated']}oss-lane-redline-e1 groups=gha-redline runas=lane\n` });
  assert.ok(orgUp.some((p) => /oss-lane-redline-e1 is in REDLINE_UNGUARDED_ROWS and is never a build-lane or runas row/.test(p)), orgUp.join('\n'));
  assert.ok(problemsWith(i, swap('app-exec-e1      groups=none', 'app-exec-e1      groups=gha-redline-meta')).some((p) => /groups=gha-redline-meta is given by apply alone/.test(p)));
  // A Redline row the list does not name at all.
  const m = 'runners.manifest';
  const missing = configProblems({ ...EXAMPLES, [i]: EXAMPLES[i].replace(/^app-redline-e1 .*\n/m, '') });
  assert.ok(missing.some((p) => p.startsWith(m) && /app-redline-e1 is a Redline row: list it in runners.isolated with dispatch=/.test(p)), missing.join('\n'));
  // An unlabelled row may be a Redline row by its account's host groups, which apply decides: the word passes here.
  assert.deepEqual(problemsWith(i, swap('app-exec-e1      groups=none', 'app-exec-e1      groups=none dispatch=main')), []);
});

test('build-allow: three fields of the right shapes, no CR, once each', () => {
  const b = 'runners.build-allow';
  const n = rows(EXAMPLES[b]).at(-1).n + 1;
  assertOne(problemsWith(b, add('example/app main')), `${b}:${n}`, /2 fields, not <owner\/repo> <branch> <file>/);
  assertOne(problemsWith(b, add('example/app main deploy.yml extra')), `${b}:${n}`, /4 fields/);
  assertOne(problemsWith(b, add('example/app main release.yml\r')), `${b}:${n}`, /a CR: the guard matches no job on this line/);
  assertOne(problemsWith(b, add('example main release.yml')), `${b}:${n}`, /example is not an owner\/repo/);
  assertOne(problemsWith(b, add('example/app ma!n release.yml')), `${b}:${n}`, /ma!n is not a branch name/);
  assertOne(problemsWith(b, add('example/app main release.sh')), `${b}:${n}`, /release\.sh is not a workflow file name/);
  assertOne(problemsWith(b, add('example/app  main   deploy.yml')), `${b}:${n}`, /example\/app main deploy\.yml is listed twice/);
});

test('an account named like an inherited property is not an account', () => {
  for (const user of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const p = problemsWith('runners.manifest', add(`row-x repo:askalf/pitlane exec ${user} /srv/gha/x self-hosted,Linux,X64 ephemeral`));
    assert.ok(p.some((l) => l.includes(`row-x: no unit template runs as ${user}`)), `${user}: ${p.join(' | ')}`);
    assert.ok(!p.some((l) => l.includes('serves the')), 'no message built from the inherited value');
  }
});

test("a dispatch= branch is one git takes: the validator agrees with git check-ref-format on a table, plus git branch's two refusals", (t) => {
  const table = ['main', 'master', '_release', 'release/2026', 'foo./bar', 'a_b', 'a-b', '1', 'x.lockx', 'a/HEAD',
    'release//2026', 'main..old', 'x.lock', 'a.lock/b', 'foo.', '.foo', 'a/.b', 'main/', '/main', 'a b', 'ma~in'];
  const git = spawnSync('git', ['--version']);
  if (git.status !== 0) { t.skip('no git here'); return; }
  for (const b of table) {
    const ok = spawnSync('git', ['check-ref-format', `refs/heads/${b}`]).status === 0;
    assert.equal(isBranchName(b), ok, b);
  }
  for (const b of ['HEAD', '-main']) assert.equal(isBranchName(b), false, b);
});
