// node --test runners/pitlane-supervisor.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpuWindows, hostNumbers, journalLine, metricsText, parseAffinity, parseHeldMark, parseIsolated, parsePinned, parseRowPinned, parseShow, parseStat, pauseMs, failuresByUnit, scopeToken, supervisedRows, showEnv, journalChanges } from './pitlane-supervisor.mjs';
import { queueWait, slicePressure, down, diskPressure, runnerSuspect } from './pitlane-supervisor-detect.mjs';
import { hostRowNames, ofHost, readReportRowNames, reportRowNames } from './pitlane-waits.mjs';

test('ticks start a cadence apart whatever the tick took; a tick past the cadence gets a short breath, not the next tick at once', () => {
  assert.equal(pauseMs(0, 60), 60000);
  assert.equal(pauseMs(2500, 60), 57500);
  assert.equal(pauseMs(60000, 60), 5000);
  assert.equal(pauseMs(95000, 60), 5000);
});

test('the pin is the first field of the last non-comment line', () => {
  assert.equal(parsePinned('# c\n# more\n2.337.0 70920811a4f8\n'), '2.337.0');
  assert.equal(parsePinned('# only comments\n'), null);
});

test('a row .pinned file reads as its version', () => {
  assert.equal(parseRowPinned('2.337.0 link\n'), '2.337.0');
  assert.equal(parseRowPinned(''), null);
  assert.equal(parseRowPinned('garbage'), null);
});

test('systemctl show of a crash loop reads as 226 exit-code, activating', () => {
  const out = 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=226\nNRestarts=41\nUnitFileState=enabled\nInactiveEnterTimestamp=Thu 2026-10-15 15:10:00 UTC\nControlGroup=\n';
  const p = parseShow(out, Date.parse('2026-10-15T15:12:00Z'));
  assert.deepEqual([p.active, p.result, p.execStatus, p.nrestarts, p.enabled], ['activating', 'exit-code', 226, 41, true]);
  assert.equal(p.inactiveMs, 0);
});

test('an inactive unit carries how long it has been inactive; a disabled one is not enabled', () => {
  const out = 'ActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\nNRestarts=0\nUnitFileState=disabled\nInactiveEnterTimestamp=Thu 2026-10-15 15:10:00 UTC\n';
  const p = parseShow(out, Date.parse('2026-10-15T15:15:00Z'));
  assert.equal(p.inactiveMs, 5 * 60000);
  assert.equal(p.enabled, false);
});

test('a unit on its way down is aged from when this stop began, not from the stop before it', () => {
  const show = (state, extra) => `ActiveState=${state}\nSubState=stop-sigint\nResult=success\nExecMainStatus=0\nNRestarts=0\nUnitFileState=enabled\nInactiveEnterTimestamp=Thu 2026-10-15 15:00:00 UTC\n${extra}`;
  const now = Date.parse('2026-10-15T15:10:01Z');
  assert.equal(parseShow(show('deactivating', 'ActiveExitTimestamp=Thu 2026-10-15 15:10:00 UTC\n'), now).inactiveMs, 1000, 'ten minutes of running are not ten minutes of stopping');
  assert.equal(parseShow(show('deactivating', 'ActiveExitTimestamp=Thu 2026-10-15 14:50:00 UTC\n'), now).inactiveMs, 10 * 60000 + 1000, 'never active this time: aged from the last stop, as before');
  assert.equal(parseShow(show('deactivating', 'ActiveExitTimestamp=\n'), now).inactiveMs, 10 * 60000 + 1000, 'no exit time: the last stop');
  assert.equal(parseShow(show('inactive', 'ActiveExitTimestamp=Thu 2026-10-15 15:10:00 UTC\n'), now).inactiveMs, 10 * 60000 + 1000, 'a stopped unit is aged from when it stopped');
});

test('unit timestamps are asked for in UTC: a zone abbreviation is not a time parseShow can age', () => {
  assert.deepEqual(showEnv({ PATH: '/usr/bin', TZ: 'Europe/Berlin' }), { PATH: '/usr/bin', TZ: 'UTC' }, 'the rest of the environment is kept');
  const show = (stamp) => `ActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\nNRestarts=0\nUnitFileState=enabled\nInactiveEnterTimestamp=${stamp}\n`;
  const now = Date.parse('2026-07-08T00:36:09Z');
  assert.equal(parseShow(show('Wed 2026-07-08 00:31:09 UTC'), now).inactiveMs, 5 * 60000);
  assert.equal(parseShow(show('Wed 2026-07-08 02:31:09 CEST'), now).inactiveMs, 0, 'the same moment as a host in that zone prints it otherwise: no age');
});

test('the journal gets one line while a finding stands, whatever its numbers do, and one when it clears', () => {
  const waits = (n, p50, p90) => queueWait({ waits: { all: { n, p50, p90 } } });
  let j = journalChanges(waits(36, 6000, 9000), new Map());
  assert.deepEqual(j.lines, ['warn queue-wait: last hour: p50 6s over 5s (36 jobs)']);
  j = journalChanges(waits(35, 7000, 9000), j.logged);
  assert.deepEqual(j.lines, [], 'the same fault with other numbers is no new line and no cleared line');
  j = journalChanges(waits(35, 7000, 31000), j.logged);
  assert.deepEqual(j.lines, ['warn queue-wait: last hour: p90 31s over 30s (35 jobs)'], 'p90 over its target is another finding');
  j = journalChanges(waits(35, 4000, 31000), j.logged);
  assert.deepEqual(j.lines, ['cleared queue-wait (p50)'], 'p50 is back inside while p90 still stands, and the line says which');
  j = journalChanges([], j.logged);
  assert.deepEqual(j.lines, ['cleared queue-wait (p90)']);
  assert.equal(j.logged.size, 0);

  const slices = (a, b) => slicePressure({ slices: { 'gha.slice': { oomKills: 0, throttledShare: 0, cpuStallShare: a, memStallShare: 0 }, 'gha-exec.slice': { oomKills: 0, throttledShare: 0, cpuStallShare: b, memStallShare: 0 } } });
  j = journalChanges(slices(0.15, 0.2), new Map());
  assert.equal(j.lines.length, 2, 'two slices are two findings');
  j = journalChanges(slices(0.72, 0.21), j.logged);
  assert.deepEqual(j.lines, []);
  j = journalChanges(slices(0.72, 0.05), j.logged);
  assert.deepEqual(j.lines, ['cleared slice-pressure (gha-exec.slice cpu)']);

  const oom = (n) => slicePressure({ slices: { 'gha.slice': { oomKills: n, throttledShare: 0, cpuStallShare: 0, memStallShare: 0 } } });
  j = journalChanges(oom(2), new Map());
  assert.deepEqual(j.lines, ['crit slice-pressure: gha.slice: 2 OOM kill(s) in the last 15 min']);
  j = journalChanges(oom(1), j.logged);
  assert.deepEqual(j.lines, [], 'a kill that left the window is no new finding and no recovery');
  j = journalChanges(oom(0), j.logged);
  assert.deepEqual(j.lines, ['cleared slice-pressure (gha.slice oom)']);

  const suspect = (classes, runners) => runnerSuspect({ outcomes: { lastHour: { n: 30, classes, suspect: { n: Object.values(runners).reduce((a, b) => a + b, 0), runners } } } });
  j = journalChanges(suspect({ success: 29, 'setup-failed': 1 }, { 'app-e1': 1 }), new Map());
  assert.equal(j.lines.length, 1);
  j = journalChanges(suspect({ success: 28, 'setup-failed': 2 }, { 'app-e1': 2 }), j.logged);
  assert.deepEqual(j.lines, [], 'one more job of the same kind on the same runner is no change');
  j = journalChanges(suspect({ success: 27, 'setup-failed': 2, 'runner-lost-suspect': 1 }, { 'app-e1': 3 }), j.logged);
  assert.equal(j.lines.length, 2, 'another kind of ending on the same runner is written');
  assert.match(j.lines[0], /^warn runner-suspect: .*runner-lost-suspect 1/);
  j = journalChanges(suspect({ success: 27, 'setup-failed': 2, 'runner-lost-suspect': 1 }, { 'app-e1': 2, 'app-e2': 1 }), j.logged);
  assert.equal(j.lines.length, 2, 'another runner named is written');

  const r = (o) => ({ name: 'app-e1', unit: 'u@app-e1.service', pool: false, enabled: true, parked: false, held: false, failures5m: 0, result: 'success', execStatus: 0, ...o });
  j = journalChanges(down({ rows: [r({ active: 'deactivating', inactiveMs: 130000 })] }), new Map());
  assert.equal(j.lines.length, 1);
  j = journalChanges(down({ rows: [r({ active: 'deactivating', inactiveMs: 190000 })] }), j.logged);
  assert.deepEqual(j.lines, [], 'the age of a stop is no change');
  j = journalChanges(down({ rows: [r({ active: 'failed', inactiveMs: 250000 })] }), j.logged);
  assert.deepEqual(j.lines, ['warn down app-e1: u@app-e1.service is failed for 250s', 'cleared down app-e1 (deactivating)'], 'another state is another finding');

  j = journalChanges(diskPressure({ disk: { '/srv1': 86, '/srv2': 86 } }), new Map());
  assert.equal(j.lines.length, 2, 'two paths that differ by a digit are two findings');
  j = journalChanges(diskPressure({ disk: { '/srv1': 96, '/srv2': 87 } }), j.logged);
  assert.deepEqual(j.lines, ['crit disk-pressure: /srv1 is 96% full'], 'a finding that turns critical is written again');

  j = journalChanges([{ class: 'cpu-drift', severity: 'warn', msg: '2 row(s) are configured for other CPUs' }], new Map());
  j = journalChanges([{ class: 'cpu-drift', severity: 'warn', msg: '3 row(s) are configured for other CPUs' }], j.logged);
  assert.deepEqual(j.lines, ['warn cpu-drift: 3 row(s) are configured for other CPUs', 'cleared cpu-drift'], 'a finding that names no steady part is the same only while its text is');
});

test('only failed exits are counted: a row that finishes a job and restarts is not a crash loop', () => {
  const text = [
    'gha-ephemeral-first-party@dario-exec-e1.service: Deactivated successfully.',
    'gha-ephemeral-first-party@dario-exec-e1.service: Scheduled restart job, restart counter is at 29.',
    'gha-ephemeral-first-party@dario-exec-e2.service: Failed with result \'exit-code\'.',
    'gha-ephemeral-first-party@dario-exec-e2.service: Failed with result \'exit-code\'.',
    'dario-health-watch.service: Deactivated successfully.',
  ].join('\n');
  assert.deepEqual(failuresByUnit(text), { 'gha-ephemeral-first-party@dario-exec-e2.service': 2 });
  assert.deepEqual(failuresByUnit(''), {});
});

test('metrics text counts findings by class', () => {
  const t = metricsText({ at: 5000, rows: 54, ghCalls: 14, findings: [{ class: 'down' }, { class: 'down' }, { class: 'crash-loop' }] });
  assert.match(t, /pitlane_rows 54\n/);
  assert.match(t, /pitlane_findings\{class="down"\} 2\n/);
  assert.match(t, /pitlane_findings\{class="crash-loop"\} 1\n/);
  assert.match(t, /pitlane_tick_timestamp_seconds 5\n/);
  assert.doesNotMatch(t, /pitlane_tick_seconds/, 'a status without a tick time reports none, not zero');
  assert.match(metricsText({ at: 5000, tookMs: 2340, rows: 1, ghCalls: 0, findings: [] }), /pitlane_tick_seconds 2\.3\n/);
});

test('metrics text carries the queue-wait summary per window and repo', () => {
  const st = { n: 4, p50: 2000, p90: 9000, max: 12000 };
  const t = metricsText({ at: 5000, rows: 1, ghCalls: 0, findings: [], waits: { lastHour: { all: st, repos: { 'askalf/ci': st } }, last24h: { all: { n: 0, p50: null, p90: null, max: null }, repos: {} } } });
  assert.match(t, /pitlane_queue_wait_p90_ms\{window="lastHour",repo="all"\} 9000\n/);
  assert.match(t, /pitlane_queue_wait_jobs\{window="lastHour",repo="askalf\/ci"\} 4\n/);
  assert.match(t, /pitlane_queue_wait_jobs{window="last24h",repo="all"} 0/);
  assert.doesNotMatch(t, /p50_ms{window="last24h"/);
});

test('metrics text carries the job outcomes per window', () => {
  const o = { n: 5, classes: { success: 4, 'setup-failed': 1 }, suspect: { n: 1, rate: 0.2, runners: { r: 1 } }, runMs: { n: 5, p50: 20000, p90: 90000 }, waitMs: { n: 5, p50: 1000, p90: 4000 } };
  const t = metricsText({ at: 5000, rows: 1, ghCalls: 0, findings: [], outcomes: { lastHour: o } });
  assert.match(t, /pitlane_jobs\{window="lastHour",class="success"\} 4\n/);
  assert.match(t, /pitlane_runner_suspect_jobs\{window="lastHour"\} 1\n/);
  assert.match(t, /pitlane_job_run_p90_ms\{window="lastHour"\} 90000\n/);
});

test('the isolated list ignores comments and blanks; stat output reads as group and mode', () => {
  assert.deepEqual([...parseIsolated('# header\n\npitlane-exec-e1  # first\n  other\n').keys()], ['pitlane-exec-e1', 'other']);
  assert.deepEqual([...parseIsolated('a groups=none  # no key file\nb\n').keys()], ['a', 'b']);
  assert.deepEqual([...parseIsolated(undefined)], []);
  assert.deepEqual([...parseIsolated('a groups=none\nacme-marketing-site-redline-e1 account=gx-acme-site-redline-e1 groups=gha-redline  # 33 as gx-<row>\n')],
    [['a', 'gx-a'], ['acme-marketing-site-redline-e1', 'gx-acme-site-redline-e1']]);
  assert.deepEqual(parseStat('gx-a 1770\n'), { group: 'gx-a', mode: 0o1770 });
  assert.equal(parseStat('garbage'), null);
  assert.equal(parseShow('User=gx-a\nActiveState=active\n').user, 'gx-a');
});

test('the supervisor watches the rows of any owner the manifest names: no owner is built in', () => {
  const m = [
    'app-exec-e1 repo:example/app exec gha-exec /srv/gha/app-exec-e1 app-exec ephemeral',
    'pool-e1     pool:example     exec gha-exec /srv/gha/pool-e1     pool     ephemeral',
    'minimal-e1  repo:your-org/your-repo exec gha-exec /srv/gha/minimal-e1 app-exec ephemeral',
  ].join('\n');
  assert.deepEqual(supervisedRows(m).map((r) => [r.name, r.repo, r.pool]), [
    ['app-exec-e1', 'example/app', null],
    ['pool-e1', 'pool:example', 'example'],
    ['minimal-e1', 'your-org/your-repo', null],
  ]);
});

test('the supervised rows are every ephemeral row, org pool included, never an adopt row', () => {
  const m = [
    '# name scope tier user dir labels mode',
    'dario-exec-e2  repo:askalf/dario   exec gha-exec     /srv/gha/dario-exec-e2 dario-exec ephemeral',
    'oss-read-1     org:sprayberry-code read gha-oss-read /srv/gha/oss-read-1    oss-read   ephemeral',
    'legacy-runner-1 repo:askalf/legacy exec gha-exec /opt/actions-runner-legacy legacy adopt',
  ].join('\n');
  assert.deepEqual(supervisedRows(m).map((r) => [r.name, r.repo, r.unit]), [
    ['dario-exec-e2', 'askalf/dario', 'gha-ephemeral-first-party@dario-exec-e2.service'],
    ['oss-read-1', 'org:sprayberry-code', 'gha-ephemeral-read@oss-read-1.service'],
  ]);
});

test('the metrics carry the heal counter', () => {
  const t = metricsText({ at: 5000, rows: 1, ghCalls: 0, findings: [], healsTotal: 3 });
  assert.match(t, /^pitlane_heals_total 3$/m);
});

test('a held mark: the heal\'s gives its time and why; one written by hand has no time, so it never lapses by itself', () => {
  assert.deepEqual(parseHeldMark('2026-10-29T20:00:00.000Z\nexit status 226; last journal line: x\n'), { at: Date.parse('2026-10-29T20:00:00Z'), why: 'exit status 226; last journal line: x' });
  assert.deepEqual(parseHeldMark(''), { at: null, why: '' });
  assert.deepEqual(parseHeldMark('waiting on a disk fix\n'), { at: null, why: 'waiting on a disk fix' });
  assert.deepEqual(parseHeldMark('2026-13-99T00:00:00Z\nx\n'), { at: null, why: '2026-13-99T00:00:00Z' });
});

test('the journal line a hold carries: the unit\'s own last word over systemd\'s chatter, one line, tokens masked, bounded', () => {
  const u = 'gha-ephemeral-first-party@pool-e1.service';
  const text = [
    `Starting ${u} - GitHub runner...`,
    'mint: registration token refused: 422 Unprocessable Entity',
    `${u}: Main process exited, code=exited, status=1/FAILURE`,
    `${u}: Failed with result 'exit-code'.`,
    `${u}: Scheduled restart job, restart counter is at 61.`,
    `Stopped ${u} - GitHub runner.`,
    `${u}: Start request repeated too quickly.`,
  ].join('\n');
  assert.equal(journalLine(text), 'mint: registration token refused: 422 Unprocessable Entity');
  assert.equal(journalLine(`${u}: Main process exited, code=exited, status=226/NAMESPACE\n`), `${u}: Main process exited, code=exited, status=226/NAMESPACE`, 'only chatter: the last line');
  assert.equal(journalLine(''), '');
  assert.equal(journalLine('auth with ghs_abcDEF123456789 failed'), 'auth with ghs_*** failed');
  assert.equal(journalLine('Authorization: Bearer abcdefgh.ijkl-mnop'), 'Authorization: Bearer ***');
  assert.equal(journalLine('tab\there\u001b[31m'), 'tab here [31m');
  const long = journalLine('x'.repeat(500));
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('...'));
});

// ---- the published numbers count this host's rows only (docs/method.md) -------------------------

const HOST_MANIFEST = [
  '# rows of this host',
  'app-exec-e1  repo:example/app  exec  gha-exec  /srv/gha/app-exec-e1  self-hosted,Linux,X64,app-exec  ephemeral',
  'pool-e1      pool:example      exec  gha-exec  /srv/gha/pool-e1      self-hosted,Linux,X64,pool      ephemeral',
  'old-root     repo:example/app  build root      /srv/gha/old-root     self-hosted,Linux,X64,app-build adopt',
  '',
].join('\n');

test('hostRowNames: every row the manifest lists, pool and persistent rows included; comments and blanks skipped', () => {
  assert.deepEqual([...hostRowNames(HOST_MANIFEST)].sort(), ['app-exec-e1', 'old-root', 'pool-e1']);
  assert.deepEqual([...hostRowNames('')], []);
  assert.deepEqual([...hostRowNames(undefined)], []);
});

test('ofHost: keeps entries a host row took; drops another pool runner and a job no runner took', () => {
  const rows = hostRowNames(HOST_MANIFEST);
  const kept = ofHost([{ runner: 'pool-e1' }, { runner: 'GitHub Actions 1000' }, { runner: '' }, {}, { runner: 'app-exec-e1' }], rows);
  assert.deepEqual(kept.map((e) => e.runner), ['pool-e1', 'app-exec-e1']);
});

test('ofHost: a runner field that is not text names no host row, and does not throw', () => {
  const rows = hostRowNames(HOST_MANIFEST);
  const kept = ofHost([{ runner: { toString: 1 } }, { runner: ['pool-e1'] }, { runner: null }, null, { runner: 'pool-e1' }], rows);
  assert.deepEqual(kept.map((e) => e.runner), ['pool-e1']);
});

test('hostNumbers: a job another self-hosted pool took is in none of the published start, run, queued-to-done or suspect numbers', () => {
  const now = Date.parse('2026-11-03T12:00:00Z');
  const rows = hostRowNames(HOST_MANIFEST);
  const at = now - 10 * 60000;
  const waits = [
    { at, repo: 'example/app', runner: 'app-exec-e1', waitMs: 2000 },
    { at, repo: 'example/app', runner: 'pool-e1', waitMs: 4000 },
    // Another self-hosted pool serving the same repository: a long wait and a suspect failure.
    { at, repo: 'example/app', runner: 'elsewhere-runner-7', waitMs: 600000 },
  ];
  const outcomes = [
    { id: 1, at, repo: 'example/app', runner: 'app-exec-e1', conclusion: 'success', class: 'success', waitMs: 2000, runMs: 10000 },
    { id: 2, at, repo: 'example/app', runner: 'pool-e1', conclusion: 'success', class: 'success', waitMs: 4000, runMs: 20000 },
    { id: 3, at, repo: 'example/app', runner: 'elsewhere-runner-7', conclusion: 'failure', class: 'runner-lost-suspect', waitMs: 600000, runMs: 900000 },
    { id: 4, at, repo: 'example/app', runner: '', conclusion: 'cancelled', class: 'cancelled-queued', waitMs: null, runMs: null },
  ];
  const { published, waits24, outcomes: o } = hostNumbers(waits, outcomes, rows, now);
  assert.equal(published.jobs, 2, 'started: the two host rows only');
  assert.deepEqual(published.queueWaitMs, { p50: 2000, p90: 4000 });
  assert.equal(published.finished, 2, 'finished: the two host rows only');
  assert.equal(published.ran, 2);
  assert.deepEqual(published.runMs, { p50: 10000, p90: 20000 });
  assert.deepEqual(published.feltMs, { p50: 12000, p90: 24000 });
  assert.equal(published.runnerSuspect, 0, "the other pool's runner-lost job is not this host's");
  assert.equal(published.lastHour.jobs, 2);
  assert.equal(published.hours.reduce((n, h) => n + h.jobs, 0), 2);
  assert.equal(waits24.all.n, 2);
  assert.equal(o.last24h.n, 2);
  // Every field the page, the badge and the profile board read is still there.
  for (const k of ['at', 'window', 'jobs', 'queueWaitMs', 'targets', 'finished', 'runnerSuspect', 'ran', 'runMs', 'feltMs', 'lastHour', 'hours']) assert.ok(k in published, k);
  // The same job on a host row counts.
  const mine = hostNumbers(waits, [...outcomes, { id: 5, at, repo: 'example/app', runner: 'pool-e1', conclusion: 'failure', class: 'runner-lost-suspect', waitMs: 3000, runMs: 5000 }], rows, now);
  assert.equal(mine.published.runnerSuspect, 1);
  assert.equal(mine.published.finished, 3);
});

test('hostNumbers with reportRowNames: a retired row keeps its jobs in the windows, a row of another host stays out', () => {
  const now = Date.parse('2026-12-12T23:00:00Z');
  const at = now - 10 * 60000;
  const retired = '# retired rows\nold-exec-e1   2026-12-12  moved to the second runner host\n\n';
  const waits = [
    { at, repo: 'example/app', runner: 'app-exec-e1', waitMs: 2000 },
    { at, repo: 'example/app', runner: 'old-exec-e1', waitMs: 3000 },
    { at, repo: 'example/app', runner: 'other-exec-n1', waitMs: 9000 },
  ];
  const outcomes = [
    { id: 1, at, repo: 'example/app', runner: 'old-exec-e1', conclusion: 'failure', class: 'runner-lost-suspect', waitMs: 3000, runMs: 5000 },
    { id: 2, at, repo: 'example/app', runner: 'other-exec-n1', conclusion: 'failure', class: 'runner-lost-suspect', waitMs: 9000, runMs: 5000 },
  ];
  const names = reportRowNames(HOST_MANIFEST, retired);
  assert.deepEqual([...names].sort(), ['app-exec-e1', 'old-exec-e1', 'old-root', 'pool-e1']);
  const { published, waits: w1 } = hostNumbers(waits, outcomes, names, now);
  assert.equal(w1.all.n, 2, 'the last hour: the active row and the retired one');
  assert.equal(published.jobs, 2);
  assert.equal(published.runnerSuspect, 1, "the retired row's failure stays in its hour; the other host's does not count");
  assert.equal(reportRowNames(HOST_MANIFEST, '').size, hostRowNames(HOST_MANIFEST).size, 'no list: the manifest rows alone');
});

test('readReportRowNames: the manifest is read again after the retired list, so a row an install moves either way is in one of the reads', () => {
  const row = (name) => `${name}  repo:example/app  exec  gha-exec  /srv/gha/${name}  app-exec  ephemeral\n`;
  const order = [];
  const reads = (files) => (file) => {
    order.push(file);
    if (!(file in files)) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    return files[file];
  };
  // Brought back: the tick read the manifest before the row was in it, and reads the list after the row left it.
  const back = readReportRowNames(row('app-exec-e1'), 'manifest', 'retired', reads({ manifest: row('app-exec-e1') + row('old-exec-e2'), retired: '' }));
  assert.deepEqual([...back].sort(), ['app-exec-e1', 'old-exec-e2']);
  assert.deepEqual(order, ['retired', 'manifest'], 'the list, then the manifest again');
  // Retired: the tick read the manifest after the row left it, and the row was on the list before that.
  const out = readReportRowNames(row('app-exec-e1'), 'manifest', 'retired', reads({ manifest: row('app-exec-e1'), retired: 'old-exec-e2  2026-12-12  moved\n' }));
  assert.deepEqual([...out].sort(), ['app-exec-e1', 'old-exec-e2']);
  // A row the tick's own read had and the later reads do not is still counted.
  const left = readReportRowNames(row('app-exec-e1') + row('old-exec-e2'), 'manifest', 'retired', reads({ manifest: row('app-exec-e1'), retired: '' }));
  assert.ok(left.has('old-exec-e2'));
  assert.deepEqual([...readReportRowNames(row('app-exec-e1'), 'manifest', 'retired', reads({ manifest: row('app-exec-e1') }))], ['app-exec-e1'], 'no list on the host: the manifest rows alone');
  // The tick's own read ends with no newline: its last row does not run into the second read's first.
  const joined = readReportRowNames(row('app-exec-e1').trimEnd(), 'manifest', 'retired', reads({ manifest: row('old-exec-e2'), retired: '' }));
  assert.deepEqual([...joined].sort(), ['app-exec-e1', 'old-exec-e2']);
  const unread = readReportRowNames(row('app-exec-e1'), 'manifest', 'retired', reads({ retired: 'old-exec-e2  2026-12-12  moved\n' }));
  assert.deepEqual([...unread].sort(), ['app-exec-e1', 'old-exec-e2'], "a manifest that cannot be read again: the tick's own read and the list");
});

test('hostNumbers with reportRowNames: the name is all that is matched, so a listed name is reserved to this host', () => {
  const now = Date.parse('2026-12-12T23:00:00Z');
  const at = now - 10 * 60000;
  const retired = 'old-exec-e1   2026-12-12  moved to the second runner host\n';
  // The same name, registered again on another host for a repository this host records.
  const waits = [{ at, repo: 'example/app', runner: 'old-exec-e1', waitMs: 7000 }];
  const listed = hostNumbers(waits, [], reportRowNames(HOST_MANIFEST, retired), now);
  assert.equal(listed.published.jobs, 1, 'while the name is listed its jobs count here, whichever host ran them');
  const off = hostNumbers(waits, [], reportRowNames(HOST_MANIFEST, ''), now);
  assert.equal(off.published.jobs, 0, 'with the line taken off the list the name is another host\'s');
});

test('cpuWindows: the i-th cpus= row gets CPUs i .. i+N-1 wrapping, as gha-runners-apply.sh cpu_window does', () => {
  const w = cpuWindows('# header\na cpus=4\nb weight=200\nc cpus=4   # two\nd cpus=7\ne cpus=4\nf cpus=4\ng cpus=4\nh cpus=4\ni cpus=4\nbad cpus=x\n', 8);
  assert.deepEqual(w.get('a'), [0, 1, 2, 3]);
  assert.equal(w.has('b'), false, 'a weight-only row has no window');
  assert.deepEqual(w.get('c'), [1, 2, 3, 4], 'the position counts cpus= lines only');
  assert.deepEqual(w.get('d'), [0, 2, 3, 4, 5, 6, 7], 'seven from CPU 2, wrapping to 0');
  assert.deepEqual(w.get('i'), [0, 1, 2, 7], 'the eighth cpus= row starts at CPU 7 and wraps');
  assert.equal(w.has('bad'), false);
  assert.deepEqual(cpuWindows('x cpus=9\n', 8).has('x'), false, 'more than the host has is not a window');
  assert.equal(cpuWindows('', 8).size, 0);
});

test('parseAffinity: systemctl show CPUAffinity ranges and lists to sorted CPU numbers', () => {
  assert.deepEqual(parseAffinity('0-1 6-7'), [0, 1, 6, 7]);
  assert.deepEqual(parseAffinity('4 5 6 7'), [4, 5, 6, 7]);
  assert.deepEqual(parseAffinity('0-5 7'), [0, 1, 2, 3, 4, 5, 7]);
  assert.deepEqual(parseAffinity(''), []);
  assert.deepEqual(parseAffinity(undefined), []);
  assert.deepEqual(parseShow('ActiveState=active\nCPUAffinity=0-1 6-7\n').cpuAffinity, [0, 1, 6, 7]);
  assert.deepEqual(parseShow('ActiveState=active\n').cpuAffinity, []);
});

test('a scope\'s registrations are read with the runner App\'s token, the mint step\'s ask for that scope, before the token file', async () => {
  const asked = [];
  const app = async (owner, { ask }) => { asked.push([owner, ...ask].join(' ')); return owner === 'sprayberry-code' || owner === 'askalf' ? `app:${owner}` : ''; };
  const file = () => 'file';
  assert.equal(await scopeToken('askalf/dario', { app, file }), 'app:askalf');
  assert.equal(await scopeToken('org:sprayberry-code', { app, file }), 'app:sprayberry-code');
  assert.deepEqual(asked, ['askalf dario administration=write', 'sprayberry-code - organization_self_hosted_runners=write']);
  assert.equal(await scopeToken('other/repo', { app, file }), 'file', 'an owner the App has no token for falls back to the token file');
  assert.equal(await scopeToken('other/repo', { app, file: () => '' }), '', 'neither: no token, and that scope is not checked');
  let read = 0;
  await scopeToken('askalf/ci', { app, file: () => { read += 1; return 'file'; } });
  assert.equal(read, 0, 'the token file is not read when the App answered');
});
