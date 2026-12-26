#!/usr/bin/env node
// pitlane-supervisor: watches the runner rows the dispatcher (gha-ondemand) starts and parks.
// docs/supervisor.md. Every 60 s (TICK_SEC, from one tick's start to the next, whatever the tick
// took) it builds one snapshot (systemd, cgroups, the pin, one conditional GitHub call per
// repository or org, disk), runs the detectors in pitlane-supervisor-detect.mjs, and writes
// /run/askalf/pitlane/status.json (tookMs says how long the tick ran) and metrics.prom. Every ephemeral row in the manifest
// is watched, the org pool's too; the dispatcher's managedRows (repo rows) is narrower on purpose.
// PITLANE_MODE=heal (from /etc/askalf/pitlane-supervisor.env) turns on the allow-listed heals in
// pitlane-supervisor-heal.mjs; without it the supervisor observes and changes nothing on the box.
// Runs as root (it reads other units' cgroups and asks the runner App for its tokens); a token is sent
// as a header only.

import { cpus } from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appToken, fileToken, unitFor } from './gha-ondemand.mjs';
import { DISPATCHER_UNIT, HEAL, planHeals } from './pitlane-supervisor-heal.mjs';
import { THRESHOLDS, detect, joinQueue, joinRegistrations, joinWaiting, lastServed, queuedFrom } from './pitlane-supervisor-detect.mjs';
import { dailyRecord, readOutcomes, summarizeOutcomes } from './pitlane-outcomes.mjs';
import { SLICES, pushSample, sampleSlice, windowRates } from './pitlane-slices.mjs';
import { hourly, makePrivate, ofHost, privateDir, publicStats, readReportRowNames, readWaits, readerGid, summarize, writePrivate, writePublic } from './pitlane-waits.mjs';

const env = process.env;
const TICK_SEC = Math.max(30, Number(env.TICK_SEC) || 60);
const MODE = env.PITLANE_MODE === 'heal' ? 'heal' : 'observe';
const MANIFEST = env.GHA_MANIFEST || '/etc/askalf/gha-runners.manifest';
const VERSION_FILE = env.GHA_VERSION_FILE || '/etc/askalf/gha-runner-version';
const INSTALL_ROOT = env.GHA_INSTALL_ROOT || '/opt/actions-runner';
const TOKEN_ENV = env.GHA_TOKEN_ENV || '/root/.askalf/.env';
const PARK_DIR = env.PARK_DIR || '/run/askalf/gha-ondemand';
const OUTCOMES_DIR = env.PITLANE_STATE_DIR || '/var/lib/askalf/pitlane';
const OUT_DIR = env.PITLANE_DIR || '/run/askalf/pitlane';
/** The group that reads status.json and metrics.prom besides root: the dashboard (readerGid, docs/isolation.md). */
const READ_GID = readerGid();
const CGROUP_ROOT = env.CGROUP_ROOT || '/sys/fs/cgroup';
const ISOLATED_FILE = env.GHA_ISOLATED || '/etc/askalf/runners.isolated';
const CPU_FILE = env.GHA_CPU || '/etc/askalf/runners.cpu';
const RETIRED_FILE = env.GHA_RETIRED || '/etc/askalf/runners.retired';
const RUNNERS_ROOT = env.GHA_ROOT || '/srv/gha';
const log = (msg) => console.log(`pitlane-supervisor: ${msg}`);

/** The pinned version: first field of the last non-comment line of the version file. */
export function parsePinned(text) {
  const line = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).pop();
  return line ? line.split(/\s+/)[0] : null;
}

/** A row's `.pinned` file ("<version> link") -> the version, or null when absent or odd. */
export function parseRowPinned(text) {
  return /^(\d+\.\d+\.\d+)\b/.exec(String(text ?? '').trim())?.[1] ?? null;
}

/** `systemctl show` key=value output -> the fields the detectors read. */
export function parseShow(text, now = Date.now()) {
  const kv = Object.fromEntries(text.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  // A unit on its way down has not entered inactive yet, so InactiveEnterTimestamp still names the
  // stop before this one: a row parked a second ago read as stopping for as long as it had run. Its
  // age is read from ActiveExitTimestamp, when this stop began; the later of the two, so a unit that
  // never reached active this time is aged as before.
  const entered = Date.parse(kv.InactiveEnterTimestamp || '');
  const left = kv.ActiveState === 'deactivating' ? Date.parse(kv.ActiveExitTimestamp || '') : NaN;
  const since = Number.isNaN(left) ? entered : Number.isNaN(entered) ? left : Math.max(left, entered);
  return {
    active: kv.ActiveState || 'unknown',
    sub: kv.SubState || '',
    result: kv.Result || '',
    execStatus: Number(kv.ExecMainStatus) || 0,
    nrestarts: Number(kv.NRestarts) || 0,
    enabled: ['enabled', 'enabled-runtime', 'static', 'alias'].includes(kv.UnitFileState),
    inactiveMs: kv.ActiveState === 'active' || kv.ActiveState === 'activating' || Number.isNaN(since) ? 0 : Math.max(0, now - since),
    cgroup: kv.ControlGroup || '',
    user: kv.User || '',
    cpuAffinity: parseAffinity(kv.CPUAffinity),
  };
}

/**
 * The CPU window each row of runners.cpu should run on, as gha-runners-apply.sh's cpu_window computes it:
 * the i-th row with a `cpus=N` word gets CPUs i .. i+N-1, wrapping around `total`. Row name to the sorted
 * CPU numbers; a row without `cpus=` is not in the map. Pure.
 */
export function cpuWindows(text, total) {
  const out = new Map();
  let i = 0;
  for (const l of String(text ?? '').split('\n')) {
    const [name, ...words] = l.replace(/\s*#.*$/, '').trim().split(/\s+/);
    if (!name) continue;
    const w = words.find((x) => x.startsWith('cpus='));
    if (!w) continue;
    const n = Number(w.slice(5));
    if (Number.isInteger(n) && n >= 1 && n <= total) out.set(name, [...new Set(Array.from({ length: n }, (_, k) => (i + k) % total))].sort((a, b) => a - b));
    i++;
  }
  return out;
}

/** `systemctl show -p CPUAffinity` value ("0-1 6-7", "4 5 6 7", empty) -> sorted CPU numbers. Pure. */
export function parseAffinity(value) {
  const out = new Set();
  for (const part of String(value ?? '').trim().split(/[\s,]+/)) {
    if (!part) continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) continue;
    const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
    for (let c = Math.min(a, b); c <= Math.max(a, b); c++) out.add(c);
  }
  return [...out].sort((x, y) => x - y);
}

/**
 * The isolated list: row name to the account it runs as, one row per line, `#` starts a comment. The
 * account is gx-<row>, or the row's `account=` word's value (gha-runners-apply.sh, isolated_account).
 */
export function parseIsolated(text) {
  const out = new Map();
  for (const l of String(text ?? '').split('\n')) {
    const [name, ...words] = l.replace(/\s*#.*$/, '').trim().split(/\s+/);
    if (!name) continue;
    const a = words.find((w) => w.startsWith('account='));
    out.set(name, a ? a.slice('account='.length) : `gx-${name}`);
  }
  return out;
}

/**
 * Every ephemeral row in the manifest, repo, org and pool scope alike: the rows the supervisor watches.
 * `repo` is the registration scope's key (`askalf/x`, or `org:sprayberry-code` for the org pool); a
 * pool row (docs/pools.md) has `pool` set to its owner and `repo` `pool:<owner>`, which lists nothing
 * itself: its registration is looked for in every listed repository of that owner.
 */
/**
 * Every number the tick reports and publishes, from the recorded waits and outcomes of the jobs this
 * host's rows took (ofHost against reportRowNames: the manifest's rows and the retired ones): a job another self-hosted pool ran for
 * the same repositories carries the self-hosted label too, and is left out here, so the published
 * start, run, queued-to-done and suspect counts are this host's alone. `days` is the record the tick
 * read for the same row names (dailyRecord), published as it is. Pure, exported for tests.
 */
export function hostNumbers(waitEntries, outcomeEntries, rowNames, now, days = null) {
  const entries = ofHost(waitEntries, rowNames);
  const own = ofHost(outcomeEntries, rowNames);
  const waits = summarize(entries, now, 3600000);
  const waits24 = summarize(entries, now, 24 * 3600000);
  const outcomes = { lastHour: summarizeOutcomes(own, now, 3600000), last24h: summarizeOutcomes(own, now, 24 * 3600000) };
  const published = publicStats(waits24.all, outcomes.last24h, now, { lastHour: waits.all, hours: hourly(entries, now, 24), days });
  return { entries, waits, waits24, outcomes, published };
}

export function supervisedRows(manifestText) {
  const rows = [];
  for (const line of manifestText.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== 7 || f[6] !== 'ephemeral') continue;
    const [name, scope, , user, , labels] = f;
    // Any owner the manifest names, in the scope shapes runner-config.mjs accepts.
    const m = /^(repo:([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)|org:([A-Za-z0-9-]+)|pool:([A-Za-z0-9-]+))$/.exec(scope);
    if (!m) continue;
    rows.push({ name, repo: m[2] ?? (m[3] ? `org:${m[3]}` : `pool:${m[4]}`), pool: m[4] ?? null, user, unit: unitFor(user, name), labels: labels.split(',').map((l) => l.toLowerCase()) });
  }
  return rows;
}

/**
 * A held mark's text -> { at, why, version }: the heal writes "<ISO time>\n<why>\nrunner <the version the row ran>\n".
 * A mark written by hand (`touch`, or any one line) has no time of its own: `at` is null and the hold never
 * lapses by itself. `version` is null in a mark that names none.
 */
export function parseHeldMark(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim());
  const at = /^\d{4}-\d\d-\d\dT/.test(lines[0] ?? '') ? Date.parse(lines[0]) : Number.NaN;
  if (Number.isNaN(at)) return { at: null, why: lines.find(Boolean) ?? '', version: null };
  return { at, why: lines[1] ?? '', version: /^runner (\S+)$/.exec(lines[2] ?? '')?.[1] ?? null };
}

/**
 * The line a held mark and its alert carry, from `journalctl -u <unit> -o cat` text: the last line
 * that is not systemd's own start, stop and exit chatter (the exit status is in the finding
 * already), else the last line. One line, control characters out, anything shaped like a GitHub
 * token or a bearer masked, at most `max` characters: it goes to status.json and the alert channel.
 */
export function journalLine(text, max = 200) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const chatter = /^(Started|Starting|Stopped|Stopping) |: (Scheduled restart job|Failed with result|Main process exited|Deactivated successfully|Consumed |Start request repeated)|^(Scheduled restart job|Failed with result|Main process exited|Deactivated successfully|Consumed )/;
  const line = lines.filter((l) => !chatter.test(l)).pop() ?? lines.pop() ?? '';
  const clean = line.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(gh[opsu]_|github_pat_)[A-Za-z0-9_]+/g, '$1***')
    .replace(/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***');
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function lastJournalLine(unit) {
  try { return journalLine(execFileSync('journalctl', ['-u', unit, '-n', '30', '-o', 'cat', '--no-pager'], { encoding: 'utf8', maxBuffer: 1 << 20 })); } catch { return ''; }
}

/** The directory's group name and permission bits from `stat -c '%G %a'`, or null. */
export function parseStat(text) {
  const m = /^(\S+) ([0-7]{3,4})\s*$/.exec(String(text ?? ''));
  return m ? { group: m[1], mode: parseInt(m[2], 8) } : null;
}

/**
 * Failed exits per unit from `journalctl _PID=1 -o cat` text. systemd logs "<unit>: Failed with result"
 * for an unclean exit and "<unit>: Deactivated successfully." for a clean one. NRestarts rises on both,
 * and an ephemeral row restarts after every job it finishes, so a busy repository looks like a crash
 * loop if restarts are what is counted.
 */
export function failuresByUnit(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^(\S+\.service): Failed with result /.exec(line);
    if (m) out[m[1]] = (out[m[1]] ?? 0) + 1;
  }
  return out;
}

/**
 * The five minutes before `now` as journalctl's own bounds, in whole seconds. One tick reads the failed exits
 * and the empty runs with the same pair: the heal adds the two up, so both must be of the same minutes.
 */
export function journalWindow(now) {
  const end = Math.floor(now / 1000);
  return ['--since', `@${end - 300}`, '--until', `@${end}`];
}

/** Every read of a tick's window goes through here, so none can have another. `run` is execFileSync but for the tests. */
export function readWindow(window, args, run = execFileSync) {
  return run('journalctl', [...args, ...window, '--no-pager'], { encoding: 'utf8', maxBuffer: 16 << 20 });
}

/** systemd's own lines of the window, or null when the journal cannot be read. */
function systemdLines(window) {
  try {
    return readWindow(window, ['_PID=1', '-o', 'cat']);
  } catch (e) {
    log(`journal read failed: ${e.message}`);
    return null;
  }
}

/**
 * Runs per unit that came to nothing, from `journalctl -u <unit>... -o json` text: a run (one systemd
 * invocation) whose runner came up at `version`, the one its row runs now, took no job, and ended cleanly with nobody
 * stopping it. GitHub turning a version away looks like that: the runner says so and exits 0. Each run is
 * judged by its own lines, so a park, a job that ended in another run, and the runs of an earlier version
 * (a row that waits for an upgrade ends many) are none of them. The unit and the run are the
 * journal's own fields, which a job cannot write.
 */
export function emptyRunsByUnit(text, version) {
  const runs = new Map();
  for (const line of text.split('\n').filter(Boolean)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const systemd = e._PID === '1';
    const [unit, id] = systemd ? [e.UNIT, e.INVOCATION_ID] : [e._SYSTEMD_UNIT, e._SYSTEMD_INVOCATION_ID];
    if (!unit || !id || typeof e.MESSAGE !== 'string') continue;
    if (!runs.has(id)) runs.set(id, { unit, current: false, job: false, stopped: false, ended: false });
    const run = runs.get(id);
    if (systemd && e.MESSAGE.startsWith('Stopping ')) run.stopped = true;
    if (systemd && e.MESSAGE.endsWith(': Deactivated successfully.')) run.ended = true;
    if (!systemd && e.MESSAGE === `Current runner version: '${version}'`) run.current = true;
    if (!systemd && e.MESSAGE.includes(': Running job: ')) run.job = true;
  }
  const out = {};
  for (const r of runs.values()) if (r.ended && r.current && !r.job && !r.stopped) out[r.unit] = (out[r.unit] ?? 0) + 1;
  return out;
}

/**
 * The empty runs of the few units worth a look: those that ended cleanly `least` times in systemd's lines,
 * and those whose clean ends would bring their failed exits (`failed`, by unit) to `hold`, where the heal
 * holds the two together. Each is read by itself, its newest lines only, so what a job writes in one row's journal
 * cannot hide another's; a unit whose lines cannot be read is not judged. `versions` is unit -> the version
 * its row runs now (null: not judged), and `read(unit)` gives its lines.
 */
export function emptyRuns(systemdText, versions, { least, hold, failed }, read) {
  const ended = {};
  for (const line of (systemdText ?? '').split('\n')) {
    const m = /^(\S+\.service): Deactivated successfully\.$/.exec(line);
    if (m) ended[m[1]] = (ended[m[1]] ?? 0) + 1;
  }
  const out = {};
  for (const [unit, version] of Object.entries(versions)) {
    if (!version) continue;
    const n = ended[unit] ?? 0;
    if (!n || (n < least && n + (failed[unit] ?? 0) < hold)) continue;
    try { out[unit] = emptyRunsByUnit(read(unit), version)[unit] ?? 0; } catch (e) { log(`${unit}: its journal could not be read, so its runs with no job are not counted this tick: ${e.message}`); }
  }
  return out;
}

const unitLines = (unit, window) => readWindow(window, ['-u', unit, '-n', '5000', '-o', 'json', '--output-fields=_PID,UNIT,INVOCATION_ID,_SYSTEMD_UNIT,_SYSTEMD_INVOCATION_ID,MESSAGE']);

// TZ=UTC for this one command: systemctl prints a timestamp with its own zone's abbreviation, and
// Date.parse reads few of those ("UTC" and the United States ones, not "CET" or "CEST"). On a host in a
// zone it cannot read every age was zero, so no stopped row ever passed the down grace. The variable
// and not systemctl's --timestamp=utc, which a systemd before 247 rejects.
export const showEnv = (env) => ({ ...env, TZ: 'UTC' });
const systemctlShow = (unit) => execFileSync('systemctl', ['show', '-p', 'ActiveState,SubState,Result,ExecMainStatus,NRestarts,UnitFileState,InactiveEnterTimestamp,ActiveExitTimestamp,ControlGroup,User,CPUAffinity', unit], { encoding: 'utf8', env: showEnv(process.env) });

/** Age in ms of a live Runner.Worker in the unit's cgroup, or null. Process start time comes from /proc. */
function workerAge(cgroup) {
  if (!cgroup) return null;
  let oldest = null;
  try {
    const hz = 100;
    const up = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    for (const pid of readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.procs`, 'utf8').split('\n').filter(Boolean)) {
      try {
        if (!readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('Runner.Worker')) continue;
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
        const age = (up - ticks / hz) * 1000;
        if (oldest === null || age > oldest) oldest = age;
      } catch { /* the process ended */ }
    }
  } catch { /* the cgroup went with the unit */ }
  return oldest === null ? null : Math.max(0, oldest);
}

function diskPercent(path) {
  try {
    const out = execFileSync('df', ['--output=pcent', path], { encoding: 'utf8' }).split('\n')[1];
    return Number.parseInt(out, 10);
  } catch { return null; }
}

const fileTok = () => fileToken(TOKEN_ENV);

/**
 * The token a scope's registrations are listed and deleted with: the runner App's for the scope's
 * owner, with the ask the mint step makes for that scope (runner administration on the one
 * repository, `org:` the org's self-hosted runners), so the helper's cache answers and nothing new is
 * minted; else GITHUB_TOKEN in the token file; else '', and that scope is not checked. Write, not
 * read: the stale-registration heal deletes with it. `app` and `file` are injectable for the tests.
 */
export async function scopeToken(scope, { app = appToken, file = fileTok } = {}) {
  const org = scope.startsWith('org:');
  const owner = org ? scope.slice(4) : scope.split('/')[0];
  const ask = org ? ['-', 'organization_self_hosted_runners=write'] : [scope.slice(owner.length + 1), 'administration=write'];
  return (await app(owner, { ask })) || file();
}

const etags = new Map();
const cache = new Map();
let ghCalls = 0;
/** A conditional GET: an unchanged answer (304) comes from the cache and costs no rate limit. */
/**
 * GitHub's refusal as an error. `spent` marks the one that says its hour's requests are all used, which ends
 * with the hour. Any other 403 may be the token's scope, which stays, or GitHub holding back a caller for a
 * while (its secondary limits), and nothing in the answer tells the two apart for sure (deniedNow).
 */
export function refusal(res, path) {
  const spent = (res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0';
  return Object.assign(new Error(spent ? `GitHub's hourly requests are spent, asked for ${path}` : `GitHub ${res.status} on ${path}`), { spent });
}

async function gh(path, tok) {
  const headers = { Authorization: `Bearer ${tok}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'askalf-pitlane-supervisor' };
  if (etags.has(path)) headers['If-None-Match'] = etags.get(path);
  ghCalls += 1;
  const res = await fetch(`https://api.github.com/${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (res.status === 304) return cache.get(path);
  if (!res.ok) throw refusal(res, path.split('?')[0]);
  const json = await res.json();
  const tag = res.headers.get('etag');
  if (tag) { etags.set(path, tag); cache.set(path, json); }
  return json;
}

const VERSION_ASK_MS = 3600000;
/**
 * When GitHub stops giving the pinned version jobs (`runtime_deprecates_at`), in ms, or null while it
 * names no day. Asked once an hour, and at once for a new pin. The tick does not wait for the answer: it
 * reads the last one, and `seen.asking` settles when the next is in. An hour with no answer keeps the
 * day given before, and is logged once. `ask(version)` resolves to GitHub's document.
 */
export function versionEnd(pinned, seen, now, ask, say = log) {
  if (!pinned) { Object.assign(seen, { version: null, asks: (seen.asks ?? 0) + 1 }); return null; }
  if (seen.version !== pinned) Object.assign(seen, { version: pinned, askedAt: null, endsAt: null, failing: false });
  if (seen.askedAt === null || now - seen.askedAt >= VERSION_ASK_MS) {
    seen.askedAt = now;
    // Only the last question asked may answer: one still out when the pin changes, or goes, says nothing any more.
    const mine = seen.asks = (seen.asks ?? 0) + 1;
    seen.asking = ask(pinned).then((doc) => {
      if (seen.asks !== mine) return;
      const at = Date.parse(doc?.runtime_deprecates_at ?? '');
      seen.endsAt = Number.isNaN(at) ? null : at;
      seen.failing = false;
    }).catch((e) => {
      if (seen.asks !== mine) return;
      if (!seen.failing) say(`the end of runner ${pinned} could not be asked: ${e.message}`);
      seen.failing = true;
    });
  }
  return seen.endsAt;
}

/**
 * GitHub's document for a runner version, from the first scope and token that gets one. `tokens` are the ways to a
 * scope's token, in order: the listing's own (scopeToken), then the mint step's token file. A token GitHub refuses
 * or a token that cannot be read is followed by the scope's next one, then by the next scope: at most one round of the manifest an hour.
 */
export async function askVersion(version, scopes, { get = gh, tokens = [scopeToken, mintFileToken] } = {}) {
  let last = new Error('no scope in the manifest has a token to ask with');
  for (const scope of scopes.filter((x) => !x.startsWith('pool:'))) {
    const tried = new Set(['']);
    for (const from of tokens) {
      try {
        const tok = await from(scope);
        if (tried.has(tok)) continue;
        tried.add(tok);
        return await get(`${scopeBase(scope)}/actions/runners/deprecations/${encodeURIComponent(version)}`, tok);
      } catch (e) { last = e; }
    }
  }
  throw last;
}

/** The token the mint step falls back to for a scope: its file and its key there (gha-ephemeral-mint.sh). */
function mintFileToken(scope) {
  return scope.startsWith('org:') ? fileToken(env.GHA_ORG_ENV || '/etc/askalf/gha-org.env', 'GH_ORG_RUNNER_TOKEN') : fileToken(env.GHA_REPO_ENV || '/etc/askalf/gha-repo.env', 'GH_REPO_RUNNER_TOKEN');
}

const scopeBase = (repo) => (repo.startsWith('org:') ? `orgs/${repo.slice(4)}` : `repos/${repo}`);

/** A DELETE, never cached: GitHub answers 204 and the next list's etag no longer matches. */
async function ghDelete(path, tok) {
  const headers = { Authorization: `Bearer ${tok}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'askalf-pitlane-supervisor' };
  ghCalls += 1;
  const res = await fetch(`https://api.github.com/${path}`, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (res.status !== 204 && res.status !== 404) throw new Error(`GitHub ${res.status} on DELETE ${path}`);
}

/** The registrations of a scope: `askalf/x` lists the repository's runners, `org:name` the org's. */
async function repoRunners(repo, tok) {
  const base = scopeBase(repo);
  const runners = [];
  for (let page = 1; page <= 5; page += 1) {
    const got = (await gh(`${base}/actions/runners?per_page=100&page=${page}`, tok))?.runners ?? [];
    runners.push(...got.map((r) => ({ id: r.id, name: r.name, status: r.status, busy: r.busy, version: null })));
    if (got.length < 100) break;
  }
  return runners;
}

/** Prometheus text for a status document: one line per finding class and a few totals. */
export function metricsText(status) {
  const lines = ['# TYPE pitlane_rows gauge', `pitlane_rows ${status.rows}`, '# TYPE pitlane_findings gauge'];
  const byClass = {};
  for (const f of status.findings) byClass[f.class] = (byClass[f.class] ?? 0) + 1;
  for (const [c, n] of Object.entries(byClass)) lines.push(`pitlane_findings{class="${c}"} ${n}`);
  for (const [win, w] of Object.entries(status.waits ?? {})) {
    for (const [repo, st] of [['all', w.all], ...Object.entries(w.repos)]) {
      for (const k of ['n', 'p50', 'p90', 'max']) if (st[k] !== null) lines.push(`pitlane_queue_wait_${k === 'n' ? 'jobs' : `${k}_ms`}{window="${win}",repo="${repo}"} ${st[k]}`);
    }
  }
  for (const [win, o] of Object.entries(status.outcomes ?? {})) {
    for (const [cls, n] of Object.entries(o.classes)) lines.push(`pitlane_jobs{window="${win}",class="${cls}"} ${n}`);
    lines.push(`pitlane_runner_suspect_jobs{window="${win}"} ${o.suspect.n}`);
    for (const k of ['p50', 'p90']) if (o.runMs[k] !== null) lines.push(`pitlane_job_run_${k}_ms{window="${win}"} ${o.runMs[k]}`);
  }
  for (const [name, w] of Object.entries(status.slices ?? {})) {
    if (!w) continue;
    const lab = `{slice="${name}",window="15m"}`;
    lines.push(`pitlane_slice_cpu_throttled_ratio${lab} ${w.throttledShare.toFixed(4)}`);
    if (w.cpuStallShare !== null) lines.push(`pitlane_slice_cpu_stall_ratio${lab} ${w.cpuStallShare.toFixed(4)}`);
    if (w.memStallShare !== null) lines.push(`pitlane_slice_memory_stall_ratio${lab} ${w.memStallShare.toFixed(4)}`);
    lines.push(`pitlane_slice_memory_cap_hits${lab} ${w.memAtMaxHits}`, `pitlane_slice_oom_kills${lab} ${w.oomKills}`);
    if (w.memUsedShare !== null) lines.push(`pitlane_slice_memory_used_ratio{slice="${name}"} ${w.memUsedShare.toFixed(4)}`);
  }
  lines.push('# TYPE pitlane_github_calls gauge', `pitlane_github_calls ${status.ghCalls}`);
  lines.push('# TYPE pitlane_heals_total counter', `pitlane_heals_total ${status.healsTotal ?? 0}`);
  lines.push('# TYPE pitlane_tick_timestamp_seconds gauge', `pitlane_tick_timestamp_seconds ${Math.floor(status.at / 1000)}`);
  if (Number.isFinite(status.tookMs)) lines.push('# TYPE pitlane_tick_seconds gauge', `pitlane_tick_seconds ${(status.tookMs / 1000).toFixed(1)}`);
  return `${lines.join('\n')}\n`;
}

/**
 * A row's start or restart, not waited for: it runs the mint step first, which can wait minutes for GitHub
 * (its limit_wait), and a tick that waited with it would leave every other row unwatched and status.json
 * old. A row that does not come up is the next tick's finding.
 */
export const startArgs = (verb, unit) => [verb, '--no-block', unit];

/** How long a scope that answered 403 is left alone before it is asked again. */
export const DENIED_MS = 10 * 60000;
/**
 * Whether `scope` is to be left alone now. `denied` is scope -> the ms of its last 403. A token without the
 * scope's permission (an org list needs admin:org) costs a request every DENIED_MS; a passing refusal costs
 * the checks no longer than that.
 */
export const deniedNow = (denied, scope, now) => denied.has(scope) && now - denied.get(scope) < DENIED_MS;

/**
 * The waiting jobs of the last status.json (its parsed document, or null), as joinWaiting keeps them. A
 * restart of this service, which every host deploy that changes it makes, would otherwise start each job's
 * clock again and end a finding that still stands. The first fresh listing drops what waits no more.
 */
export function waitingFrom(doc) {
  const list = Array.isArray(doc?.waiting) ? doc.waiting : [];
  return new Map(list.filter((w) => Number.isSafeInteger(w?.id) && typeof w.repo === 'string' && Number.isFinite(w.since)).map((w) => [w.id, { repo: w.repo, since: w.since }]));
}

/**
 * The lines to log as owners' hours run out and start over. `was` is the set of owners said to be spent and
 * is updated; `spent` the owners refused for it this tick, `read` those one of whose listings was answered.
 */
export function spentChanges(was, spent, read) {
  const lines = [];
  for (const o of spent) if (!was.has(o)) { was.add(o); lines.push(`GitHub's hourly requests are spent for ${o}; registrations there are not checked until the hour starts over`); }
  for (const o of [...was]) if (!spent.has(o) && read.has(o)) { was.delete(o); lines.push(`GitHub answers for ${o} again; its registrations are checked`); }
  return lines;
}

async function tick(state) {
  const now = Date.now();
  const manifestText = readFileSync(MANIFEST, 'utf8');
  const rows = supervisedRows(manifestText);
  const pinned = existsSync(VERSION_FILE) ? parsePinned(readFileSync(VERSION_FILE, 'utf8')) : null;
  const parked = new Set(existsSync(PARK_DIR) ? readdirSync(PARK_DIR) : []);
  const heldDir = join(OUT_DIR, 'held');
  const held = new Set(existsSync(heldDir) ? readdirSync(heldDir) : []);
  const heldMarks = {};
  for (const u of held) {
    try { heldMarks[u] = parseHeldMark(readFileSync(join(heldDir, u), 'utf8')); } catch { /* removed since the listing */ }
  }
  const window = journalWindow(now);
  const systemd = systemdLines(window);
  const failures = systemd === null ? null : failuresByUnit(systemd);
  const laidOut = (name) => { try { return parseRowPinned(readFileSync(join(RUNNERS_ROOT, name, '.pinned'), 'utf8')); } catch { return null; /* not laid out yet */ } };
  // A pin that is not installed yet runs on no row: each goes on with the version it has (gha-ephemeral-mint.sh row_version).
  const pinInstalled = Boolean(pinned) && existsSync(join(INSTALL_ROOT, pinned, 'bin', 'Runner.Listener'));
  const versions = Object.fromEntries(rows.map((r) => [r.unit, pinInstalled ? pinned : laidOut(r.name)]));
  const empty = emptyRuns(systemd, versions, { least: THRESHOLDS.emptyRuns, hold: HEAL.holdFailures, failed: failures ?? {} }, (unit) => unitLines(unit, window));
  let isolated = new Map();
  try { isolated = parseIsolated(readFileSync(ISOLATED_FILE, 'utf8')); } catch { /* no list: no row is isolated */ }
  // No list at all: the windows are not checked (cpuWant stays null), rather than every row read as unpinned.
  let windows = null;
  try { windows = cpuWindows(readFileSync(CPU_FILE, 'utf8'), Number(env.GHA_CPU_TOTAL) || cpus().length); } catch { /* no list */ }
  const snapRows = rows.map((r) => {
    const sh = parseShow(systemctlShow(r.unit), now);
    let dirStat = null;
    if (isolated.has(r.name)) {
      try { dirStat = parseStat(execFileSync('stat', ['-c', '%G %a', join(RUNNERS_ROOT, r.name)], { encoding: 'utf8' })); } catch { /* not laid out yet */ }
    }
    const diskVersion = laidOut(r.name);
    return {
      name: r.name, repo: r.repo, pool: r.pool ?? null, labels: r.labels, unit: r.unit, parked: parked.has(r.unit), held: held.has(r.unit),
      heldAt: heldMarks[r.unit]?.at ?? null, heldWhy: heldMarks[r.unit]?.why ?? null, heldVersion: heldMarks[r.unit]?.version ?? null, version: versions[r.unit] ?? null,
      enabled: sh.enabled, active: sh.active, sub: sh.sub, result: sh.result, execStatus: sh.execStatus,
      failures5m: failures ? (failures[r.unit] ?? 0) : 0, empty5m: empty[r.unit] ?? 0, inactiveMs: sh.inactiveMs,
      workerMs: workerAge(sh.cgroup), diskVersion, absentMs: null, offlineMs: null, regId: null, regBusy: false,
      isolated: isolated.has(r.name), account: isolated.get(r.name) ?? null, unitUser: sh.user, dirGroup: dirStat?.group ?? null, dirMode: dirStat?.mode ?? null,
      cpuWant: windows ? (windows.get(r.name) ?? []) : null, cpuHave: sh.cpuAffinity,
    };
  });
  const gh_ = {};
  ghCalls = 0;
  // The owners whose hour is spent: each installation has one, so the first refusal answers for all its repositories.
  const spent = new Set();
  const read = new Set();
  const owner = (repo) => repo.replace(/^org:/, '').split('/')[0];
  for (const repo of new Set(rows.map((r) => r.repo))) {
    // A pool scope lists nothing of its own: its rows are joined over the owner's repositories below.
    if (repo.startsWith('pool:') || deniedNow(state.denied, repo, now)) continue;
    if (spent.has(owner(repo))) { gh_[repo] = { ok: false, runners: [] }; continue; }
    const tok = await scopeToken(repo);
    // Said once, and again once a token is back: a scope with no token is not checked, not failing.
    if (!tok) { if (!state.untokened.has(repo)) { state.untokened.add(repo); log(`${repo}: no App token and no GITHUB_TOKEN in ${TOKEN_ENV}; its registrations are not checked`); } continue; }
    if (state.untokened.delete(repo)) log(`${repo}: a token again; its registrations are checked`);
    try { gh_[repo] = { ok: true, runners: await repoRunners(repo, tok) }; read.add(owner(repo)); if (state.denied.delete(repo)) log(`${repo}: GitHub lists its registrations again`); } catch (e) {
      gh_[repo] = { ok: false, runners: [] };
      if (e.spent) spent.add(owner(repo));
      else if (/GitHub 403 /.test(e.message)) { if (!state.denied.has(repo)) log(`${repo}: ${e.message}; its registrations are not checked, and it is asked again every ${DENIED_MS / 60000} min`); state.denied.set(repo, now); }
      else log(`${repo}: ${e.message}`);
    }
  }
  for (const line of spentChanges(state.spent, spent, read)) log(line);
  joinRegistrations(snapRows, gh_, state.seen, now);
  // Any scope can answer: the day is the version's. The mint step's own token file is asked with last, so a
  // host whose only credential is that file is told too.
  const versionEnds = versionEnd(pinned, state.version, now, (v) => askVersion(v, [...new Set(rows.map((r) => r.repo))]));
  // The dispatcher's own view of the queue (its tick's listing), so the unclaimed-queue check costs no call.
  let dispatcherDoc = null;
  try { dispatcherDoc = JSON.parse(readFileSync(join(OUT_DIR, 'dispatcher.json'), 'utf8')); } catch { /* not written yet */ }
  joinQueue(snapRows, queuedFrom(dispatcherDoc, now, THRESHOLDS), state.seen, now);
  let beatAgeMs = null;
  try { beatAgeMs = now - statSync(join(OUT_DIR, 'dispatcher.beat')).mtimeMs; } catch { /* the dispatcher has not written one */ }
  let dispatcherState = { active: 'unknown', result: '' };
  try { const d = parseShow(systemctlShow(DISPATCHER_UNIT), now); dispatcherState = { active: d.active, result: d.result }; } catch { /* no unit */ }
  const dispatcherActive = dispatcherState.active === 'active';
  // The windows also count rows that left the manifest; dispatch and heals read the manifest alone.
  const reportRows = readReportRowNames(manifestText, MANIFEST, RETIRED_FILE);
  // The record's days: a day's file is read again only when it changed (state.days), and a record that
  // cannot be read leaves the days out of this tick's numbers, never the tick undone.
  let days = null;
  try { days = dailyRecord(OUTCOMES_DIR, reportRows, now, { cache: state.days }); } catch (err) { log(`the record's days not read: ${err?.message ?? err}`); }
  const ended = readOutcomes(OUTCOMES_DIR, now - 24 * 3600000, now);
  const { entries, waits, waits24, outcomes, published } = hostNumbers(readWaits(join(OUT_DIR, 'waits.jsonl')), ended, reportRows, now, days);
  const done = new Set([...entries.map((e) => e.job), ...ended.map((e) => e.id)]);
  const waiting = joinWaiting(snapRows, dispatcherDoc, state.waiting, done, now, THRESHOLDS);
  const servedAt = lastServed(entries, ofHost(ended, reportRows), snapRows, now);
  const slices = {};
  for (const name of SLICES) {
    const smp = sampleSlice(CGROUP_ROOT, name, now);
    if (!smp) continue;
    const ring = (state.slices[name] ??= []);
    pushSample(ring, smp);
    slices[name.split('/').pop()] = windowRates(ring);
  }
  const snapshot = { now, waits, outcomes, waiting, servedAt, slices, beatAgeMs, dispatcherActive, dispatcherState, pinned, versionEnds, disk: Object.fromEntries(['/srv', '/'].map((p) => [p, diskPercent(p)]).filter(([, v]) => v !== null)), rows: snapRows };
  const plan = planHeals({ findings: detect(snapshot, THRESHOLDS), rows: snapRows, started: state.started, deregistered: state.deregistered, recycled: state.recycled, restarted: state.restarted, now, mode: MODE }, HEAL);
  for (const u of plan.cleared) log(`serving again: ${u}`);
  for (const u of plan.release) {
    rmSync(join(heldDir, u), { force: true });
    log(`hold lifted: ${u}, past its ${HEAL.holdMs / 60000} min or held under another runner version; it may start again, and one still broken is held again`);
  }
  // The heals: a systemctl start or one DELETE, one log line each. A heal that fails is a finding
  // at once. A refused delete is recorded like a done one, so it is asked again in an hour, not
  // every tick (the token's scope does not change between ticks).
  const heals = [];
  for (const h of plan.heals) {
    let ok = true;
    if (h.class === 'stale-registration') {
      try { await ghDelete(`${scopeBase(h.repo)}/actions/runners/${h.id}`, await scopeToken(h.repo)); } catch (e) { ok = false; log(`heal ${h.class} ${h.row}: ${e.message}`); }
      state.deregistered[h.key ?? h.row] = { at: now, id: h.id };
      if (ok) { state.healsTotal += 1; log(`heal ${h.class} ${h.row}: deleted registration ${h.id} in ${h.repo} (${h.why})`); }
      else plan.findings.push({ class: 'stale-registration', severity: 'warn', row: h.row, msg: `${h.why}; its registration could not be deleted` });
      heals.push({ class: h.class, row: h.row, unit: h.unit, id: h.id, at: now, ok });
      continue;
    }
    if (h.class === 'crash-loop') {
      // The mark first: once the unit stops, nothing may start it again, the dispatcher included.
      // No mark, no stop: a stopped unit with no mark is down, and the down heal would start it.
      const why = `${h.why}; last journal line: ${lastJournalLine(h.unit) || '(none)'}`;
      const mark = join(heldDir, h.unit);
      try { writePrivate(mark, `${new Date(now).toISOString()}\n${why}\n${versions[h.unit] ? `runner ${versions[h.unit]}\n` : ''}`, null); } catch (e) { ok = false; log(`heal ${h.class} ${h.row}: the held mark could not be written (${e.message}); ${h.unit} left as it is`); }
      if (ok) {
        try { execFileSync('systemctl', ['stop', h.unit], { stdio: 'ignore' }); } catch { ok = false; rmSync(mark, { force: true }); log(`heal ${h.class} ${h.row}: systemctl stop ${h.unit} failed; the mark is removed so the next tick tries again`); }
      }
      if (ok) {
        try { execFileSync('systemctl', ['reset-failed', h.unit], { stdio: 'ignore' }); } catch { /* nothing to reset */ }
        state.healsTotal += 1;
        log(`heal ${h.class} ${h.row}: stopped and held ${h.unit} for ${HEAL.holdMs / 60000} min (${why})`);
      } else plan.findings.push({ class: 'crash-loop', severity: 'crit', row: h.row, msg: `${h.why}; it could not be stopped and held` });
      heals.push({ class: h.class, row: h.row, unit: h.unit, at: now, ok });
      continue;
    }
    if (h.class === 'dispatcher-stopped') {
      try { execFileSync('systemctl', ['reset-failed', h.unit], { stdio: 'ignore' }); } catch { /* nothing to reset */ }
      try { execFileSync('systemctl', ['restart', h.unit], { stdio: 'ignore' }); } catch { ok = false; }
      state.restarted[h.unit] = now;
      if (ok) { state.healsTotal += 1; log(`heal ${h.class}: restarted ${h.unit} (${h.why})`); }
      else { log(`heal ${h.class}: systemctl restart ${h.unit} failed`); plan.findings.push({ class: 'dispatcher-stopped', severity: 'crit', msg: `${h.why}; systemctl restart failed` }); }
      heals.push({ class: h.class, row: null, unit: h.unit, at: now, ok });
      continue;
    }
    if (h.class === 'unclaimed-queue') {
      try { execFileSync('systemctl', startArgs('restart', h.unit), { stdio: 'ignore' }); } catch { ok = false; }
      state.recycled[h.unit] = now;
      if (ok) { state.healsTotal += 1; log(`heal ${h.class} ${h.row}: restarted ${h.unit} for a fresh registration (${h.why})`); }
      else { log(`heal ${h.class} ${h.row}: systemctl restart ${h.unit} failed`); plan.findings.push({ class: 'unclaimed-queue', severity: 'warn', row: h.row, msg: `${h.why}; systemctl restart failed` }); }
      heals.push({ class: h.class, row: h.row, unit: h.unit, at: now, ok });
      continue;
    }
    try { execFileSync('systemctl', ['reset-failed', h.unit], { stdio: 'ignore' }); } catch { /* nothing to reset */ }
    try { execFileSync('systemctl', startArgs('start', h.unit), { stdio: 'ignore' }); } catch { ok = false; }
    if (ok) { state.started[h.unit] = now; state.healsTotal += 1; log(`heal ${h.class} ${h.row}: started ${h.unit} (${h.why})`); }
    else { log(`heal ${h.class} ${h.row}: systemctl start ${h.unit} failed`); plan.findings.push({ class: 'down', severity: 'warn', row: h.row, msg: `${h.why}; systemctl start failed` }); }
    heals.push({ class: h.class, row: h.row, unit: h.unit, at: now, ok });
  }
  const findings = plan.findings;
  // tookMs: the tick's own running time up to this write. A dashboard shows it beside the row count, so a
  // tick that grows toward the cadence is seen before it stretches the writes apart.
  const status = { at: now, tookMs: Date.now() - now, mode: MODE, waiting: [...state.waiting].map(([id, w]) => ({ id, ...w })), rows: snapRows.length, ghCalls, heals, healsTotal: state.healsTotal, started: { ...state.started }, deregistered: { ...state.deregistered }, recycled: { ...state.recycled }, restarted: { ...state.restarted }, held: Object.fromEntries(snapRows.filter((r) => r.held).map((r) => [r.unit, { at: r.heldAt, why: r.heldWhy }])), waits: { lastHour: waits, last24h: waits24 }, outcomes, slices, findings };
  writePrivate(join(OUT_DIR, 'status.json'), `${JSON.stringify(status, null, 1)}\n`, READ_GID);
  writePrivate(join(OUT_DIR, 'metrics.prom'), metricsText(status), READ_GID);
  // The numbers shown outside the box (docs/showcase.md): 24 h, every repository together, none named.
  try { writePublic(join(OUT_DIR, 'public'), published); } catch (err) { log(`public numbers not written: ${err?.message ?? err}`); }
  const changes = journalChanges(findings, state.logged);
  for (const line of changes.lines) log(line);
  state.logged = changes.logged;
}

/**
 * One line when a finding appears or changes severity and one when it clears, so the journal stays
 * readable on a steady fault. A finding is the same finding while its class, row and `what` hold (its
 * whole text, for one that names no `what`): an age, a share or a count that moves in the text is not
 * a change. logged maps each standing finding to the severity last written and to the name its
 * cleared line carries: class, row, and `what` in brackets when the finding names one. Two findings of
 * one class and row that name no `what` clear with the same line.
 */
export function journalChanges(findings, logged) {
  const standing = new Map(findings.map((f) => [`${f.class}|${f.row ?? ''}|${f.what ?? f.msg}`, f]));
  const lines = [];
  for (const [k, f] of standing) if (logged.get(k)?.severity !== f.severity) lines.push(`${f.severity} ${f.class}${f.row ? ` ${f.row}` : ''}: ${f.msg}`);
  for (const [k, was] of logged) if (!standing.has(k)) lines.push(`cleared ${was.name}`);
  return { lines, logged: new Map([...standing].map(([k, f]) => [k, { severity: f.severity, name: [f.class, f.row, f.what && `(${f.what})`].filter(Boolean).join(' ') }])) };
}

/**
 * The pause after a tick that took tookMs, so that ticks start tickSec apart whatever each one
 * took. A dashboard reads status.json as a file written every tickSec and turns it stale past a
 * multiple of that; a pause of tickSec after every tick would stretch the writes to tickSec plus the
 * tick's own time, and each slow tick would show as a flip to stale and back.
 * A tick past the cadence is followed by a short breath, never by the next at once.
 */
export function pauseMs(tookMs, tickSec) {
  return Math.max(5000, tickSec * 1000 - tookMs);
}

async function main() {
  // The run directory lists nothing to a job and the held marks are root's (docs/isolation.md, Host
  // state files); set again on start, so what was made before this change follows.
  privateDir(OUT_DIR, 0o711);
  privateDir(join(OUT_DIR, 'held'), 0o700);
  makePrivate([join(OUT_DIR, 'status.json'), join(OUT_DIR, 'metrics.prom')], READ_GID);
  let before = null;
  try { before = JSON.parse(readFileSync(join(OUT_DIR, 'status.json'), 'utf8')); } catch { /* the first start since boot */ }
  const state = { spent: new Set(), seen: {}, waiting: waitingFrom(before), logged: new Map(), slices: {}, started: {}, deregistered: {}, recycled: {}, restarted: {}, healsTotal: 0, denied: new Map(), untokened: new Set(), days: new Map(), version: {} };
  log(`${MODE === 'heal' ? `heal mode: a down row is started again, a stale registration deleted and a row that will not claim a queued job restarted, once an hour each; a crash-looping row stopped and held for ${HEAL.holdMs / 60000} min; a failed or hung dispatcher restarted once per ${HEAL.dispatcherRenagMs / 60000} min` : 'observe only'}; tick ${TICK_SEC}s, status at ${OUT_DIR}/status.json`);
  for (;;) {
    const started = Date.now();
    try { await tick(state); } catch (err) { log(`tick failed: ${err?.message ?? err}`); }
    const took = Date.now() - started;
    if (took > TICK_SEC * 1000) log(`tick took ${Math.round(took / 1000)} s, past its ${TICK_SEC} s cadence`);
    await new Promise((r) => setTimeout(r, pauseMs(took, TICK_SEC)));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!existsSync(MANIFEST)) { log(`no manifest at ${MANIFEST}`); process.exit(1); }
  main();
}
