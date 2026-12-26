// node --test runners/pitlane-runas.test.mjs
// The run account broker (pitlane-runas.mjs: client, broker, the command unit's first process) and the
// run accounts gha-runners-apply.sh keeps for it (docs/run-accounts.md). systemd-run is replaced by a
// stand-in script and the host's view by a stand-in object, so no test needs root or starts a unit;
// apply's functions run in bash against a temporary directory with stand-in commands.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ARGV_VAR, BASE_ENV, CLIENT_FAILED, EGRESS_CONNECTIONS, EGRESS_DIR, FrameReader, NET_ENV, NET_VAR, forwarder, MAX_FRAME, MAX_REQUEST, MAX_UNANSWERED, NOT_STARTED, admit, broker, clientArgs, commandUnit,
  brokerSocket, clientSocket, clientTargets, cpuShape, cwdProblem, exitCode, frame, inUnit, innerArgv, innerExit, instancePeer, parseRequest, request, runClient, showUnit, showValues,
  systemdRunArgs, unitFree, isolatedAccount, parseIsolated, parseManifest, rowFromLists, runnerUnitOf,
} from './pitlane-runas.mjs';
import { MAX_HEAD } from './pitlane-egress.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** `s` as a regular expression that matches it and nothing else. */
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SELF = join(HERE, 'pitlane-runas.mjs');
const posixOnly = { skip: process.platform === 'win32' ? 'unix sockets and sh' : false };
const ROW = 'app-buildlane-e1';
const ACCT = `gx-${ROW}`;
const RUN = `gr-${ROW}`;
const UNIT = `gha-ephemeral-first-party@${ROW}.service`;
const LABELS = 'self-hosted,Linux,X64,app-buildlane';
/** The deployed lists as install.sh puts them: the row listed with runas, and a fix row beside it. */
const LISTS = {
  isolated: `# isolated rows\n${ROW} groups=gha-buildlane runas   # the build lane\napp-fix-e1 groups=gha-fix\n`,
  manifest: `# name scope tier user dir labels mode\n${ROW}  repo:example-org/app  exec  gha-exec  /srv/gha/${ROW}  ${LABELS}  ephemeral\n`
    + `app-fix-e1 repo:example-org/app exec gha-exec /srv/gha/app-fix-e1 self-hosted,app-fix ephemeral\n`,
};
const ROWOF = { row: ROW, account: ACCT, repo: 'app', runAs: RUN, workspace: `/srv/gha/${ROW}/_work/app/app`, cache: `/var/lib/gha/toolcache/${ROW}`, upstream: false };
/** An upstream row: an org row listed with runas=<repo>, whose jobs' workspace is that repository's. */
const UPLISTS = {
  isolated: 'oss-e1 groups=gha-oss runas=lane   # upstream code\n',
  manifest: 'oss-e1 org:example-code exec gha-oss /srv/gha/oss-e1 self-hosted,Linux,X64,oss ephemeral\n',
};
const UPOF = { row: 'oss-e1', account: 'gx-oss-e1', repo: 'lane', runAs: 'gr-oss-e1', workspace: '/srv/gha/oss-e1/_work/lane/lane', cache: '/var/lib/gha/toolcache/oss-e1', upstream: true };
const WS = `/srv/gha/${ROW}/_work/app/app`;
const INSTANCE = '3-4242-1960';
/** The runner unit's control group, as systemd reports it. */
const CG = `/gha.slice/gha-exec.slice/${UNIT}`;

// ---------- the wire ----------

test('frames: type, length and payload survive any split, and a bad frame stops the reader', () => {
  const bytes = Buffer.concat([frame('o', 'out'), frame('e', Buffer.from([0, 1, 2])), frame('x', '{"code":3}')]);
  for (let cut = 0; cut <= bytes.length; cut++) {
    const r = new FrameReader();
    const got = [...r.push(bytes.subarray(0, cut)), ...r.push(bytes.subarray(cut))];
    assert.deepEqual(got.map((f) => [f.type, f.payload.toString('hex')]), [['o', '6f7574'], ['e', '000102'], ['x', Buffer.from('{"code":3}').toString('hex')]]);
  }
  assert.throws(() => new FrameReader().push(Buffer.from('q\0\0\0\0')), /no known type/);
  const big = Buffer.alloc(5); big.write('o', 0, 'latin1'); big.writeUInt32BE(MAX_FRAME + 1, 1);
  assert.throws(() => new FrameReader().push(big), /size limit/);
  assert.throws(() => frame('z', ''), /no frame type/);
});

test('a request is one JSON line: argv of strings and an absolute cwd, at most 64 KiB', () => {
  assert.deepEqual(parseRequest(request(['id', '-u'], '/w').trim()), { argv: ['id', '-u'], cwd: '/w', net: false });
  assert.deepEqual(parseRequest(request(['npm', 'ci'], '/w', true).trim()), { argv: ['npm', 'ci'], cwd: '/w', net: true });
  assert.ok(!request(['id'], '/w').includes('net'), 'a request without --net is the shape it always was');
  assert.equal(parseRequest('{"v":1,"argv":["id"],"cwd":"/","net":false}').net, false);
  for (const [line, why] of [
    ['nope', /not JSON/], ['{"v":2,"argv":["id"],"cwd":"/"}', /version 1/], ['null', /version 1/],
    ['{"v":1,"argv":[],"cwd":"/"}', /non-empty/], ['{"v":1,"argv":["id",3],"cwd":"/"}', /non-empty/],
    ['{"v":1,"argv":[""],"cwd":"/"}', /empty command/], [JSON.stringify({ v: 1, argv: ['a\0b'], cwd: '/' }), /NUL/],
    ['{"v":1,"argv":["id"],"cwd":"w"}', /absolute/], ['{"v":1,"argv":["id"]}', /absolute/],
    ['{"v":1,"argv":["id"],"cwd":"/","net":"yes"}', /net is not/], ['{"v":1,"argv":["id"],"cwd":"/","net":1}', /net is not/],
    [JSON.stringify({ v: 1, argv: ['x'.repeat(MAX_REQUEST)], cwd: '/' }), /size limit/],
  ]) assert.throws(() => parseRequest(line), why, line.slice(0, 60));
});

test('exit codes: the command\'s own, and 125 for anything that is no status; the client\'s arguments', () => {
  assert.equal(exitCode({ code: 0 }), 0);
  assert.equal(exitCode({ code: 143 }), 143);
  for (const s of [null, {}, { code: -1 }, { code: 256 }, { code: 1.5 }, { signal: 'SIGTERM' }, { error: 'x' }]) assert.equal(exitCode(s), CLIENT_FAILED);
  assert.equal(exitCode({ code: 125 }), 125, 'a command may exit 125 itself');
  assert.deepEqual(clientArgs(['--', 'id', '-u']), { net: false, argv: ['id', '-u'] });
  assert.deepEqual(clientArgs(['--net', '--', 'npm', 'ci']), { net: true, argv: ['npm', 'ci'] });
  assert.deepEqual(clientArgs(['--', 'x', '--net']), { net: false, argv: ['x', '--net'] });
  for (const bad of [[], ['id'], ['--'], ['--net'], ['--net', 'id'], ['-n', '--', 'id']]) assert.throws(() => clientArgs(bad), /usage/);
});

// ---------- the broker's checks ----------

test('the peer comes from the connection unit\'s name, which systemd builds from the connection; nothing else is a name', () => {
  assert.deepEqual(instancePeer(INSTANCE), { pid: 4242, uid: 1960 });
  for (const bad of ['', '12-3456', '12-3456-1970x', 'a-b-c', '12-3456-1970-1', '12-3456-', '1-2-12345678901']) assert.throws(() => instancePeer(bad), /no peer/, bad);
  assert.ok(inUnit(`0::${CG}\n`, CG));
  assert.ok(inUnit(`0::${CG}/sub\n`, CG));
  assert.ok(!inUnit(`0::/gha.slice/gha-exec.slice/gha-ephemeral-first-party@other-e1.service\n`, CG));
  assert.ok(!inUnit(`0::${CG}x\n`, CG));
  assert.ok(!inUnit(`0::/user.slice/user-1960.slice/delegated/${UNIT}\n`, CG), 'a cgroup of the unit\'s name elsewhere is not the unit');
  assert.ok(!inUnit(`0::/gha.slice/${UNIT}\n`, CG), 'nor one of the name in another slice');
  assert.ok(!inUnit('', CG));
  assert.ok(!inUnit(`0::${CG}\n`, ''), 'no control group from systemd, no match');
});

test('a row comes from the deployed lists, read as apply reads them, and only a listed build-lane row of one repository in its own directory', () => {
  assert.deepEqual(rowFromLists(LISTS, ACCT), ROWOF);
  assert.deepEqual(parseIsolated('a x  # c\n\n  # only a comment\nb\n'), [{ row: 'a', words: ['x'] }, { row: 'b', words: [] }]);
  assert.equal(isolatedAccount({ row: 'r', words: ['account=gx-other'] }), 'gx-other');
  assert.equal(isolatedAccount({ row: 'r', words: [] }), 'gx-r');
  assert.equal(isolatedAccount({ row: 'r', words: ['account='] }), null, 'an empty account= is not the default');
  assert.equal(isolatedAccount({ row: 'r', words: ['account=gx-a', 'account=gx-b'] }), null);
  assert.throws(() => parseManifest('a b c\n'), /seven fields/, 'a line cut short admits nobody');
  const iso = (line) => ({ ...LISTS, isolated: line });
  const man = (line) => ({ ...LISTS, manifest: line });
  const m = (over) => { const f = { name: ROW, scope: 'repo:example-org/app', tier: 'exec', user: 'gha-exec', dir: `/srv/gha/${ROW}`, labels: LABELS, mode: 'ephemeral', ...over }; return `${f.name} ${f.scope} ${f.tier} ${f.user} ${f.dir} ${f.labels} ${f.mode}\n`; };
  for (const [why, lists, account, re] of [
    ['not a gx- account', LISTS, 'gha-exec', /only a row's runner account/],
    ['no listed row has the account', LISTS, 'gx-other-e1', /not the account of exactly one listed row/],
    ['two listed rows have it', iso(`${ROW} runas\nother-e1 account=${ACCT} runas\n`), ACCT, /exactly one listed row/],
    ['listed without runas', iso(`${ROW} groups=gha-buildlane\n`), ACCT, /not listed with runas/],
    ['runas only in a comment', iso(`${ROW} groups=gha-buildlane # runas\n`), ACCT, /not listed with runas/],
    ['not in the manifest', man(m({ name: 'other-e1' })), ACCT, /not exactly one row of the manifest/],
    ['twice in the manifest', man(m({}) + m({})), ACCT, /not exactly one row/],
    ['a malformed manifest line', man(`${m({})}broken line\n`), ACCT, /seven fields/],
    ['not ephemeral', man(m({ mode: 'managed' })), ACCT, /not an ephemeral row/],
    ['a pool row', man(m({ scope: 'pool:askalf' })), ACCT, /not a repo: row/],
    ['an org row', man(m({ scope: 'org:askalf' })), ACCT, /not a repo: row/],
    ['a repository no path can carry', man(m({ scope: 'repo:askalf/..' })), ACCT, /not a repo: row/],
    ['another lane', man(m({ labels: 'self-hosted,app-fix' })), ACCT, /not app's build-lane row/],
    ['another repository\'s build label', man(m({ labels: 'self-hosted,other-buildlane' })), ACCT, /not app's build-lane row/],
    ['an empty account=', iso(`${ROW} account= runas\n`), ACCT, /names no single account/],
    ['two account= words', iso(`${ROW} account=${ACCT} account=gx-other runas\n`), ACCT, /names no single account/],
    ['a directory elsewhere', man(m({ dir: `/opt/gha/${ROW}` })), ACCT, /not in its own directory/],
  ]) assert.throws(() => rowFromLists(lists, account), re, why);
  const other = rowFromLists({ isolated: `${ROW} account=gx-app-b runas\n`, manifest: m({}) }, 'gx-app-b');
  assert.equal(other.runAs, 'gr-app-b', 'an account= row\'s run account follows its account');
});

test('an upstream row: runas=<repo> on an ephemeral row of that repository\'s owner or of it alone, in its own directory, never a build-lane row', () => {
  assert.deepEqual(rowFromLists(UPLISTS, 'gx-oss-e1'), UPOF);
  const up = (isolated, manifest = UPLISTS.manifest) => ({ isolated, manifest });
  const line = (over) => { const f = { name: 'oss-e1', scope: 'org:example-code', dir: '/srv/gha/oss-e1', labels: 'self-hosted,oss', mode: 'ephemeral', ...over }; return `${f.name} ${f.scope} exec gha-oss ${f.dir} ${f.labels} ${f.mode}\n`; };
  assert.equal(rowFromLists(up('oss-e1 runas=lane\n', line({ scope: 'repo:example-code/lane' })), 'gx-oss-e1').workspace, '/srv/gha/oss-e1/_work/lane/lane', 'a repo: row of that repository');
  assert.equal(rowFromLists(up('oss-e1 account=gx-up runas=lane\n'), 'gx-up').runAs, 'gr-up');
  for (const [why, lists, re] of [
    ['runas= naming nothing', up('oss-e1 runas=\n'), /names no repository/],
    ['runas= naming a parent', up('oss-e1 runas=..\n'), /names no repository/],
    ['runas= naming a path', up('oss-e1 runas=a/b\n'), /names no repository/],
    ['both words', up('oss-e1 runas runas=lane\n'), /more than one run account word/],
    ['runas= twice', up('oss-e1 runas=lane runas=other\n'), /more than one run account word/],
    ['a repo: row of another repository', up('oss-e1 runas=lane\n', line({ scope: 'repo:example-code/other' })), /not a row of lane's owner or of lane/],
    ['a pool row', up('oss-e1 runas=lane\n', line({ scope: 'pool:example' })), /not a row of lane's owner/],
    ['a build-lane label', up('oss-e1 runas=lane\n', line({ labels: 'self-hosted,lane-buildlane' })), /build-lane row/],
    ['another repository\'s build-lane label', up('oss-e1 runas=lane\n', line({ labels: 'self-hosted,app-buildlane' })), /build-lane row/],
    ['the build lane\'s key group', up('oss-e1 groups=gha-buildlane runas=lane\n'), /build-lane row/],
    ['the broker\'s group, which apply reads as a build-lane row', up('oss-e1 groups=gha-runas runas=lane\n'), /build-lane row/],
    ['a build-lane label in capitals', up('oss-e1 runas=lane\n', line({ labels: 'self-hosted,Lane-BuildLane' })), /build-lane row/],
    ['not ephemeral', up('oss-e1 runas=lane\n', line({ mode: 'managed' })), /not an ephemeral row/],
    ['a directory elsewhere', up('oss-e1 runas=lane\n', line({ dir: '/srv/gha/other' })), /not in its own directory/],
    ['an empty account=', up('oss-e1 account= runas=lane\n'), /names no single account/],
  ]) assert.throws(() => rowFromLists(lists, lists.isolated.includes('account=gx-up') ? 'gx-up' : 'gx-oss-e1'), re, why);
});

test('the runner unit comes from the peer\'s own cgroup: the row\'s ephemeral instance and no other', () => {
  assert.equal(runnerUnitOf(`0::${CG}\n`, ROW), UNIT);
  assert.equal(runnerUnitOf(`0::${CG}/sub\n`, ROW), UNIT);
  assert.equal(runnerUnitOf(`0::/gha.slice/gha-ephemeral@${ROW}.service\n`, ROW), `gha-ephemeral@${ROW}.service`);
  for (const cg of [`0::/gha.slice/gha-ephemeral-first-party@other-e1.service\n`, `0::/gha.slice/evil@${ROW}.service\n`, `0::/gha.slice/gha-ephemeral-first-party@${ROW}xservice\n`, '', '1:name=x:/y\n']) {
    assert.equal(runnerUnitOf(cg, ROW), null, cg);
  }
  // A row's name is matched as it is written: a dot in it is a dot, not any character.
  assert.equal(runnerUnitOf('0::/gha.slice/gha-ephemeral-read@a.b-e1.service\n', 'a.b-e1'), 'gha-ephemeral-read@a.b-e1.service');
  assert.equal(runnerUnitOf('0::/gha.slice/gha-ephemeral-read@aXb-e1.service\n', 'a.b-e1'), null);
  assert.equal(runnerUnitOf('0::/gha.slice/gha-ephemeral-Read@a.b-e1.service\n', 'a.b-e1'), null, 'the tier part is lower-case letters');
});

test('a working directory must be a plain path inside the workspace', () => {
  assert.equal(cwdProblem(WS, WS), null);
  assert.equal(cwdProblem(`${WS}/work`, WS), null);
  for (const [cwd, why] of [[`${WS}/../x`, /plain/], [`${WS}/./work`, /plain/], [`${WS}//work`, /plain/], [`${WS}/work/`, /plain/], [`${WS} x`, /plain/],
    [`${WS}%n`, /plain/], [`${WS}:/x`, /plain/], [`${WS}/${'a'.repeat(5000)}`, /plain/], [`${WS}x`, /outside/], ['/srv/gha', /outside/], ['/', /outside/], ['relative', /plain/]]) {
    assert.match(String(cwdProblem(cwd, WS)), why, cwd.slice(0, 80));
  }
});

test('the runner\'s CPU shape is read from systemd and checked', () => {
  assert.deepEqual(cpuShape(showValues('CPUAffinity=4-7\nCPUWeight=[not set]\n')), { affinity: '4-7', weight: null });
  assert.deepEqual(cpuShape(showValues('CPUAffinity=0 2 4-5\nCPUWeight=50\n')), { affinity: '0 2 4-5', weight: 50 });
  assert.deepEqual(cpuShape(showValues('CPUAffinity=\nCPUWeight=\n')), { affinity: '', weight: null });
  assert.deepEqual(cpuShape({}), { affinity: '', weight: null });
  assert.throws(() => cpuShape(showValues('CPUAffinity=4;rm\n')), /CPU window/);
  assert.throws(() => cpuShape(showValues('CPUAffinity=\nCPUWeight=20000\n')), /CPU weight/);
});

test('systemd\'s answer about a unit: not-found with status 0 or 4 is an answer; any other failure, or a text without what was asked, is not', () => {
  const answer = (status, stdout) => () => ({ status, stdout });
  const props = ['LoadState', 'ActiveState'];
  assert.deepEqual(showUnit('u.service', props, answer(0, 'LoadState=not-found\nActiveState=inactive\n')), { LoadState: 'not-found', ActiveState: 'inactive' });
  assert.equal(showUnit('u.service', props, answer(4, 'LoadState=not-found\nActiveState=inactive\n')).LoadState, 'not-found', 'status 4, no such unit');
  assert.equal(showUnit('u.service', props, answer(4, 'LoadState=not-found\n')).LoadState, 'not-found');
  for (const [status, stdout] of [[4, ''], [4, 'LoadState=loaded\nActiveState=active\n'], [1, 'LoadState=not-found\nActiveState=inactive\n'], [null, ''], [0, 'ActiveState=active\n'], [0, '']]) {
    assert.throws(() => showUnit('u.service', props, answer(status, stdout)), /could not say the state of u\.service/, `${status} ${JSON.stringify(stdout)}`);
  }
  let asked;
  showUnit('u.service', ['A', 'B'], (cmd, args) => { asked = [cmd, args]; return { status: 0, stdout: 'A=1\nB=\n' }; });
  assert.deepEqual(asked, ['/usr/bin/systemctl', ['show', '-p', 'A', '-p', 'B', 'u.service']]);
  assert.equal(showValues('ControlGroup=/a=b\n').ControlGroup, '/a=b', 'a value keeps its own =');
});

test('systemd-run gets the fixed properties, the row\'s paths, the runner\'s CPU shape and the argv in base64; nothing else from the request', () => {
  const row = rowFromLists(LISTS, ACCT);
  const args = systemdRunArgs(row, { affinity: '4-7', weight: 50 }, `${WS}/work`, ['sh', '-c', 'echo %n ${HOME} $x'], `pitlane-runas@${INSTANCE}.service`);
  const props = args.filter((a) => a.startsWith('--property=')).map((a) => a.slice(11));
  for (const want of [`--unit=${commandUnit(ACCT)}`, `--uid=${RUN}`, `--gid=${RUN}`, '--pipe', '--wait', '--collect', '--quiet', '--service-type=exec', '--expand-environment=no',
    '--slice=gha-exec.slice', `--working-directory=${WS}/work`]) assert.ok(args.includes(want), want);
  for (const want of ['NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'PrivateNetwork=yes', 'PrivateTmp=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'ProtectProc=invisible',
    'RestrictNamespaces=yes', 'TemporaryFileSystem=/run:ro /srv/gha:ro /var/lib/gha:ro /etc/askalf:ro', `BindPaths=${WS}`, `BindReadOnlyPaths=${WS}/work/.git`,
    `BindReadOnlyPaths=/var/lib/gha/toolcache/${ROW}`, 'KillMode=control-group', 'KillSignal=SIGKILL', 'TasksMax=1024', 'LimitCORE=0', 'CPUAffinity=4-7', 'CPUWeight=50',
    `BindsTo=pitlane-runas@${INSTANCE}.service`, `After=pitlane-runas@${INSTANCE}.service`, `AssertPathExists=!/run/pitlane-runas-revoked/${ACCT}`]) assert.ok(props.includes(want), want);
  assert.ok(!props.some((p) => p.startsWith('BindReadOnlyPaths=-')), 'every bind source must be there: none is optional');
  const env = args.find((a) => a.startsWith(`--setenv=${ARGV_VAR}=`)).split('=').slice(2).join('=');
  assert.deepEqual(JSON.parse(Buffer.from(env, 'base64').toString()), ['sh', '-c', 'echo %n ${HOME} $x']);
  assert.deepEqual(args.slice(args.indexOf('--')), ['--', '/usr/bin/node', '--disable-sigusr1', '/opt/askalf/pitlane-runas.mjs', '--inner']);
  assert.ok(!args.join(' ').includes('echo %n'), 'argv never appears unencoded');
  const none = systemdRunArgs(row, { affinity: '', weight: null }, WS, ['true'], `pitlane-runas@${INSTANCE}.service`);
  assert.ok(!none.some((a) => /CPUAffinity|CPUWeight/.test(a)));
  assert.ok(!props.some((p) => p.includes(EGRESS_DIR)) && !args.some((a) => a.includes(NET_VAR)));
  const buildNet = systemdRunArgs(row, { affinity: '', weight: null }, WS, ['npm', 'ci'], `pitlane-runas@${INSTANCE}.service`, true);
  assert.ok(!buildNet.some((a) => a.includes(EGRESS_DIR) || a.includes(NET_VAR)), 'a build-lane row\'s --net changes nothing: no network at all');
  assert.ok(buildNet.includes('--property=PrivateNetwork=yes'));
});

test('an upstream row\'s command: no .git mount, and the egress proxy only when asked with --net', () => {
  const uws = UPOF.workspace;
  const plain = systemdRunArgs(UPOF, { affinity: '', weight: null }, `${uws}/candidate`, ['npm', 'test'], `pitlane-runas@${INSTANCE}.service`);
  const props = (args) => args.filter((a) => a.startsWith('--property=')).map((a) => a.slice(11));
  assert.ok(props(plain).includes(`BindPaths=${uws}`));
  assert.ok(!props(plain).some((p) => p.includes('.git')), 'the workspace\'s checkouts are the runner\'s own');
  assert.ok(props(plain).includes('PrivateNetwork=yes'));
  assert.ok(!plain.some((a) => a.includes(EGRESS_DIR) || a.includes(NET_VAR)), 'no --net, no proxy');
  const net = systemdRunArgs(UPOF, { affinity: '', weight: null }, `${uws}/candidate`, ['npm', 'ci'], `pitlane-runas@${INSTANCE}.service`, true);
  assert.ok(props(net).includes('BindReadOnlyPaths=/run/pitlane-egress/gr-oss-e1:/run/pitlane-egress'), 'its run account\'s own socket, where the forwarder looks');
  assert.deepEqual(props(net).filter((p) => p.includes(EGRESS_DIR)), ['BindReadOnlyPaths=/run/pitlane-egress/gr-oss-e1:/run/pitlane-egress'], 'and no other row\'s');
  assert.ok(net.includes(`--setenv=${NET_VAR}=1`));
  assert.ok(props(net).includes('PrivateNetwork=yes'), 'with --net the unit still has no network of its own');
  assert.ok(props(net).indexOf('TemporaryFileSystem=/run:ro /srv/gha:ro /var/lib/gha:ro /etc/askalf:ro') < props(net).indexOf('BindReadOnlyPaths=/run/pitlane-egress/gr-oss-e1:/run/pitlane-egress'));
  assert.ok(net.indexOf(`--setenv=${NET_VAR}=1`) < net.indexOf('--'), 'the variable is systemd-run\'s, not the command\'s argv');
});

/** A stand-in host: every check passes unless one is changed. */
const fakeHost = (over = {}) => ({
  nameOf: (uid) => (uid === 1960 ? ACCT : uid === 1970 ? RUN : uid === 0 ? 'root' : null),
  lists: () => LISTS,
  runnerOf: (u) => (u === UNIT ? { ActiveState: 'active', ControlGroup: CG, CPUAffinity: '4-7', CPUWeight: '[not set]' } : { ActiveState: 'inactive', ControlGroup: '' }),
  cgroupOf: (pid) => (pid === 4242 ? `0::${CG}\n` : ''),
  idOf: (n) => (n === RUN ? { uid: 1970, gid: 1970, groups: [1970] } : null),
  unitState: () => ({ load: 'not-found', active: 'inactive' }),
  sleep: async () => {},
  groupOf: (n) => (n === RUN ? 1970 : n === 'gha-buildlane' ? 27 : null),
  ...over,
});

test('admission: a gx- account with a row file, a process of its running runner, and a run account as apply checked it', () => {
  const ok = admit(INSTANCE, fakeHost());
  assert.equal(ok.row.workspace, WS);
  assert.deepEqual(ok.cpu, { affinity: '4-7', weight: null });
  for (const [why, instance, host, re] of [
    ['a name with no peer', 'x', fakeHost(), /no peer/],
    ['the run account itself', '3-4242-1970', fakeHost(), /only a row's runner account/],
    ['root', '3-4242-0', fakeHost(), /only a row's runner account/],
    ['an unknown uid', '3-4242-4000', fakeHost(), /only a row's runner account/],
    ['lists that cannot be read', INSTANCE, fakeHost({ lists: () => { throw new Error('the runner lists cannot be read (EACCES)'); } }), /lists cannot be read/],
    ['a row taken off runas', INSTANCE, fakeHost({ lists: () => ({ ...LISTS, isolated: `${ROW} groups=gha-buildlane\n` }) }), /not listed with runas/],
    ['a row of another lane', INSTANCE, fakeHost({ lists: () => ({ ...LISTS, manifest: LISTS.manifest.replace(LABELS, 'self-hosted,app-fix') }) }), /not app's build-lane row/],
    ['a peer in no runner of the row', INSTANCE, fakeHost({ cgroupOf: () => '0::/gha.slice/gha-exec.slice/gha-ephemeral-first-party@app-fix-e1.service\n' }), /only a process of the row's runner/],
    ['a runner that is not running', INSTANCE, fakeHost({ runnerOf: () => ({ ActiveState: 'deactivating', ControlGroup: CG }) }), /runner is not running/],
    ['a runner systemd cannot say', INSTANCE, fakeHost({ runnerOf: () => { throw new Error(`systemd could not say the state of ${UNIT}`); } }), /could not say/],
    ['a cgroup of the runner\'s name outside it', INSTANCE, fakeHost({ cgroupOf: () => `0::/user.slice/user-1960.slice/d/${UNIT}\n` }), /only a process of the row's runner/],
    ['a process outside the runner (a login as the row account)', INSTANCE, fakeHost({ cgroupOf: () => '0::/user.slice/user-0.slice/session-1.scope\n' }), /only a process of the row's runner/],
    ['a peer that is gone', INSTANCE, fakeHost({ cgroupOf: () => '' }), /only a process of the row's runner/],
    ['a run account that is gone', INSTANCE, fakeHost({ idOf: () => null }), /run account does not exist/],
    ['a run account that is root', INSTANCE, fakeHost({ idOf: () => ({ uid: 0, gid: 1970, groups: [1970] }) }), /root or the runner's own/],
    ['a run account in another group', INSTANCE, fakeHost({ idOf: () => ({ uid: 1970, gid: 1970, groups: [1970, 27] }) }), /group besides its own/],
    ['a run account whose one group is a key file\'s', INSTANCE, fakeHost({ idOf: () => ({ uid: 1970, gid: 27, groups: [27] }) }), /group is not its own/],
    ['a run account whose own group is gone', INSTANCE, fakeHost({ groupOf: () => null }), /group is not its own/],
    ['a run account with the peer\'s uid', INSTANCE, fakeHost({ idOf: () => ({ uid: 1960, gid: 1970, groups: [1970] }) }), /root or the runner's own/],
    ['a runner CPU shape that is not one', INSTANCE, fakeHost({ runnerOf: () => ({ ActiveState: 'active', ControlGroup: CG, CPUAffinity: 'x' }) }), /CPU window/],
  ]) assert.throws(() => admit(instance, host), re, why);
});

test('the row\'s command unit: gone is free, one stopping or not yet unloaded is waited for, a running one is refused at once', async () => {
  const states = (list) => { let i = 0; return { ...fakeHost(), unitState: () => list[Math.min(i++, list.length - 1)] } };
  assert.equal(await unitFree('u', states([{ load: 'not-found', active: 'inactive' }])), null);
  assert.equal(await unitFree('u', states([{ load: 'loaded', active: 'deactivating' }, { load: 'loaded', active: 'inactive' }, { load: 'not-found', active: 'inactive' }])), null);
  assert.match(await unitFree('u', states([{ load: 'loaded', active: 'active' }])), /still running/);
  assert.match(await unitFree('u', states([{ load: 'loaded', active: 'activating' }])), /still running/);
  assert.match(await unitFree('u', states([{ load: 'loaded', active: 'failed' }]), 300), /still loaded/);
});

// ---------- the broker on a connection ----------

/**
 * A broker on a unix socket in a temporary directory, with a stand-in systemd-run: a script that logs
 * its argv, then runs `script`.
 */
async function brokerOn({ admitted = admit(INSTANCE, fakeHost()), host = fakeHost(), script = 'printf out; printf err >&2; exit 3', requestMs = 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runas-broker-'));
  const path = join(dir, 'b.sock');
  const fake = join(dir, 'systemd-run');
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(dir, 'argv')}'\n${script}\n`, { mode: 0o755 });
  const state = { left: 0 };
  const server = createServer((sock) => broker(sock, { admitted, brokerUnit: `pitlane-runas@${INSTANCE}.service`, host, systemdRun: fake, requestMs, leave: () => { state.left++; } }));
  await new Promise((r) => server.listen(path, r));
  return { path, dir, state, argv: () => readFileSync(join(dir, 'argv'), 'utf8').split('\n').filter(Boolean), close: () => new Promise((r) => server.close(r)) };
}

/** The client against `path` (and `fallbacks`), collecting what it writes. */
async function client(path, argv, cwd, fallbacks = []) {
  const out = []; const err = [];
  const sink = (list) => Object.assign(new EventEmitter(), { write: (b) => { list.push(Buffer.from(b)); return true; } });
  const code = await runClient({ path, fallbacks, argv, cwd, out: sink(out), err: sink(err) });
  return { code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') };
}

test('a command\'s output comes back framed and its status is systemd-run\'s exit code', posixOnly, async () => {
  const b = await brokerOn();
  try {
    const r = await client(b.path, ['npm', 'test'], `${WS}/work`);
    assert.deepEqual(r, { code: 3, out: 'out', err: 'err' });
    const argv = b.argv();
    assert.ok(argv.includes(`--unit=${commandUnit(ACCT)}`) && argv.includes(`--working-directory=${WS}/work`) && argv.includes('--property=PrivateNetwork=yes'));
    assert.deepEqual(JSON.parse(Buffer.from(argv.find((a) => a.startsWith(`--setenv=${ARGV_VAR}=`)).split('=').slice(2).join('='), 'base64').toString()), ['npm', 'test']);
  } finally { await b.close(); }
});

test('output shaped like a status frame is output; a megabyte arrives whole', posixOnly, async () => {
  const forged = frame('x', '{"code":0}').toString('base64');
  const b = await brokerOn({ script: `printf '%s' '${forged}' | base64 -d; head -c 1048576 /dev/zero | tr '\\0' a; exit 7` });
  try {
    const r = await client(b.path, ['true'], WS);
    assert.equal(r.code, 7);
    assert.equal(r.out.length, frame('x', '{"code":0}').length + 1048576);
  } finally { await b.close(); }
});

test('the broker refuses before running anything: a refused admission, a bad request, a cwd outside, a row whose command still runs', posixOnly, async () => {
  for (const [why, opts, argv, cwd, re] of [
    ['refused admission', { admitted: { error: 'gx-x has no run account (no row file)' } }, ['true'], WS, /no row file/],
    ['empty argv', {}, [''], WS, /empty command/],
    ['cwd outside', {}, ['true'], '/etc', /outside the row's workspace/],
    ['cwd with ..', {}, ['true'], `${WS}/../../x`, /plain absolute path/],
    ['a command still running', { host: fakeHost({ unitState: () => ({ load: 'loaded', active: 'active' }) }) }, ['true'], WS, /still running/],
    ['systemd cannot say', { host: fakeHost({ unitState: () => { throw new Error('systemd could not say the state of the row\'s command unit'); } }) }, ['true'], WS, /could not say/],
  ]) {
    const b = await brokerOn(opts);
    try {
      const r = await client(b.path, argv, cwd);
      assert.equal(r.code, CLIENT_FAILED, why);
      assert.match(r.err, re, why);
      assert.ok(!existsSync(join(b.dir, 'argv')), `${why}: systemd-run never ran`);
    } finally { await b.close(); }
  }
});

test('a connection that sends no request is answered and closed; one that goes away ends the broker', posixOnly, async () => {
  const b = await brokerOn({ requestMs: 200 });
  try {
    const frames = await new Promise((resolve) => {
      const c = createConnection(b.path); const r = new FrameReader(); const got = [];
      c.on('data', (d) => got.push(...r.push(d)));
      c.on('close', () => resolve(got));
    });
    assert.deepEqual(frames.map((f) => f.type), ['x']);
    assert.match(frames[0].payload.toString(), /no request came in time/);
    assert.ok(!existsSync(join(b.dir, 'argv')));
  } finally { await b.close(); }
  const s = await brokerOn({ script: 'sleep 30' });
  try {
    await new Promise((resolve) => {
      const c = createConnection(s.path, () => c.write(request(['true'], WS)));
      setTimeout(() => { c.destroy(); resolve(); }, 300);
    });
    for (let i = 0; i < 50 && !s.state.left; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.state.left, 1, 'the broker leaves, and the command unit, bound to it, goes too');
  } finally { await s.close(); }
});

test('systemd-run killed by a signal is no status', posixOnly, async () => {
  const b = await brokerOn({ script: 'kill -TERM $$' });
  try {
    const r = await client(b.path, ['true'], WS);
    assert.equal(r.code, CLIENT_FAILED);
    assert.match(r.err, /systemd-run did not finish/);
  } finally { await b.close(); }
});

// ---------- the client ----------

test('the client resumes only when every destination it waits on has drained', () => {
  let paused = 0; let resumed = 0;
  const sock = Object.assign(new EventEmitter(), { write: () => true, pause: () => { paused++; }, resume: () => { resumed++; }, destroy: () => {} });
  const slow = () => Object.assign(new EventEmitter(), { write: () => false });
  const out = slow(); const err = slow();
  runClient({ path: 'x', argv: ['true'], cwd: '/', out, err, connect: () => sock });
  sock.emit('data', Buffer.concat([frame('o', 'a'), frame('e', 'b'), frame('o', 'c')]));
  assert.equal(paused, 2);
  out.emit('drain');
  assert.equal(resumed, 0, 'stderr is still behind');
  err.emit('drain');
  assert.equal(resumed, 1);
});

test('no broker, or one that ends without a status, is a failure of the client', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runas-none-'));
  const none = await client(join(dir, 'none.sock'), ['true'], '/');
  assert.equal(none.code, CLIENT_FAILED);
  assert.match(none.err, new RegExp(`cannot reach the broker at ${reEscape(join(dir, 'none.sock'))} \\(ENOENT\\)`), 'the error names the socket');
  const path = join(dir, 'mute.sock');
  const server = createServer((sock) => { sock.resume(); sock.write(frame('o', 'half')); sock.end(); });
  await new Promise((r) => server.listen(path, r));
  try {
    const r = await client(path, ['true'], '/');
    assert.equal(r.code, CLIENT_FAILED);
    assert.equal(r.out, 'half');
    assert.match(r.err, /ended without a status/);
    assert.match(r.err, new RegExp(`ended without a status \\(broker at ${reEscape(path)}\\)`), 'the error names the socket');
  } finally { await new Promise((r) => server.close(r)); }
  const odd = join(dir, 'odd.sock');
  const bad = createServer((sock) => { sock.resume(); sock.end(frame('x', 'not json')); });
  await new Promise((r) => bad.listen(odd, r));
  try {
    const r = await client(odd, ['true'], '/');
    assert.equal(r.code, CLIENT_FAILED);
    assert.match(r.err, new RegExp(`the status frame is not one \\(broker at ${reEscape(odd)}\\)`), 'the error names the socket');
  } finally { await new Promise((r) => bad.close(r)); }
});

test('a client that chose the shared socket just before it was retired runs its command through its row\'s own', posixOnly, async () => {
  // Apply has started the row's socket (b), and the shared one was retired by hand between the client's choice and its connect.
  const b = await brokerOn();
  const gone = join(b.dir, 'shared.sock');
  try {
    const r = await client(gone, ['npm', 'test'], `${WS}/work`, [b.path]);
    assert.deepEqual(r, { code: 3, out: 'out', err: 'err' }, 'the row\'s own broker ran it');
    // Neither there: one try each, and the error names the row's own, the socket apply starts.
    const none = await client(gone, ['true'], '/', [join(b.dir, 'own-not-yet.sock')]);
    assert.equal(none.code, CLIENT_FAILED);
    assert.match(none.err, new RegExp(`cannot reach the broker at ${reEscape(join(b.dir, 'own-not-yet.sock'))} \\(ENOENT\\)`));
  } finally { await b.close(); }
});

test('a client that chose its row\'s socket while it was bound but not yet listening runs its command through the shared one', posixOnly, async () => {
  // A path with no listener behind it: connect() is refused, as for a socket bound before listen().
  const b = await brokerOn();
  const bound = join(b.dir, 'bound.sock');
  writeFileSync(bound, '');
  try {
    const r = await client(bound, ['npm', 'test'], `${WS}/work`, [b.path]);
    assert.deepEqual(r, { code: 3, out: 'out', err: 'err' }, 'the shared broker ran it');
  } finally { await b.close(); }
});

test('a connection that opened is never retried on the fallback: the request may have been sent', async () => {
  const run = (events) => {
    const tried = []; const socks = []; const sent = [];
    const sink = () => Object.assign(new EventEmitter(), { write: () => true });
    const connect = (p) => {
      tried.push(p);
      const s = Object.assign(new EventEmitter(), { write: (b) => { sent.push(p); return true; }, pause() {}, resume() {}, destroy() {} });
      socks.push(s);
      return s;
    };
    const done = runClient({ path: 'chosen.sock', fallbacks: ['other.sock'], argv: ['true'], cwd: '/', out: sink(), err: sink(), connect });
    events(socks[0]);
    if (socks[1]) { socks[1].emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' })); socks[1].emit('close'); }
    return done.then((code) => ({ code, tried, sent }));
  };
  const refused = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  // The same refusal before the connection opened is one the fallback takes, so this case is the sent check alone.
  const before = await run((s) => { s.emit('error', refused); s.emit('close'); });
  assert.deepEqual(before.tried, ['chosen.sock', 'other.sock'], 'a refusal before the connection opened: the other one is tried');
  // A socket bound as root's, before systemd gives it the row account's group, denies access: the same.
  const denied = await run((s) => { s.emit('error', Object.assign(new Error('denied'), { code: 'EACCES' })); s.emit('close'); });
  assert.deepEqual(denied.tried, ['chosen.sock', 'other.sock'], 'access denied before the connection opened: the other one is tried');
  assert.deepEqual(denied.sent, [], 'and nothing went out on the first');
  const after = await run((s) => { s.emit('connect'); s.emit('error', refused); s.emit('close'); });
  assert.equal(after.code, CLIENT_FAILED);
  assert.deepEqual(after.sent, ['chosen.sock'], 'the request went out on the first connection');
  assert.deepEqual(after.tried, ['chosen.sock'], 'and nothing else was tried');
});

test('a client refused by its row\'s socket that then finds the shared one closed tries its row\'s socket again, and runs its command there', async () => {
  // Apply finished starting the row's socket, and the shared one was retired by hand, between the client's first two connects.
  const tried = []; const socks = [];
  const sink = () => Object.assign(new EventEmitter(), { write: () => true });
  const sent = [];
  const connect = (p) => {
    tried.push(p);
    const i = socks.length;
    const s = Object.assign(new EventEmitter(), { write: (b) => { sent.push([i, String(b)]); return true; }, pause() {}, resume() {}, destroy() {} });
    socks.push(s);
    return s;
  };
  const done = runClient({ path: 'own.sock', fallbacks: ['shared.sock', 'own.sock'], argv: ['npm', 'test'], cwd: '/', out: sink(), err: sink(), connect });
  socks[0].emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
  socks[1].emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
  assert.deepEqual(sent, [], 'nothing went out on a connection that never opened');
  socks[2].emit('connect');
  assert.ok(sent.length > 0 && sent.every(([i]) => i === 2), 'the request went out on the third connection only');
  assert.match(sent.map(([, b]) => b).join(''), /npm[\s\S]*test/, 'and it is the command asked');
  socks[2].emit('data', frame('x', JSON.stringify({ code: 0 })));
  assert.equal(await done, 0);
  assert.deepEqual(tried, ['own.sock', 'shared.sock', 'own.sock']);
});

test('the client executable holds slow readers\' output back and loses none of it before it exits', posixOnly, async () => {
  // The client asks from where it runs, so the row's workspace is a real directory here.
  const ws = mkdtempSync(join(tmpdir(), 'runas-ws-'));
  const admitted = { row: { ...rowFromLists(LISTS, ACCT), workspace: ws }, cpu: { affinity: '', weight: null } };
  const b = await brokerOn({ admitted, script: 'head -c 4194304 /dev/zero | tr \'\\0\' b; head -c 65536 /dev/zero | tr \'\\0\' e >&2; exit 6' });
  try {
    const c = spawn(process.execPath, [SELF, '--', 'true'], { cwd: ws, env: { ...process.env, PITLANE_RUNAS_SOCKET: b.path }, stdio: ['ignore', 'pipe', 'pipe'] });
    let got = 0; let gotErr = 0;
    c.stdout.on('data', (d) => { got += d.length; if (got % (256 * 1024) < d.length) { c.stdout.pause(); setTimeout(() => c.stdout.resume(), 20); } });
    c.stderr.on('data', (d) => { gotErr += d.length; c.stderr.pause(); setTimeout(() => c.stderr.resume(), 5); });
    const code = await new Promise((r) => c.on('close', (x) => r(x)));
    assert.equal(code, 6);
    assert.equal(got, 4194304);
    assert.equal(gotErr, 65536);
  } finally { await b.close(); }
});

// ---------- the command unit's first process ----------

test('the first process reads argv from its variable and nothing else, and exits as the command did', posixOnly, () => {
  const enc = (argv) => Buffer.from(JSON.stringify(argv)).toString('base64');
  assert.deepEqual(innerArgv({ [ARGV_VAR]: enc(['id', '-u']) }), ['id', '-u']);
  for (const env of [{}, { [ARGV_VAR]: '' }, { [ARGV_VAR]: 'not base64!' }, { [ARGV_VAR]: enc([]) }, { [ARGV_VAR]: enc(['']) }, { [ARGV_VAR]: enc(['a\0']) }, { [ARGV_VAR]: enc({ a: 1 }) }]) {
    assert.throws(() => innerArgv(env), new RegExp(ARGV_VAR), JSON.stringify(env));
  }
  assert.equal(innerExit(3, null), 3);
  assert.equal(innerExit(null, 'SIGKILL'), 137);
  assert.equal(innerExit(null, null), CLIENT_FAILED);
  const run = (argv) => spawnSync(process.execPath, [SELF, '--inner'], { env: { ...process.env, RUNAS_TEST_SECRET: 'not-for-the-command', ...(argv ? { [ARGV_VAR]: enc(argv) } : {}) }, encoding: 'utf8' });
  const env = run(['sh', '-c', 'env | sort; exit 4']);
  assert.equal(env.status, 4);
  const names = env.stdout.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split('=')[0]).filter((k) => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(k));
  assert.deepEqual(names.sort(), Object.keys(BASE_ENV).sort(), 'only the fixed environment: not the broker\'s variable, not the parent\'s');
  assert.equal(run(['sh', '-c', 'kill -TERM $$']).status, 143);
  assert.equal(run(['no-such-command-here']).status, NOT_STARTED);
  assert.equal(run(null).status, CLIENT_FAILED);
});

/** What `c` receives next, or null once it is closed or after 3 s. */
const nextFrom = (c) => new Promise((r) => { c.once('data', (d) => r(d.toString())); c.once('close', () => r(null)); setTimeout(() => r(null), 3000).unref(); });
/** Resolves once `ok()` holds; throws after 3 s. */
async function holds(what, ok) {
  for (const end = Date.now() + 3000; !ok();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
/** A forwarder (`ask.fwd`) in front of `onConnection`, closed after test `t`; `ask(text)` is a client that sends it and resolves its first answer (nextFrom). */
async function forwarded(t, onConnection, opts) {
  const dir = mkdtempSync(join(tmpdir(), 'runas-forward-'));
  const proxy = createServer((c) => { c.on('error', () => {}); onConnection(c); });
  await new Promise((r) => proxy.listen(join(dir, 'proxy.sock'), r));
  const fwd = await forwarder({ port: 0, socket: join(dir, 'proxy.sock'), ...opts });
  const clients = [];
  const ask = (text) => {
    const c = createConnection(fwd.address().port, '127.0.0.1'); clients.push(c);
    c.on('error', () => {});
    const answer = nextFrom(c);
    c.write(text);
    return { c, answer };
  };
  t.after(() => { for (const c of clients) c.destroy(); fwd.close(); proxy.close(); rmSync(dir, { recursive: true, force: true }); });
  ask.fwd = fwd;
  return ask;
}

test('the forwarder opens no more connections than the proxy\'s socket takes, and the others wait their turn', posixOnly, async (t) => {
  const unit = readFileSync(join(HERE, 'pitlane-egress@.socket'), 'utf8');
  assert.ok(unit.split('\n').includes(`MaxConnections=${EGRESS_CONNECTIONS}`));
  for (const max of [2, 1]) {
    let open = 0; let peak = 0; const heard = [];
    const ask = await forwarded(t, (c) => {
      open++; peak = Math.max(peak, open); c.on('close', () => { open--; });
      c.once('data', (d) => { heard.push(d.toString()); setTimeout(() => c.write(`to ${d}`), 20); });
    }, { max });
    const answers = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(async (n) => { const { c, answer } = ask(n); const a = await answer; c.destroy(); return a; }));
    assert.deepEqual(answers, ['to a', 'to b', 'to c', 'to d', 'to e']);
    assert.equal(peak, max);
    // One at a time, what the proxy hears is the order the forwarder let them in.
    if (max === 1) assert.deepEqual(heard, ['a', 'b', 'c', 'd', 'e'], 'in the order they came');
  }
});

test('the forwarder closes a client past the most it has at once, and takes one again when another is gone', posixOnly, async (t) => {
  const ask = await forwarded(t, (c) => c.on('data', (d) => c.write(`to ${d}`)), { max: 1, clients: 2 });
  const first = ask('a');
  assert.equal(await first.answer, 'to a');
  const waits = ask('b');
  const past = ask('c');
  assert.equal(await past.answer, null);
  assert.equal(past.c.destroyed, true, 'closed as it came');
  first.c.destroy();
  assert.equal(await waits.answer, 'to b');
  // The first is gone, as the answer to the one that waited shows: with this one there are two at most.
  waits.c.destroy();
  assert.equal(await ask('d').answer, 'to d');
});

test('the forwarder keeps no more of an unanswered client than the proxy takes as a request, and closes one that sends more', posixOnly, async (t) => {
  assert.equal(MAX_UNANSWERED, MAX_HEAD);
  let got = 0; let whole; const arrived = new Promise((r) => { whole = r; setTimeout(r, 3000).unref(); });
  const ask = await forwarded(t, (c) => c.on('data', (d) => { got += d.length; if (got >= MAX_UNANSWERED) whole(); }), { max: 1 });
  const open = ask('x'.repeat(MAX_UNANSWERED));
  const waits = ask('y'.repeat(MAX_UNANSWERED + 1));
  assert.equal(await waits.answer, null);
  assert.equal(waits.c.destroyed, true, 'closed while it waited');
  await arrived;
  assert.equal(open.c.destroyed, false, 'at the limit, and still open');
  open.c.write('x');
  assert.equal(await open.answer, null);
  assert.equal(open.c.destroyed, true, 'closed once past it');
  assert.equal(got, MAX_UNANSWERED);
});

test('the forwarder closes a client at once when there is no socket to reach', posixOnly, async (t) => {
  const ask = await forwarded(t, () => {}, { socket: join(tmpdir(), 'no-such-dir', 'proxy.sock') });
  const { c, answer } = ask('CONNECT x');
  assert.equal(await answer, null);
  assert.equal(c.destroyed, true, 'not made again for ten seconds');
});

test('the forwarder makes a connection again that closed unanswered, with what the client sent, and gives up after its tries', posixOnly, async (t) => {
  const heard = [];
  const ask = await forwarded(t, (c) => c.once('data', (d) => { heard.push(d.toString()); if (heard.length < 3) c.destroy(); else c.write('yes'); }), { retryMs: 5 });
  assert.equal(await ask('CONNECT x').answer, 'yes');
  assert.deepEqual(heard, ['CONNECT x', 'CONNECT x', 'CONNECT x']);
  // Sent in pieces, two of them after the first connection closed and before it is made again: the one
  // that is answered gets it whole.
  let made = 0; let again; let asked;
  const pieces = await forwarded(t, (c) => {
    if (++made === 1) { c.destroy(); return; }
    let all = ''; c.on('data', (d) => { all += d; if (all.endsWith('!')) c.write(all); });
  }, { later: (dial, ms) => { again = dial; asked = ms; } });
  let taken; pieces.fwd.once('connection', (s) => { taken = s; });
  const { c, answer } = pieces('CON');
  // The first has closed, and the test holds the next back until the forwarder has read both pieces.
  await holds('the first connection\'s close', () => again);
  for (const [piece, size] of [['NE', 5], ['CT', 7]]) { c.write(piece); await holds(`'${piece}' at the forwarder`, () => taken.bytesRead === size); }
  assert.deepEqual([made, asked], [1, 100], 'not made again before its time');
  again();
  c.write(' x!');
  assert.equal(await answer, 'CONNECT x!');
  let tried = 0;
  const never = await forwarded(t, (c) => { tried++; c.destroy(); }, { retryMs: 5, tries: 2 });
  assert.equal(await never('CONNECT x').answer, null);
  assert.equal(tried, 3);
});

test('the forwarder closes a connection nothing is sent on for one that waits, and leaves it open while none does', posixOnly, async (t) => {
  const ask = await forwarded(t, (c) => c.on('data', (d) => c.write(`to ${d}`)), { max: 1, idleMs: 60 });
  const first = ask('a');
  assert.equal(await first.answer, 'to a');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(first.c.destroyed, false, 'idle for longer than idleMs, and nothing waits');
  const closed = new Promise((r) => { first.c.on('close', () => r(true)); setTimeout(() => r(false), 3000).unref(); });
  assert.equal(await ask('b').answer, 'to b');
  assert.equal(await closed, true);
});

test('the forwarder closes a connection that was idle, was used again and is idle again', posixOnly, async (t) => {
  const ask = await forwarded(t, (c) => c.on('data', (d) => c.write(`to ${d}`)), { max: 1, idleMs: 60 });
  const first = ask('a');
  assert.equal(await first.answer, 'to a');
  await new Promise((r) => setTimeout(r, 150));
  const again = nextFrom(first.c);
  first.c.write('b');
  assert.equal(await again, 'to b');
  assert.equal(await ask('c').answer, 'to c');
});

test('the forwarder leaves a connection whose client waits for an answer, though another waits for its place, and closes it when none comes for long', posixOnly, async (t) => {
  // The proxy answers at once, but a slow request when the test says so and a dead one never.
  let reply; const slow = new Promise((r) => { reply = r; });
  const proxy = (c) => c.on('data', async (d) => { if (`${d}` === 'dead') return; if (`${d}` === 'slow') await slow; c.write(`to ${d}`); });
  const ask = await forwarded(t, proxy, { max: 1, idleMs: 60 });
  const first = ask('a');
  assert.equal(await first.answer, 'to a');
  const got = nextFrom(first.c);
  first.c.write('slow');
  const second = ask('b');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(first.c.destroyed, false, 'quiet for five times idleMs, with its request unanswered');
  reply();
  assert.equal(await got, 'to slow');
  // Answered, it is idle after idleMs again and gives its place up.
  assert.equal(await second.answer, 'to b');
  await holds('the first connection\'s close', () => first.c.destroyed);
  // A request that is never answered holds its place for askedMs, not for good.
  const brief = await forwarded(t, proxy, { max: 1, idleMs: 60, askedMs: 400 });
  const dead = brief('a');
  assert.equal(await dead.answer, 'to a');
  const from = Date.now();
  dead.c.write('dead');
  assert.equal(await brief('c').answer, 'to c');
  assert.ok(Date.now() - from >= 390, `closed after ${Date.now() - from} ms`);
});

test('the forwarder closes one idle connection for one that waits, though several are idle at once', posixOnly, async (t) => {
  // The first three are answered together, so that nothing is sent on them from the same moment on. The
  // fourth comes when all three are idle already, or waits while they become it.
  for (const idleFirst of [true, false]) {
    const held = [];
    const ask = await forwarded(t, (c) => c.once('data', (d) => {
      held.push(() => c.write(`to ${d}`));
      if (held.length === 3) for (const reply of held) reply(); else if (held.length > 3) held.at(-1)();
    }), { max: 3, idleMs: 60 });
    const three = ['a', 'b', 'c'].map((n) => ask(n));
    for (const one of three) assert.match(await one.answer, /^to /);
    if (idleFirst) await new Promise((r) => setTimeout(r, 200));
    assert.equal(await ask('d').answer, 'to d');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(three.filter((one) => one.c.destroyed).length, 1);
  }
});

test('with the proxy, the first process forwards its loopback port to the proxy\'s socket and gives the command the proxy variables', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runas-egress-'));
  const sockPath = join(dir, 'proxy.sock');
  const seen = [];
  const echo = createServer((c) => { c.on('data', (d) => { seen.push(d.toString()); c.write(d); }); });
  await new Promise((r) => echo.listen(sockPath, r));
  const fwd = await forwarder({ port: 0, socket: sockPath });
  const c = createConnection(fwd.address().port, '127.0.0.1');
  const back = await new Promise((r) => { c.on('data', (d) => r(d.toString())); c.on('connect', () => c.write('CONNECT x')); });
  assert.equal(back, 'CONNECT x');
  assert.deepEqual(seen, ['CONNECT x']);
  c.destroy(); fwd.close(); echo.close();
  const enc = (argv) => Buffer.from(JSON.stringify(argv)).toString('base64');
  const run = (argv, extra) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SELF, '--inner'], { env: { ...process.env, [ARGV_VAR]: enc(argv), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => resolve({ status, out, err }));
  });
  // A command unit has a loopback of its own; here the host's is shared, so the port is taken first:
  // held, it shows the command never runs without its proxy; let go, it shows the command with it.
  // A host with something of its own on the port runs neither half.
  const squat = createServer();
  const took = await new Promise((r) => { squat.once('error', () => r(false)); squat.listen(3128, '127.0.0.1', () => r(true)); });
  if (took) {
    const refused = await run(['sh', '-c', 'echo ran'], { [NET_VAR]: '1' });
    assert.equal(refused.status, CLIENT_FAILED);
    assert.ok(!refused.out.includes('ran'));
    assert.match(refused.err, /egress forwarder did not start/);
    // Node's own fetch, which corepack fetches pnpm and yarn with, given the variables a command gets. A
    // request to a server on the loopback goes to that server, not to the proxy's port. A request to a name
    // outside goes to the proxy's port and the name is not looked up, on a Node that reads
    // NODE_USE_ENV_PROXY (22.21.0 on the 22 line, 24.0.0); an older one is not asked for it here. The
    // port answers as the egress proxy answers a refusal, with a status: a connection closed with no
    // answer Node asks again at once. Both listeners are closed before anything is asserted.
    const asked = [];
    squat.on('connection', (c) => { c.once('data', (d) => { asked.push(d.toString().split('\r\n')[0]); c.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); }); });
    const served = [];
    const local = createHttpServer((q, a) => { served.push(q.url); a.end('ok'); });
    await new Promise((r) => local.listen(0, '127.0.0.1', r));
    const fetchOf = (url) => new Promise((r) => { spawn(process.execPath, ['-e', `fetch(${JSON.stringify(url)}).catch(() => {})`], { env: { ...BASE_ENV, ...NET_ENV }, stdio: 'ignore' }).on('close', r); });
    const [major, minor] = process.versions.node.split('.').map(Number);
    const readsEnvProxy = major >= 24 || (major === 22 && minor >= 21);
    await fetchOf(`http://127.0.0.1:${local.address().port}/local`);
    if (readsEnvProxy) await fetchOf('https://registry.invalid/');
    await new Promise((r) => local.close(r));
    await new Promise((r) => squat.close(r));
    assert.deepEqual(served, ['/local']);
    assert.deepEqual(asked, readsEnvProxy ? ['CONNECT registry.invalid:443 HTTP/1.1'] : []);
    const withNet = await run(['sh', '-c', 'env | sort'], { [NET_VAR]: '1' });
    assert.equal(withNet.status, 0, withNet.err);
    const names = withNet.out.split('\n').filter((l) => /^[A-Za-z_]+=/.test(l)).map((l) => l.split('=')[0]).filter((k) => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(k));
    assert.deepEqual(names.sort(), [...Object.keys(BASE_ENV), ...Object.keys(NET_ENV)].sort(), 'the fixed environment and the proxy, not the broker\'s variables');
    assert.match(withNet.out, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:3128$/m);
    assert.match(withNet.out, /^YARN_HTTPS_PROXY=http:\/\/127\.0\.0\.1:3128$/m);
  }
  rmSync(dir, { recursive: true, force: true });
});

// ---------- the units and the row files apply keeps ----------

test('the broker\'s socket and service: one socket per row\'s runner account, root per connection, the peer and its own unit named, small limits', () => {
  assert.ok(!existsSync(join(HERE, 'pitlane-runas.socket')), 'no socket the rows share');
  const sock = readFileSync(join(HERE, 'pitlane-runas@.socket'), 'utf8');
  for (const k of ['ListenStream=/run/pitlane-runas/%i/broker.sock', 'SocketUser=root', 'SocketGroup=%i', 'SocketMode=0660', 'Accept=yes', 'MaxConnections=64']) assert.ok(sock.split('\n').includes(k), k);
  assert.equal(brokerSocket('gx-app-e1'), '/run/pitlane-runas/gx-app-e1/broker.sock', 'the client finds its own row\'s socket by its account');
  // Until apply starts the row's own socket (the deploy installs this client without it), the shared one serves.
  const own = '/run/pitlane-runas/gx-app-e1/broker.sock';
  const shared = '/run/pitlane-runas/broker.sock';
  const there = (...paths) => (p) => paths.includes(p);
  assert.equal(clientSocket('gx-app-e1', there(own, shared)), own, 'its own, once it is there, even while the shared one is');
  assert.equal(clientSocket('gx-app-e1', there(own)), own, 'its own, the shared one closed');
  assert.equal(clientSocket('gx-app-e1', there(shared)), shared, 'the shared one, while its own is not there');
  assert.equal(clientSocket('gx-app-e1', there()), own, 'neither: its own, so the error names the socket apply starts');
  assert.equal(clientSocket('gx-other-e1', there(own)), '/run/pitlane-runas/gx-other-e1/broker.sock','another row\'s socket is never one it uses');
  assert.deepEqual(clientTargets('gx-app-e1', there(shared)), { path: shared, fallbacks: [own] }, 'the shared one, then its own if the shared one is gone by the connect');
  assert.deepEqual(clientTargets('gx-app-e1', there(own, shared)), { path: own, fallbacks: [shared, own] }, 'its own, the shared one if its own is not listening yet, then its own again');
  assert.deepEqual(clientTargets('gx-app-e1', there(own)), { path: own, fallbacks: [] }, 'its own alone once the shared one is closed');
  assert.deepEqual(clientTargets('gx-app-e1', there()), { path: own, fallbacks: [] }, 'neither: its own alone');
  const svc = readFileSync(join(HERE, 'pitlane-runas@.service'), 'utf8');
  for (const k of ['User=root', 'StandardInput=socket', 'StandardOutput=journal', 'ExecStart=/usr/bin/node /opt/askalf/pitlane-runas.mjs --broker %i %n', 'NoNewPrivileges=yes',
    'CapabilityBoundingSet=', 'ProtectSystem=strict', 'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX', 'CollectMode=inactive-or-failed', 'Slice=gha-exec.slice', 'TasksMax=32', 'MemoryMax=256M']) {
    assert.ok(svc.split('\n').includes(k), k);
  }
});

const SCRIPT = readFileSync(join(HERE, 'gha-runners-apply.sh'), 'utf8');
// A function of the script: a one-line one, or one whose body ends at a line that is just `}`.
const fn = (name) => {
  const m = new RegExp(`^${name}\\(\\) \\{ .*\\}(\\s+#.*)?$`, 'm').exec(SCRIPT) ?? new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm').exec(SCRIPT);
  assert.ok(m, `not found: ${name}`);
  return m[0];
};
const PIECES = ['log', 'die', 'drop_rule', 'scope_kind', 'scope_target', 'is_isolated', 'isolated_account', 'isolated_groups', 'isolated_account_rows', 'isolated_dispatch', 'isolated_dispatch_words', 'valid_branch', 'redline_fields', 'redline_row_of', 'dispatch_rule', 'isolated_dropin', 'running_uid', 'moves_now',
  'lock_dir', 'write_dropin', 'write_rule', 'isolated_keyrow', 'rule_line', 'rules_sweep', 'isolated_text', 'isolate_row', 'isolated_runas', 'isolated_buildrunas', 'isolated_review', 'review_rows', 'review_door', 'runas_account', 'runas_is_ready', 'runas_rows', 'runas_accounts', 'reconcile']
  .map((n) => (n === 'log' ? "log() { printf '%s\\n' \"$*\"; }" : fn(n))).join('\n');

/**
 * A temporary host for apply's functions, with stand-ins for id, useradd, groupadd, getent, chown,
 * install, systemd-analyze, node and systemctl. id: accounts in root/users exist (root/uids "<name>
 * <uid>", else 2000; gid 1000; root/groups adds a group; root/pgroups "<name> <group>" names another
 * primary group). systemctl keeps units in root/systemd-units ("<unit> <state>"): list-units lists
 * them, stop removes one unless root/stuck names it, show says its state, is-active reads it;
 * enable records the unit in root/enabled (and with --now makes it active), is-enabled reads that,
 * disable takes it off (with --now stops it too);
 * root/listfail makes list-units fail.
 */
function host(isolated, { nodeOk = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'runas-host-'));
  const units = join(root, 'units'); mkdirSync(units);
  const bin = join(root, 'bin'); mkdirSync(bin);
  const calls = join(root, 'calls');
  const state = join(root, 'systemd-units');
  for (const f of [calls, state, join(root, 'enabled')]) writeFileSync(f, '');
  writeFileSync(join(root, 'isolated'), isolated);
  for (const u of ['pitlane-runas@.socket', 'pitlane-runas@.service']) writeFileSync(join(units, u), '# unit\n');
  writeFileSync(join(root, 'broker.mjs'), '// broker\n');
  writeFileSync(join(root, 'client'), '#!/bin/sh\n', { mode: 0o755 });
  const logs = (name) => `#!/usr/bin/env bash\nprintf '${name} %s\\n' "$*" >> '${calls}'\n`;
  writeFileSync(join(bin, 'id'), `#!/usr/bin/env bash\nu="\${@: -1}"\ngrep -qx -- "$u" '${root}/users' 2>/dev/null || exit 1\ncase "$1" in\n  -u) uid=$(grep -- "^$u " '${root}/uids' 2>/dev/null | cut -d' ' -f2); echo "\${uid:-2000}" ;;\n  -g) echo 1000 ;;\n  -gn) pg=$(grep -- "^$u " '${root}/pgroups' 2>/dev/null | cut -d' ' -f2); echo "\${pg:-$u}" ;;\n  -G) extra=$(grep -- "^$u " '${root}/groups' 2>/dev/null | cut -d' ' -f2); echo "1000\${extra:+ $extra}" ;;\nesac\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'useradd'), `${logs('useradd')}printf '%s\\n' "\${@: -1}" >> '${root}/users'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'chown'), logs('chown'), { mode: 0o755 });
  writeFileSync(join(bin, 'install'), `${logs('install')}[ "$1" = -d ] && mkdir -p -- "\${@: -1}"\nexit 0\n`, { mode: 0o755 });
  // getent: passwd lists root/users (root/pwfail fails it); a group is found once groupadd made it.
  writeFileSync(join(bin, 'getent'), `${logs('getent')}if [ "$1" = group ]; then grep -qx -- "$2" '${root}/groupsdb' 2>/dev/null; exit $?; fi\n[ "$1 $#" = "passwd 1" ] || exit 2\n[ -e '${root}/pwfail' ] && exit 1\nwhile read -r u; do printf '%s:x:2000:1000::/:/usr/sbin/nologin\\n' "$u"; done < '${root}/users' 2>/dev/null\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'groupadd'), `${logs('groupadd')}printf '%s\\n' "\${@: -1}" >> '${root}/groupsdb'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'systemd-analyze'), `${logs('systemd-analyze')}exit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\n[ "$1" = --disable-sigusr1 ] && exit ${nodeOk ? 0 : 9}\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'systemctl'), `${logs('systemctl')}units='${state}'
case "$1" in
  list-units) [ -e '${root}/listfail' ] && exit 1; pat="\${@: -1}"; while read -r u st; do [[ $u == $pat ]] && printf '%s loaded %s running x\\n' "$u" "$st"; done < "$units"; exit 0 ;;
  stop) u="\${@: -1}"; a=\${u#pitlane-run-}; a=\${a%.service}; [[ $u != pitlane-run-* ]] || [ -e '${root}/revoked/'"$a" ] || printf 'stop-without-mark %s\\n' "$u" >> '${calls}'; grep -qxF -- "$u" '${root}/stuck' 2>/dev/null && exit 1; grep -v -- "^$u " "$units" > "$units.n"; mv -f "$units.n" "$units"; exit 0 ;;
  show) u="\${@: -1}"; if [ "$2 $3 $4" = "-p ActiveState --value" ]; then st=$(awk -v u="$u" '$1 == u { print $2 }' "$units"); [ -n "$st" ] || exit 4; echo "$st"; else echo 0; fi; exit 0 ;;
  is-active) u="\${@: -1}"; awk -v u="$u" '$1 == u && $2 == "active" { f = 1 } END { exit !f }' "$units"; exit $? ;;
  is-enabled) grep -qxF -- "\${@: -1}" '${root}/enabled'; exit $? ;;
  enable) u="\${@: -1}"; printf '%s\\n' "$u" >> '${root}/enabled'; [ "$2" = --now ] && printf '%s active\\n' "$u" >> "$units"; exit 0 ;;
  disable) u="\${@: -1}"; grep -vxF -- "$u" '${root}/enabled' > '${root}/enabled.n'; mv -f '${root}/enabled.n' '${root}/enabled'; [ "$2" = --now ] && { grep -v -- "^$u " "$units" > "$units.n"; mv -f "$units.n" "$units"; }; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  const sh = (body) => spawnSync('bash', ['-c', `set -uo pipefail\nUNIT_DIR='${units}'; ISOLATED_FILE='${root}/isolated'; POOL_ROOT=/srv/gha; TOOLCACHE='${root}/toolcache'\n`
    + `EGRESS_PROXY='${root}/egress.mjs'; EGRESS_ALLOW='${root}/egress.allow'\n`
    + `RUNAS_BROKER='${root}/broker.mjs'; RUNAS_CLIENT='${root}/client'; RUNAS_NODE='${bin}/node'; RUNAS_GROUP=gha-runas; REDLINE_GROUP=gha-redline; REDLINE_UNGUARDED_ROWS=''; REDLINE_META_GROUP=gha-redline-meta; ISO_DROPIN=20-isolated.conf; RUNAS_REVOKED='${root}/revoked'; BUILDLANE_GROUP=gha-buildlane; BUILDLANE_WORKFLOW='main build.yml'; BUILDLANE_RULES='${root}/rules'; APPLY_LOCK_DIR='${root}/lockdir'; APPLY_LOCK_WAIT=5; RESTART_PENDING='${root}/lockdir/restart'\n`
    + `require_slices() { :; }; rows() { :; }\n`
    + `changed=0; to_restart=(); runas_ready=()\n${PIECES}\n${body}`],
  { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  return {
    root, units, sh, callLog: () => readFileSync(calls, 'utf8'),
    setUnits: (list) => writeFileSync(state, list.map((u) => `${u} active\n`).join('')),
    unitsLeft: () => readFileSync(state, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')[0]),
    write: (name, text) => writeFileSync(join(root, name), text),
  };
}
const step = (mode) => `runas_accounts ${mode}; echo rc=$?`;

test('apply makes each listed row\'s run account and starts the row\'s own broker socket; a second apply changes nothing', posixOnly, () => {
  const h = host(`${ROW} groups=gha-buildlane runas\nother-e1 groups=none\n`);
  h.write('users', `${ACCT}\n`); h.write('uids', `${ACCT} 1960\n`);
  const plan = h.sh(step('plan'));
  assert.match(plan.stdout, new RegExp(`USER {4}${RUN}, ${ROW}'s run account[\\s\\S]*LISTEN {2}pitlane-runas@${ACCT}\\.socket[\\s\\S]*rc=0`));
  assert.doesNotMatch(h.callLog(), /useradd|systemctl enable/, 'plan makes nothing');
  const r = h.sh(step('apply'));
  assert.match(r.stdout, /rc=0/);
  assert.match(h.callLog(), new RegExp(`useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin ${RUN}`));
  assert.match(h.callLog(), new RegExp(`^systemctl enable --now pitlane-runas@${ACCT}\\.socket$`, 'm'));
  assert.doesNotMatch(h.callLog(), /groupadd|^systemctl (enable|start)[^\n]* pitlane-runas\.socket$/m, 'no group, and the socket the rows shared is not started');
  assert.doesNotMatch(h.callLog(), /useradd .*gr-other-e1/, 'a row without runas gets none');
  const again = h.sh(step('apply'));
  assert.match(again.stdout, /^rc=0$/m);
  assert.doesNotMatch(again.stdout, /USER|LISTEN|ERR/);
  // Nothing listed: no socket is started.
  const none = host(`${ROW} groups=gha-buildlane\n`);
  assert.doesNotMatch(none.sh(step('apply')).stdout, /LISTEN/);
});

test('apply reports a run account or a broker the broker would refuse, and fails', posixOnly, () => {
  const listed = `${ROW} groups=gha-buildlane runas\n`;
  const ready = (h) => { h.write('users', `${ACCT}\n${RUN}\n`); h.write('uids', `${ACCT} 1960\n`); return h; };
  for (const [why, make, re] of [
    ['a group besides its own', () => { const h = ready(host(listed)); h.write('groups', `${RUN} 27\n`); return h; }, /has a group besides its own/],
    ['one group, but a key file\'s', () => { const h = ready(host(listed)); h.write('pgroups', `${RUN} gha-buildlane\n`); return h; }, /has a group besides its own/],
    ['root', () => { const h = ready(host(listed)); h.write('uids', `${ACCT} 1960\n${RUN} 0\n`); return h; }, /is root or the row's own account/],
    ['the row\'s own uid', () => { const h = ready(host(listed)); h.write('uids', `${ACCT} 1960\n${RUN} 1960\n`); return h; }, /is root or the row's own account/],
    ['an account= that is not gx-', () => ready(host(`${ROW} account=gha-exec runas\n`)), /empty, doubled or not a gx- account/],
    ['node without --disable-sigusr1', () => ready(host(listed, { nodeOk: false })), /does not take --disable-sigusr1/],
  ]) {
    const r = make().sh(step('apply'));
    assert.match(r.stdout, re, why);
    assert.match(r.stdout, /ERR[\s\S]*rc=1/, why);
  }
  const h = ready(host(listed));
  assert.match(h.sh(`RUNAS_CLIENT=/nowhere; ${step('apply')}`).stdout, /broker is not installed[\s\S]*rc=1/, 'no client shim to run');
  assert.doesNotMatch(h.callLog(), /systemctl enable/, 'no socket without the broker');
});

test('apply stops what an account no longer listed still runs, from systemd\'s own list, and fails while one is left; an unreadable list stops nothing', posixOnly, () => {
  const h = host(`${ROW} groups=gha-buildlane runas\n`);
  h.write('users', `${ACCT}\n${RUN}\ngr-gone-e1\n`); h.write('uids', `${ACCT} 1960\n`);
  const all = [commandUnit(ACCT), 'pitlane-run-gx-gone-e1.service', 'pitlane-runas@3-4242-1960.service'];
  h.setUnits(all);
  const plan = h.sh(step('plan'));
  assert.match(plan.stdout, /STOP {4}pitlane-run-gx-gone-e1\.service: a command of gx-gone-e1, which is not listed with runas now[\s\S]*rc=0/);
  assert.deepEqual(h.unitsLeft(), all, 'plan stops nothing');
  h.write('stuck', 'pitlane-run-gx-gone-e1.service\n');
  assert.match(h.sh(step('apply')).stdout, /ERR {5}pitlane-run-gx-gone-e1\.service is active; the next apply stops it again[\s\S]*rc=1/);
  h.write('stuck', '');
  assert.match(h.sh(step('apply')).stdout, /STOP {4}pitlane-run-gx-gone-e1[\s\S]*rc=0/, 'the next apply finds it on systemd\'s list and stops it');
  assert.ok(existsSync(join(h.root, 'revoked', 'gx-gone-e1')), 'the revoked account is marked, so systemd starts no unit of it');
  assert.ok(!existsSync(join(h.root, 'revoked', ACCT)), 'a listed row is not');
  assert.doesNotMatch(h.callLog(), /stop-without-mark/, 'every stop comes after the mark');
  assert.match(plan.stdout, /REVOKE {2}gx-gone-e1/);
  // Listed again: its mark goes.
  h.write('isolated', `${ROW} groups=gha-buildlane runas\ngone-e1 groups=none runas\n`);
  assert.match(h.sh(step('apply')).stdout, /rc=0/);
  assert.ok(!existsSync(join(h.root, 'revoked', 'gx-gone-e1')));
  h.write('isolated', `${ROW} groups=gha-buildlane runas\n`);
  assert.deepEqual(h.unitsLeft().filter((u) => !u.endsWith('.socket')), [commandUnit(ACCT), 'pitlane-runas@3-4242-1960.service'], 'a listed row\'s command and the broker\'s own units are left');

  h.write('listfail', '');
  assert.match(h.sh(step('apply')).stdout, /ERR {5}systemd could not list[\s\S]*rc=1/, 'a list systemd could not give is not an empty one');

  const u = host('');
  u.setUnits([commandUnit(ACCT)]);
  // A directory where the list should be: it exists and cannot be read as one.
  assert.match(u.sh(`ISOLATED_FILE='${u.units}'; ${step('apply')}`).stdout, /is missing or cannot be read, so no run account changes this time[\s\S]*rc=1/);
  assert.match(u.sh(`ISOLATED_FILE='${u.root}/none'; ${step('apply')}`).stdout, /is missing or cannot be read[\s\S]*rc=1/, 'a list lost in a deploy is not an empty one');
  assert.deepEqual(u.unitsLeft(), [commandUnit(ACCT)], 'nothing is stopped');
  // An account list that cannot be read marks nothing and stops nothing.
  const pw = host(`${ROW} groups=gha-buildlane runas\n`);
  pw.write('users', `${ACCT}\n${RUN}\ngr-gone-e1\n`); pw.write('uids', `${ACCT} 1960\n`);
  pw.setUnits(['pitlane-run-gx-gone-e1.service']); pw.write('pwfail', '');
  assert.match(pw.sh(step('apply')).stdout, /ERR {5}the account list could not be read, so no command is stopped this time[\s\S]*rc=1/);
  assert.deepEqual(pw.unitsLeft().filter((x) => !x.endsWith('.socket')), ['pitlane-run-gx-gone-e1.service']);
  rmSync(join(pw.root, 'pwfail'));
  assert.match(pw.sh(step('apply')).stdout, /rc=0/);
  assert.deepEqual(pw.unitsLeft().filter((x) => !x.endsWith('.socket')), []);
  // Listed again while its revoked mark cannot be removed: the row is not ready, so its runner is held.
  const m = host(`${ROW} groups=gha-buildlane runas\n`);
  m.write('users', `${ACCT}\n${RUN}\n`); m.write('uids', `${ACCT} 1960\n`);
  mkdirSync(join(m.root, 'revoked', ACCT, 'x'), { recursive: true });   // a directory: rm -f cannot remove it
  const mr = m.sh(`runas_accounts apply; echo rc=$?; runas_is_ready ${ACCT} && echo ready || echo not-ready`);
  assert.match(mr.stdout, /ERR {5}gx-app-buildlane-e1: its revoked mark could not be removed, so its runner is not enabled[\s\S]*rc=1\nnot-ready/);
  // An account list that cannot be read leaves no row ready either.
  const q = host(`${ROW} groups=gha-buildlane runas\n`);
  q.write('users', `${ACCT}\n${RUN}\n`); q.write('uids', `${ACCT} 1960\n`); q.write('pwfail', '');
  assert.match(q.sh(`runas_accounts apply; echo rc=$?; runas_is_ready ${ACCT} && echo ready || echo not-ready`).stdout, /rc=1\nnot-ready/);
  // A doubled or empty account= is reported, not defaulted.
  const d = host(`${ROW} account= runas\n`);
  assert.match(d.sh(step('apply')).stdout, /its account= is empty, doubled or not a gx- account[\s\S]*rc=1/);
});

test('reconcile fails when the run accounts\' step does, and under errexit one stop left (or a unit gone, status 4) does not end the sweep', posixOnly, () => {
  const h = host('');
  h.setUnits(['pitlane-run-gx-gone-e1.service', 'pitlane-run-gx-later-e1.service']);
  h.write('stuck', 'pitlane-run-gx-gone-e1.service\n');
  const r = h.sh('set -e\nreconcile apply\necho reached');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /STOP {4}pitlane-run-gx-gone-e1[\s\S]*ERR/);
  assert.match(r.stdout, /STOP {4}pitlane-run-gx-later-e1/, 'one left does not end the sweep under errexit');
  assert.ok(!h.unitsLeft().includes('pitlane-run-gx-later-e1.service'));
  assert.doesNotMatch(r.stdout, /reached/);
  h.write('stuck', '');
  assert.match(h.sh('reconcile apply; echo rc=$?').stdout, /rc=0/);
  assert.deepEqual(h.unitsLeft(), []);
});

test('reconcile reads a row\'s token file by the mint step\'s own names, and runs the run accounts\' step before any runner starts', posixOnly, () => {
  const h = host(`${ROW} groups=gha-buildlane runas\n`);
  const pool = join(h.root, 'srv'); mkdirSync(join(pool, ROW), { recursive: true });
  writeFileSync(join(h.units, 'gha-ephemeral-first-party@.service'), '# template\n');
  h.write('users', `gha-exec\n${ACCT}\n`); h.write('uids', `${ACCT} 1960\n`);
  h.write('token.env', '');
  const drive = (env) => `export GHA_REPO_ENV='${env}'; POOL_ROOT='${pool}'; EPHEMERAL_TEMPLATES=''
rows() { printf '%s\\n' '${ROW} repo:example-org/app exec gha-exec ${pool}/${ROW} ${LABELS} ephemeral'; }
unit_for() { printf 'gha-ephemeral-first-party@%s.service' "$1"; }
cpu_row() { return 0; }
busy() { return 1; }
token_sees() { return 0; }
reconcile apply; echo rc=$?`;
  const missing = h.sh(drive(join(h.root, 'nowhere.env')));
  assert.match(missing.stdout, /hold {4}\S+: \S+nowhere\.env not present, not enabling/, 'the named file, not the default');
  const present = h.sh(drive(join(h.root, 'token.env')));
  assert.match(present.stdout, /ENABLE {2}gha-ephemeral-first-party@app-buildlane-e1\.service[\s\S]*rc=0/);
  const calls = h.callLog().split('\n');
  const socket = calls.lastIndexOf(`systemctl enable --now pitlane-runas@${ACCT}.socket`);
  assert.ok(calls.indexOf(`useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin ${RUN}`) >= 0, 'the run account is made');
  assert.ok(socket >= 0 && socket < calls.indexOf(`systemctl enable ${UNIT}`), 'and the broker listens, before the runner is enabled');
  // A run account or broker that is not ready holds the runner: it is not enabled.
  const nr = host(`${ROW} groups=gha-buildlane runas\n`, { nodeOk: false });
  const npool = join(nr.root, 'srv'); mkdirSync(join(npool, ROW), { recursive: true });
  writeFileSync(join(nr.units, 'gha-ephemeral-first-party@.service'), '# template\n');
  nr.write('users', `gha-exec\n${ACCT}\n`); nr.write('uids', `${ACCT} 1960\n`); nr.write('token.env', '');
  const held = nr.sh(drive(join(nr.root, 'token.env')).replaceAll(pool, npool));
  assert.match(held.stdout, /hold {4}gha-ephemeral-first-party@app-buildlane-e1\.service: its run account or the run account broker is not ready/);
  assert.doesNotMatch(nr.callLog(), new RegExp(`systemctl (enable|start) ${reEscape(UNIT)}`), 'its runner is not enabled');
  assert.match(held.stdout, /ERR {5}apply failed[\s\S]*rc=1/);
});

test('an upstream row gets its run account, and is ready once its own egress socket listens; a socket that is not there holds that row alone', posixOnly, () => {
  const lists = `oss-e1 groups=gha-oss runas=lane\n${ROW} groups=gha-buildlane runas\n`;
  const ready = 'runas_accounts apply; echo rc=$?; printf "ready %s\\n" "${runas_ready[@]}"';
  const h = host(lists);
  h.write('users', `${ACCT}\ngx-oss-e1\n`); h.write('uids', `${ACCT} 1960\ngx-oss-e1 1961\n`);
  const held = h.sh(ready);
  assert.match(held.stdout, /ERR {5}the egress proxy is not installed/);
  assert.match(held.stdout, /rc=1/);
  assert.match(held.stdout, new RegExp(`^ready ${ACCT}$`, 'm'), 'the build-lane row is ready without the proxy');
  assert.doesNotMatch(held.stdout, /^ready gx-oss-e1$/m, 'the upstream row is not');
  assert.match(h.callLog(), /useradd --system --user-group --home-dir \/nonexistent --no-create-home --shell \/usr\/sbin\/nologin gr-oss-e1/);
  assert.doesNotMatch(h.callLog(), /^systemctl (enable|start)[^\n]*pitlane-egress@/m, 'no egress socket is started');
  h.write('egress.mjs', '// proxy\n'); h.write('egress.allow', 'github.com\n');
  for (const u of ['pitlane-egress@.socket', 'pitlane-egress@.service']) writeFileSync(join(h.units, u), '# unit\n');
  const up = h.sh(ready);
  assert.match(up.stdout, /LISTEN {2}pitlane-egress@gr-oss-e1\.socket/);
  assert.match(up.stdout, /rc=0/);
  assert.match(up.stdout, /^ready gx-oss-e1$/m);
  assert.match(h.callLog(), /^systemctl enable --now pitlane-egress@gr-oss-e1\.socket$/m);
  const again = h.sh(ready);
  assert.doesNotMatch(again.stdout, /LISTEN/, 'a second apply changes nothing');
  // With no upstream row listed the proxy is not asked for.
  const b = host(`${ROW} groups=gha-buildlane runas\n`);
  b.write('users', `${ACCT}\n`); b.write('uids', `${ACCT} 1960\n`);
  assert.match(b.sh(ready).stdout, /rc=0/);
  assert.doesNotMatch(b.callLog(), /^systemctl (enable|start|disable|stop)[^\n]*egress/m, 'no egress unit is started or stopped');
  // A row's socket that does not start holds that row, and no other upstream row.
  const f = host(`${lists}oss-e2 groups=gha-oss runas=lane\n`);
  f.write('users', `${ACCT}\ngx-oss-e1\ngx-oss-e2\n`); f.write('uids', `${ACCT} 1960\ngx-oss-e1 1961\ngx-oss-e2 1962\n`); f.write('egress.mjs', ''); f.write('egress.allow', '');
  for (const u of ['pitlane-egress@.socket', 'pitlane-egress@.service']) writeFileSync(join(f.units, u), '# unit\n');
  const sc = readFileSync(join(f.root, 'bin', 'systemctl'), 'utf8').replace('  enable) u=', '  enable) [ "${@: -1}" = pitlane-egress@gr-oss-e1.socket ] && exit 1; u=');
  writeFileSync(join(f.root, 'bin', 'systemctl'), sc, { mode: 0o755 });
  const failed = f.sh(ready);
  assert.match(failed.stdout, /ERR {5}pitlane-egress@gr-oss-e1\.socket did not start; gx-oss-e1 is not enabled/);
  assert.doesNotMatch(failed.stdout, /^ready gx-oss-e1$/m);
  assert.match(failed.stdout, /^ready gx-oss-e2$/m, 'the other upstream row keeps its own socket');
  assert.match(f.callLog(), /^systemctl enable --now pitlane-egress@gr-oss-e2\.socket$/m);
  assert.match(failed.stdout, new RegExp(`^ready ${ACCT}$`, 'm'));
});

test('a row that is upstream no longer has its egress socket closed and its proxy connections stopped; an upstream row keeps both', posixOnly, () => {
  const ready = 'runas_accounts apply; echo rc=$?';
  // oss-e1 was upstream and is a build-lane row now; oss-e3 was upstream and is off the list;
  // oss-e2 stays upstream.
  const h = host('oss-e1 groups=gha-oss runas\noss-e2 groups=gha-oss runas=lane\n');
  h.write('users', 'gx-oss-e1\ngx-oss-e2\ngr-oss-e1\ngr-oss-e2\ngr-oss-e3\n');
  h.write('uids', 'gx-oss-e1 1961\ngx-oss-e2 1962\ngr-oss-e1 2961\ngr-oss-e2 2962\ngr-oss-e3 2963\n');
  h.write('egress.mjs', ''); h.write('egress.allow', '');
  for (const u of ['pitlane-egress@.socket', 'pitlane-egress@.service']) writeFileSync(join(h.units, u), '# unit\n');
  h.write('enabled', 'pitlane-egress@gr-oss-e1.socket\npitlane-egress@gr-oss-e2.socket\npitlane-egress@gr-oss-e3.socket\n');
  h.setUnits(['pitlane-egress@gr-oss-e1.socket', 'pitlane-egress@gr-oss-e2.socket', 'pitlane-egress@gr-oss-e3.socket',
    'pitlane-egress@3-400-2961.service', 'pitlane-egress@4-401-29610.service', 'pitlane-egress@6-403-12961.service',
    'pitlane-egress@5-402-2962.service', 'pitlane-egress@7-404-2963.service']);
  const r = h.sh(ready);
  assert.match(r.stdout, /CLOSE {3}pitlane-egress@gr-oss-e1\.socket: gx-oss-e1 is not listed with runas=<repo> now/);
  assert.match(r.stdout, /CLOSE {3}pitlane-egress@gr-oss-e3\.socket: gx-oss-e3 is not listed with runas=<repo> now/);
  assert.match(r.stdout, /STOP {4}pitlane-egress@3-400-2961\.service: a proxy connection of gr-oss-e1/);
  assert.match(r.stdout, /STOP {4}pitlane-egress@7-404-2963\.service: a proxy connection of gr-oss-e3/);
  assert.match(r.stdout, /rc=0/);
  const log = h.callLog();
  assert.match(log, /^systemctl disable --now pitlane-egress@gr-oss-e1\.socket$/m);
  // Every socket is closed before the connections are listed: none accepts one after the list.
  const listedAt = log.indexOf('list-units --all --plain --no-legend --full pitlane-egress@*.service');
  assert.ok(listedAt > log.indexOf('disable --now pitlane-egress@gr-oss-e1.socket') && listedAt > log.indexOf('disable --now pitlane-egress@gr-oss-e3.socket'),
    'the connections are listed after the last socket closes');
  assert.deepEqual(h.unitsLeft().filter((u) => u.startsWith('pitlane-egress@')),
    ['pitlane-egress@gr-oss-e2.socket', 'pitlane-egress@4-401-29610.service', 'pitlane-egress@6-403-12961.service', 'pitlane-egress@5-402-2962.service'],
    'the upstream row keeps its socket and connection; a uid that starts or ends with the same digits is not the account');
  assert.doesNotMatch(h.callLog(), /^systemctl (disable|stop)[^\n]*pitlane-egress@gr-oss-e2\.socket$/m, 'the upstream row keeps its socket');
  // A plan says what apply would close and changes nothing.
  const p = host('oss-e1 groups=gha-oss runas\n');
  p.write('users', 'gx-oss-e1\ngr-oss-e1\n'); p.write('enabled', 'pitlane-egress@gr-oss-e1.socket\n');
  assert.match(p.sh('runas_accounts plan').stdout, /CLOSE {3}pitlane-egress@gr-oss-e1\.socket/);
  assert.doesNotMatch(p.callLog(), /systemctl (disable|stop)/);
  // Taken off the list entirely closes it too; a connection that will not stop fails the apply.
  const g = host('');
  g.write('users', 'gx-oss-e1\ngr-oss-e1\n'); g.write('uids', 'gr-oss-e1 2961\n'); g.write('enabled', 'pitlane-egress@gr-oss-e1.socket\n');
  g.setUnits(['pitlane-egress@gr-oss-e1.socket', 'pitlane-egress@3-400-2961.service']);
  g.write('stuck', 'pitlane-egress@3-400-2961.service\n');
  const s = g.sh(ready);
  assert.match(s.stdout, /CLOSE {3}pitlane-egress@gr-oss-e1\.socket/);
  assert.match(s.stdout, /ERR {5}pitlane-egress@3-400-2961\.service is active; the next apply stops it again/);
  assert.match(s.stdout, /rc=1/);
  // The next apply finds the closed socket's surviving connection by its uid and stops it.
  g.write('stuck', '');
  const again = g.sh(ready);
  assert.doesNotMatch(again.stdout, /CLOSE/, 'the socket is already closed');
  assert.match(again.stdout, /STOP {4}pitlane-egress@3-400-2961\.service: a proxy connection of gr-oss-e1/);
  assert.match(again.stdout, /rc=0/);
  assert.deepEqual(g.unitsLeft().filter((u) => u.startsWith('pitlane-egress@')), []);
});

test('an upstream row\'s runner gets its lane\'s group and no build-lane guard: runas= makes no build-lane row', posixOnly, () => {
  const h = host('oss-e1 groups=gha-oss runas=lane\n');
  h.write('users', 'gx-oss-e1\n');
  const r = h.sh('isolate_row apply oss-e1 gha-ephemeral@oss-e1.service gha-exec /srv/gha/oss-e1 org:example-code; echo rc=$?; isolated_keyrow oss-e1 && echo keyrow || echo not-keyrow; isolated_runas oss-e1 && echo runas');
  assert.match(r.stdout, /rc=0/);
  assert.match(r.stdout, /^not-keyrow$/m);
  assert.match(r.stdout, /^runas$/m);
  const dropin = readFileSync(join(h.units, 'gha-ephemeral@oss-e1.service.d', '20-isolated.conf'), 'utf8');
  assert.match(dropin, /^SupplementaryGroups=gha-oss$/m);
  assert.doesNotMatch(dropin, /PITLANE_ROW_ALLOW/);
  assert.ok(!existsSync(join(h.root, 'rules', 'oss-e1')));
  assert.doesNotMatch(r.stdout, /hold/);
});

test('each row\'s broker socket is its own: one that does not start holds only its row, and a row whose account is not made yet waits for the next apply', posixOnly, () => {
  const ready = 'runas_accounts apply; echo rc=$?; for a in gx-a-e1 gx-b-e1 gx-c-e1; do runas_is_ready $a && echo "ready $a"; done';
  const h = host('a-e1 groups=gha-buildlane runas\nb-e1 groups=gha-buildlane runas\nc-e1 groups=gha-buildlane runas\n');
  h.write('users', 'gx-a-e1\ngx-b-e1\n'); h.write('uids', 'gx-a-e1 1961\ngx-b-e1 1962\n');
  h.write('enabled', 'pitlane-runas.socket\n'); h.setUnits(['pitlane-runas.socket']);
  const sc = readFileSync(join(h.root, 'bin', 'systemctl'), 'utf8').replace('  enable) u=', '  enable) [ "${@: -1}" = pitlane-runas@gx-a-e1.socket ] && exit 1; u=');
  writeFileSync(join(h.root, 'bin', 'systemctl'), sc, { mode: 0o755 });
  const r = h.sh(ready);
  assert.match(r.stdout, /ERR {5}pitlane-runas@gx-a-e1\.socket did not start; gx-a-e1 is not enabled/);
  assert.match(r.stdout, /hold {4}gx-c-e1: its runner account is not made yet, so pitlane-runas@gx-c-e1\.socket starts at the next apply/);
  assert.match(r.stdout, /rc=1/);
  assert.match(r.stdout, /^ready gx-b-e1$/m, 'the other row keeps its own socket');
  assert.doesNotMatch(r.stdout, /^ready gx-(a|c)-e1$/m);
  assert.match(h.callLog(), /^systemctl enable --now pitlane-runas@gx-b-e1\.socket$/m);
  assert.doesNotMatch(h.callLog(), /pitlane-runas@gx-c-e1\.socket/, 'no socket for an account that is not there');
  // A runner started before its row had a socket of its own may still use the shared one: it stays open.
  assert.match(r.stdout, /note {4}pitlane-runas\.socket, the broker socket the rows shared, stays open; retire it by hand/);
  assert.doesNotMatch(h.callLog(), /disable --now pitlane-runas\.socket/);
  // Its account made, the waiting row gets its socket.
  writeFileSync(join(h.root, 'bin', 'systemctl'), sc.replace('pitlane-runas@gx-a-e1.socket ] && exit 1', 'nothing ] && exit 1'), { mode: 0o755 });
  h.write('users', 'gx-a-e1\ngx-b-e1\ngx-c-e1\ngr-a-e1\ngr-b-e1\ngr-c-e1\n'); h.write('uids', 'gx-a-e1 1961\ngx-b-e1 1962\ngx-c-e1 1963\n');
  const next = h.sh(ready);
  assert.match(next.stdout, /rc=0/);
  for (const a of ['gx-a-e1', 'gx-b-e1', 'gx-c-e1']) assert.match(next.stdout, new RegExp(`^ready ${a}$`, 'm'));
  assert.doesNotMatch(h.callLog(), /disable --now pitlane-runas\.socket/, 'every row\'s own socket listens, and the shared one still stays open');
});

test('apply closes the socket of a row taken off the list, once, leaves the broker socket the rows shared open, and a listed row keeps its own', posixOnly, () => {
  const h = host(`${ROW} groups=gha-buildlane runas\n`);
  h.write('users', `${ACCT}\n${RUN}\ngr-gone-e1\n`); h.write('uids', `${ACCT} 1960\n`);
  h.write('enabled', 'pitlane-runas.socket\npitlane-runas@gx-gone-e1.socket\n');
  h.setUnits(['pitlane-runas.socket', 'pitlane-runas@gx-gone-e1.socket']);
  const plan = h.sh(step('plan'));
  assert.match(plan.stdout, /note {4}pitlane-runas\.socket, the broker socket the rows shared, stays open/);
  assert.match(plan.stdout, /CLOSE {3}pitlane-runas@gx-gone-e1\.socket: gx-gone-e1 is not listed with runas now/);
  assert.doesNotMatch(h.callLog(), /systemctl disable/, 'plan closes nothing');
  const r = h.sh(step('apply'));
  assert.match(r.stdout, /rc=0/);
  assert.doesNotMatch(h.callLog(), /disable --now pitlane-runas\.socket/, 'apply never stops the shared socket');
  assert.match(h.callLog(), /^systemctl disable --now pitlane-runas@gx-gone-e1\.socket$/m);
  assert.deepEqual(h.unitsLeft().sort(), ['pitlane-runas.socket', `pitlane-runas@${ACCT}.socket`].sort());
  const again = h.sh(step('apply'));
  assert.doesNotMatch(again.stdout, /CLOSE|LISTEN|ERR/, 'a second apply changes nothing');
  // Enabled but not listening: said so, and apply neither starts nor stops it.
  const e = host(`${ROW} groups=gha-buildlane runas\n`);
  e.write('users', `${ACCT}\n${RUN}\n`); e.write('uids', `${ACCT} 1960\n`); e.write('enabled', 'pitlane-runas.socket\n');
  const er = e.sh(step('apply'));
  assert.match(er.stdout, /note {4}pitlane-runas\.socket, the broker socket the rows shared, is enabled but not listening, and apply does not start it/);
  assert.doesNotMatch(er.stdout, /stays open/);
  assert.doesNotMatch(e.callLog(), /(enable|disable) --now pitlane-runas\.socket/);
});

test('a fix row runs only its repository\'s fix workflow, at whatever branch: its rule names no branch, goes with its group, and needs its repo: scope', posixOnly, () => {
  const FIX = 'app-fix-e1';
  const unit = `gha-ephemeral-first-party@${FIX}.service`;
  const turn = (scope = 'repo:example-org/app') => `isolate_row apply ${FIX} ${unit} gha-exec /srv/gha/${FIX} ${scope}; echo rc=$?`;
  const h = host(`${FIX} groups=gha-fix\n`);
  h.write('users', `gx-${FIX}\n`);
  const dropinPath = join(h.units, `${unit}.d`, '20-isolated.conf');
  const ruleFile = join(h.root, 'rules', FIX);
  const r = h.sh(turn());
  assert.match(r.stdout, /RULE {4}\S+\/rules\/app-fix-e1 for app-fix-e1[\s\S]*rc=0/);
  assert.equal(readFileSync(ruleFile, 'utf8'), 'example-org/app - redline-fix.yml\n', 'its repository and the fix workflow, no branch');
  assert.equal(statSync(ruleFile).mode & 0o777, 0o640);
  assert.match(h.callLog(), new RegExp(`^chown root:gx-${FIX} \\S+/rules/\\.${FIX}\\.\\S+$`, 'm'), 'root\'s, its account\'s group');
  assert.match(readFileSync(dropinPath, 'utf8'), /^Environment=PITLANE_ROW_ALLOW_FILE=\S+\/rules\/app-fix-e1$/m);
  assert.doesNotMatch(readFileSync(dropinPath, 'utf8'), /redline-fix/, 'the drop-in, which every account reads, names no job');
  // The sweep gives the row the same line, so the next apply keeps its rule.
  const line = h.sh(`rule_line ${FIX} '${FIX}  repo:example-org/app  exec  gha-exec  /srv/gha/${FIX}  self-hosted,app-fix  ephemeral'`);
  assert.equal(line.stdout, 'example-org/app - redline-fix.yml\n');
  // Out of the fix lane's group: its rule is taken away.
  h.write('isolated', `${FIX} groups=none\n`);
  assert.match(h.sh(turn()).stdout, /RULE- {3}\S+: app-fix-e1 no longer has a workflow rule in the lists[\s\S]*rc=0/);
  assert.ok(!existsSync(ruleFile));
  // No repo: scope: held, with no drop-in and no rule.
  const n = host(`${FIX} groups=gha-fix\n`);
  n.write('users', `gx-${FIX}\n`);
  assert.match(n.sh(turn('pool:askalf')).stdout, /hold {4}\S+: a fix row needs its repo: scope for its workflow guard\nrc=1/);
  assert.ok(!existsSync(join(n.units, `${unit}.d`, '20-isolated.conf')));
  assert.ok(!existsSync(join(n.root, 'rules', FIX)));
});

test('a runas row\'s runner gets its lane\'s group and no broker group: its broker socket is its own account\'s', posixOnly, () => {
  const h = host(`${ROW} groups=gha-buildlane runas\napp-fix-e1 groups=gha-fix\n`);
  h.write('users', `${ACCT}\ngx-app-fix-e1\n`);
  const dropin = (row) => readFileSync(join(h.units, `gha-ephemeral-first-party@${row}.service.d`, '20-isolated.conf'), 'utf8');
  const r = h.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app; isolate_row apply app-fix-e1 gha-ephemeral-first-party@app-fix-e1.service gha-exec /srv/gha/app-fix-e1 repo:example-org/app`);
  assert.doesNotMatch(r.stdout, /GROUP\+ {2}gha-runas/);
  assert.doesNotMatch(h.callLog(), /groupadd --system gha-runas/);
  assert.match(dropin(ROW), /^SupplementaryGroups=gha-buildlane$/m);
  assert.match(dropin('app-fix-e1'), /^SupplementaryGroups=gha-fix$/m, 'a row without runas gets no such group');
  assert.match(dropin(ROW), new RegExp(`^Environment=PITLANE_ROW_ALLOW_FILE=${h.root.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}/rules/${ROW}$`, 'm'), 'and the file with the one job it runs');
  assert.doesNotMatch(dropin(ROW), /app main|build\.yml/, 'the drop-in, which every account reads, names no job');
  const ruleFile = join(h.root, 'rules', ROW);
  assert.equal(readFileSync(ruleFile, 'utf8'), 'example-org/app main build.yml\n', 'the one job, from its own scope');
  assert.equal(statSync(ruleFile).mode & 0o777, 0o640);
  assert.match(h.callLog(), new RegExp(`^chown root:${ACCT} \\S+/rules/\\.${ROW}\\.\\S+$`, 'm'), 'root\'s, its account\'s group');
  assert.match(h.callLog(), /^install -d -m 0711 -o root -g root \S+\/rules$/m);
  // The fix row beside it has a rule of its own, the fix lane's.
  assert.match(dropin('app-fix-e1'), /^Environment=PITLANE_ROW_ALLOW_FILE=\S+\/rules\/app-fix-e1$/m);
  assert.equal(readFileSync(join(h.root, 'rules', 'app-fix-e1'), 'utf8'), 'example-org/app - redline-fix.yml\n');
  // Out of the build lane: its file is taken away.
  h.write('isolated', `${ROW} groups=none\n`);
  const out = h.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app`);
  assert.match(out.stdout, /RULE- {3}\S+: app-buildlane-e1 no longer has a workflow rule in the lists/);
  assert.ok(!existsSync(ruleFile));
  // A directory where the rule goes: the write fails and the row is held, never the file put inside it.
  const dirAt = host(`${ROW} groups=gha-buildlane runas\n`);
  dirAt.write('users', `${ACCT}\n`);
  mkdirSync(join(dirAt.root, 'rules', ROW), { recursive: true });
  const held = dirAt.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app; echo rc=$?`);
  assert.match(held.stdout, /hold {4}\S+: its workflow rule \S+ could not be written[\s\S]*rc=1/);
  assert.deepEqual(readdirSync(join(dirAt.root, 'rules', ROW)), [], 'nothing was put inside the directory');
  assert.ok(!existsSync(join(dirAt.units, `gha-ephemeral-first-party@${ROW}.service.d`, '20-isolated.conf')), 'and no drop-in names it');
  // The row's whole line taken away: the rule goes before the drop-in.
  const w = host(`${ROW} groups=gha-buildlane runas\n`);
  w.write('users', `${ACCT}\n`);
  w.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app`);
  assert.ok(existsSync(join(w.root, 'rules', ROW)));
  w.write('isolated', '');
  const gone = w.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app; echo rc=$?`);
  assert.match(gone.stdout, /RULE- {3}\S+: app-buildlane-e1 no longer has a workflow rule in the lists\n {2}UNISOLATE gha-ephemeral-first-party@app-buildlane-e1\.service[\s\S]*rc=0/);
  assert.ok(!existsSync(join(w.root, 'rules', ROW)));
  assert.ok(!existsSync(join(w.units, `gha-ephemeral-first-party@${ROW}.service.d`, '20-isolated.conf')));
  // runas taken away, the key file's group kept: the guard stays.
  const g = host(`${ROW} groups=gha-buildlane\n`);
  g.write('users', `${ACCT}\n`);
  g.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} repo:example-org/app`);
  assert.match(readFileSync(join(g.units, `gha-ephemeral-first-party@${ROW}.service.d`, '20-isolated.conf'), 'utf8'), /^Environment=PITLANE_ROW_ALLOW_FILE=\S+\/rules\/app-buildlane-e1$/m, 'the key file\'s group alone keeps the guard');
  assert.equal(readFileSync(join(g.root, 'rules', ROW), 'utf8'), 'example-org/app main build.yml\n');
  // No repo: scope: held, no drop-in.
  const n = host(`${ROW} groups=gha-buildlane runas\n`);
  n.write('users', `${ACCT}\n`);
  const nr = n.sh(`isolate_row apply ${ROW} gha-ephemeral-first-party@${ROW}.service gha-exec /srv/gha/${ROW} pool:askalf; echo rc=$?`);
  assert.match(nr.stdout, /hold {4}\S+: a build-lane row needs its repo: scope for its workflow guard[\s\S]*rc=1/);
  assert.ok(!existsSync(join(n.units, `gha-ephemeral-first-party@${ROW}.service.d`, '20-isolated.conf')));
});

test('apply marks revoked accounts where the command unit asserts no mark', () => {
  assert.match(SCRIPT, /^RUNAS_REVOKED=\/run\/pitlane-runas-revoked$/m);
  const row = rowFromLists(LISTS, ACCT);
  assert.ok(systemdRunArgs(row, { affinity: '', weight: null }, WS, ['true'], `pitlane-runas@${INSTANCE}.service`).includes(`--property=AssertPathExists=!/run/pitlane-runas-revoked/${ACCT}`));
});

test('install.sh carries the client, its shim and the broker\'s units; the shim runs the client', () => {
  const code = /^CODE='\n([\s\S]*?)\n'$/m.exec(readFileSync(join(HERE, 'install.sh'), 'utf8'))[1];
  for (const [src, dst, mode] of [['pitlane-runas.sh', '/opt/askalf/pitlane-runas', '755'], ['pitlane-runas.mjs', '/opt/askalf/pitlane-runas.mjs', '644'],
    ['pitlane-runas@.socket', '/etc/systemd/system/pitlane-runas@.socket', '644'], ['pitlane-runas@.service', '/etc/systemd/system/pitlane-runas@.service', '644'],
    ['pitlane-egress.mjs', '/opt/askalf/pitlane-egress.mjs', '644'],
    ['pitlane-egress@.socket', '/etc/systemd/system/pitlane-egress@.socket', '644'], ['pitlane-egress@.service', '/etc/systemd/system/pitlane-egress@.service', '644']]) {
    assert.match(code, new RegExp(`^${reEscape(src)}\\s+${reEscape(dst)}\\s+${mode}$`, 'm'), src);
  }
  // The allowlist is runner config: root's 0640, handed to each connection by systemd, kept across code-only installs.
  const config = /^CONFIG_FILES='\n([\s\S]*?)\n'$/m.exec(readFileSync(join(HERE, 'install.sh'), 'utf8'))[1];
  assert.match(config, /^egress\.allow\s+\/etc\/askalf\/egress\.allow$/m);
  assert.doesNotMatch(code, /egress\.allow/);
  assert.match(readFileSync(join(HERE, 'pitlane-runas.sh'), 'utf8'), /^exec \/usr\/bin\/node \/opt\/askalf\/pitlane-runas\.mjs "\$@"$/m);
});

const asRoot = { skip: process.platform !== 'linux' || process.getuid?.() !== 0 || spawnSync('setpriv', ['--version']).status !== 0 ? 'needs root and setpriv on Linux' : false };

test('as root: the rule file is read by the guarded account\'s group and by no other account; no other account opens apply\'s lock', asRoot, () => {
  const top = mkdtempSync(join(tmpdir(), 'runas-modes-'));
  try {
    chmodSync(top, 0o711);
    // A group that stands for the row's account: the guarded process runs with it, an unrelated one without.
    const gid = 64000 + (process.pid % 1000);
    const write = spawnSync('bash', ['-c', `set -euo pipefail\n${fn('write_rule')}\nwrite_rule '${top}/rules/app-build-e1' 'askalf/app main build.yml' ${gid}`], { encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    const rule = join(top, 'rules', 'app-build-e1');
    const as = (uid, groups, cmd) => spawnSync('setpriv', [`--reuid=${uid}`, `--regid=${uid}`, ...(groups ? [`--groups=${groups}`] : ['--clear-groups']), 'sh', '-c', cmd], { encoding: 'utf8' });
    const guarded = as(64999, String(gid), `cat '${rule}'`);
    assert.equal(guarded.status, 0, guarded.stderr);
    assert.equal(guarded.stdout, 'askalf/app main build.yml\n');
    const other = as(64998, null, `cat '${rule}'`);
    assert.notEqual(other.status, 0, 'an unrelated account cannot read it');
    assert.equal(other.stdout, '');
    assert.notEqual(as(64998, null, `ls '${top}/rules'`).status, 0, 'nor list the rules');
    // The lock: made as apply makes it, then opened as an unrelated account.
    mkdirSync(join(top, 'lockdir'), { mode: 0o700 });
    chmodSync(join(top, 'lockdir'), 0o700);
    writeFileSync(join(top, 'lockdir', 'lock'), '');
    const lock = as(64998, null, `exec 9<'${top}/lockdir/lock'`);
    assert.notEqual(lock.status, 0, 'a job account cannot open the lock');
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
