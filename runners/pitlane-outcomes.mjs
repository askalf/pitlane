// Job outcome record: one line per finished self-hosted job, from the workflow_job `completed`
// delivery, which costs no GitHub request. For a repository no delivery comes from, the dispatcher
// asks GitHub for each job of its own rows once the row has let the job go (docs/outcomes.md). It is kept on
// disk in one file per UTC day, so a window of weeks can be read back; the queue-wait record in
// pitlane-waits.mjs lives in /run and is gone at reboot.
//
// What it answers: of the jobs the runners took, how many ended in a way that points at the runner and
// not at the workflow. The class is read from the job object alone, so it is a suspicion, not proof:
//   success, skipped        as reported
//   cancelled-queued        cancelled before any runner took it
//   cancelled, timed-out    the job's own cancellation or time limit
//   job-failed              a step of the job failed
//   setup-failed            "Set up job" failed: the runner could not start the job (an action that
//                           would not download lands here too, so this is an upper bound)
//   runner-lost-suspect     the job failed and no step reports a failure: the runner went away
//   oom-killed              a runner-lost-suspect job whose runner's unit the kernel OOM-killed while it ran
//                           (withOomKill, from the host's kernel log): out of memory, not a lost runner
//   other                   any other conclusion
// `bad` keeps the non-success step names of a suspect job so the classes can be refined from real data.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { appendPrivate, ofHost, percentile } from './pitlane-waits.mjs';

export const KEEP_DAYS = 45;
export const SUSPECT_CLASSES = ['setup-failed', 'runner-lost-suspect'];
/** The complete UTC days the public record carries (docs/showcase.md, The record): fewer than KEEP_DAYS, so every day it shows still has its file. */
export const RECORD_DAYS = 30;

const DAY_MS = 86400000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const FILE = /^outcomes-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * A field of a delivery as text: a string, number or boolean is its text, anything else is ''. String() on
 * an object throws when the body gave it a toString key that is not a function, and a delivery is
 * JSON from the network, so a field never reaches String() or a template as an object.
 */
export const plainText = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

/** A timestamp field as epoch ms; NaN for anything but a string that parses (Date.parse coerces an object or a list through toString, which can throw). */
export const parseTime = (v) => (typeof v === 'string' ? Date.parse(v) : Number.NaN);

/** The class of a finished job from its workflow_job object. Pure, exported for tests. */
export function classifyJob(j) {
  const c = j?.conclusion;
  if (c === 'success') return 'success';
  if (c === 'skipped') return 'skipped';
  if (c === 'cancelled') return j?.runner_name ? 'cancelled' : 'cancelled-queued';
  if (c === 'timed_out') return 'timed-out';
  if (c !== 'failure') return 'other';
  const failed = (Array.isArray(j.steps) ? j.steps : []).filter((s) => s?.conclusion === 'failure');
  if (failed.some((s) => s.name === 'Set up job')) return 'setup-failed';
  return failed.length ? 'job-failed' : 'runner-lost-suspect';
}

/**
 * One finished self-hosted job from its job object: the `workflow_job` of a `completed` delivery, or
 * the job as the API returns it once its status is `completed` (the two have the same fields). null
 * for a job that is not self-hosted, or one without an id, repository or completion time.
 */
export function outcomeOf(repo, j) {
  if (!Array.isArray(j?.labels) || !j.labels.includes('self-hosted')) return null;
  const completed = parseTime(j.completed_at);
  if (typeof repo !== 'string' || !Number.isFinite(j.id) || !Number.isFinite(completed)) return null;
  const runner = plainText(j.runner_name);
  const created = parseTime(j.created_at);
  const started = parseTime(j.started_at);
  const cls = classifyJob(j);
  const e = {
    id: j.id,
    at: completed,
    repo,
    runner,
    conclusion: plainText(j.conclusion),
    class: cls,
    waitMs: runner && Number.isFinite(created) && Number.isFinite(started) && started >= created ? started - created : null,
    runMs: runner && Number.isFinite(started) && completed >= started ? completed - started : null,
  };
  if (SUSPECT_CLASSES.includes(cls)) {
    e.bad = (Array.isArray(j.steps) ? j.steps : [])
      .filter((s) => typeof s?.conclusion === 'string' && s.conclusion && s.conclusion !== 'success' && s.conclusion !== 'skipped')
      .slice(0, 4).map((s) => `${plainText(s.name).slice(0, 60)}:${s.conclusion}`);
  }
  return e;
}

/** One finished self-hosted job from a `completed` delivery (outcomeOf), or null for any other delivery. Exported for tests. */
export function jobOutcome(event, body) {
  if (event !== 'workflow_job') return null;
  let p;
  try { p = JSON.parse(body); } catch { return null; }
  if (p?.action !== 'completed') return null;
  return outcomeOf(p?.repository?.full_name, p?.workflow_job);
}

/**
 * The rows whose unit the kernel OOM-killed, from `journalctl -k -o short-unix` text: the row of each
 * `task_memcg=` path that ends in `@<row>.service` (the kernel writes it on the kill, before the job's
 * completed delivery). With `window` ([fromMs, toMs], oomWindow), only lines whose own timestamp (the
 * line's leading epoch seconds) is inside it count, and a line without one does not. Pure.
 */
export function oomRowsFromKernel(text, window = null) {
  const out = new Set();
  for (const line of String(text ?? '').split('\n')) {
    const m = /task_memcg=[^\s,]*@([A-Za-z0-9._-]+)\.service/.exec(line);
    if (!m) continue;
    if (window) {
      const t = /^(\d+(?:\.\d+)?)\s/.exec(line);
      const ms = t ? Number(t[1]) * 1000 : Number.NaN;
      if (!(ms >= window[0] && ms <= window[1])) continue;
    }
    out.add(m[1]);
  }
  return out;
}

/**
 * The span, in epoch ms, inside which the job was certainly running: GitHub gives its start and completion
 * in whole seconds, so the job started somewhere in [start, start + 1 s) and was still running at its
 * completion second. The span is [start + 1 s, completion]; a kill inside it happened during this job, and
 * one just before the start or after the completion is never counted. null when either time is not known
 * or the span is empty (a run under a second), so a job that cannot be placed is never matched. Pure.
 */
export function oomWindow(e) {
  const at = e?.at, run = e?.runMs;
  if (!Number.isFinite(at) || !Number.isFinite(run) || run < 0) return null;
  const from = at - run + 1000;
  return from <= at ? [from, at] : null;
}

/**
 * The outcome as `oom-killed` when it is runner-lost-suspect and its runner is one of `killedRows` (the
 * rows the kernel OOM-killed during the job, oomRowsFromKernel); otherwise the same outcome. A job the
 * kernel killed for memory has no failed step, which is what made it look like a lost runner. Pure.
 */
export function withOomKill(e, killedRows) {
  if (e?.class !== 'runner-lost-suspect' || !e.runner || !(killedRows instanceof Set) || !killedRows.has(e.runner)) return e;
  return { ...e, class: 'oom-killed' };
}

let lastPrune = '';

/**
 * Append one outcome to its UTC day's file; the first write of a day also drops files older than KEEP_DAYS.
 * The lines name repositories, rows and steps, and only root reads them (the supervisor), so the
 * directory is 0700 and the files 0600 (docs/isolation.md, Host state files).
 */
export function recordOutcome(dir, e, now = Date.now()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendPrivate(join(dir, `outcomes-${day(e.at)}.jsonl`), `${JSON.stringify(e)}\n`, null);
  const today = day(now);
  if (today === lastPrune) return;
  lastPrune = today;
  const oldest = day(now - KEEP_DAYS * DAY_MS);
  for (const f of readdirSync(dir)) {
    const m = FILE.exec(f);
    if (m && m[1] < oldest) rmSync(join(dir, f), { force: true });
  }
}

/** Outcomes with `at` inside [since, until + 1 min], oldest first. A damaged line is skipped, and a job delivered twice counts once. */
export function readOutcomes(dir, since, until = Date.now()) {
  if (!existsSync(dir)) return [];
  const byId = new Map();
  for (const f of readdirSync(dir).sort()) {
    const m = FILE.exec(f);
    if (!m || m[1] < day(since) || m[1] > day(until + 60000)) continue;
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (Number.isFinite(e.at) && Number.isFinite(e.id) && typeof e.repo === 'string' && typeof e.class === 'string' && e.at >= since && e.at <= until + 60000 && !byId.has(e.id)) byId.set(e.id, e);
      } catch { /* a half-written line */ }
    }
  }
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

/**
 * Counts by class, the runner-suspect share, and run, wait and felt percentiles, for the entries inside the
 * window. Felt time is one job's wait plus its run, the time a developer waits from queued to done; only a job
 * with both numbers counts toward it.
 */
export function summarizeOutcomes(entries, now, windowMs) {
  const inWin = entries.filter((e) => e.at > now - windowMs && e.at <= now + 60000);
  const classes = {};
  for (const e of inWin) classes[e.class] = (classes[e.class] ?? 0) + 1;
  const runners = {};
  let suspect = 0;
  for (const e of inWin) {
    if (!SUSPECT_CLASSES.includes(e.class)) continue;
    suspect++;
    runners[e.runner || '(none)'] = (runners[e.runner || '(none)'] ?? 0) + 1;
  }
  const pct = (key) => {
    const v = inWin.map((e) => e[key]).filter(Number.isFinite).sort((a, b) => a - b);
    return { n: v.length, p50: percentile(v, 50), p90: percentile(v, 90) };
  };
  const felt = inWin.filter((e) => Number.isFinite(e.waitMs) && Number.isFinite(e.runMs)).map((e) => e.waitMs + e.runMs).sort((a, b) => a - b);
  return {
    n: inWin.length, classes, suspect: { n: suspect, rate: inWin.length ? suspect / inWin.length : null, runners },
    runMs: pct('runMs'), waitMs: pct('waitMs'), feltMs: { n: felt.length, p50: percentile(felt, 50), p90: percentile(felt, 90) },
  };
}

/** One day file's entries, a job once: the lines readOutcomes would take, stamped inside that UTC day. A file that cannot be read throws: it is not a day with no jobs. */
function readDay(file, dayText) {
  const byId = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (Number.isFinite(e.at) && Number.isFinite(e.id) && typeof e.repo === 'string' && typeof e.class === 'string' && day(e.at) === dayText && !byId.has(e.id)) byId.set(e.id, e);
    } catch { /* a half-written line */ }
  }
  return [...byId.values()];
}

/**
 * One UTC day of the record from that day's finished jobs: how many there were, the start (queue wait)
 * median and p90 of the ones a runner started, the run median, and the runner-suspected count. Nulls,
 * not zeros, for a number no job gave. Pure, exported for tests.
 */
export function daySummary(dayText, entries) {
  const sorted = (key) => entries.map((e) => e[key]).filter(Number.isFinite).sort((a, b) => a - b);
  const wait = sorted('waitMs'), run = sorted('runMs');
  return {
    day: dayText, jobs: entries.length, p50: percentile(wait, 50), p90: percentile(wait, 90), runP50: percentile(run, 50),
    runnerSuspect: entries.filter((e) => SUSPECT_CLASSES.includes(e.class)).length,
  };
}

/**
 * The record: the last `days` complete UTC days before `now`, oldest first, each daySummary() of the
 * jobs this host's rows finished that day (ofHost against rowNames, as the 24 h numbers are). Today is
 * not in it: the 24 h window has today, and a day is added once it is over. A day with no file is a
 * day with no jobs. A file that is there and cannot be looked at or read throws, with nothing kept for
 * that day: a failed read is not a count of zero, and the next call reads the file again.
 *
 * `cache` (a Map the caller keeps between calls) holds each day's summary beside its file's size and
 * modification time and the row names it was read for, so a tick reads a day's file again only when
 * a late line reached it or the host's rows changed; without one every call reads every file.
 */
export function dailyRecord(dir, rowNames, now = Date.now(), { days = RECORD_DAYS, cache = null } = {}) {
  const names = [...rowNames].sort().join(' ');
  const today = Date.parse(`${day(now)}T00:00:00Z`);
  const out = [], wanted = new Set();
  for (let i = days; i >= 1; i--) {
    const dayText = day(today - i * DAY_MS);
    const file = join(dir, `outcomes-${dayText}.jsonl`);
    let stamp = 'none';
    try { const st = statSync(file); stamp = `${st.size} ${st.mtimeMs}`; } catch (err) { if (err?.code !== 'ENOENT') throw err; /* no file: no jobs that day */ }
    wanted.add(dayText);
    const held = cache?.get(dayText);
    if (held && held.stamp === stamp && held.names === names) { out.push(held.summary); continue; }
    const summary = daySummary(dayText, stamp === 'none' ? [] : ofHost(readDay(file, dayText), rowNames));
    cache?.set(dayText, { stamp, names, summary });
    out.push(summary);
  }
  if (cache) for (const k of cache.keys()) if (!wanted.has(k)) cache.delete(k);
  return out;
}
