// pitlane-runas: run a job's command as its row's run account (docs/run-accounts.md).
//
//   client:  pitlane-runas [--net] -- <argv...>         the runner's account, through /opt/askalf/pitlane-runas
//   broker:  node pitlane-runas.mjs --broker <i> <unit>  root, started by systemd per connection
//   inner:   node pitlane-runas.mjs --inner              the run account, the command unit's first process
//
// The client behaves like `sudo -n -u <run account> --`: the command's stdout, stderr and exit status
// come back, and nothing else. It connects to its own row's broker socket,
// /run/pitlane-runas/<its account>/broker.sock (root and that account's own group, 0660), or, while
// that is not there and the socket the rows shared before is, to that one; when the one it chose
// cannot be reached before the connection opens (no path, no listener, or no access yet), it tries
// the others in turn (clientTargets). The broker
// learns who is asking from the connection itself, finds that account's row in the deployed runner
// lists (runners.isolated and the manifest, as gha-runners-apply.sh reads them), and runs the command with systemd-run as
// the row's run account in a transient unit of fixed name and fixed properties. Only the command's
// argv and working directory come from the request. systemd holds the command's processes and the
// status is systemd-run's exit code: the exit code of the unit's first process as systemd records it.
//
// The wire: the client sends one request line, JSON {"v":1,"argv":[...],"cwd":"/..."}, with "net":true
// when it was given --net; the broker
// sends frames of one type byte, a 4-byte big-endian length and the payload: 'o' stdout, 'e' stderr,
// and last 'x', the status as JSON {"code":n} or {"error":"..."}. A connection that ends without a
// status is a failure.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection, createServer, Socket } from 'node:net';
import { constants, userInfo } from 'node:os';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BROKER_DIR = '/run/pitlane-runas';
/** A row's broker socket, by its runner account: pitlane-runas@<account>.socket listens there. Pure. */
export const brokerSocket = (account) => `${BROKER_DIR}/${account}/broker.sock`;
/**
 * The socket every row shared before each had its own (pitlane-runas.socket, root:gha-runas 0660).
 * The host deploy installs this client but does not run apply, and apply is what starts a row's own
 * socket; until it has, a row's commands still reach the broker here. apply never closes this one:
 * it is retired by hand (docs/run-accounts.md).
 */
export const SHARED_SOCKET = `${BROKER_DIR}/broker.sock`;
/**
 * The socket the client connects to: its row's own once its path is there, the shared one only while
 * the row's own is not and the shared one is, otherwise its own. A path that is there is bound, not
 * always listening yet: systemd binds a socket's path just before it listens, and removes it when the
 * socket stops (RemoveOnStop). runClient's fallback covers a bound path with no listener.
 */
export function clientSocket(account, exists = existsSync) {
  const own = brokerSocket(account);
  return !exists(own) && exists(SHARED_SOCKET) ? SHARED_SOCKET : own;
}
/**
 * Where the client connects, { path, fallbacks }: clientSocket's choice, then the sockets it tries in
 * turn when one has no listener. Apply never closes the shared socket; it is retired by hand, after
 * the rows' own sockets listen. So the shared one gone means the row's own listens: after the shared
 * one, the row's own. The row's own refusing means it is bound but not yet listening: after the row's
 * own, the shared one (while its path is there), then the row's own again.
 */
export function clientTargets(account, exists = existsSync) {
  const own = brokerSocket(account);
  const path = clientSocket(account, exists);
  if (path !== own) return { path, fallbacks: [own] };
  return { path, fallbacks: exists(SHARED_SOCKET) ? [SHARED_SOCKET, own] : [] };
}
/** The deployed runner lists (install.sh puts them there, root:root 0640). */
export const ISOLATED = '/etc/askalf/runners.isolated';
export const MANIFEST = '/etc/askalf/gha-runners.manifest';
/**
 * Where apply marks a run account revoked (root's, 0700): a command unit asserts its account has
 * no mark, so systemd refuses to start one that a broker admitted before the row came off the list.
 */
export const REVOKED_DIR = '/run/pitlane-runas-revoked';
export const SYSTEMD_RUN = '/usr/bin/systemd-run';
export const SYSTEMCTL = '/usr/bin/systemctl';
export const NODE = '/usr/bin/node';
export const SELF = '/opt/askalf/pitlane-runas.mjs';
/** The request line: argv in all is carried in an environment variable, so it is kept small. */
export const MAX_REQUEST = 64 * 1024;
export const MAX_FRAME = 64 * 1024;
/** The client's own failure (no broker, no status): apart from any command's own code. */
export const CLIENT_FAILED = 125;
/** The command could not be started (not found, not executable). */
export const NOT_STARTED = 127;
/** The environment every command starts from. askalf/ci passes the rest through `env -i NAME=value`. */
export const BASE_ENV = Object.freeze({ PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' });
/** The variable that carries argv into the command unit, base64 of its JSON. */
export const ARGV_VAR = 'PITLANE_RUNAS_ARGV';
/** Longest a command unit may live; askalf/ci stops every command by its own deadline before. */
export const RUNTIME_MAX_S = 3600;
/**
 * The egress proxy (pitlane-egress.mjs): the directory of the run account's own socket
 * (pitlane-egress@<run account>.socket, egressDir), bound at EGRESS_DIR into the unit of an upstream
 * row's command asked with --net, and the forwarder the first process then runs on the unit's own
 * loopback, which the command reaches through the proxy variables below.
 */
export const EGRESS_DIR = '/run/pitlane-egress';
/** The socket as a command's unit sees it: its run account's own, bound at EGRESS_DIR. */
export const EGRESS_SOCKET = `${EGRESS_DIR}/proxy.sock`;
/** The directory of a run account's socket on the host. Pure. */
export const egressDir = (runAs) => `${EGRESS_DIR}/${runAs}`;
export const NET_VAR = 'PITLANE_RUNAS_NET';
export const FORWARD_PORT = 3128;
const PROXY_URL = `http://127.0.0.1:${FORWARD_PORT}`;
// NODE_USE_ENV_PROXY: Node's own fetch reads the proxy variables only when it is set, and corepack fetches
// pnpm and yarn with that fetch. Without it corepack looks the registry's name up itself, which fails in a
// command's unit (EAI_AGAIN), and the install of every pnpm or yarn checkout ends there. Node reads it from
// 22.21.0 on the 22 line and from 24.0.0; an older Node still looks the name up itself.
// NO_PROXY: with the variable above Node sends every request to the proxy, one to a server in the command's
// own unit too, which the proxy refuses. The loopback is named so that such a request stays direct; the
// IPv6 one with and without brackets, because Node 22.24.0, 24.13.0, 24.24.0 and 26.4.0 did not match it
// without them and 26.15.0 did.
// YARN_HTTPS_PROXY: yarn from version 2 on reads its proxy from its own settings, which this variable is one
// of, and not from HTTPS_PROXY; without it yarn fetches the packages past the proxy.
// NODE_NO_WARNINGS: Node's fetch prints a warning that its proxy support is experimental, over and over in
// one install, and the end of the output, which is what a failed install is reported with, held nothing else.
const LOOPBACK = '127.0.0.1,localhost,::1,[::1]';
export const NET_ENV = Object.freeze({
  HTTPS_PROXY: PROXY_URL, https_proxy: PROXY_URL, HTTP_PROXY: PROXY_URL, http_proxy: PROXY_URL, NODE_USE_ENV_PROXY: '1',
  NO_PROXY: LOOPBACK, no_proxy: LOOPBACK, YARN_HTTPS_PROXY: PROXY_URL, NODE_NO_WARNINGS: '1',
});

const ACCOUNT = /^gx-[a-z0-9][a-z0-9-]*$/;
const ROW = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PATH_CHARS = /^\/[A-Za-z0-9._/-]{0,4095}$/;
const TYPES = new Set(['o', 'e', 'x']);

/** One frame: type byte, 4-byte big-endian length, payload. Pure. */
export function frame(type, payload) {
  if (!TYPES.has(type)) throw new Error(`no frame type ${type}`);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/**
 * Reads frames out of a byte stream that arrives in pieces. push() returns the whole frames so
 * far as [{ type, payload }]; a frame of an unknown type or over `max` bytes throws, and nothing
 * after it is read.
 */
export class FrameReader {
  constructor(max = MAX_FRAME) { this.max = max; this.buf = Buffer.alloc(0); }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out = [];
    while (this.buf.length >= 5) {
      const type = this.buf.toString('latin1', 0, 1);
      const len = this.buf.readUInt32BE(1);
      if (!TYPES.has(type)) throw new Error('a frame of no known type');
      if (len > this.max) throw new Error('a frame over the size limit');
      if (this.buf.length < 5 + len) break;
      out.push({ type, payload: this.buf.subarray(5, 5 + len) });
      this.buf = this.buf.subarray(5 + len);
    }
    return out;
  }
}

/** The request line for argv run in cwd, with the proxy when `net`. Pure. */
export function request(argv, cwd, net = false) {
  return `${JSON.stringify(net ? { v: 1, argv, cwd, net: true } : { v: 1, argv, cwd })}\n`;
}

/**
 * The request the broker received, as { argv, cwd, net }; throws with the reason on anything else: not
 * JSON, another version, argv not a non-empty array of strings, a NUL anywhere, cwd not an absolute
 * path, net there but not a boolean, or the line over MAX_REQUEST bytes. Pure.
 */
export function parseRequest(line) {
  if (Buffer.byteLength(line, 'utf8') > MAX_REQUEST) throw new Error('the request is over the size limit');
  let r;
  try { r = JSON.parse(line); } catch { throw new Error('the request is not JSON'); }
  if (r === null || typeof r !== 'object' || r.v !== 1) throw new Error('the request is not version 1');
  const { argv, cwd } = r;
  if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === 'string')) throw new Error('argv is not a non-empty list of strings');
  if (argv.some((a) => a.includes('\0')) || !argv[0]) throw new Error('argv holds an empty command or a NUL');
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0')) throw new Error('cwd is not an absolute path');
  if ('net' in r && typeof r.net !== 'boolean') throw new Error('net is not true or false');
  return { argv, cwd, net: r.net === true };
}

/** The exit code the client ends with for a status frame's payload. Pure. */
export function exitCode(status) {
  if (status && Number.isInteger(status.code) && status.code >= 0 && status.code <= 255) return status.code;
  return CLIENT_FAILED;
}

/** The client's arguments, `[--net] -- argv...`, as { net, argv }; throws on anything else. Pure. */
export function clientArgs(args) {
  let i = 0; let net = false;
  if (args[i] === '--net') { net = true; i++; }
  if (args[i] !== '--') throw new Error('usage: pitlane-runas [--net] -- <command> [args...]');
  const argv = args.slice(i + 1);
  if (!argv.length) throw new Error('usage: pitlane-runas [--net] -- <command> [args...]');
  return { net, argv };
}

/**
 * The client: connects to `path` (or, when that cannot be reached before the connection is made, to
 * each of `fallbacks` in turn, once), sends the request, writes 'o' to `out` and 'e' to `err` as they
 * come, and resolves with the exit code. While either destination is behind (its write returned
 * false), the connection is paused, and it resumes only once every one of them has drained. Never
 * rejects: a refused connection, a broken stream or a connection that ends with no status resolves
 * CLIENT_FAILED, with the reason (and the socket it tried) on `err`.
 */
export function runClient({ path, fallbacks = [], argv, cwd, net = false, out = process.stdout, err = process.stderr, connect = createConnection }) {
  return new Promise((resolve) => {
    let done = false;
    let sock;
    const say = (why) => err.write(Buffer.from(`pitlane-runas: ${why}\n`));
    const finish = (code, why) => {
      if (done) return;
      done = true;
      if (why) say(why);
      sock.destroy();
      resolve(code);
    };
    const reader = new FrameReader();
    const behind = new Set();
    const write = (stream, data) => {
      if (stream.write(data) !== false || behind.has(stream)) return;
      behind.add(stream);
      sock.pause();
      stream.once('drain', () => { behind.delete(stream); if (!behind.size && !done) sock.resume(); });
    };
    const open = (target, rest) => {
      const s = connect(target);
      sock = s;
      let sent = false;
      // Every failure of a connection that opened names the socket it was opened to.
      const at = (why) => `${why} (broker at ${target})`;
      s.on('connect', () => { sent = true; s.write(request(argv, cwd, net)); });
      s.on('data', (chunk) => {
        let frames;
        try { frames = reader.push(chunk); } catch (e) { return finish(CLIENT_FAILED, at(e.message)); }
        for (const f of frames) {
          if (f.type === 'o') write(out, f.payload);
          else if (f.type === 'e') write(err, f.payload);
          else {
            let status = null;
            try { status = JSON.parse(f.payload.toString('utf8')); } catch { /* not a status */ }
            if (status && typeof status.error === 'string') return finish(CLIENT_FAILED, at(`the broker: ${status.error.slice(0, 300)}`));
            // A command's own 125 is its status; only a frame that carries no code is the client's failure.
            const code = status === null || typeof status !== 'object' ? null : status.code;
            if (Number.isInteger(code) && code >= 0 && code <= 255) return finish(code, '');
            return finish(CLIENT_FAILED, at('the status frame is not one'));
          }
        }
      });
      s.on('error', (e) => {
        if (s !== sock) return;
        // Nothing was sent on a connection that never opened, so trying the next socket cannot run a command twice.
        // EACCES: systemd binds a socket's path root's before it gives it the row account's group.
        if (!sent && rest.length && !done && (e.code === 'ENOENT' || e.code === 'ECONNREFUSED' || e.code === 'EACCES')) {
          s.removeAllListeners('close');
          s.destroy();
          return open(rest[0], rest.slice(1));
        }
        finish(CLIENT_FAILED, `cannot reach the broker at ${target} (${e.code || e.message})`);
      });
      s.on('close', () => { if (s === sock) finish(CLIENT_FAILED, at('the command ended without a status')); });
    };
    open(path, fallbacks);
  });
}

// ---------- the broker ----------

/**
 * The peer in a connection unit's instance name, `<nr>-<pid>-<uid>`, which systemd builds from the
 * connection's own credentials (SO_PEERCRED), as { pid, uid }; throws on any other name. Pure.
 */
export function instancePeer(instance) {
  const m = /^\d{1,10}-(\d{1,10})-(\d{1,10})$/.exec(String(instance));
  if (!m) throw new Error('the connection unit\'s name carries no peer');
  return { pid: Number(m[1]), uid: Number(m[2]) };
}

/**
 * Whether a /proc/<pid>/cgroup text (cgroup v2) places the process in `controlGroup`, a unit's own
 * control group as systemd reports it (`ControlGroup=`), or below it. Pure.
 */
export function inUnit(cgroupText, controlGroup) {
  if (typeof controlGroup !== 'string' || !/^\/[^\n]*\.service$/.test(controlGroup)) return false;
  const line = String(cgroupText).split('\n').find((l) => l.startsWith('0::'));
  if (!line) return false;
  const path = line.slice(3).trim();
  return path === controlGroup || path.startsWith(`${controlGroup}/`);
}

/**
 * runners.isolated text as [{ row, words }], as gha-runners-apply.sh reads it: a `#` and what follows
 * it on a line dropped, blank lines skipped, the first word the row. Pure.
 */
export function parseIsolated(text) {
  return String(text).split('\n').map((l) => l.replace(/\s*#.*$/, '').trim()).filter(Boolean)
    .map((l) => { const [row, ...words] = l.split(/\s+/); return { row, words }; });
}

/**
 * A row's account: its account= value, else gx-<row>; null when the line names more than one, or an
 * empty one (apply holds such a row too). Pure.
 */
export function isolatedAccount({ row, words }) {
  const named = words.filter((w) => w.startsWith('account='));
  if (named.length === 0) return `gx-${row}`;
  if (named.length > 1 || named[0] === 'account=') return null;
  return named[0].slice(8);
}

/**
 * The manifest's rows as gha-runners-apply.sh's rows() reads them: every line that is not blank or a
 * comment has exactly seven fields (name scope tier user dir labels mode); any other line throws, so
 * a manifest cut short or malformed admits nobody. Pure.
 */
export function parseManifest(text) {
  return String(text).split('\n').filter((l) => !/^\s*(#|$)/.test(l)).map((l) => {
    const f = l.trim().split(/\s+/);
    if (f.length !== 7) throw new Error('the runner manifest has a line that is not seven fields');
    const [name, scope, tier, user, dir, labels, mode] = f;
    return { name, scope, tier, user, dir, labels, mode };
  });
}

/** A repository's name as a path part: no `.` or `..`. Pure. */
const repoName = (r) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(r) && r !== '.' && r !== '..';

/**
 * The row an account may hand commands over for, from the deployed lists, as runner-config.mjs checks
 * the same lists: exactly one row of runners.isolated has this account and one run account word, and
 * exactly one manifest row of that name is ephemeral and in /srv/gha/<row>. The word says the kind:
 * - `runas`, a build-lane row: of one repository (repo:owner/repo), labelled exactly <repo>-buildlane;
 * - `runas=<repo>`, an upstream row: of an owner (org:owner) or of that one repository, and no
 *   build-lane row (no label <name>-buildlane in any case, groups= neither gha-buildlane nor gha-runas);
 *   its jobs' workspace is <repo>'s.
 * Returns { row, account, repo, runAs, workspace, cache, upstream }, the paths built from the names;
 * throws with the reason. Pure.
 */
export function rowFromLists({ isolated, manifest }, account) {
  if (!ACCOUNT.test(account)) throw new Error('only a row\'s runner account may hand over a command');
  const listed = parseIsolated(isolated);
  const runasWords = (words) => words.filter((w) => w === 'runas' || w.startsWith('runas='));
  if (listed.some((r) => runasWords(r.words).length && isolatedAccount(r) === null)) throw new Error('a runas row of runners.isolated names no single account');
  const mine = listed.filter((r) => isolatedAccount(r) === account);
  if (mine.length !== 1) throw new Error(`${account} is not the account of exactly one listed row`);
  const { row, words } = mine[0];
  const kinds = runasWords(words);
  if (!kinds.length) throw new Error(`${row} is not listed with runas`);
  if (kinds.length > 1) throw new Error(`${row} is listed with more than one run account word`);
  if (!ROW.test(row)) throw new Error('the listed row has no name a path can carry');
  const lines = parseManifest(manifest).filter((m) => m.name === row);
  if (lines.length !== 1) throw new Error(`${row} is not exactly one row of the manifest`);
  const m = lines[0];
  if (m.mode !== 'ephemeral') throw new Error(`${row} is not an ephemeral row`);
  if (m.dir !== `/srv/gha/${row}`) throw new Error(`${row} is not in its own directory`);
  const labels = m.labels.split(',');
  let repo; let upstream;
  if (kinds[0] === 'runas') {
    const scope = /^repo:[A-Za-z0-9_.-]+\/([^/]+)$/.exec(m.scope);
    if (!scope || !repoName(scope[1])) throw new Error(`${row} is not a repo: row of one repository`);
    repo = scope[1]; upstream = false;
    if (!labels.includes(`${repo}-buildlane`)) throw new Error(`${row} is not ${repo}'s build-lane row`);
  } else {
    repo = kinds[0].slice('runas='.length); upstream = true;
    if (!repoName(repo)) throw new Error(`${row}: runas= names no repository`);
    const scope = /^(?:org:[A-Za-z0-9_.-]+|repo:[A-Za-z0-9_.-]+\/([^/]+))$/.exec(m.scope);
    if (!scope || (scope[1] !== undefined && scope[1] !== repo)) throw new Error(`${row} is not a row of ${repo}'s owner or of ${repo}`);
    // apply's own test of a build-lane row (isolated_keyrow) includes the broker's group; GitHub reads labels in any case.
    if (labels.some((l) => l.toLowerCase().endsWith('-buildlane')) || words.includes('groups=gha-buildlane') || words.includes('groups=gha-runas')) throw new Error(`${row} is a build-lane row, which runas= is not for`);
  }
  return { row, account, repo, runAs: `gr-${account.slice(3)}`, workspace: `/srv/gha/${row}/_work/${repo}/${repo}`, cache: `/var/lib/gha/toolcache/${row}`, upstream };
}

/**
 * The runner unit a /proc/<pid>/cgroup text names for `row`: the part of its path that is the row's
 * ephemeral runner instance (gha-ephemeral[-tier]@<row>.service), or null. Pure.
 */
export function runnerUnitOf(cgroupText, row) {
  const line = String(cgroupText).split('\n').find((l) => l.startsWith('0::'));
  if (!line) return null;
  const suffix = `@${row}.service`;
  return line.slice(3).trim().split('/').find((p) => p.endsWith(suffix) && /^gha-ephemeral(-[a-z]+)*$/.test(p.slice(0, -suffix.length))) ?? null;
}

/** Why `cwd` cannot be a command's working directory in `workspace`, or null. Pure. */
export function cwdProblem(cwd, workspace) {
  if (!PATH_CHARS.test(cwd) || posix.normalize(cwd) !== cwd || (cwd.length > 1 && cwd.endsWith('/')) || cwd.split('/').some((p) => p === '.' || p === '..')) return 'the working directory is not a plain absolute path';
  if (cwd !== workspace && !cwd.startsWith(`${workspace}/`)) return 'the working directory is outside the row\'s workspace';
  return null;
}

/** The unit every command of a row account runs in: one name, so two never run at once. Pure. */
export const commandUnit = (account) => `pitlane-run-${account}.service`;

/** `systemctl show` text as { name: value }. Pure. */
export function showValues(text) {
  return Object.fromEntries(String(text).split('\n').filter((l) => l.includes('=')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
}

/**
 * `systemctl show -p <props> <unit>`, checked, as { name: value }. A unit systemd does not know is
 * LoadState=not-found, with status 0 (systemd 255) or 4 (no such unit); any other failure (a bus
 * error, a timeout, a text without the properties asked) throws. `run` is spawnSync's shape.
 */
export function showUnit(unit, props, run = spawnSync) {
  const r = run(SYSTEMCTL, ['show', ...props.flatMap((p) => ['-p', p]), unit], { encoding: 'utf8', timeout: 10_000 });
  const v = showValues(typeof r.stdout === 'string' ? r.stdout : '');
  if (r.status === 0 && props.every((p) => p in v)) return v;
  if (r.status === 4 && v.LoadState === 'not-found') return v;
  throw new Error(`systemd could not say the state of ${unit}`);
}

/**
 * The runner unit's CPU shape from the values systemd reports (CPUAffinity, CPUWeight), as
 * { affinity, weight }: a CPU list of numbers and ranges or '', a weight or null. The command runs
 * with the same, read when it starts, so a changed runners.cpu reaches it with the runner's own
 * drop-in. Throws on a value of another shape. Pure.
 */
export function cpuShape(v) {
  const affinity = String(v.CPUAffinity ?? '').trim();
  if (affinity && !/^\d+(-\d+)?( \d+(-\d+)?)*$/.test(affinity)) throw new Error('the runner\'s CPU window is not one');
  const w = String(v.CPUWeight ?? '').trim();
  const weight = w === '' || w === '[not set]' ? null : Number(w);
  if (weight !== null && !(Number.isInteger(weight) && weight >= 1 && weight <= 10000)) throw new Error('the runner\'s CPU weight is not one');
  return { affinity, weight };
}

/**
 * systemd-run's argv for one command: every property fixed here, the run account and the paths
 * from the checked row, the CPU shape the runner's, the working directory checked, argv carried
 * base64 in an environment variable and never expanded, the unit bound to the broker's own
 * connection unit, and its start refused by systemd once apply has marked the account revoked.
 * A build-lane row's checkout `.git` is mounted read-only. An upstream row's command asked with
 * `net` gets its run account's egress socket directory, no other, and the variable that has its first process forward to
 * it; on a build-lane row `net` changes nothing. Pure.
 */
export function systemdRunArgs(row, cpu, cwd, argv, brokerUnit, net = false) {
  const proxy = net && row.upstream === true;
  const props = [
    'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'AmbientCapabilities=', 'RestrictSUIDSGID=yes',
    'PrivateTmp=yes', 'PrivateDevices=yes', 'PrivateIPC=yes', 'PrivateNetwork=yes',
    'ProtectSystem=strict', 'ProtectHome=yes', 'ProtectProc=invisible',
    'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectKernelLogs=yes', 'ProtectControlGroups=yes',
    'ProtectClock=yes', 'ProtectHostname=yes', 'RestrictRealtime=yes', 'RestrictNamespaces=yes', 'LockPersonality=yes',
    'SystemCallArchitectures=native',
    'SystemCallFilter=~@keyring @debug @mount @module @raw-io @reboot @swap @clock @cpu-emulation @obsolete',
    'SystemCallErrorNumber=EPERM', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'TemporaryFileSystem=/run:ro /srv/gha:ro /var/lib/gha:ro /etc/askalf:ro',
    `BindPaths=${row.workspace}`,
    ...(row.upstream === true ? [] : [`BindReadOnlyPaths=${row.workspace}/work/.git`]),
    `BindReadOnlyPaths=${row.cache}`,
    ...(proxy ? [`BindReadOnlyPaths=${egressDir(row.runAs)}:${EGRESS_DIR}`] : []),
    'KillMode=control-group', 'KillSignal=SIGKILL', 'TimeoutStopSec=5s', `RuntimeMaxSec=${RUNTIME_MAX_S}`,
    'TasksMax=1024', 'LimitCORE=0', 'UMask=0022',
    ...(cpu.affinity ? [`CPUAffinity=${cpu.affinity}`] : []),
    ...(cpu.weight ? [`CPUWeight=${cpu.weight}`] : []),
    `BindsTo=${brokerUnit}`, `After=${brokerUnit}`,
    // A row taken off the list after admission: apply marks its account before it stops what runs,
    // so a unit this broker starts after that fails to start (PID 1 checks, on the host).
    `AssertPathExists=!${REVOKED_DIR}/${row.account}`,
  ];
  return [
    `--unit=${commandUnit(row.account)}`, `--uid=${row.runAs}`, `--gid=${row.runAs}`,
    '--pipe', '--wait', '--collect', '--quiet', '--service-type=exec', '--expand-environment=no',
    '--slice=gha-exec.slice', `--working-directory=${cwd}`,
    `--setenv=${ARGV_VAR}=${Buffer.from(JSON.stringify(argv)).toString('base64')}`,
    ...(proxy ? [`--setenv=${NET_VAR}=1`] : []),
    ...props.map((p) => `--property=${p}`),
    '--', NODE, '--disable-sigusr1', SELF, '--inner',
  ];
}

/** The host's view of who is asking and of a run account, as the broker reads it. Each throws or returns null when it cannot say. */
export const HOST = {
  /** A process's /proc/<pid>/cgroup text, or '' when it is gone. */
  cgroupOf: (pid) => { try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return ''; } },
  /** The runner unit's state, control group and CPU shape, as systemd reports them. */
  runnerOf: (unit) => showUnit(unit, ['ActiveState', 'ControlGroup', 'CPUAffinity', 'CPUWeight']),
  /** The account name of a uid, or null. */
  nameOf: (uid) => {
    const r = spawnSync('/usr/bin/getent', ['passwd', String(uid)], { encoding: 'utf8', timeout: 10_000 });
    const name = r.status === 0 ? String(r.stdout).split(':')[0] : '';
    return name || null;
  },
  /** { uid, gid, groups } of an account, or null. */
  idOf: (name) => {
    const q = (flag) => { const r = spawnSync('/usr/bin/id', [flag, name], { encoding: 'utf8', timeout: 10_000 }); return r.status === 0 ? String(r.stdout).trim() : null; };
    const uid = q('-u'); const gid = q('-g'); const groups = q('-G');
    if (uid === null || gid === null || groups === null) return null;
    return { uid: Number(uid), gid: Number(gid), groups: groups.split(/\s+/).filter(Boolean).map(Number) };
  },
  /** The deployed runner lists' text; throws when either cannot be read. */
  lists: () => {
    try { return { isolated: readFileSync(ISOLATED, 'utf8'), manifest: readFileSync(MANIFEST, 'utf8') }; } catch (e) { throw new Error(`the runner lists cannot be read (${e.code || e.message})`); }
  },
  /** A unit's { load, active } states, as systemd reports them. */
  unitState: (unit) => {
    const v = showUnit(unit, ['LoadState', 'ActiveState']);
    return { load: v.LoadState ?? '', active: v.ActiveState ?? '' };
  },
  /** The gid of a group by its name, or null. */
  groupOf: (name) => {
    const r = spawnSync('/usr/bin/getent', ['group', String(name)], { encoding: 'utf8', timeout: 10_000 });
    const gid = r.status === 0 ? String(r.stdout).split(':')[2] : '';
    return /^\d+$/.test(gid ?? '') ? Number(gid) : null;
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Until the row's command unit is gone (`not-found`): a command that ended is unloaded a moment after
 * systemd-run returns, so a unit still stopping, stopped or failed is waited for, up to `waitMs`. A
 * unit that is running (or starting) is a refusal at once: one command of a row at a time. Resolves
 * null when the unit is gone, else the reason.
 */
export async function unitFree(unit, host = HOST, waitMs = 5000) {
  for (let waited = 0; ; waited += 100) {
    const { load, active } = host.unitState(unit);
    if (load === 'not-found') return null;
    if (['active', 'activating', 'reloading'].includes(active)) return 'a command of this row is still running';
    if (waited >= waitMs) return 'the row\'s last command unit is still loaded';
    await host.sleep(100);
  }
}

/**
 * Who is asking and what may run for them: the peer (systemd's reading of the connection) must be a
 * gx- account whose row the deployed lists give (rowFromLists), a process in that row's runner unit,
 * named by its own cgroup and running, inside the unit's own control group as systemd reports it;
 * the run account must exist, be neither root nor the peer, and have one group, the group of its own
 * name. Read at every connection, so a row taken off the lists hands over nothing more. Returns
 * { row, cpu } (the row and its runner's CPU shape); throws with the reason.
 */
export function admit(instance, host = HOST) {
  const { pid, uid: peer } = instancePeer(instance);
  const account = host.nameOf(peer);
  if (!account || !ACCOUNT.test(account)) throw new Error('only a row\'s runner account may hand over a command');
  const row = rowFromLists(host.lists(), account);
  const cgroup = host.cgroupOf(pid);
  const unit = runnerUnitOf(cgroup, row.row);
  if (!unit) throw new Error('only a process of the row\'s runner may hand over a command');
  const runner = host.runnerOf(unit);
  if (runner.ActiveState !== 'active') throw new Error('the row\'s runner is not running');
  if (!inUnit(cgroup, runner.ControlGroup)) throw new Error('only a process of the row\'s runner may hand over a command');
  const run = host.idOf(row.runAs);
  if (!run) throw new Error('the row\'s run account does not exist (run apply)');
  if (run.uid === 0 || run.uid === peer) throw new Error('the run account is root or the runner\'s own account');
  if (run.groups.length !== 1 || run.groups[0] !== run.gid) throw new Error('the run account is in a group besides its own');
  // One group is not enough: it must be the account's own, the group of its name (a key file's
  // group as its only group would read the key).
  const own = host.groupOf(row.runAs);
  if (own === null || run.gid !== own) throw new Error('the run account\'s group is not its own');
  return { row, cpu: cpuShape(runner) };
}

/**
 * The broker, on one connection (`sock`): `admitted` ({ row, cpu } from admit, or { error }),
 * then the request line, then the command through systemd-run, its output framed back, and its exit
 * code as the status. When the connection goes away first, `leave` ends this process, and with it
 * (BindsTo) the command unit. Resolves once the status is flushed.
 */
export function broker(sock, { admitted, brokerUnit, host = HOST, spawnImpl = spawn, systemdRun = SYSTEMD_RUN, leave = () => process.exit(0), requestMs = 5000 }) {
  return new Promise((resolve) => {
    let ended = false;
    const status = (s) => {
      if (ended) return;
      ended = true;
      if (sock.destroyed || sock.writableEnded) return resolve();
      sock.end(frame('x', JSON.stringify(s)), resolve);
      // Whatever the client still sends is dropped, and its close is seen, so the connection ends.
      sock.resume();
    };
    sock.on('error', () => {});
    sock.on('close', () => { if (!ended) { ended = true; leave(); resolve(); } });
    if (admitted.error) return status({ error: admitted.error });
    const { row, cpu } = admitted;
    let buf = Buffer.alloc(0);
    // A connection that sends no request in time holds nothing: it is answered and closed.
    const late = setTimeout(() => { sock.off('data', onData); status({ error: 'no request came in time' }); }, requestMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) {
        if (buf.length > MAX_REQUEST) { clearTimeout(late); sock.off('data', onData); status({ error: 'the request is over the size limit' }); }
        return;
      }
      clearTimeout(late);
      sock.off('data', onData);
      // Nothing more is read from the client; its going away is still seen as 'close'.
      sock.resume();
      let req;
      try { req = parseRequest(buf.subarray(0, nl).toString('utf8')); } catch (e) { return status({ error: e.message }); }
      const bad = cwdProblem(req.cwd, row.workspace);
      if (bad) return status({ error: bad });
      unitFree(commandUnit(row.account), host).then((busy) => {
        if (busy) return status({ error: busy });
        if (!ended) run(req);
      }, (e) => status({ error: e.message }));
    };
    const run = (req) => {
      const child = spawnImpl(systemdRun, systemdRunArgs(row, cpu, req.cwd, req.argv, brokerUnit, req.net), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...BASE_ENV } });
      // A slow client holds the command's output back rather than this process's memory filling.
      const relay = (type) => (data) => {
        let ok = true;
        for (let i = 0; i < data.length; i += MAX_FRAME) if (!ended && !sock.destroyed) ok = sock.write(frame(type, data.subarray(i, i + MAX_FRAME))) && ok;
        if (!ok) { child.stdout.pause(); child.stderr.pause(); sock.once('drain', () => { child.stdout.resume(); child.stderr.resume(); }); }
      };
      child.stdout.on('data', relay('o'));
      child.stderr.on('data', relay('e'));
      child.on('error', (e) => status({ error: `systemd-run could not be started (${e.code || e.message})` }));
      // systemd-run --wait returns once the unit is gone and every process of it ended; its exit code
      // is the command's. Killed by a signal, it says nothing about the command.
      child.on('close', (code, signal) => status(signal || code === null ? { error: 'systemd-run did not finish' } : { code }));
    };
    sock.on('data', onData);
  });
}

// ---------- the command unit's first process ----------

/** argv from the environment the broker set (base64 of its JSON); throws on anything else. Pure. */
export function innerArgv(env) {
  const b64 = env[ARGV_VAR];
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || !b64) throw new Error(`no ${ARGV_VAR}`);
  const argv = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === 'string' && !a.includes('\0')) || !argv[0]) throw new Error(`${ARGV_VAR} is not a command`);
  return argv;
}

/** The exit code of the first process for a child that exited with `code` or by `signal`. Pure. */
export function innerExit(code, signal) {
  if (signal) return 128 + (constants.signals[signal] ?? 0);
  return Number.isInteger(code) ? code : CLIENT_FAILED;
}

/** What pitlane-egress@.socket accepts at once (MaxConnections); systemd closes a connection past it unanswered. */
export const EGRESS_CONNECTIONS = 8;
/** What a client may send before the proxy's first byte: the proxy's own limit on a request (MAX_HEAD, pitlane-egress.mjs). */
export const MAX_UNANSWERED = 8 * 1024;
/**
 * Clients the forwarder has at once, the waiting ones with them; one past that is closed as it comes.
 * pnpm 12 opens one for each package at once (3,117 in an install of vite) and fails when they are closed.
 */
export const MAX_CLIENTS = 8192;

/**
 * The forwarder on the command unit's own loopback (127.0.0.1:FORWARD_PORT): each connection is handed
 * to the egress proxy's socket, bytes both ways and nothing read. It has `max` of them open at the socket
 * and lets the others wait in order: an install opens dozens, and yarn and pnpm fail on a package whose
 * connections were closed. While one waits, one the proxy has answered and nothing was sent on either way
 * for `idleMs` is closed for it: npm keeps its connections open between requests, and its others would
 * wait for good. When the client was the last to send, a request may be waiting for its answer, and a
 * registry can be slow to give one: that connection is left for `askedMs`, as long as pnpm and yarn wait
 * themselves, and closed then, so one that is quiet for good still gives its place up. One the socket took
 * and closed before the proxy's first byte is made again after `retryMs`, `tries` times: a proxy process
 * that has not ended yet still counts at the socket. Until that byte the forwarder keeps what the client
 * sent, and closes a client that sends more than MAX_UNANSWERED. It has `clients` of them at most, so what
 * it keeps is bounded. `later` runs a function after so many ms (tests). Resolves once it listens.
 */
export function forwarder({ port = FORWARD_PORT, socket = EGRESS_SOCKET, max = EGRESS_CONNECTIONS, clients = MAX_CLIENTS, idleMs = 5000, askedMs = 60000, retryMs = 100, tries = 100, later = setTimeout } = {}) {
  let open = 0;
  const waiting = new Set();
  const idle = new Set();
  // Closed for a waiting one, their close not seen yet: each still counts in `open`, and is one place to come.
  const closing = new Set();
  const next = () => {
    for (const dial of waiting) {
      if (open >= max) {
        for (const conn of idle) {
          if (closing.size >= waiting.size) break;
          idle.delete(conn); closing.add(conn); conn.destroy();
        }
        return;
      }
      waiting.delete(dial); open++; dial();
    }
  };
  const server = createServer((c) => {
    // One buffer for each client, not the reads: many small ones would take far more than their bytes.
    let sent; let size = 0;
    let up; let left = tries;
    const keep = (d) => {
      if (size + d.length > MAX_UNANSWERED) { c.destroy(); return; }
      sent ??= Buffer.allocUnsafeSlow(MAX_UNANSWERED);
      size += d.copy(sent, size); up?.write(d);
    };
    const done = () => { open--; c.destroy(); next(); };
    const dial = () => {
      if (c.destroyed) return done();
      let taken = false; let answered = false;
      const conn = up = createConnection(socket);
      if (sent) up.write(sent.subarray(0, size));
      up.on('error', () => {}); up.on('connect', () => { taken = true; });
      up.once('data', (d) => {
        answered = true; sent = undefined;
        c.off('data', keep); c.write(d); c.pipe(conn); conn.pipe(c);
        // Each time it is idle, not the first alone: a listener given to setTimeout itself is called once.
        conn.setTimeout(idleMs); conn.on('timeout', () => { idle.add(conn); next(); });
        // How long it may be quiet goes by who sent last: the client, which asked, or the proxy, which answered.
        const spoke = (ms) => () => { idle.delete(conn); if (conn.timeout !== ms) conn.setTimeout(ms); };
        c.on('data', spoke(askedMs)); conn.on('data', spoke(idleMs));
      });
      up.on('close', () => {
        up = undefined; idle.delete(conn); closing.delete(conn);
        if (!taken || answered || c.destroyed || left-- <= 0) return done();
        later(dial, retryMs);
      });
    };
    c.on('data', keep); c.on('error', () => {});
    c.on('close', () => { waiting.delete(dial); up?.destroy(); });
    waiting.add(dial); next();
  });
  server.maxConnections = clients;
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

async function main(args) {
  if (args[0] === '--broker') {
    // fd 0 is the connection (StandardInput=socket, Accept=yes); who is asking is read before it.
    const [instance, brokerUnit] = args.slice(1);
    let admitted;
    try {
      if (!/^pitlane-runas@[A-Za-z0-9_.:-]+\.service$/.test(String(brokerUnit))) throw new Error('the broker was started with no unit name of its own');
      admitted = admit(instance);
    } catch (e) { admitted = { error: e.message }; }
    const sock = new Socket({ fd: 0, readable: true, writable: true });
    await broker(sock, { admitted, brokerUnit });
    process.exit(0);
  }
  if (args[0] === '--inner') {
    let argv;
    try { argv = innerArgv(process.env); } catch (e) { process.stderr.write(`pitlane-runas: ${e.message}\n`); process.exit(CLIENT_FAILED); }
    const start = (env) => {
      const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', env });
      child.on('error', (e) => { process.stderr.write(`pitlane-runas: ${argv[0]}: ${e.code || e.message}\n`); process.exit(NOT_STARTED); });
      // Its exit ends the unit, and systemd kills whatever the command left (KillMode=control-group).
      child.on('exit', (code, signal) => process.exit(innerExit(code, signal)));
    };
    if (process.env[NET_VAR] !== '1') return start({ ...BASE_ENV });
    // The proxy is the command's only way out: no forwarder, no command.
    forwarder().then(() => start({ ...BASE_ENV, ...NET_ENV }), (e) => { process.stderr.write(`pitlane-runas: the egress forwarder did not start (${e.code || e.message})\n`); process.exit(CLIENT_FAILED); });
    return;
  }
  let parsed;
  let target;
  // An explicit socket is the only one tried, and needs no account lookup.
  const override = process.env.PITLANE_RUNAS_SOCKET;
  try { parsed = clientArgs(args); target = override ? { path: override, fallbacks: [] } : clientTargets(userInfo().username); } catch (e) { process.stderr.write(`pitlane-runas: ${e.message}\n`); process.exitCode = CLIENT_FAILED; return; }
  // Not process.exit: the process ends once every write of the command's output has been flushed.
  process.exitCode = await runClient({ ...target, argv: parsed.argv, cwd: process.cwd(), net: parsed.net });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
