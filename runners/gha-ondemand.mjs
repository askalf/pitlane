#!/usr/bin/env node
// gha-ondemand: runs the ephemeral first-party runners only while there is work for them.
//
// Idle runner listeners each hold memory for as long as they run. This dispatcher
// keeps each repository-scoped ephemeral row (manifest mode `ephemeral`, scope repo:<owner>/<repo>,
// any owner the manifest names) stopped while nothing waits for it, and starts it when a job does:
//   - every POLL_SEC it lists each repository's queued and in-progress workflow runs and their
//     queued jobs (conditional requests: an unchanged list costs no rate limit), a few repositories
//     at a time; a repository whose listing fails neither starts nor parks a row that tick, and
//     the others go on;
//   - a queued job no idle running listener can take starts a stopped row whose labels cover the
//     job's labels;
//   - a running listener with no job (no Runner.Worker in its unit) for IDLE_MIN, with no queued
//     job it could take, is parked: its GitHub registration removed, marked in PARK_DIR, then
//     stopped. A registration GitHub lists busy, or whose removal it refuses, holds a job: that
//     row is kept (releaseRegistration). GitHub picks the listener a waiting job goes to, so no
//     idle listener that could be handed a queued job, or one a webhook has just announced, is
//     parked, however many of them idle beside it (offeredRows).
// The runner units are unchanged: each still takes one job and is restarted by systemd
// (Restart=always), so a listener that just finished is idle again and parks after IDLE_MIN.
// The host's runner watchdog reads PARK_DIR and leaves a parked unit alone instead of starting it again. A pool
// row parks itself from its mint step (the mark, then the exit its unit's ExecCondition= reads as
// "not this time"); its mark is this dispatcher's to clear, at the row's next start (clearedMarks).
// Org-scoped rows (the OSS pools) are not managed here: their jobs come from many repositories.
// Each tick still reads their units and lists them in dispatcher.json as `watched` (watchedRows), so
// a reader of the state files sees every row the supervisor watches, not only the ones this dispatcher moves.
//
// Pool rows (scope pool:<owner>, docs/pools.md) belong to no repository. askalf is a User account,
// so GitHub offers it no runner group a warm listener could serve every repository from; a row is
// registered to one repository at a time, and the pool decides which one at each start. A queued
// job that no row of its repository can take now (none idle, none stopped) is written as an entry in
// POOL_QUEUE (<job id>: "repo:<owner>/<name> <labels>") and a stopped pool row is started; the mint
// step claims the oldest entry, registers for that repository with the job's labels, and takes the
// job. Without the pool, a repository with only a few rows of its own waits in the queue while rows
// registered to other repositories idle. A verified webhook kick carries
// the job, so the pool start happens before the next listing (kickPlan).
//
// With HOOK_SECRET set, a loopback server (HOOK_PORT, default 7311, path /pitlane) takes GitHub's
// workflow_job webhook: a queued self-hosted job ticks at once instead of waiting out POLL_SEC.
// The poll stays as the backstop. Delivery: the tunnel routes a path to 127.0.0.1:HOOK_PORT.
//
// A started job's queue wait comes with its `in_progress` delivery. The listing carries the same two
// times for every job it shows in progress, so each page of a run's jobs records the ones no delivery
// has (jobRecorder in pitlane-waits.mjs, once per job id): an install no delivery reaches still gets
// the wait of each job a listing shows in progress. A job shorter than POLL_SEC could end between two
// listings, so the dispatcher also reads its rows' cgroups every JOB_WATCH_MS and ticks when one takes
// a job (busyUnits). GitHub's listings show a started job some seconds after it starts, so the job a
// repository row took is also looked for by its runner's registration, in the repository's newest
// runs, until it is found, finished or not (unseenJobs, findUnseen): a job that ends before any
// listing shows it in progress still gets its wait and its outcome.
// How a job ended comes with its `completed` delivery. For a repository no delivery comes from, the
// dispatcher asks GitHub for the jobs its rows have let go, one request a job (recordEnded), started
// by a tick and never waited for by one.
// Both hold for a repository until the first delivery for a self-hosted job of it (queued, started
// or finished): from then on its deliveries bring both. A ping, or a delivery for a job on a hosted
// runner, changes nothing, and neither does a delivery from another repository.
//
// MODE=dry (the default) logs every start and park it would make and changes nothing. MODE=on acts.
// WARM names rows kept running whatever the queue says (comma-separated).
// EXEC_CAP (0, off, by default) is how many exec-tier rows may hold a job slot at once across every
// repository, so a burst of pushes queues behind the cap instead of running every job at once on the host's few CPUs.
// REDLINE_CAP is the same limit for the Redline review rows (read tier, label `redline`), counted apart
// from the exec rows: reviews wait for a model, not a CPU, so many can run at once, but each holds a runner,
// a checkout and a node process in gha-read.slice, which has a few GB. Unset (or not a number) it is
// DEFAULT_REDLINE_CAP, sized from that slice's memory limit, so the dispatcher never runs the review rows
// uncapped; `0` is the one way to turn it off. A Redline row is never kept warm (WARM does not apply to
// them): every running review listener, busy or idle, holds a slot. Other read-tier rows (the fleet status
// rows) are under neither cap.
// The GitHub token is the runner GitHub App's installation token for each repository's owner
// (gha-app-token.sh), whose calls count against the App's own budget; where the App has none, it is
// the host's GitHub token (its token file), shared with other GitHub pollers on the host. Either is
// sent as a header only. Runs as root (it starts and stops units).
//
// Every tick ends by writing its view to /run/askalf/pitlane/dispatcher.json (stateDoc): each managed
// row with what its unit read and what the tick did to it, each queued job and whether it went to
// the pool, the knobs, the token budget, the last hour of starts, parks and kicks, and what the box
// runs (deployRecord: the installed pitlane commit, this process's start, whether its code on disk is
// newer than that start). A reader of the state files draws its grid from this file; without it the only trace of a start or a park is
// a journal line, and a pool unit that ended failed would be visible nowhere.

import { kickServer, makeWaker, startedJob } from './pitlane-kick.mjs';
import { oomRowsFromKernel, oomWindow, outcomeOf, recordOutcome, withOomKill } from './pitlane-outcomes.mjs';
import { RECORD_KEEP_MS, jobRecorder, makePrivate, ownJobRecords, privateDir, readerGid, registrationOf, writePrivate } from './pitlane-waits.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** One template per account; keep in step with pool_of/template_for in gha-runners-apply.sh and the host's runner watchdog. */
export function unitFor(user, name) {
  if (user === 'gha-oss-read') return `gha-ephemeral-read@${name}.service`;
  if (user === 'gha-oss-write') return `gha-ephemeral-write@${name}.service`;
  if (user === 'gha-redline') return `gha-ephemeral-redline@${name}.service`;
  if (user === 'gha-exec') return `gha-ephemeral-first-party@${name}.service`;
  if (user === 'root') return `gha-ephemeral-build@${name}.service`;
  return `gha-ephemeral@${name}.service`;
}

/** The scope shapes runner-config.mjs accepts, for any owner: repo:<owner>/<repo> and pool:<owner>. */
export const REPO_SCOPE = /^repo:([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)$/;
export const POOL_SCOPE = /^pool:([A-Za-z0-9-]+)$/;

/**
 * The manifest rows this dispatcher manages: ephemeral, scoped to one repository (`repo`), or to the
 * pool of one owner's repositories (`pool`, with `repo` null: its labels come from the job it
 * claims). The owners are the ones the manifest names: none is built in, so a host that serves
 * another account or organization changes nothing here. Pure, exported for tests.
 */
export function managedRows(manifestText) {
  const rows = [];
  for (const line of manifestText.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== 7 || f[6] !== 'ephemeral') continue;
    const [name, scope, tier, user, , labels] = f;
    const m = REPO_SCOPE.exec(scope);
    const p = POOL_SCOPE.exec(scope);
    if (!m && !p) continue;
    rows.push({ name, repo: m ? m[1] : null, pool: p ? p[1] : null, tier, user, unit: unitFor(user, name), labels: labels.split(',').map((l) => l.toLowerCase()) });
  }
  return rows;
}

/**
 * The org-scoped ephemeral rows (scope org:<org>, the OSS pools): this dispatcher never starts or
 * parks them, it only reads their units for dispatcher.json. Pure, exported for tests.
 */
export function watchedRows(manifestText) {
  const rows = [];
  for (const line of manifestText.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== 7 || f[6] !== 'ephemeral') continue;
    const [name, scope, tier, user, , labels] = f;
    const m = /^org:([A-Za-z0-9-]+)$/.exec(scope);
    if (!m) continue;
    rows.push({ name, org: m[1], tier, user, unit: unitFor(user, name), labels: labels.split(',').map((l) => l.toLowerCase()) });
  }
  return rows;
}

/** Whether a row's labels cover every label a job asks for. */
/** Whether two repository names are one: GitHub's spelling and the manifest's can differ in case. */
const sameRepo = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const covers = (row, job) => job.labels.every((l) => row.labels.includes(String(l).toLowerCase()));

const isExec = (row) => row?.tier === 'exec';
/** A Redline review row: read tier, the `redline` label. The status rows and the pool are not. */
const isRedline = (row) => row?.tier === 'read' && Array.isArray(row.labels) && row.labels.includes('redline');
/**
 * The Redline ceiling when REDLINE_CAP is not set: gha-read.slice allows 3G (MemoryMax in gha-read.slice),
 * and a busy review row (runner listener, worker, the review's node process and its checkout) is taken as
 * REDLINE_ROW_MB of it, so 3072 / 350 = 8 rows. The figure is an estimate, not a measurement; the test
 * keeps the default inside the slice's limit if either number moves.
 */
export const REDLINE_ROW_MB = 350;
export const DEFAULT_REDLINE_CAP = 8;
/** The cap class a row's job slot is counted in, or null for a row no cap counts. */
const capClass = (row) => (isExec(row) ? 'exec' : isRedline(row) ? 'redline' : null);
const isPool = (row) => Boolean(row?.pool);
/**
 * The pool rows that may serve a job: those of its repository's owner, for a job one of the
 * repository's plain exec rows covers. A job no row of the repository runs is not the pool's to
 * guess at, and a lane's jobs (label <repo>-fix for the fix lane, <repo>-review for the review
 * lane, <repo>-buildlane for the build lane) stay on that lane's rows: those are the only rows in
 * the group that reads the lane's key (docs/isolation.md, Key files), so a pool job, which may come
 * from any repository, never can. A build-lane row also has the run account its commands need
 * (docs/run-accounts.md), which a pool row does not.
 * A Dependabot job (label <repo>-deps) stays on its row the other way round: it runs a new
 * dependency's code, and a pool row goes on to serve other repositories' jobs, secrets included.
 * A row that carries the label no-pool is never a plain exec row, so a job that only such rows cover,
 * whatever labels it asks for, waits for one of them: a pool row keeps its own tool cache from one job
 * to the next, whichever repository each came from, so its cache may hold what another repository's
 * pull request wrote there, and a no-pool row runs jobs with secrets that must not read it. The
 * manifest says which rows carry it.
 * A job that asks for a label ending -solo runs only on the rows that carry that label, never the
 * pool: it is a job whose memory peak is most of gha-exec.slice, so two of it must never run at once,
 * and its own rows decide how many can. A row carrying a -solo label still serves its other labels'
 * jobs, and those still reach the pool.
 */
const LANE_LABEL = /-(fix|review|deps|buildlane)$/;
const SOLO_LABEL = /-solo$/;
const NO_POOL_LABEL = 'no-pool';
const poolFor = (rows, job) => {
  if (job.labels.some((l) => SOLO_LABEL.test(String(l).toLowerCase()))) return [];
  const plain = rows.some((r) => sameRepo(r.repo, job.repo) && isExec(r) && covers(r, job) && !r.labels.some((l) => LANE_LABEL.test(l) || l === NO_POOL_LABEL));
  return plain ? rows.filter((r) => isPool(r) && sameRepo(r.pool, job.repo.split('/')[0])) : [];
};
/**
 * The running idle listeners GitHub may hand one of `jobs` to at any moment: a row of the job's
 * repository whose labels cover it, and a pool row registered for that repository with labels that
 * cover it. A pool row registers with the labels of the job it claimed, not with every label the
 * pool serves, so its claim's labels are the ones read (`claimedLabels`); a claim whose labels are
 * not known covers nothing, and the row parks as it would with no job waiting. GitHub chooses among
 * these listeners, not the dispatcher, and it has chosen by the time a job is listed or announced:
 * a listener stopped then may be the one that was given the job, and the job waits out GitHub's
 * hand-back, about 75 s, beside the listeners that were kept. So none of these is parked while the
 * job waits. Repository names are compared without case: a webhook spells one as GitHub does, the
 * manifest as it was typed. Pure, exported for tests.
 */
export function offeredRows(rows, state, jobs) {
  const out = new Set();
  for (const job of jobs) {
    const repo = String(job.repo).toLowerCase();
    const asked = job.labels.map((l) => String(l).toLowerCase());
    for (const r of rows) {
      const s = state[r.name];
      if (!s?.active || s.busy) continue;
      const has = isPool(r) ? (sameRepo(s.claimed, repo) ? s.claimedLabels ?? [] : []) : (sameRepo(r.repo, repo) ? r.labels : []);
      if (has.length && asked.every((l) => has.includes(l))) out.add(r.name);
    }
  }
  return out;
}

/**
 * How long a job a webhook announced counts as waiting when no listing shows it: a listing can lag a
 * delivery by a few seconds (the pool queue keeps an unlisted entry as long, syncQueue).
 */
export const KICK_KEEP_MS = 15000;
/**
 * The jobs announced in the last `keepMs`, from `kicks` (job id to { job, at }); older ones are
 * dropped from the map. A job that has started since stays until it is that old: it keeps a
 * listener from parking for one more look, and starts nothing. Exported for tests.
 */
export function recentKicks(kicks, now, keepMs = KICK_KEEP_MS) {
  const out = [];
  for (const [id, k] of kicks) {
    if (now - k.at >= keepMs) kicks.delete(id); else out.push(k.job);
  }
  return out;
}

/**
 * What a tick's parks came to, for the starts that waited for them. `kept` is the rows a park left
 * running (a job reached them, or one was announced for them); each still holds its slot. The slots
 * the other exec room parks freed first pay off the load that was above the cap before them
 * (`excess`), and what is left over is the plan's budget for `afterPark`, taken in the order planned.
 * A kept park costs a start only when the parks that went through do not cover it: a kick can have
 * started one of these rows itself meanwhile, in a slot one of them freed. A job whose start
 * is left is still queued, and the next tick plans it against what is running then.
 *
 * The parks take time (each asks GitHub twice), and a webhook kick can start a row of its own
 * meanwhile, in a slot a park has just freed. The kick charged that start to `load`, the exec load
 * the kick path counts (the rows parked here still in it), so a start is made only while `cap` has
 * room beside it: the plan's budget and the room there is now, whichever is less. With no `cap`
 * (0) only the plan's budget counts.
 *
 * `active(name)` says a row of `afterPark` is running already: a kick started that very row while
 * the parks were out. It is neither started again nor counted as waiting; it keeps its place in the
 * plan's budget, and its slot is in `load` already.
 *   begin  the rows to start now
 *   waits  the rows whose start is left for the next tick: their jobs wait on the cap
 *   done   the plan as it was carried out, for the state file: `held` (and `heldBy.exec`, when the
 *          plan has it) counts those jobs, `start` is without those rows, `park` and `room`
 *          without the kept ones
 * Pure, exported for tests.
 */
export function afterParks(rows, decided, kept, { active = () => false, load = 0, cap = 0 } = {}) {
  const byName = new Map(rows.map((r) => [r.name, r]));
  const freed = decided.room.filter((n) => !kept.has(n) && isExec(byName.get(n))).length;
  let budget = Math.max(0, freed - (decided.excess ?? 0));
  let room = cap > 0 ? cap - (load - freed) : Number.POSITIVE_INFINITY;
  const begin = [];
  const waits = [];
  for (const name of decided.afterPark ?? []) {
    if (active(name)) { budget -= 1; continue; }
    if (budget > 0 && room > 0) { begin.push(name); budget -= 1; room -= 1; } else waits.push(name);
  }
  const done = {
    ...decided,
    held: decided.held + waits.length,
    ...(decided.heldBy ? { heldBy: { ...decided.heldBy, exec: decided.heldBy.exec + waits.length } } : {}),
    start: decided.start.filter((n) => !waits.includes(n)),
    park: decided.park.filter((n) => !kept.has(n)),
    room: decided.room.filter((n) => !kept.has(n)),
  };
  return { begin, waits, done };
}

/**
 * The exec load the kick path counts from a tick's view (`state`, after the tick's starts): every
 * running exec row but an idle warm one, unless the plan gave that one a listed job (`warmTook`, the
 * names of those rows). They hold a slot the unit readings do not show yet; without them a kick, or a
 * start that waited for a park, was given the slot a second time. A row is one slot, whether it is
 * busy, promised, given a listed job or all of them. Pure, exported for tests.
 */
export function execLoad(rows, state, warm, warmTook = []) {
  return rows.filter((r) => isExec(r) && state[r.name]?.active && (state[r.name]?.busy || !warm.includes(r.name) || warmTook.includes(r.name))).length;
}

/** The view with the row `name` started: running, with no job yet; a pool row started for a job carries its repository. */
export function rowStarted(state, name, claimed = null) {
  return { ...state, [name]: { ...state[name], active: true, busy: false, idleSince: null, ...(claimed ? { claimed } : {}) } };
}

/**
 * A kick's promise: the row its decision gave the job, kept by job id from the delivery until the
 * job is seen to have a runner. The view a kick reads comes from a tick's listing and unit
 * readings, and neither shows a job on its way: the listing can miss a job announced while it was
 * out, and the row reads idle until its worker starts.
 *
 * `promises` maps a job id to { job, take, start, queue, at }: the row taken, whether the kick started
 * it, whether it was routed to the pool, and when. A promise ends:
 *  - `keepMs` after the delivery (`at`), the time a kick is kept (the dispatcher sets a timer for it, and
 *    a kick and a tick look for themselves). A later delivery of the same job does not renew it;
 *  - when the job is seen in progress, on that row or any other: at a tick (`running`: the ids a
 *    listing shows in progress), or at the job's in_progress delivery or completed one;
 *  - at a tick whose view (`state`, one entry for each managed row) shows its row busy, since it
 *    has a job, this one or another, and is counted as it reads; or do not have the row at all, since
 *    the manifest dropped it and the job is planned again; or show a row down that the kick took for an
 *    idle listener. That one was parked after the tick the kick read, or parked itself, and nothing
 *    starts it while it is promised. A row the kick started can read stopped a moment longer.
 * Ends the ones that are over, in place. Exported for tests.
 */
export function endPromises(promises, { now, state = null, running = new Set(), keepMs = KICK_KEEP_MS }) {
  for (const [id, p] of promises) {
    const row = state?.[p.take];
    if (now - p.at >= keepMs || running.has(id) || (state && (!row || row.busy || (!row.active && !p.start)))) promises.delete(id);
  }
}

/**
 * A view with the row of each job a delivery says a runner has (`started`, job id to { at, runner })
 * running and busy. The delivery can come before the row's worker is seen, and a view made from the
 * unit readings alone would have the row idle and its slot free. The runner is the one GitHub picked,
 * whichever row a kick or a tick had in mind. An ended job has no `runner` here, and one that is no
 * row of the view changes nothing. Pure, exported for tests.
 */
export function runningView(state, started) {
  let view = state;
  for (const { runner } of started.values()) {
    if (view[runner]) view = { ...view, [runner]: { ...view[runner], active: true, busy: true, idleSince: null } };
  }
  return view;
}

/**
 * A view with each promised row running and busy (`promised`). A tick plans on its unit readings
 * seen this way: such a row is given to no other job and holds its slot. The readings themselves
 * are not changed: the state file shows what the units read. Pure, exported for tests.
 */
export function promisedView(state, promises) {
  let view = state;
  for (const p of promises.values()) view = promised(view, { take: p.take, queue: p.queue }, p.job.repo);
  return view;
}

/**
 * The kick path's view as it is now: what the last tick left (`last`: its rows, its readings after
 * its starts and the kicks' (`state`), and `warmTook`, as execLoad takes it) with the jobs that have
 * started (runningView) and the promises on it, and the exec and review slots in use in it. It is
 * worked out each time it is read, so a promise that ends leaves the view at once, and what a delivery
 * said outlasts a tick that read the units too early to see it. Pure, exported for tests.
 */
export function kickView(last, promises, warm, started = new Map()) {
  const state = promisedView(runningView(last.state, started), promises);
  return { state, load: execLoad(last.rows, state, warm, last.warmTook), redlineLoad: last.rows.filter((r) => isRedline(r) && state[r.name]?.active).length };
}

/**
 * One kick against the kick path's view (`last` as kickView takes it, with `listed`, the ids of the
 * jobs the tick planned or its listing showed in progress). Null when the job is decided already: the
 * tick gave it its row and counted its slot, an earlier delivery of it holds a promise, or a delivery
 * said a runner has it (`started`): one job takes one row and one slot. Otherwise kickPlan's answer (`fast`), the row it took
 * (`row`), and the state to keep (`state`): a row it starts is running from here on, whatever
 * becomes of the promise. Pure, exported for tests.
 */
export function kickStep(last, job, { execCap = 0, redlineCap = 0, warm = [], promises = new Map(), started = new Map() } = {}) {
  if (last.listed?.has(job.id) || promises.has(job.id) || started.has(job.id)) return null;
  const view = kickView(last, promises, warm, started);
  const fast = kickPlan(last.rows, view.state, job, { execCap, load: view.load, redlineCap, redlineLoad: view.redlineLoad });
  return {
    fast,
    row: last.rows.find((r) => r.name === fast.take) ?? null,
    state: fast.start ? rowStarted(last.state, fast.start, fast.queue ? job.repo : null) : last.state,
  };
}

/** A job that ended, or a promise that did, wakes the dispatcher when jobs wait on a cap: the slot it held is theirs. */
export const wakesOnEnd = (held) => held > 0;

/** The rows with only the first `max` pool rows (manifest order) kept: the roll-in knob (POOL_MAX); null keeps all, 0 turns the pool off. */
export function limitPool(rows, max) {
  if (max == null) return rows;
  let n = 0;
  return rows.filter((r) => !isPool(r) || n++ < max);
}

/**
 * The decisions for one tick. `state` maps a row name to { active, busy, idleSince } (idleSince:
 * when it was first seen running with no job, else null); `queued` is the queued jobs as
 * { repo, labels }. Each queued job is taken by an idle running listener that covers it if there is
 * one, else by a stopped row that covers it, which is started. A running listener idle for idleMs,
 * not kept warm, that no queued job could use is parked; a stopped warm row is started. A row named
 * in `hold` is never parked: its repository's listing failed this tick, so a job GitHub has just
 * handed it is not known.
 *
 * "Could use" is every idle listener GitHub may give a waiting job to (offeredRows), not only the one
 * counted here as taking it: with two idle listeners for one job, GitHub picks. `expected` is the
 * jobs a webhook announced that the listing may not show yet; they keep a listener from parking as a
 * queued job does and are otherwise not read: they start nothing and take no row, since the kick
 * that announced them has done both (kickPlan).
 *
 * `afterPark` names the exec starts that spend a slot a room park frees. The host starts them after
 * the parks, one for each slot the parks did free (`afterParks`): a start made before its park, as
 * all were, put the host one over the exec cap whenever the park left its listener running.
 * `excess` is the exec load above the cap before those parks, which they pay off before any start.
 * `warmTook` names the warm idle exec rows given a listed job: each holds a slot from now, which
 * the unit readings do not show until the job has reached it (`execLoad`).
 *
 * With `execCap` above 0, no start takes the exec-tier rows holding a slot (running with a job, or
 * running idle and not warm) past execCap. A job that would need one more waits (counted in `held`).
 * While jobs wait, an idle exec listener no queued job can use, not warm and idle for pressureIdleMs,
 * is parked at once to make room (also listed in `room`). When a job still waits and such a listener is
 * short of that time, or starting, `soon` asks the host for another tick in a few seconds: with no job
 * ending meanwhile the next would be the poll, long after the slot could be free. An idle warm listener holds no slot until
 * it takes a job, so the warm exec rows can carry the count past the cap by at most their number.
 * `redlineCap` is a target kept each tick, not a hard ceiling: GitHub gives an idle listener a job on its own, between
 * ticks. Review rows are started only below it, so they stay at or under it in steady state; idle review listeners
 * above it (the cap lowered, or the rows started together) are parked at once, and until that park a job can reach
 * one of them. It does the same for the Redline review rows, with its own count: a Redline row holds a
 * slot while it runs a job or idles unparked, a queued review waits when redlineCap are held, and an
 * idle Redline listener is parked at once to make room. The room is not counted free in the same answer:
 * the park comes first and the review's row starts in a later tick that finds the listener gone, so the
 * cap is never passed while the actions of one tick are applied. `heldBy` says how many of `held` waited on each.
 *
 * A job that no row of its repository can take now (none idle, none stopped: all busy, or already
 * given to an earlier job this tick) goes to the pool, when pool rows of its owner exist: it is
 * listed in `queue` (the host writes it as an entry for the mint step to claim), and a running idle
 * pool row registered for that repository (`state[name].claimed`, from the mint step's claim file),
 * or still minting with no claim yet, is counted as taking it; otherwise a stopped pool row is
 * started, under the exec cap like any exec row. A pool row idle for poolIdleMs is parked: its
 * registration serves one repository, and the pool's worth is being free for the next. Pool rows
 * are never warm. Pure, exported for tests.
 */
export const POOL_IDLE_MS = 45000;
/** How long an idle exec listener no waiting job can use keeps its slot while jobs wait on the exec cap. */
export const PRESSURE_IDLE_MS = 10000;
export function plan(rows, state, queued, { now, idleMs, warm: warmAsked = [], hold = [], execCap = 0, redlineCap = 0, pressureIdleMs = PRESSURE_IDLE_MS, poolIdleMs = POOL_IDLE_MS, expected = [] }) {
  const offered = offeredRows(rows, state, [...queued, ...expected]);
  const start = [];
  const park = [];
  const room = [];
  const queue = [];
  // The exec starts that use a slot a room park frees (`afterPark`).
  const afterPark = [];
  const freed = { exec: 0, redline: 0 };
  let excess = 0;
  let soon = false;
  // The warm idle exec rows given a listed job, by name: slot holders the units do not show yet (`warmTook`).
  const warmTook = [];
  const byName = new Map(rows.map((r) => [r.name, r]));
  // A Redline row is never warm: a warm idle listener is not counted as holding a slot, which would let
  // the cap be passed by the warm rows, so the name is ignored and the row parks like any other when idle.
  const warm = warmAsked.filter((n) => !isRedline(byName.get(n)));
  const free = new Set(rows.filter((r) => state[r.name]?.active && !state[r.name]?.busy).map((r) => r.name));
  // A row the supervisor holds after a crash loop is never started from here, warm or not.
  const stopped = new Set(rows.filter((r) => !state[r.name]?.active && !state[r.name]?.held).map((r) => r.name));
  const caps = { exec: execCap, redline: redlineCap };
  // The class a row's slot is counted in, only while that class has a cap.
  const capped = (row) => { const c = capClass(row); return c && caps[c] > 0 ? c : null; };
  const loads = { exec: 0, redline: 0 };
  for (const r of rows) {
    const c = capClass(r);
    if (c && state[r.name]?.active && (state[r.name]?.busy || !warm.includes(r.name))) loads[c] += 1;
  }
  const idleFor = (name) => {
    const since = state[name]?.idleSince;
    return since === null || since === undefined ? -1 : now - since;
  };
  // A warm row is kept running: one found stopped (parked before it was named warm) is started.
  for (const name of warm) {
    if (stopped.delete(name)) start.push(name);
  }
  // The stopped row to start, the first in manifest order; one whose unit systemd holds failed
  // comes last, so a pool row that will not start (it failed after a job) does not take
  // every pool start while the others sit stopped. It is still tried once nothing else is left:
  // startUnit resets it, and a start that works ends the failed state.
  const firstStopped = (cands) => cands.find((r) => stopped.has(r.name) && state[r.name]?.raw !== 'failed') ?? cands.find((r) => stopped.has(r.name));
  const waiting = [];
  // Review rows with a job: an idle review listener takes a review only while fewer than redlineCap have one,
  // so listeners left running past a lowered cap cannot carry more reviews than the cap allows.
  let busyRedline = rows.filter((r) => isRedline(r) && state[r.name]?.active && state[r.name]?.busy).length;
  const overRedline = (r) => isRedline(r) && redlineCap > 0 && busyRedline >= redlineCap;
  for (const job of queued) {
    const fits = rows.filter((r) => r.repo === job.repo && covers(r, job));
    const idle = fits.find((r) => free.has(r.name) && !overRedline(r));
    if (!idle && fits.some((r) => free.has(r.name))) {
      // An idle review listener the cap will not hand this review: the review waits on the cap, with or
      // without a stopped row to start, and the excess idle listener is parked below before GitHub gives it a job.
      waiting.push({ cls: 'redline', candidates: fits });
      continue;
    }
    if (idle) {
      free.delete(idle.name);
      if (isRedline(idle)) busyRedline += 1;
      if (capClass(idle) && warm.includes(idle.name)) {
        loads[capClass(idle)] += 1;
        if (capClass(idle) === 'exec') warmTook.push(idle.name);
      }
      continue;
    }
    let off = firstStopped(fits);
    let candidates = fits;
    if (!off) {
      const pool = poolFor(rows, job);
      if (!pool.length) continue;
      queue.push(job);
      const ready = pool.find((r) => free.has(r.name) && (!state[r.name]?.claimed || sameRepo(state[r.name].claimed, job.repo)));
      if (ready) {
        free.delete(ready.name);
        continue;
      }
      off = firstStopped(pool);
      if (!off) continue;
      candidates = pool;
    }
    // Under the cap, exec starts are decided after the room-making parks below, in queue order.
    const cls = capped(off);
    if (cls) {
      waiting.push({ cls, candidates });
      continue;
    }
    stopped.delete(off.name);
    start.push(off.name);
  }
  for (const cls of ['exec', 'redline']) {
    if (!(caps[cls] > 0)) continue;
    // Redline slots can be over the cap (listeners started before it was lowered, or the rows started together), and
    // then the excess is parked whether or not a review waits (waiting is zero, left is negative), and a waiting review
    // needs it parked as well as its own slot; the exec count has always been clamped at zero.
    const left = cls === 'redline' ? caps[cls] - loads[cls] : Math.max(0, caps[cls] - loads[cls]);
    // An exec slot is made for a start, not for a job: two jobs can wait for one stopped row, taken here as the starts
    // below take them, and a listener parked for the second would free a slot nothing uses.
    let asked = waiting.filter((w) => w.cls === cls).length;
    if (cls === 'exec') {
      const taken = new Set();
      for (const w of waiting) if (w.cls === cls) taken.add(firstStopped(w.candidates.filter((r) => !taken.has(r.name)))?.name);
      taken.delete(undefined);
      asked = taken.size;
    }
    const short = asked - left;
    if (short <= 0) continue;
    // Exec listeners above the cap already (a warm row took a job, the cap was lowered): the first parks
    // only bring the load back to the cap and pay for no start (`excess`), so there is one more to park for each.
    if (cls === 'exec') excess = Math.max(0, loads[cls] - caps[cls]);
    const wanted = cls === 'exec' ? short + excess : short;
    // An idle review listener is parked as soon as a review waits on the cap: it is registered with GitHub, which
    // would give it the job; an idle exec listener gets pressureIdleMs first, as it always has, and is left
    // alone while a waiting job may be handed to it (offered). The review cap keeps its park: it is there to
    // stop GitHub giving a review to a listener above the cap.
    const unused = [...free].filter((name) => capClass(byName.get(name)) === cls && !warm.includes(name) && !hold.includes(name) && (cls === 'redline' || !offered.has(name)));
    const spare = unused
      .filter((name) => idleFor(name) >= (cls === 'redline' ? 0 : pressureIdleMs))
      .sort((a, b) => idleFor(b) - idleFor(a))
      .slice(0, wanted);
    // -1 is a listener not up yet; one parked in a dry run has been idle since Infinity, and is not waited for.
    if (cls === 'exec' && spare.length < wanted) soon = unused.some((name) => !spare.includes(name) && idleFor(name) >= -1);
    for (const name of spare) {
      free.delete(name);
      park.push(name);
      room.push(name);
      // An exec listener's slot is free once it is chosen (as it always was), and the start that takes it is
      // named in `afterPark`: the host makes it after the park, and not at all when the park left the listener
      // running. A review listener's is not until the park has happened: the host stops it after this answer,
      // may find it busy and keep it, and a unit that is stopping still counts as running, so a replacement
      // waits for a later tick that sees it gone (`held`).
      if (cls !== 'redline') { loads[cls] -= 1; freed[cls] += 1; }
    }
  }
  let held = 0;
  const heldBy = { exec: 0, redline: 0 };
  for (const { cls, candidates: fits } of waiting) {
    const off = firstStopped(fits);
    if (!off) {
      // Nothing to start: a review the cap turned away from an idle listener is still held, so the finish of a
      // running review wakes the dispatcher.
      if (loads[cls] >= caps[cls]) {
        held += 1;
        heldBy[cls] += 1;
      }
      continue;
    }
    if (loads[cls] >= caps[cls]) {
      held += 1;
      heldBy[cls] += 1;
      continue;
    }
    // Above what was free before the room parks: this start spends a slot one of them frees.
    if (loads[cls] >= caps[cls] - freed[cls]) afterPark.push(off.name);
    stopped.delete(off.name);
    start.push(off.name);
    loads[cls] += 1;
  }
  for (const name of free) {
    if (warm.includes(name) || hold.includes(name) || offered.has(name)) continue;
    if (idleFor(name) >= (isPool(byName.get(name)) ? poolIdleMs : idleMs)) park.push(name);
  }
  // heldBy only says anything with a redline cap; without one the answer has the shape it always had.
  // afterPark is there only when a start waits on a park, excess only when those parks have a load above the cap to pay off
  // first, warmTook only when a warm exec row was given a listed job, soon only when a slot is about to be free.
  return { start, park, room, held, ...(redlineCap > 0 ? { heldBy } : {}), queue, ...(afterPark.length ? { afterPark } : {}), ...(afterPark.length && excess ? { excess } : {}), ...(warmTook.length ? { warmTook } : {}), ...(soon ? { soon } : {}) };
}

/**
 * What a verified kick does before the next listing, from the last tick's view and the kicks since,
 * in the order the tick's plan uses: the job is taken by a running idle row of its repository that
 * covers it (GitHub hands it the job within seconds), else by a stopped one, which is started, else
 * it is an entry for the pool (`queue`) and a running idle pool row registered for that repository,
 * or minting with no claim yet, takes it, else a stopped pool row is started. An exec start waits at
 * the exec cap; the tick that follows takes it. `take` names the row counted for the job: the host
 * marks it promised (`promised`), so the next kick of the same burst does not count it again.
 *
 * A kick looks at the repository's own rows as well as the pool: in a burst, every kick would
 * otherwise see the same warm idle row of the repository and do nothing, so the burst's other jobs
 * would wait for the next listing, a few per tick. Pure, exported for tests.
 */
export function kickPlan(rows, state, job, { execCap = 0, load = 0, redlineCap = 0, redlineLoad = 0 } = {}) {
  const idle = (r) => state[r.name]?.active && !state[r.name]?.busy;
  // As in plan: a held row is never a candidate, and a stopped row whose unit systemd holds failed
  // comes last, still tried when it is the only one.
  const stopped = (cands) => {
    const off = cands.filter((r) => !state[r.name]?.active && !state[r.name]?.held);
    return off.find((r) => state[r.name]?.raw !== 'failed') ?? off[0];
  };
  const capped = (r) => {
    const c = capClass(r);
    return c === 'exec' ? execCap > 0 && load >= execCap : c === 'redline' ? redlineCap > 0 && redlineLoad >= redlineCap : false;
  };
  const fits = rows.filter((r) => sameRepo(r.repo, job.repo) && covers(r, job));
  // As in plan: an idle review listener takes a review only while fewer than redlineCap review rows have a job.
  const busyRedline = rows.filter((r) => isRedline(r) && state[r.name]?.active && state[r.name]?.busy).length;
  const mine = fits.find((r) => idle(r) && !(isRedline(r) && redlineCap > 0 && busyRedline >= redlineCap));
  if (mine) return { queue: false, start: null, take: mine.name };
  const own = stopped(fits);
  if (own) return capped(own) ? { queue: false, start: null, take: null } : { queue: false, start: own.name, take: own.name };
  const pool = poolFor(rows, job);
  if (!pool.length) return { queue: false, start: null, take: null };
  const ready = pool.find((r) => idle(r) && (!state[r.name]?.claimed || sameRepo(state[r.name].claimed, job.repo)));
  if (ready) return { queue: true, start: null, take: ready.name };
  const off = stopped(pool);
  if (!off || capped(off)) return { queue: true, start: null, take: null };
  return { queue: true, start: off.name, take: off.name };
}

/**
 * The last tick's view after a kick's plan: the row it took is promised to that job (running, and
 * counted busy until the next tick's view replaces this one), and a pool row carries the repository
 * it was taken for. Pure, exported for tests.
 */
export function promised(state, fast, repo) {
  if (!fast.take) return state;
  return { ...state, [fast.take]: { ...state[fast.take], active: true, busy: true, idleSince: null, ...(fast.queue ? { claimed: repo } : {}) } };
}

/**
 * The pool queue on disk: one entry per job routed to the pool, named by job id, holding
 * "repo:<owner>/<name> <labels>" for the mint step to claim (it renames the entry to .<row>, its
 * claim file, which `claimOf` reads). An entry for a job this tick did not route (taken, done,
 * cancelled, or given to a row of its own) is removed once it is 15 s old: a kick writes an entry
 * before the listing confirms the job, and a listing can lag a delivery by a few seconds. An entry
 * whose id is in `kept` stays as it is, and is not written when it is not there: a row claimed it.
 * Exported for tests.
 */
export function syncQueue(dir, routed, now = Date.now(), kept = []) {
  const keep = new Set([...kept].map(String));
  for (const job of routed) {
    if (!Number.isInteger(job.id) || job.id <= 0) continue;
    keep.add(String(job.id));
    try {
      writeFileSync(join(dir, String(job.id)), `repo:${job.repo} ${job.labels.join(',')}\n`, { flag: 'wx', mode: 0o600 });
    } catch { /* already written, by a kick or an earlier tick */ }
  }
  for (const f of readdirSync(dir)) {
    if (f.startsWith('.') || keep.has(f)) continue;
    try {
      if (now - statSync(join(dir, f)).mtimeMs > 15000) rmSync(join(dir, f), { force: true });
    } catch { /* claimed meanwhile */ }
  }
}

/** The inode of a file in the pool queue, or null when it is not there. A claim renames an entry, which keeps it. */
export function entryIno(dir, name) {
  try { return statSync(join(dir, name)).ino; } catch { return null; }
}

/**
 * Drops from `entered` (job id to { at, ino }: the entries the kicks wrote, when, and the inode) those
 * the pool queue may write again, should the plan route their jobs there. One that is still in the
 * queue has no need of it, and one a row claimed is not to be written while that row comes up for the
 * job, or a second row would register for it. Once the row has a job (GitHub can have given it another)
 * or is down, or has claimed another entry, the job needs an entry for the row that starts in its place.
 *
 * Rows claim while this looks. The queue is read before the claims, so an entry claimed in between
 * was seen in the queue. `status(row)` reads the row's unit, { active, busy }, and is asked after the
 * claims: a row claims only once its last job's worker is gone, so a worker seen then is of a job it
 * took after the claim. A listing, or a reading from before, can still show the last job.
 *
 * An entry whose inode was not read, claimed as it was written, is left alone; and none is kept past
 * `keepMs`. Exported for tests.
 */
export function endEntries(dir, entered, rows, status, { now, keepMs = KICK_KEEP_MS }) {
  const queued = new Set([...entered].filter(([id, { ino }]) => entryIno(dir, String(id)) === ino).map(([id]) => id));
  const claims = new Map(rows.filter(isPool).map((r) => [entryIno(dir, `.${r.name}`), r]));
  for (const [id, { at, ino }] of entered) {
    const holder = ino !== null && !queued.has(id) && claims.get(ino);
    const unit = holder && status(holder);
    const stays = ino === null || queued.has(id) || (unit && unit.active && !unit.busy);
    if (now - at >= keepMs || !stays) entered.delete(id);
  }
}

/** The repository a pool row's claim file names, or null (no claim yet, or the row has never run). */
export function claimOf(dir, name) {
  try {
    return /^repo:(\S+)/.exec(readFileSync(join(dir, `.${name}`), 'utf8'))?.[1] ?? null;
  } catch { return null; }
}

/**
 * The labels a pool row's claim file names, in lower case: the labels it registered with (the mint
 * step registers a pool row with its claimed job's labels). Null when there is no claim or it names none.
 */
export function claimLabels(dir, name) {
  try {
    const labels = /^repo:\S+[ \t]+(\S+)/.exec(readFileSync(join(dir, `.${name}`), 'utf8'))?.[1];
    return labels ? labels.toLowerCase().split(',').filter(Boolean) : null;
  } catch { return null; }
}

/**
 * The park marks a tick clears, before it parks anything (a unit parked now still reads active in
 * this snapshot): a managed repository row's, once its unit runs again (a start of this dispatcher's
 * own clears the mark first, so this is someone else's start). A pool row's mark stays whatever its
 * unit reads: the mint step writes it from inside a start that is ending (the unit reads activating
 * a moment longer), and a pool row past POOL_MAX is not in `rows` at all, parked by apply until the
 * dispatcher is given it. The mark of any other unit not managed here stays for the same reason
 * (the marks of the pool rows past POOL_MAX must not be cleared every tick, or the supervisor
 * counts those rows as down).
 */
export function clearedMarks(marks, rows, state) {
  return marks.filter((f) => {
    const r = rows.find((x) => x.unit === f);
    return Boolean(r) && !r.pool && ['active', 'activating'].includes(state[r.name]?.raw);
  });
}

/** Thrown when the token's hour is near its floor: the tick stops asking every repository, not just one. */
export class RateFloorError extends Error {}

/**
 * One run's self-hosted jobs as the tick uses them: `queued` waits for a runner, `taken` names the
 * runners holding a job, and `started` is the timing of each job in progress (startedJob), which the
 * listing records when no delivery has. Pure, exported for tests.
 */
export function jobsOf(repo, jobs) {
  const queued = [];
  const taken = [];
  const started = [];
  for (const j of jobs) {
    if (!(j.labels ?? []).includes('self-hosted')) continue;
    if (j.status === 'queued') queued.push({ id: j.id, repo, labels: j.labels });
    else if (j.status === 'in_progress' && j.runner_name) {
      taken.push(j.runner_name);
      const t = startedJob(repo, j);
      if (t) started.push(t);
    }
  }
  return { queued, taken, started };
}

/**
 * Each unit's cgroup, from `systemctl show -p Id,ControlGroup` over several units: one block per unit,
 * a blank line between them. A unit that is not running has no cgroup and is left out. Pure, exported for tests.
 */
export function cgroupsOf(show) {
  const out = new Map();
  for (const block of String(show ?? '').split(/\n\s*\n/)) {
    const id = /^Id=(.+)$/m.exec(block)?.[1]?.trim();
    const cg = /^ControlGroup=(.+)$/m.exec(block)?.[1]?.trim();
    if (id && cg) out.set(id, cg);
  }
  return out;
}

/**
 * Lists every repository's jobs through `fetchRepo`, at most `concurrency` at once, so one tick costs
 * about the slowest few repositories instead of all of them in a row. A repository that throws is
 * returned in `failed` with its message and the rest are still asked; a RateFloorError ends the
 * asking and marks the repositories not yet asked as failed with it. Exported for tests.
 */
export async function collectJobs(repos, fetchRepo, { concurrency = 4 } = {}) {
  const queued = [];
  const taken = new Set();
  const failed = new Map();
  let floor = null;
  let next = 0;
  async function worker() {
    while (next < repos.length) {
      const repo = repos[next++];
      if (floor) {
        failed.set(repo, floor.message);
        continue;
      }
      try {
        const j = await fetchRepo(repo);
        queued.push(...j.queued);
        for (const n of j.taken) taken.add(n);
      } catch (err) {
        failed.set(repo, err?.message ?? String(err));
        if (err instanceof RateFloorError) floor = err;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, repos.length)) }, worker));
  return { queued, taken, failed, floor };
}

// ---- the host side -------------------------------------------------------------------------

const env = process.env;
const MODE = env.MODE === 'on' ? 'on' : 'dry';
const POLL_SEC = Math.max(15, Number(env.POLL_SEC) || 30);
const IDLE_MIN = Math.max(2, Number(env.IDLE_MIN) || 10);
const WARM = String(env.WARM ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const EXEC_CAP = /^\d{1,3}$/.test(String(env.EXEC_CAP ?? '')) ? Number(env.EXEC_CAP) : 0;
// Unset, or anything but a whole number, is the default; only an explicit 0 turns the Redline cap off.
const REDLINE_CAP = /^\d{1,3}$/.test(String(env.REDLINE_CAP ?? '')) ? Number(env.REDLINE_CAP) : DEFAULT_REDLINE_CAP;
const POOL_MAX = /^\d{1,3}$/.test(String(env.POOL_MAX ?? '')) ? Number(env.POOL_MAX) : null;
const HOOK_SECRET = env.HOOK_SECRET || '';
const HOOK_PORT = /^\d{2,5}$/.test(String(env.HOOK_PORT ?? '')) ? Number(env.HOOK_PORT) : 7311;
/** How often the rows' cgroups are read for a job start, until a delivery ends the watch (main). */
const JOB_WATCH_MS = 1000;
/** How long a job a row took is looked for before a search that does not find it gives it up (unseenJobs). */
const UNSEEN_KEEP_MS = 600000;
/** How long after a row took a job it is looked for every JOB_WATCH_MS, while the row holds it (unseenJobs). */
const UNSEEN_SOON_MS = 30000;
/**
 * How long before a row was seen to take a job its run may last have changed on GitHub: the watch
 * sees the worker up to JOB_WATCH_MS after the job started, and the two clocks differ.
 */
const UNSEEN_SLACK_MS = 60000;
/**
 * How many requests above the rate floor the search for those jobs stops asking, by what its own
 * token has left: the ticks' listings share that token's hour, and the search must leave them
 * theirs.
 */
const UNSEEN_RATE_MARGIN = 200;
/** Where the units' cgroups are: the host's, or a stand-in for a test. */
const CGROUP_ROOT = env.CGROUP_ROOT || '/sys/fs/cgroup';
const MANIFEST = env.GHA_MANIFEST || '/etc/askalf/gha-runners.manifest';
const TOKEN_ENV = env.GHA_TOKEN_ENV || '/root/.askalf/.env';
export const PARK_DIR = env.PARK_DIR || '/run/askalf/gha-ondemand';

const log = (msg) => console.log(`gha-ondemand[${MODE}]: ${msg}`);

const APP_TOKEN = env.GHA_APP_TOKEN || '/opt/askalf/gha-app-token.sh';

// gha-app-token.sh, asked without blocking: a refresh that waits on GitHub (up to a minute and a
// half) must not stall the poll loop or the webhook server while it does.
const execFileText = (cmd, args, opts) => new Promise((resolve) => {
  execFile(cmd, args, opts, (err, stdout) => resolve(err ? '' : String(stdout).trim()));
});
const APP_TOKEN_MEMO_MS = 5 * 60 * 1000;
const appMemo = new Map();

/**
 * The runner App's installation token for `owner`, narrowed to actions=read on every repository (all
 * a tick does with it is list runs and jobs), or '' when it has none (not configured, not installed
 * there, or the mint failed). `ask` replaces that narrowing: a park asks for [<repo name>,
 * 'administration=write'], the one repository whose runner registration it removes. Each ask is kept
 * in memory apart for five minutes, the empty answer too, so a tick spawns nothing: the helper hands
 * out tokens with at least ten minutes left. `run` and `now` are injectable.
 */
export async function appToken(owner, { run = execFileText, now = Date.now, ask = ['-', 'actions=read'] } = {}) {
  const key = [owner, ...ask].join(' ');
  const memo = appMemo.get(key);
  if (memo && now() - memo.at < APP_TOKEN_MEMO_MS) return memo.tok;
  const tok = await run(APP_TOKEN, [owner, ...ask], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 90000 });
  appMemo.set(key, { tok, at: now() });
  return tok;
}

/**
 * The repository a row's runner is registered in: a repository row's own, a pool row's claimed one
 * (its claim file), or null when that is not known or not a repository name. Pure, exported for tests.
 */
export function registeredIn(row, state) {
  const repo = row.repo ?? state[row.name]?.claimed ?? null;
  return typeof repo === 'string' && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo) ? repo : null;
}

/**
 * Take a row's runner registration off GitHub before the row is stopped, so no job is handed to a
 * listener on its way down. A stopped listener is not gone for GitHub at once: a job queued from
 * just before a park to two seconds after it went to the stopping runner and waited out GitHub's
 * hand-back, about 70 s, while a warm listener of the same labels sat idle.
 * A registration GitHub lists busy, or whose removal it refuses with 422, holds a job the cgroup
 * does not show yet: that row is kept. The answer is 'released' (removed), 'gone' (no registration
 * of that name, or removed meanwhile), 'busy', or 'error' with `why` (the caller parks as before).
 * `keep` is asked after the listing, just before the removal: true leaves the registration where it
 * is and answers 'wanted' (a job the listener could be handed was announced while the listing was out).
 * The name is matched whole: pool-e1 is not pool-e10. `http` is injectable.
 */
export async function releaseRegistration(repo, name, tok, { http = fetch, keep = () => false } = {}) {
  const headers = { Authorization: `Bearer ${tok}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'askalf-gha-ondemand' };
  const call = (method, path) => http(`https://api.github.com/${path}`, { method, headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
  try {
    const list = await call('GET', `repos/${repo}/actions/runners?name=${encodeURIComponent(name)}&per_page=100`);
    if (!list.ok) return { outcome: 'error', why: `GitHub ${list.status} listing the runners of ${repo}` };
    const reg = ((await list.json())?.runners ?? []).find((r) => r.name === name);
    if (!reg) return { outcome: 'gone' };
    if (reg.busy) return { outcome: 'busy', id: reg.id };
    if (keep()) return { outcome: 'wanted', id: reg.id };
    const del = await call('DELETE', `repos/${repo}/actions/runners/${reg.id}`);
    if (del.status === 204) return { outcome: 'released', id: reg.id };
    if (del.status === 404) return { outcome: 'gone', id: reg.id };
    if (del.status === 422) return { outcome: 'busy', id: reg.id };
    return { outcome: 'error', id: reg.id, why: `GitHub ${del.status} removing runner ${reg.id} from ${repo}` };
  } catch (err) {
    return { outcome: 'error', why: String(err?.message ?? err) };
  }
}

/** Each repository's owner mapped to the token its requests use: the App's when it has one, else `fallback`. */
export async function tokensByOwner(repos, fallback, app = appToken) {
  const owners = [...new Set(repos.map((r) => r.split('/')[0]))];
  return new Map(await Promise.all(owners.map(async (o) => {
    const t = await app(o);
    return [o, t ? { tok: t, source: 'app' } : { tok: fallback, source: 'GITHUB_TOKEN' }];
  })));
}

/**
 * GITHUB_TOKEN from a token file, or '' when the file is not there: a host whose runner App is
 * installed on every owner needs no such file, and the tick then names any owner that has neither.
 * Any other read error (a file root cannot read, a directory) is thrown. Exported for the supervisor
 * and the tests.
 */
export function fileToken(path, key = 'GITHUB_TOKEN') {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (err) { if (err?.code === 'ENOENT') return ''; throw err; }
  const line = text.split('\n').find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).replace(/^"|"$/g, '').trim() : '';
}

const token = () => fileToken(TOKEN_ENV);

// Below this many requests left on the token's hour, a tick stops asking: the token is shared with
// the host's other GitHub pollers, and a flood of new runs (each a jobs request no ETag can save) must not drain it.
const RATE_FLOOR = /^\d+$/.test(String(env.RATE_FLOOR ?? '')) ? Number(env.RATE_FLOOR) : 1500;
// On the App's token the hour is this process's and the mint step's alone (a small, steady rate), so the
// floor only has to leave the mint step room, not every caller of the account.
const APP_RATE_FLOOR = /^\d+$/.test(String(env.APP_RATE_FLOOR ?? '')) ? Number(env.APP_RATE_FLOOR) : 500;
let rateFloor = RATE_FLOOR;
let rateLeft = Infinity;
let rateReset = 0;   // when the token's hour starts over, epoch ms
const etags = new Map();
const cache = new Map();
/** A GET with If-None-Match: an unchanged answer (304) is served from the cache and costs no rate limit. */
async function gh(path, tok, keep = true, counts = true) {
  const headers = { Authorization: `Bearer ${tok}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'askalf-gha-ondemand' };
  if (keep && etags.has(path)) headers['If-None-Match'] = etags.get(path);
  const res = await fetch(`https://api.github.com/${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(20000) });
  // Read only when present: an error or secondary-limit answer can omit them, and Number(null) is 0.
  const num = (h) => (/^\d{1,12}$/.test(res.headers.get(h) ?? '') ? Number(res.headers.get(h)) : null);
  const left = num('x-ratelimit-remaining');
  const reset = num('x-ratelimit-reset');
  if (left !== null && reset !== null) {
    // A search's answer (counts false) is kept for its token alone: the balance the ticks stop at
    // stays what a tick's or an outcome round's own request last heard.
    if (counts) {
      rateLeft = left;
      rateReset = reset * 1000;
    }
    const t = Date.now();
    for (const [k, b] of budgets) if (t >= b.reset) budgets.delete(k);
    budgets.set(tok, { left, reset: reset * 1000 });
  }
  if (res.status === 304) return cache.get(path);
  if (!res.ok) throw Object.assign(new Error(`GitHub ${res.status} on ${path.split('?')[0]}`), { status: res.status });
  const json = await res.json();
  const tag = res.headers.get('etag');
  if (keep && tag) {
    etags.set(path, tag);
    cache.set(path, json);
  }
  return json;
}

/** Whether the token's hour is under the floor now. Once the hour has started over, the next answer brings the new count. */
/** What GitHub last said each token has left in its hour, and when that hour ends: token -> { left, reset }. */
const budgets = new Map();
/** Whether `tok` is within `margin` requests of the floor, by its own last answer in the hour that answer named. */
function tokenNear(tok, margin) {
  const b = budgets.get(tok);
  return Boolean(b) && Date.now() < b.reset && b.left < rateFloor + margin;
}
function underFloor() {
  if (rateLeft < rateFloor && Date.now() >= rateReset) rateLeft = Infinity;
  return rateLeft < rateFloor;
}

/**
 * Every page of a list (up to 10), each page a conditional request of its own. `onPage` gets each
 * page as it answers, before the next is asked for.
 */
async function pages(path, key, tok, onPage = null, { most = 10, keep = true, margin = 0 } = {}) {
  const all = [];
  for (let page = 1; page <= most; page += 1) {
    if (underFloor()) throw new RateFloorError(`GitHub rate limit at ${rateLeft} left (floor ${rateFloor}); this tick stops asking`);
    if (margin && tokenNear(tok, margin)) throw new RateFloorError(`GitHub rate limit at ${budgets.get(tok).left} left for this token (floor ${rateFloor}, and ${margin} left to the ticks); the search stops asking`);
    const got = (await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, tok, keep, !margin))?.[key] ?? [];
    // A page handler that answers false has all it wanted: the pages after it are not asked for.
    if (onPage && onPage(got) === false) return all.concat(got);
    all.push(...got);
    if (got.length < 100) break;
  }
  return all;
}

/**
 * One repository's self-hosted jobs (jobsOf): the ones waiting for a runner, and the runner names
 * holding one. A listener GitHub has just handed a job reads idle here until its Runner.Worker starts;
 * its name in `taken` keeps it from being parked in that gap. The timing of the jobs in progress goes
 * to `onStarted` page by page, as each page of a run's jobs answers: the rest of the tick, with that
 * run's later pages and every other run and repository still to list, can outlast a short job, and a
 * later page that fails takes the queue and parking answer with it but not a timing already read.
 * Exported for tests.
 */
export async function repoJobs(repo, tok, onStarted) {
  const queued = [];
  const taken = [];
  for (const status of ['queued', 'in_progress']) {
    const runs = await pages(`repos/${repo}/actions/runs?status=${status}`, 'workflow_runs', tok);
    for (const run of runs) {
      await pages(`repos/${repo}/actions/runs/${run.id}/jobs?filter=latest`, 'jobs', tok, (page) => {
        const found = jobsOf(repo, page);
        queued.push(...found.queued);
        taken.push(...found.taken);
        onStarted(found.started);
      });
    }
  }
  return { queued, taken };
}

/**
 * The jobs this host's rows took that no listing has shown yet, by the runner registration that
 * took each: a registration takes one job. GitHub's listings show a started job some seconds after
 * it starts, so the listing of the tick its worker started can miss it, and a job shorter than that
 * is finished before a listing shows it in progress. Each is looked for (findUnseen) until found.
 *  - took(reg, { row, unit, repo }): the row's worker appeared under this registration. A job
 *    already shown is not looked for: a listing can show a job before the watch sees its worker.
 *  - shown(reg): a listing or a search gave that registration's job; it is looked for no more.
 *    One shown with nothing looked for is remembered for keepMs, for the took() that may follow.
 *  - unwritten(reg): its job was given and its record could not be written. It is looked for
 *    again, to write it then, and no search gives it up.
 *  - pressing(held): the repositories, in lower case, to look in now and not at the next tick:
 *    those with a job its row still holds under the registration it took it with (`held`: unit ->
 *    registration, rowsThatTook), less than soonMs after it took it. A job found while it runs
 *    has a record its own completed hook can read.
 *  - sought(repo): what findUnseen looks for in that repository, named in any case: the
 *    registrations, the earliest of their starts less slackMs, and `left()`, whether one of them
 *    is still not shown. Null when it has none.
 *  - searched(regs): a search for these registrations read all it had to and has ended. Returns,
 *    and drops, the ones it did not give that were taken keepMs ago or more: given up. A search
 *    that fails gives none up.
 *  - settle(isCovered): drops the jobs of the repositories a delivery has come from, whose
 *    deliveries bring them. Returns, and drops, the ones taken oldMs ago or more, searched or
 *    not: no listing records a job that old (jobRecorder.listed). Forgets the registrations
 *    shown keepMs ago or more.
 * Kept in memory: a restart forgets them, and such a job then has no record. `now` is for tests.
 * Exported for tests.
 */
export function unseenJobs({ keepMs = UNSEEN_KEEP_MS, soonMs = UNSEEN_SOON_MS, slackMs = UNSEEN_SLACK_MS, oldMs = RECORD_KEEP_MS, now = Date.now } = {}) {
  /** registration id -> { row, unit, repo, at }, and `unwritten` once its job was given and not written */
  const jobs = new Map();
  /** registration id -> when its job was last shown while it was not looked for */
  const early = new Map();
  const drop = (reg) => {
    const j = jobs.get(reg);
    jobs.delete(reg);
    return { reg, ...j };
  };
  return {
    took(reg, { row, unit, repo }) {
      if (!early.delete(reg)) jobs.set(reg, { row, unit, repo, at: now() });
    },
    shown(reg) {
      if (!jobs.delete(reg)) early.set(reg, now());
    },
    unwritten(reg) {
      const j = jobs.get(reg);
      if (j) j.unwritten = true;
    },
    pressing(held) {
      const t = now();
      return new Set([...jobs].filter(([reg, j]) => held.get(j.unit) === reg && t - j.at < soonMs).map(([, j]) => j.repo.toLowerCase()));
    },
    sought(repo) {
      const mine = [...jobs].filter(([, j]) => j.repo.toLowerCase() === repo.toLowerCase());
      const regs = new Set(mine.map(([reg]) => reg));
      return mine.length ? { regs, since: Math.min(...mine.map(([, j]) => j.at)) - slackMs, left: () => [...regs].some((reg) => jobs.has(reg)) } : null;
    },
    searched(regs) {
      const t = now();
      return [...regs].filter((reg) => jobs.has(reg) && !jobs.get(reg).unwritten && t - jobs.get(reg).at >= keepMs).map(drop);
    },
    settle(isCovered) {
      const t = now();
      const old = [];
      for (const [reg, j] of jobs) {
        if (isCovered(j.repo)) jobs.delete(reg);
        else if (t - j.at >= oldMs) old.push(drop(reg));
      }
      for (const [reg, at] of early) if (t - at >= keepMs) early.delete(reg);
      return old;
    },
  };
}

/**
 * The timing (startedJob) of each job in one page of a run's jobs that one of the runner
 * registrations in `regs` took, in progress or finished. Pure, exported for tests.
 */
export function tookJobs(repo, jobs, regs) {
  const out = [];
  for (const j of jobs) {
    if (!regs.has(j.runner_id) || !['in_progress', 'completed'].includes(j.status)) continue;
    const t = startedJob(repo, j);
    if (t) out.push(t);
  }
  return out;
}

/**
 * One search of a repository for the jobs its rows took that no listing has shown (`sought`, from
 * unseenJobs.sought): its 100 newest runs in any state, and of each that is not finished, or
 * finished since `sought.since`, the jobs of every attempt (the first 1000 of them), so a job is
 * still found after its run was run again. Each page's jobs of those registrations go to
 * `onFound`, and the search ends, between runs or pages, once none is left to find.
 * `list(path, key, most, onPage)` asks GitHub page by page, and for no more pages once `onPage`
 * answers false. A request that fails throws: the search then says nothing about the
 * registrations it did not find. It runs apart from the tick's listing, whose queue and parking
 * answer it cannot change. Exported for tests.
 */
export async function findUnseen(repo, sought, { list, onFound }) {
  for (const run of await list(`repos/${repo}/actions/runs`, 'workflow_runs', 1)) {
    if (!sought.left()) return;
    if (run.status === 'completed' && !(Date.parse(run.updated_at) >= sought.since)) continue;
    await list(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all`, 'jobs', 10, (page) => {
      onFound(tookJobs(repo, page, sought.regs));
      return sought.left();
    });
  }
}

/**
 * How findUnseen asks GitHub with `tok`: page by page, not kept in the dispatcher's cache, and
 * not at all once that token's own last answer left it within UNSEEN_RATE_MARGIN requests of the
 * rate floor (RateFloorError), which leaves that many to the ticks. What its answers say the token
 * has left is kept for that token alone, and never as the balance the ticks stop at. Exported for tests.
 */
export const unseenList = (tok) => (path, key, most, onPage) => pages(path, key, tok, onPage, { most, keep: false, margin: UNSEEN_RATE_MARGIN });

/**
 * Whose jobs a round of recordEnded may ask about, and with which token: each repository the
 * tick's listing answered for, under its name in lower case, with the manifest's spelling and its
 * owner's token. A repository whose listing failed is left out. A token that cannot see a private
 * repository gets 404 for its listing and for a job in it, and a 404 for a job closes it as gone:
 * its jobs wait for a tick whose listing answers. Exported for tests.
 */
export function askable(repos, failed, toks) {
  return new Map(repos.filter((repo) => !failed.has(repo)).map((repo) => [repo.toLowerCase(), { repo, tok: toks.get(repo.split('/')[0])?.tok }]));
}

/**
 * Starts `run()` unless the one it started last has not ended, and returns whether it did; the
 * caller never waits for it. What `run` throws or rejects with goes to `failed`. Exported for tests.
 */
export function oneAtATime(run, failed = () => {}) {
  let running = false;
  return () => {
    if (running) return false;
    running = true;
    Promise.resolve().then(run).catch(failed).finally(() => { running = false; });
    return true;
  };
}

/**
 * oneAtATime, apart for each key: starts `run(key, ...args)` unless the one it started last for
 * that key has not ended, and returns whether it did. What it throws or rejects with goes to
 * `failed`, with the key. Exported for tests.
 */
export function oneAtATimeEach(run, failed = () => {}) {
  const running = new Set();
  return (key, ...args) => {
    if (running.has(key)) return false;
    running.add(key);
    Promise.resolve().then(() => run(key, ...args)).catch((err) => failed(err, key)).finally(() => { running.delete(key); });
    return true;
  };
}

/**
 * The outcome of each job in `ended` (jobRecorder.ended: a job of this host's rows that its row has
 * let go, in a repository no delivery comes from), one request after another. `ask(job)` gives the
 * job as GitHub has it now, or null when it may not be asked about now. A job GitHub shows finished
 * is recorded and closed, when `keeps(id)` holds before the request and still once the answer is in
 * (jobRecorder.keeps: a round can outlast a job's 24 h). One it still shows running, one not asked about, one whose
 * request or write fails, one answered with another job's id and one GitHub shows finished with no
 * outcome to read (no completion time) stay open for the next round. One GitHub answers 404 for
 * stays open too and goes to `absent(id)` (jobRecorder.absent: asked about again later): a token
 * that has lost sight of a private repository gets 404 for a job that is still there. One that is
 * gone (410) is closed with no outcome. Exported for tests.
 */
export async function recordEnded(ended, { ask, keeps, onOutcome, close, absent, log }) {
  for (const j of ended) {
    try {
      if (!keeps(j.id)) continue;
      const got = await ask(j);
      if (got?.status !== 'completed' || !keeps(j.id)) continue;
      if (got.id !== j.id) throw new Error(`GitHub answered with job ${got.id}`);
      const e = outcomeOf(j.repo, got);
      if (!e) throw new Error('GitHub shows it finished with no outcome to read');
      onOutcome(e);
      close(j.id, e.at);
    } catch (err) {
      if (err?.status === 410) {
        close(j.id);
        log(`job ${j.id} in ${j.repo} is gone from GitHub: no outcome for it`);
      } else if (err?.status === 404) {
        absent(j.id);
        log(`GitHub answered 404 for job ${j.id} in ${j.repo}: it is asked about again later`);
      } else {
        log(`outcome of job ${j.id} in ${j.repo}: ${err?.message ?? err}`);
      }
    }
  }
}

const systemctl = (...a) => execFileSync('systemctl', a, { encoding: 'utf8' });

/** Whether a cgroup holds a Runner.Worker: a job. */
function holdsWorker(cg) {
  try {
    for (const pid of readFileSync(`${CGROUP_ROOT}${cg}/cgroup.procs`, 'utf8').split('\n').filter(Boolean)) {
      try {
        if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('Runner.Worker')) return true;
      } catch { /* the process ended */ }
    }
  } catch { /* the cgroup went with the unit */ }
  return false;
}

/** A unit's state: running or not, and whether its cgroup holds a Runner.Worker (a job). */
function unitState(unit) {
  const show = systemctl('show', '-p', 'ActiveState,ControlGroup', unit);
  const raw = /ActiveState=(\w+)/.exec(show)?.[1] ?? 'unknown';
  const active = ['active', 'activating', 'deactivating', 'reloading'].includes(raw);
  const cg = /ControlGroup=(.+)/.exec(show)?.[1]?.trim();
  return { raw, active, busy: Boolean(active && cg) && holdsWorker(cg) };
}

/**
 * Which of the watched `rows` took a job since the last sample. `busy` is the units that hold a
 * worker now, `before` what each held at the last sample (unit -> registration, null when none is
 * read; a unit with no worker then is not in it), and `regOf(name)` the registration a repository
 * row holds now. A row took a job when its
 * unit holds a worker it did not hold, or holds one under another registration: a registration
 * takes one job, so a new one is a new job even when no sample saw the unit without a worker
 * between the two. Returns `held`, for the next sample, and `took`: each row with its registration.
 * Exported for tests.
 */
export function rowsThatTook(rows, busy, before, regOf) {
  const held = new Map();
  const took = [];
  for (const r of rows) {
    if (!busy.has(r.unit)) continue;
    const reg = r.repo ? regOf(r.name) : null;
    held.set(r.unit, reg);
    if (before.get(r.unit) !== reg) took.push({ row: r.name, unit: r.unit, repo: r.repo, reg });
  }
  return { held, took };
}

/** The units, of those given, that hold a job now: one systemctl call for all of them (cgroupsOf). */
function busyUnits(units) {
  const busy = new Set();
  if (!units.length) return busy;
  for (const [unit, cg] of cgroupsOf(systemctl('show', '-p', 'Id,ControlGroup', ...units))) {
    if (holdsWorker(cg)) busy.add(unit);
  }
  return busy;
}

/**
 * When a row's idle stretch began, for the next tick: the time it was first seen running with no
 * job, kept while that holds, null otherwise. A unit still activating (the mint step: claiming,
 * minting, lingering for a queued job) is not idle: it cannot take a job yet, it parks itself when
 * nothing is queued, and a stop sent to it then kills the mint step and leaves the unit failed
 * (a pool row parked 45 s after a start whose mint step ran long under CPU pressure ended
 * failed this way). Exported for tests.
 */
export function idleClock(prev, s, now) {
  if (s.raw !== 'active' || s.busy) return null;
  return prev ?? now;
}

/**
 * The tick's view as one document, for dispatcher.json. `rows` and `state` are the tick's; `marks`
 * is PARK_DIR after the tick's parks; `hold` names the rows whose repository's listing failed (a row's
 * `held` is the supervisor's crash-loop mark, a different thing);
 * `decided` is plan()'s answer; `load` the exec slots in use after the starts, `redlineLoad` the Redline ones. A row's `tick` says
 * what this tick did to it: 'start', 'park' (idle), 'park-room' (parked to make room under the exec
 * cap), or null. An idleSince of Infinity (dry mode's "logged once") serialises as null. `watched`
 * is the org rows (watchedRows) with their unit reading and the supervisor's held mark: listed apart
 * from `rows`, since no decision of this dispatcher touches them. Pure, exported for tests.
 */
export function stateDoc({ now, mode, rows, state, marks, hold = [], queued, decided, knobs, load, redlineLoad = 0, github, events, deploy = null, watched = [] }) {
  const started = new Set(decided.start);
  const room = new Set(decided.room);
  const parked = new Set(decided.park);
  const routed = new Set(decided.queue.map((j) => j.id));
  return {
    at: now,
    mode,
    knobs: { ...knobs, poolIdleSec: POOL_IDLE_MS / 1000 },
    rows: rows.map((r) => {
      const s = state[r.name] ?? {};
      return {
        name: r.name, repo: r.repo, pool: r.pool, tier: r.tier, unit: r.unit, labels: r.labels,
        raw: s.raw ?? 'unknown', busy: Boolean(s.busy), idleSince: Number.isFinite(s.idleSince) ? s.idleSince : null, claimed: s.claimed ?? null,
        parked: marks.includes(r.unit), warm: knobs.warm.includes(r.name), hold: hold.includes(r.name), held: Boolean(s.held),
        tick: started.has(r.name) ? 'start' : room.has(r.name) ? 'park-room' : parked.has(r.name) ? 'park' : null,
      };
    }),
    watched: watched.map((r) => ({ name: r.name, org: r.org, tier: r.tier, unit: r.unit, labels: r.labels, raw: r.raw ?? 'unknown', busy: Boolean(r.busy), held: Boolean(r.held) })),
    queued: queued.map((j) => ({ id: j.id, repo: j.repo, labels: j.labels, pool: routed.has(j.id) })),
    held: decided.held,
    load,
    redlineLoad,
    github,
    events,
    deploy,
  };
}

/** The events kept for dispatcher.json: `e` stamped `now` and added, those older than the window dropped, the newest `max` kept. Pure. */
export function recent(events, e, now, { windowMs = 3600000, max = 300 } = {}) {
  const kept = events.filter((x) => now - x.at <= windowMs);
  kept.push({ at: now, ...e });
  return kept.slice(-max);
}

/**
 * What the box runs, for dispatcher.json. `ref` is the pitlane commit the host deploy installed: the
 * deploy copies a PITLANE_REF file beside this file (REF_FILE) in the same run as the
 * files at that commit, so the copy's mtime (installedAt) is when they last changed; null until a
 * deploy has written it, or when it holds no commit. `restart` is true when a module this process
 * loaded is newer on disk than its start: the deploy restarts the dispatcher when one of them
 * changes, so true means a copy reached the disk without that restart and the code running is
 * older than the code on disk. Pure, exported for tests.
 */
export function deployRecord({ ref, installedAt, startedAt, codeAt }) {
  const sha = typeof ref === 'string' ? ref.trim() : '';
  return {
    ref: /^[0-9a-f]{40}$/.test(sha) ? sha : null,
    installedAt: Number.isFinite(installedAt) ? Math.round(installedAt) : null,
    startedAt,
    restart: Number.isFinite(codeAt) && codeAt > startedAt,
  };
}

/** The modules this process loaded: a newer copy of any of them means the code on disk has moved on. */
const MODULES = ['./gha-ondemand.mjs', './pitlane-kick.mjs', './pitlane-waits.mjs', './pitlane-outcomes.mjs'].map((f) => fileURLToPath(new URL(f, import.meta.url)));

/** deployRecord from the files: a missing or unreadable file reads as nothing, never as an error. */
export function readDeploy(startedAt, { refFile = REF_FILE, modules = MODULES } = {}) {
  let ref = null;
  let installedAt = null;
  try { ref = readFileSync(refFile, 'utf8'); installedAt = statSync(refFile).mtimeMs; } catch { /* no deploy has written it */ }
  let codeAt = null;
  for (const f of modules) {
    try { codeAt = Math.max(codeAt ?? 0, statSync(f).mtimeMs); } catch { /* a module that is not there is not newer */ }
  }
  return deployRecord({ ref, installedAt, startedAt, codeAt });
}

/** The document written whole, readable by root and the reader group only (writePrivate): a reader never sees a half-written file. */
export function writeState(path, doc, gid = readerGid()) {
  writePrivate(path, JSON.stringify(doc), gid);
}

/** The pool queue (syncQueue) and the mint step's claim files; root-only, as the mint step is root too. */
const POOL_QUEUE = env.POOL_QUEUE || join(env.PITLANE_DIR || '/run/askalf/pitlane', 'pool-queue');
const RUN_DIR = env.PITLANE_DIR || '/run/askalf/pitlane';
const BEAT = join(RUN_DIR, 'dispatcher.beat');
/** The supervisor's held marks, one file per unit (docs/supervisor.md): a row held after a crash loop is not started. */
const HELD_DIR = join(env.PITLANE_DIR || '/run/askalf/pitlane', 'held');
function heldUnits() {
  try { return new Set(readdirSync(HELD_DIR)); } catch { return new Set(); }
}
/** The tick's view (stateDoc), for a reader of the state files. */
const STATE = join(env.PITLANE_DIR || '/run/askalf/pitlane', 'dispatcher.json');
/** The pitlane commit the host deploy installed (deployRecord): the PITLANE_REF file that deploy copies. */
const REF_FILE = env.PITLANE_REF_FILE || '/opt/askalf/pitlane.ref';
/** The supervisor reads this file's age: a tick that stops arriving shows as a stale beat. */
const WAITS = join(env.PITLANE_DIR || '/run/askalf/pitlane', 'waits.jsonl');
/** Each started job's wait for that job's own completed hook (writeJobRecord, docs/showcase.md). */
const JOBS = join(env.PITLANE_DIR || '/run/askalf/pitlane', 'jobs');
const ROWS_ROOT = env.GHA_ROOT || '/srv/gha';
/** Finished jobs, one file per day: on disk, not in /run, so the record outlives a reboot. */
const OUTCOMES = env.PITLANE_STATE_DIR || '/var/lib/askalf/pitlane';
// The jobs whose outcome is still to ask for (jobRecorder), beside the outcomes and root's alone like them.
const OPEN_JOBS = join(OUTCOMES, 'open-jobs.json');
/** The reader group of the files a state-file reader needs (readerGid); the outcomes and park marks have none. */
const READ_GID = readerGid();
function beat() {
  try { mkdirSync(RUN_DIR, { recursive: true, mode: 0o711 }); writePrivate(BEAT, `${Date.now()}\n`, READ_GID); } catch { /* the supervisor will say so */ }
}

/**
 * Starts a unit. reset-failed first, so a unit that hit its start limit starts again; on a unit systemd
 * has never loaded (an instance never started since boot) that call fails, and the start below is what
 * matters, so the failure is a log line and not the end of the tick (ending the tick would drop
 * every start and park it had planned).
 */
/** The units startUnit refused as not enabled and has said so for; a unit leaves when it is enabled and started. */
const refusedNotEnabled = new Set();
function startUnit(unit) {
  // The plan skips a held row; this covers a mark written between the tick's read and the start.
  if (existsSync(join(HELD_DIR, unit))) { log(`start ${unit}: held by the supervisor after a crash loop, not started`); return; }
  // apply enables a row once its user, isolation and CPU drop-ins are in place. A row that is only in the
  // manifest has none of them: started, it runs as the template's user, and apply then takes its files away
  // mid-job (the first jobs of a new row fail between the deploy and apply).
  // Said once per spell: the plan asks for the row every tick while the job waits, and the supervisor's
  // not-enabled finding carries the wait; a line every tick would only bury the rest of the journal.
  try { systemctl('is-enabled', '--quiet', unit); } catch {
    if (!refusedNotEnabled.has(unit)) { refusedNotEnabled.add(unit); log(`start ${unit}: not enabled, so gha-runners-apply.sh apply has not run for it; not started (said once until it is enabled)`); }
    return;
  }
  refusedNotEnabled.delete(unit);
  rmSync(join(PARK_DIR, unit), { force: true });
  try { systemctl('reset-failed', unit); } catch (err) { log(`reset-failed ${unit}: ${String(err?.message ?? err).split('\n')[0]}`); }
  systemctl('start', '--no-block', unit);
}

async function main() {
  // What a job may not see (docs/isolation.md, Host state files): the run directory opens to a known
  // name (jobs/<row>, public/) but lists nothing; the park marks and the outcomes are root's alone. The
  // modes are set again on start, so the directories and files from before this change follow.
  privateDir(RUN_DIR, 0o711);
  privateDir(PARK_DIR, 0o700);
  mkdirSync(POOL_QUEUE, { recursive: true, mode: 0o700 });
  makePrivate([STATE, BEAT, WAITS, `${WAITS}.1`], READ_GID);
  // A row's record follows the row's group: one written while the row shared a group with other rows
  // stays readable by them until it is rewritten, and an idle row never rewrites it (docs/isolation.md).
  try {
    const n = ownJobRecords(JOBS, ROWS_ROOT);
    if (n) log(`job records: ${n} given their row's group again`);
  } catch (err) { log(`job records at ${JOBS}: groups not set (${err?.message ?? err}); writeJobRecord sets each at the row's next job`); }
  try {
    privateDir(OUTCOMES, 0o700);
    makePrivate(readdirSync(OUTCOMES).map((f) => join(OUTCOMES, f)), null);
  } catch (err) { log(`outcomes at ${OUTCOMES}: modes not set (${err?.message ?? err}); recordOutcome sets them at its next write`); }
  const idleSince = new Map();
  let lastSources = '';
  log(`managing the repository-scoped ephemeral rows; poll ${POLL_SEC}s, park after ${IDLE_MIN}m idle${EXEC_CAP ? `, exec cap ${EXEC_CAP}` : ''}${REDLINE_CAP ? `, redline cap ${REDLINE_CAP}` : ''}${POOL_MAX != null ? `, pool rows ${POOL_MAX}` : ''}${WARM.length ? `, warm: ${WARM.join(', ')}` : ''}`);
  const waker = makeWaker();
  // While jobs wait on the exec cap, a finished job is when a slot frees: tick then, not at the poll.
  let held = 0;
  // The tick asked for in a few seconds, when a slot is about to be free.
  let lookAgain;
  // What the last tick left for the kick path (kickView): its rows, their readings after its starts and the
  // kicks' since, the jobs its listing showed, and the ids of the jobs with an entry in the pool queue (`pooled`).
  let last = { rows: [], state: {}, warmTook: [], listed: new Set(), pooled: new Set() };
  // The jobs webhooks announced lately (recentKicks): a tick's listing may not show one yet.
  const kicks = new Map();
  // The rows the kicks promised to jobs that have no runner yet, by job id (endPromises).
  const promises = new Map();
  // The pool entries the kicks wrote, by job id: when, and the file's inode (endEntries).
  const entered = new Map();
  // The jobs an in_progress or completed delivery named, by id: when it came, and the runner that has the job, null
  // once it has ended. They have had their runner, whatever a listing that lags or a queued delivery that comes late
  // says. Kept until the first tick whose listing begins KICK_KEEP_MS after or later: that one shows them as they are.
  const jobsStarted = new Map();
  // The jobs a kick decided on that no tick has planned and no runner has, by id: its repository and when it came. One
  // with no promise waits for a row, because a cap was full or another job took the row promised to it, and until a
  // tick plans it nothing else counts it. Kept until then, or until a listing of its repository that begins
  // KICK_KEEP_MS after the delivery does not show it.
  const announced = new Map();
  // The last hour's starts, parks, kicks and failures, for dispatcher.json; and the last document
  // written, so a tick that fails still leaves the rows of the one before it, marked with the error.
  let events = [];
  let lastDoc = null;
  const startedAt = Date.now();
  const note = (e) => { events = recent(events, e, Date.now()); };
  const knobs = { pollSec: POLL_SEC, idleMin: IDLE_MIN, execCap: EXEC_CAP, redlineCap: REDLINE_CAP, poolMax: POOL_MAX, warm: WARM };
  // One record per job, whichever shows it: its in_progress delivery, or a listing (jobRecorder).
  // The repositories a delivery for a self-hosted job has come from since this start: their
  // deliveries bring each job's timing and outcome. Every other repository has only the listing.
  // GitHub takes a repository's name in any case, and a delivery spells it GitHub's way, which need
  // not be the manifest's: the set holds the names in lower case.
  const covered = new Set();
  const isCovered = (repo) => covered.has(String(repo).toLowerCase());
  const recorder = jobRecorder({ waits: WAITS, jobs: JOBS, rowsRoot: ROWS_ROOT, gid: READ_GID, openFile: OPEN_JOBS, asks: (repo) => !isCovered(repo), log });
  // The started jobs of one page of a run's jobs, recorded when that page answers. A write that
  // fails is said here and tried again at the job's next listing or delivery; the tick's starts and
  // parks go on.
  // A job that was looked for (unseen) is found once its writes have gone through: one whose write
  // failed is looked for again, written then, and not given up meanwhile.
  const unseen = unseenJobs();
  const recordListed = (started) => {
    for (const t of recorder.listed(started)) {
      try {
        recorder.record(t);
        unseen.shown(t.runnerId);
      } catch (err) {
        unseen.unwritten(t.runnerId);
        log(`job record for ${t.runner}: ${err?.message ?? err}`);
      }
    }
  };
  // With no delivery nothing says a row took a job, and a job shorter than the poll ends between two
  // listings with no record. A Runner.Worker appearing in a row's cgroup is that moment on the box:
  // tick then, and the tick's listing carries the job's timing. So is a worker under a registration
  // the row did not hold at the last look (rowsThatTook). GitHub's listings show the job some
  // seconds later, so a repository row's job is also kept by its registration (unseen) and looked
  // for in the repository's newest runs (seek below): every JOB_WATCH_MS while the row holds
  // it, then at each tick. A pool row's job is not kept: the row does not say which repository to
  // look in. A repository's rows are watched until
  // a handler below takes a delivery from that repository (a self-hosted job queued, started or
  // finished): its deliveries then bring each job's timing. A pool row takes jobs of any of its
  // owner's repositories, so it is watched while one of them has had no delivery. A ping, or a hosted
  // runner's job, reaches no handler. The same holds for how a job ended: until that delivery, the
  // dispatcher asks GitHub for the jobs the repository's rows have let go (askEnded).
  // The watch reads the manifest's rows as the tick that began last read them, before its listing:
  // a row can take a job while the first listing after a start is still on its way.
  let rowsNow = [];
  const watchRows = () => {
    const bare = new Set(rowsNow.map((r) => r.repo).filter((repo) => repo && !isCovered(repo)));
    return rowsNow.filter((r) => (r.repo ? bare.has(r.repo) : [...bare].some((repo) => repo.toLowerCase().startsWith(`${r.pool.toLowerCase()}/`))));
  };
  log('watching each repository\'s rows for a job start, and asking GitHub how its jobs ended, until a delivery for a self-hosted job of that repository arrives');
  const delivered = (handle) => (x) => {
    if (typeof x?.repo === 'string' && !isCovered(x.repo)) {
      covered.add(x.repo.toLowerCase());
      log(`a delivery for a self-hosted job in ${x.repo} arrived: its deliveries bring its jobs' timing and outcomes from here on`);
    }
    return handle(x);
  };
  // A job that failed with no failed step reads as a lost runner; the kernel log says whether its row
  // was OOM-killed while that job ran (oomWindow: its own run, or no read at all when the run's times
  // are not known). Read only for those jobs, bounded, and a read that fails keeps the class.
  const killedDuring = (e) => {
    const w = oomWindow(e);
    if (!w) return new Set();
    // journalctl takes whole seconds; the lines carry their own timestamps (short-unix) and
    // oomRowsFromKernel keeps only those inside the window.
    const since = `@${Math.floor(w[0] / 1000)}`, until = `@${Math.ceil(w[1] / 1000)}`;
    try {
      return oomRowsFromKernel(execFileSync('journalctl', ['-k', '-q', '--no-pager', '-o', 'short-unix', '--since', since, '--until', until], { encoding: 'utf8', timeout: 5000 }), w);
    } catch { return new Set(); }
  };
  const onOutcome = (e) => {
    recordOutcome(OUTCOMES, e?.class === 'runner-lost-suspect' ? withOomKill(e, killedDuring(e)) : e);
    if (wakesOnEnd(held)) waker.kick();
  };
  // How each job ended in the repositories no delivery comes from. A tick starts a round and goes
  // on: a round is one request after another, and GitHub answering slowly must not hold the next
  // tick's starts. Each request reads what the last tick left: the rows with a worker in their
  // cgroup, and the token of each repository the manifest names and that tick listed (askable). A job's repository came from a
  // file, spelled as the manifest spelled it then: it is asked about under the manifest's spelling
  // now, in any case, and not at all when the manifest no longer names it.
  // A repository a delivery has come from since the round began is not asked about.
  let asking = { working: new Set(), toks: new Map() };
  const askEnded = oneAtATime(() => recordEnded(recorder.ended((name) => asking.working.has(name)), {
    ask: (j) => {
      const named = isCovered(j.repo) ? null : asking.toks.get(j.repo.toLowerCase());
      return named?.tok && !underFloor() ? gh(`repos/${named.repo}/actions/jobs/${j.id}`, named.tok, false) : null;
    },
    keeps: (id) => recorder.keeps(id),
    onOutcome,
    close: (id, at) => recorder.close(id, at),
    absent: (id) => recorder.absent(id),
    log,
  }), (err) => log(`asking how jobs ended: ${err?.message ?? err}`));
  // The search for the jobs the rows took that no listing has shown (unseen), in each repository
  // the last tick listed. A tick starts them all. The watch (below) starts only those of the
  // repositories with a job its row still holds (`only`): a repository with no such job waits for
  // the next tick. A search looks for every unseen job of its repository, whichever started it.
  // Each repository has its own search: one that is running is not started again, and does not
  // hold another repository's. It
  // is apart from the round above: a job it finds finished is asked about by a later tick's
  // round, which picks its jobs when that tick has just checked the repository access (askable).
  // A search that fails is said and gives no job up; the next one looks again.
  const seekIn = oneAtATimeEach(async (key, repo, tok, sought) => {
    await findUnseen(repo, sought, { list: unseenList(tok), onFound: recordListed });
    for (const j of unseen.searched(sought.regs)) log(`gave up on the job ${j.row} took under registration ${j.reg}: ${UNSEEN_KEEP_MS / 60000} min of searching ${repo}'s newest runs did not find it`);
  }, (err, key) => log(`looking for the jobs the rows of ${key} took: ${err?.message ?? err}`));
  const seek = (only = null) => {
    for (const { repo, tok } of asking.toks.values()) {
      if (only && !only.has(repo.toLowerCase())) continue;
      const sought = isCovered(repo) || !tok ? null : unseen.sought(repo);
      if (sought) seekIn(repo.toLowerCase(), repo, tok, sought);
    }
  };
  // The watch (watchRows above): a tick when a row takes a job, and a search for a job still unseen.
  let heldBefore = new Map();
  setInterval(() => {
    const rows = watchRows();
    let busy;
    try {
      busy = rows.length ? busyUnits(rows.map((r) => r.unit)) : new Set();
    } catch { return; /* the tick reads the same units and says so */ }
    const { held, took } = rowsThatTook(rows, busy, heldBefore, (name) => registrationOf(JOBS, name));
    for (const t of took) if (t.reg !== null) unseen.took(t.reg, t);
    if (took.length) waker.kick();
    const pressing = unseen.pressing(held);
    if (pressing.size) seek(pressing);
    heldBefore = held;
  }, JOB_WATCH_MS);
  if (HOOK_SECRET) {
    // A job or a promise that ends can leave its slot to a job that waits: one a tick counted (`held`), or one
    // announced since that has no row. Look again now, not at the next poll.
    const slotFreed = () => { if (wakesOnEnd(held) || [...announced.keys()].some((id) => !promises.has(id))) waker.kick(); };
    // A kick names its job: the row that takes it is decided now, from the last tick's view and the
    // kicks since (kickPlan), and a stopped one starts now, so no job of a burst waits the listing.
    const onKick = (job) => {
      const at = Date.now();
      if (job) note({ kind: 'kick', repo: job.repo, job: job.id });
      // A job whose wait is on record has had its runner, however late this delivery comes.
      if (job && !recorder.ran(job.id)) {
        kicks.set(job.id, { job, at });
        endPromises(promises, { now: at });
        // Null for a job that is decided already: a tick planned it, an earlier delivery of it holds a promise, or
        // a runner has it (kickStep).
        const step = kickStep(last, job, { execCap: EXEC_CAP, redlineCap: REDLINE_CAP, warm: WARM, promises, started: jobsStarted });
        if (step) {
          const { fast, row } = step;
          // Not one no row here can take, whatever slot is free: a pool takes only what an exec row of its repository could.
          const own = last.rows.find((r) => sameRepo(r.repo, job.repo) && covers(r, job));
          if (own) announced.set(job.id, { repo: own.repo, at });
          if (fast.queue) {
            // A job that had its entry already is not given another: a row may have claimed it.
            // The entry names the repository as the manifest does: the mint step holds it to its pool's owner by that name.
            syncQueue(POOL_QUEUE, last.pooled.has(job.id) ? [] : [{ ...job, repo: own.repo }], at, last.pooled);
            if (!last.pooled.has(job.id)) entered.set(job.id, { at, ino: entryIno(POOL_QUEUE, String(job.id)) });
            last.pooled.add(job.id);
          }
          if (fast.start) {
            const whose = fast.queue ? 'pool' : 'its own row';
            log(`start ${row.unit}: a queued job in ${job.repo} kicked (${whose}, before the listing)`);
            note({ kind: 'start', row: fast.start, unit: row.unit, repo: job.repo, why: `kicked: a queued job, ${whose}, before the listing` });
            if (MODE === 'on') startUnit(row.unit);
          }
          last.state = step.state;
          // The row is promised to the job until it is seen to have a runner, KICK_KEEP_MS after the delivery at most
          // (endPromises). The start above can take a while, and that time is the promise's too.
          if (fast.take) {
            const promise = { job, take: fast.take, start: Boolean(fast.start), queue: fast.queue, at };
            promises.set(job.id, promise);
            setTimeout(() => {
              if (promises.get(job.id) !== promise) return;
              promises.delete(job.id);
              slotFreed();
            }, at + KICK_KEEP_MS - Date.now()).unref();
          }
        }
      }
      waker.kick();
    };
    // A job a runner has started, or that has ended, has its runner: the promise a kick made for it is over.
    const onJob = (t) => {
      // Not when its end came first.
      if (!jobsStarted.has(t.id)) jobsStarted.set(t.id, { at: Date.now(), runner: t.runner });
      announced.delete(t.id);
      const promise = promises.get(t.id);
      promises.delete(t.id);
      // GitHub picks the listener: the promised row went without the job when another has it.
      if (promise && promise.take !== t.runner) slotFreed();
      recorder.record(t);
    };
    // The end of a job can be the first that is heard of its start.
    const onEnded = (e) => {
      jobsStarted.set(e.id, { at: Date.now(), runner: null });
      announced.delete(e.id);
      promises.delete(e.id);
      slotFreed();
      onOutcome(e);
    };
    await kickServer({ secret: HOOK_SECRET, port: HOOK_PORT, onKick: delivered(onKick), onJob: delivered(onJob), onOutcome: delivered(onEnded), log });
    log(`webhook on 127.0.0.1:${HOOK_PORT}/pitlane`);
  }
  for (;;) {
    waker.markStart();
    // This is the look the last tick asked for, if it asked for one: whether there is another is for this one to say.
    clearTimeout(lookAgain);
    beat();
    try {
      const manifest = readFileSync(MANIFEST, 'utf8');
      const rows = limitPool(managedRows(manifest), POOL_MAX);
      rowsNow = rows;
      const repos = [...new Set(rows.map((r) => r.repo).filter(Boolean))];
      const toks = await tokensByOwner(repos, token());
      rateFloor = [...toks.values()].every((t) => t.source === 'app') ? APP_RATE_FLOOR : RATE_FLOOR;
      const sources = [...toks].map(([o, t]) => `${o}: ${t.source}`).join(', ');
      if (sources !== lastSources) { log(`token per owner: ${sources}`); lastSources = sources; }
      const missing = [...toks].filter(([, t]) => !t.tok).map(([o]) => o);
      if (missing.length) throw new Error(`no App token and no GITHUB_TOKEN in ${TOKEN_ENV} for ${missing.join(', ')}`);
      // Four at once: one repository's answer no longer waits on all the others', and the token's
      // rate floor is still checked before every request.
      // The ids of the jobs the listing shows in progress: each has its runner, whatever a kick promised it (endPromises).
      const running = new Set();
      const onListed = (started) => {
        for (const t of started) if (t.id !== null) running.add(t.id);
        recordListed(started);
      };
      const listedFrom = Date.now();
      const { queued, taken, failed, floor } = await collectJobs(repos, (repo) => repoJobs(repo, toks.get(repo.split('/')[0]).tok, onListed), { concurrency: 4 });
      for (const j of unseen.settle(isCovered)) log(`gave up on the job ${j.row} took under registration ${j.reg} in ${j.repo}: it was not recorded in ${RECORD_KEEP_MS / 3600000} h`);
      if (floor) {
        log(`${floor.message} (${failed.size} of ${repos.length} repositories not listed)`);
        note({ kind: 'floor', why: floor.message, repos: failed.size });
      }
      for (const [repo, msg] of failed) {
        if (!floor || msg !== floor.message) {
          log(`${repo}: ${msg}; its rows neither start nor park this tick`);
          note({ kind: 'listing-failed', repo, why: msg });
        }
      }
      const hold = rows.filter((r) => failed.has(r.repo)).map((r) => r.name);
      const now = Date.now();
      const state = {};
      const heldNow = heldUnits();
      // The rows with a worker in their cgroup now, before a listing's word is added to `busy`.
      const working = new Set();
      for (const r of rows) {
        const s = unitState(r.unit);
        if (s.busy) working.add(r.name);
        if (taken.has(r.name)) s.busy = true;
        const since = idleClock(idleSince.get(r.name) ?? null, s, now);
        if (since === null) idleSince.delete(r.name); else idleSince.set(r.name, since);
        state[r.name] = { ...s, idleSince: since, claimed: r.pool ? claimOf(POOL_QUEUE, r.name) : null, claimedLabels: r.pool ? claimLabels(POOL_QUEUE, r.name) : null, held: heldNow.has(r.unit) };
      }
      for (const f of clearedMarks(readdirSync(PARK_DIR), rows, state)) rmSync(join(PARK_DIR, f), { force: true });
      // The plan reads the readings with what the deliveries said on them. A row that has a job by its in_progress
      // delivery is busy, though its worker is not seen yet (runningView). A row promised to a job that has no runner
      // yet is given to no other job and holds its slot (promisedView). Neither job is planned, should the listing
      // show it queued. `state` stays the readings, for the parks and the state file.
      for (const [id, s] of jobsStarted) if (listedFrom - s.at >= KICK_KEEP_MS) jobsStarted.delete(id);
      const seen = runningView(state, jobsStarted);
      endPromises(promises, { now, state: seen, running });
      const toPlan = queued.filter((j) => !promises.has(j.id) && !jobsStarted.has(j.id));
      for (const j of toPlan) announced.delete(j.id);
      const listedIds = new Set(queued.map((j) => j.id));
      for (const [id, a] of announced) {
        if (running.has(id) || !repos.includes(a.repo) || (listedFrom - a.at >= KICK_KEEP_MS && !listedIds.has(id) && !failed.has(a.repo))) announced.delete(id);
      }
      const decided = plan(rows, promisedView(seen, promises), toPlan, { now, idleMs: IDLE_MIN * 60000, warm: WARM, hold, execCap: EXEC_CAP, redlineCap: REDLINE_CAP, expected: recentKicks(kicks, now) });
      const { start, park, room } = decided;
      // The listed jobs that wait for the pool: the plan's, and those a kick routed there, which the plan was not given.
      const queue = [...decided.queue, ...queued.filter((j) => promises.get(j.id)?.queue)];
      held = decided.held;
      const rowsByName = Object.fromEntries(rows.map((r) => [r.name, r]));
      const heldExec = decided.heldBy ? decided.heldBy.exec : held;
      const heldRedline = decided.heldBy ? decided.heldBy.redline : 0;
      if (heldExec > 0) {
        log(`exec cap ${EXEC_CAP}: ${heldExec} queued job(s) wait for a slot`);
        note({ kind: 'held', n: heldExec, why: `exec cap ${EXEC_CAP}` });
      }
      if (decided.room.some((n) => isRedline(rowsByName[n]))) {
        // Review listeners were chosen for parking so that waiting reviews can start: look again once they have stopped.
        setTimeout(() => waker.kick(), 5000).unref?.();
      }
      if (heldRedline > 0) {
        log(`redline cap ${REDLINE_CAP}: ${heldRedline} queued review(s) wait for a slot`);
        note({ kind: 'held', n: heldRedline, why: `redline cap ${REDLINE_CAP}` });
      }
      const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
      // The pool's entries: the jobs the plan routed to it stay or are written, and the rest age out. One a kick wrote
      // stays for KICK_KEEP_MS, listed or not, and is not written again in that time while a row that claimed it, any
      // row of the pool, comes up for the job (endEntries). Whatever became of the promise says nothing of that.
      endEntries(POOL_QUEUE, entered, rows, (r) => unitState(r.unit), { now });
      if (rows.some(isPool)) syncQueue(POOL_QUEUE, decided.queue.filter((j) => !entered.has(j.id)), now, entered.keys());
      const begin = (name) => {
        const r = byName[name];
        const why = r.pool ? `${queue.length} queued job(s) of ${r.pool}'s repositories wait for the pool` : `a queued job in ${r.repo} needs it`;
        log(`start ${r.unit}: ${why}`);
        note({ kind: 'start', row: name, unit: r.unit, repo: r.repo ?? r.pool, why });
        if (MODE === 'on') startUnit(r.unit);
      };
      // An exec start that spends a slot a room park frees is made after the parks (plan: afterPark).
      const late = new Set(decided.afterPark ?? []);
      const early = start.filter((n) => !late.has(n));
      for (const name of early) begin(name);
      // What the kick path reads until the next tick (kickView): the readings after this tick's starts, with the ids of
      // the jobs its listing showed in progress or that it planned, which a later delivery of the same job does not decide
      // again (kickStep). A listed job with a promise was not planned: a delivery after the promise is over decides it.
      last = { rows, state: early.reduce((view, name) => rowStarted(view, name), state), warmTook: decided.warmTook ?? [], listed: new Set([...toPlan.map((j) => j.id), ...running]), pooled: new Set([...decided.queue.map((j) => j.id), ...entered.keys()]) };
      // The rows a park left running: a job reached them first.
      const kept = new Set();
      // A job announced lately that this listener could be handed. A review listener parked for the cap is
      // stopped all the same (plan).
      const wanted = (name) => !(room.includes(name) && isRedline(byName[name])) && offeredRows(rows, state, recentKicks(kicks, Date.now())).has(name);
      for (const name of park) {
        // Read again just before the stop: a job may have reached it since the tick began.
        if (unitState(byName[name].unit).busy) { kept.add(name); continue; }
        // And a job may have been announced since the plan: GitHub may be handing it to this listener now.
        if (wanted(name)) {
          log(`keep ${byName[name].unit}: a job it could be handed was announced`);
          note({ kind: 'park-kept', row: name, unit: byName[name].unit, repo: registeredIn(byName[name], state), why: 'a job it could be handed was announced' });
          kept.add(name);
          continue;
        }
        const why = room.includes(name) ? `idle ${capClass(byName[name]) === 'redline' ? 'above, or while jobs wait on, the redline cap' : 'while jobs wait on the exec cap'}` : `no job for ${isPool(byName[name]) ? `${POOL_IDLE_MS / 1000}s` : `${IDLE_MIN}m`} and none waiting`;
        const where = MODE === 'on' ? registeredIn(byName[name], state) : null;
        if (where) {
          // Off GitHub before the stop (releaseRegistration); under the rate floor the stop goes as before.
          const [owner, repoName] = where.split('/');
          const tok = rateLeft < rateFloor ? '' : (await appToken(owner, { ask: [repoName, 'administration=write'] })) || token();
          // The announcements are read once more between the listing and the removal: a job announced while the
          // listing was out may be on its way to this listener.
          const r = tok ? await releaseRegistration(where, name, tok, { keep: () => wanted(name) }) : { outcome: 'error', why: `rate limit at ${rateLeft} left (floor ${rateFloor})` };
          if (r.outcome === 'wanted') {
            log(`keep ${byName[name].unit}: a job it could be handed was announced`);
            note({ kind: 'park-kept', row: name, unit: byName[name].unit, repo: where, why: 'a job it could be handed was announced' });
            kept.add(name);
            continue;
          }
          if (r.outcome === 'busy') {
            log(`keep ${byName[name].unit}: GitHub holds a job for runner ${r.id} in ${where}`);
            note({ kind: 'park-kept', row: name, unit: byName[name].unit, repo: where, why: 'GitHub holds a job for it' });
            kept.add(name);
            continue;
          }
          if (r.outcome === 'error') {
            // The removal was not reached, so neither was its look at the announcements: one more here.
            if (wanted(name)) {
              log(`keep ${byName[name].unit}: a job it could be handed was announced`);
              note({ kind: 'park-kept', row: name, unit: byName[name].unit, repo: where, why: 'a job it could be handed was announced' });
              kept.add(name);
              continue;
            }
            log(`park ${byName[name].unit}: registration in ${where} not removed (${r.why}); stopping anyway`);
          }
        }
        log(`park ${byName[name].unit}: ${why}`);
        note({ kind: 'park', row: name, unit: byName[name].unit, repo: byName[name].repo ?? byName[name].pool, why });
        if (MODE === 'on') {
          // Marked first, so the host's runner watchdog never sees it stopped and unmarked.
          writeFileSync(join(PARK_DIR, byName[name].unit), `${new Date(now).toISOString()}\n`);
          systemctl('stop', '--no-block', byName[name].unit);
          idleSince.delete(name);
        } else {
          // Dry: logged once per idle stretch; the listener's next job resets it.
          idleSince.set(name, Number.POSITIVE_INFINITY);
        }
      }
      // The starts that waited for a room park (afterParks): one for each exec slot the parks freed past the cap,
      // while the cap still has room beside what the kicks started meanwhile.
      // The load is the kick path's count: this tick's rows and early starts, and what the kicks have started or promised since.
      const beside = kickView(last, promises, WARM, jobsStarted);
      const after = afterParks(rows, decided, kept, { active: (name) => Boolean(beside.state[name]?.active), load: beside.load, cap: EXEC_CAP });
      for (const name of after.begin) {
        begin(name);
        last.state = rowStarted(last.state, name);
      }
      for (const name of after.waits) {
        log(`start of ${byName[name].unit} left for the next tick: the exec cap has no room for it after the parks`);
        note({ kind: 'held', n: 1, why: 'no room at the exec cap after the parks' });
      }
      // Their jobs wait on the cap like any other held one (a park kept its listener, or a kick's job took the
      // slot): counted, so a job that ends wakes the dispatcher for them (wakesOnEnd), and looked at again soon.
      const done = after.done;
      held = done.held;
      // So is a job an idle listener keeps a slot from for a few seconds more (plan: soon).
      // And a job announced that has no row and that this listing missed: it was turned away, or lost its row to
      // another job. A listing in the next seconds shows it, or it is dropped (announced). One of a repository that
      // did not answer waits for the poll: an outage is no reason to ask more often.
      const missed = [...announced].some(([id, a]) => !promises.has(id) && !failed.has(a.repo));
      if (after.waits.length || decided.soon || missed) lookAgain = setTimeout(() => waker.kick(), 5000).unref();
      asking = { working, toks: askable(repos, failed, toks) };
      askEnded();
      seek();
      const github = { left: Number.isFinite(rateLeft) ? rateLeft : null, resetAt: rateReset || null, floor: rateFloor, tokens: sources, failed: [...failed.keys()] };
      const watched = watchedRows(manifest).map((r) => ({ ...r, ...unitState(r.unit), held: heldNow.has(r.unit) }));
      const { load, redlineLoad } = kickView(last, promises, WARM, jobsStarted);
      lastDoc = stateDoc({ now, mode: MODE, rows, state, marks: readdirSync(PARK_DIR), hold, queued, decided: { ...done, queue }, knobs, load, redlineLoad, github, events, deploy: readDeploy(startedAt), watched });
      writeState(STATE, lastDoc, READ_GID);
    } catch (err) {
      const why = String(err?.message ?? err);
      log(`tick failed: ${why}`);
      note({ kind: 'tick-failed', why });
      // The rows of the last good tick stay on the wall, with the failure on them.
      try { writeState(STATE, { ...(lastDoc ?? { mode: MODE, knobs, rows: [], queued: [], held: 0, load: 0, github: null, deploy: null }), at: Date.now(), error: why, events }, READ_GID); } catch { /* the beat's age says the rest */ }
    }
    await waker.wait(POLL_SEC * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!existsSync(MANIFEST)) {
    log(`no manifest at ${MANIFEST}`);
    process.exit(1);
  }
  main();
}
