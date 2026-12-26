// Queue-wait record: the dispatcher appends one line per started self-hosted job (from the webhook,
// so it costs no GitHub requests); the supervisor reads the lines back and reports p50 and p90.
// The targets this measures: p50 under 5 s, p90 under 30 s.
//
// The same record feeds what is shown outside the box (docs/showcase.md): each job's own wait, for its
// run-page line, and the 24 h numbers for the badge. Neither names a repository, so a private one's
// jobs count in the numbers without showing up in them.
import { appendFileSync, chmodSync, chownSync, closeSync, existsSync, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const ROTATE_BYTES = 1024 * 1024;
export const TARGETS = { p50Ms: 5000, p90Ms: 30000 };

/** The p-th percentile (0 to 100) by nearest rank; null for no samples. */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/**
 * The group that may read the private state files: status.json, metrics.prom, dispatcher.json,
 * dispatcher.beat and waits.jsonl (docs/isolation.md, Host state files). They name repositories and
 * rows, so no job may read them; the dashboard does, through a read-only bind, as gid 1001. The units set
 * PITLANE_READ_GID to that; unset or not a number gives null, and the files are root's alone.
 */
export function readerGid(value = process.env.PITLANE_READ_GID) {
  return /^\d{1,10}$/.test(String(value ?? '')) ? Number(value) : null;
}

/** 0640 with a reader group, 0600 without one. */
export const privateMode = (gid) => (gid === null ? 0o600 : 0o640);

/** The owner stays this process (root on the box) and the group becomes the reader's; no owners without getuid (Windows). */
function ownPath(path, gid) {
  if (gid !== null && typeof process.getuid === 'function') chownSync(path, process.getuid(), gid);
}

/** mkdir -p at mode, and the mode set again on a directory that was already there (made before this change). */
export function privateDir(dir, mode) {
  mkdirSync(dir, { recursive: true, mode });
  chmodSync(dir, mode);
}

/**
 * Replaces path whole with text, private from its first byte: the temp file is created at the private
 * mode and given its group before it takes the name, so a reader sees the old file or the new one,
 * whole, and no account outside the group ever sees either.
 */
export function writePrivate(path, text, gid) {
  const mode = privateMode(gid);
  const tmp = `${path}.tmp`;
  // Created new ('wx'): a mode given to a write applies only to a file it creates, and a temp file a
  // crash left behind may be 0644 from before this change.
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode, flag: 'wx' });
  try {
    ownPath(tmp, gid);
    chmodSync(tmp, mode);   // the umask may have taken the group's read bit at create
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  renameSync(tmp, path);
}

/**
 * Appends text at the private mode. The mode given to an append applies only when it creates the file,
 * and the files from before this change are 0644, so each append sets the owner and mode on the open
 * file before it writes.
 */
export function appendPrivate(path, text, gid) {
  const mode = privateMode(gid);
  const fd = openSync(path, 'a', mode);
  try {
    if (gid !== null && typeof process.getuid === 'function') fchownSync(fd, process.getuid(), gid);
    fchmodSync(fd, mode);
    appendFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * Gives files written before this change the private owner and mode; a file not there is skipped. The
 * rewrites do the rest, but a rotated waits.jsonl.1 is only ever renamed, never written.
 */
export function makePrivate(paths, gid) {
  for (const p of paths) {
    try {
      ownPath(p, gid);
      chmodSync(p, privateMode(gid));
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * Append one job's timing, private (appendPrivate). When the file passes ROTATE_BYTES it becomes
 * `<file>.1`, replacing the last; the rename keeps its owner and mode. A timing that carries the job's
 * id leaves it in the entry (`job`): jobRecorder reads the ids back when the dispatcher starts.
 */
export function recordWait(file, t, gid = readerGid()) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o711 });
  if (existsSync(file) && statSync(file).size > ROTATE_BYTES) renameSync(file, `${file}.1`);
  const job = Number.isSafeInteger(t.id) ? { job: t.id } : {};
  appendPrivate(file, `${JSON.stringify({ at: t.startedAt, repo: t.repo, runner: t.runner, waitMs: t.waitMs, ...job })}\n`, gid);
}

/** Lines of both files (older first) as entries; a damaged line is skipped, not fatal. */
export function readWaits(file) {
  const out = [];
  for (const f of [`${file}.1`, file]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (Number.isFinite(e.at) && Number.isFinite(e.waitMs) && typeof e.repo === 'string') out.push(e);
      } catch { /* a half-written line */ }
    }
  }
  return out;
}

/** { n, p50, p90, max } in ms of a list of entries; nulls, not zeros, for none. */
const statOf = (list) => {
  const w = list.map((e) => e.waitMs).sort((a, b) => a - b);
  return { n: w.length, p50: percentile(w, 50), p90: percentile(w, 90), max: w.length ? w[w.length - 1] : null };
};

/**
 * The names of this host's rows: the first field of every row the manifest lists, whatever its scope,
 * tier or mode, pool rows included. A row registers under its own name, so GitHub's runner_name for a
 * job one of these rows took is one of them.
 */
export function hostRowNames(manifestText) {
  const names = new Set();
  for (const line of String(manifestText ?? '').split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const name = line.trim().split(/\s+/)[0];
    if (name) names.add(name);
  }
  return names;
}

/**
 * The names the report windows count as this host's: its rows (hostRowNames of the manifest) and the
 * first field of every line of runners.retired. A row that left the manifest keeps the jobs it took in
 * the hour and day they ran in. A row of another host is in neither file, so its jobs stay out.
 * The name is all that is matched: a job a runner of a listed name takes on another host counts here
 * too, so a name on the list is given to no other runner (docs/pools.md, Retiring a row).
 */
export function reportRowNames(manifestText, retiredText) {
  const names = hostRowNames(manifestText);
  for (const name of hostRowNames(retiredText)) names.add(name);
  return names;
}

/**
 * reportRowNames while an install may be replacing the two files (runners/install.sh): the manifest
 * as the tick read it, then the retired list, then the manifest again. install.sh has a row on the
 * list before it takes it out of the manifest, and in the manifest before it takes it off the list,
 * so a row moving either way is in one of the three reads wherever they fall. A host with no list
 * has no retired rows, and a manifest that cannot be read again adds none to the tick's own read:
 * the tick goes on to its heals either way. `read` is for tests.
 */
export function readReportRowNames(manifestText, manifestFile, retiredFile, read = (file) => readFileSync(file, 'utf8')) {
  let retiredText = '';
  try { retiredText = read(retiredFile); } catch { /* no list: no retired rows */ }
  let again = '';
  try { again = read(manifestFile); } catch { /* the tick's own read stands */ }
  return reportRowNames(`${manifestText}\n${again}`, retiredText);
}

/**
 * The entries (waits or outcomes) a job one of this host's rows took: the self-hosted label alone also
 * matches a job another self-hosted pool ran for the same repositories, and one no runner took has no
 * runner name. The published numbers count only these (docs/method.md).
 */
export function ofHost(entries, rowNames) {
  return (entries ?? []).filter((e) => typeof e?.runner === 'string' && rowNames.has(e.runner));
}

/** { n, p50, p90, max } in ms for the entries inside the window; overall and per repository. */
export function summarize(entries, now, windowMs) {
  const inWin = entries.filter((e) => e.at > now - windowMs && e.at <= now + AHEAD_MS);
  const repos = {};
  for (const r of new Set(inWin.map((e) => e.repo))) repos[r] = statOf(inWin.filter((e) => e.repo === r));
  return { all: statOf(inWin), repos };
}

/** summarize() takes a record stamped up to this far ahead of now: the clocks that stamp and read differ by seconds. */
const AHEAD_MS = 60000;

/**
 * The last `count` hours as buckets ending now, oldest first: { from (ms), n, p50, p90 }. A day's p90
 * can be one hour's burst, and the buckets say which hour; none of them names a repository. The newest
 * bucket ends where summarize()'s window ends (now plus AHEAD_MS), so every record in the totals is in
 * exactly one bucket and the card and the bars never disagree.
 */
export function hourly(entries, now, count = 24) {
  const out = [];
  for (let i = count; i >= 1; i--) {
    const from = now - i * 3600000, to = i === 1 ? now + AHEAD_MS : from + 3600000;
    const s = statOf(entries.filter((e) => e.at > from && e.at <= to));
    out.push({ from, n: s.n, p50: s.p50, p90: s.p90 });
  }
  return out;
}

/**
 * A wait as people read it: "under 1 s", "14 s", "2 min 5 s"; '' for no number. Whole seconds only:
 * GitHub's created_at and started_at carry no fraction, so a tenth would be made up.
 */
export function fmtWait(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s === 0) return 'under 1 s';
  return s < 120 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** A runner name as a row gets it; anything else is never made into a path here. */
const ROW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Where the mint step leaves each row's current registration, beside the record directory. */
export const regsDir = (jobsDir) => join(dirname(jobsDir), 'regs');

/**
 * The record a job's completed hook reads (pitlane-job-summary.sh), at <dir>/<runner>. Its first line
 * is "<runId> <runAttempt> <waitMs> <wait as text>"; its second is the id of the runner registration
 * that ran the job.
 *
 * A row's registration takes one job, and its mint step (gha-ephemeral-mint.sh) leaves the new
 * registration's id at regs/<runner> before that job can start. The hook shows a record only when the
 * record's registration is the one in that file, so the record the row's previous job left is never
 * the next job's, even one of the same run and attempt, whatever was written here and when. Two
 * rules here keep the right record in place for the hook to find:
 *  - only the job of the row's current registration is written, so an older job seen late (a
 *    delivery sent again, a listing after a restart) does not replace the current job's record;
 *  - a record already carrying the job's registration is not written again, and that is read from
 *    the file: a write that failed is done at the job's next sighting, before or after a restart.
 * A registration minted before the mint step left the file has none, and its job gets no record.
 *
 * Only a runner with an instance directory under rowsRoot gets one. The file takes that directory's
 * group at 0640, so the row's own account can read it and no other row's can; the directory is 0711,
 * so no job can list the rows in it. Returns the path when it wrote the record, else null.
 */
export function writeJobRecord(dir, rowsRoot, t) {
  if (!Number.isSafeInteger(t?.runId) || !Number.isSafeInteger(t.runAttempt) || !Number.isFinite(t.waitMs) || !Number.isSafeInteger(t.runnerId)) return null;
  const row = rowDir(rowsRoot, t.runner);
  if (!row) return null;
  if (!registered(dir, t.runner, t.runnerId)) return null;
  const file = join(dir, t.runner);
  let written = '';
  try { written = readFileSync(file, 'utf8'); } catch { /* no record yet */ }
  if (written.split('\n')[1] === String(t.runnerId)) return null;
  mkdirSync(dir, { recursive: true, mode: 0o711 });
  chmodSync(dir, 0o711);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${t.runId} ${t.runAttempt} ${Math.round(t.waitMs)} ${fmtWait(t.waitMs)}\n${t.runnerId}\n`, { mode: 0o640 });
  try {
    // A file the row's group cannot read is worse than none: the hook would say nothing about the wait.
    if (typeof process.getuid === 'function') chownSync(tmp, process.getuid(), row.gid);
    chmodSync(tmp, 0o640);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  renameSync(tmp, file);
  return file;
}

/** A row's instance directory on this host (its lstat), or null when the name is no row's here. */
function rowDir(rowsRoot, runner) {
  if (!ROW_NAME.test(String(runner ?? ''))) return null;
  let row;
  try { row = lstatSync(join(rowsRoot, runner)); } catch { return null; }
  return row.isDirectory() ? row : null;
}

/** Whether the row's listener is still the registration `runnerId`: what its mint step left in regs/<row>. */
/** The registration a row's listener holds: the id its mint step left at regs/<row>, or null. */
export function registrationOf(dir, runner) {
  let text;
  try { text = readFileSync(join(regsDir(dir), runner), 'utf8'); } catch { return null; }
  return /^[1-9]\d{0,14}\n$/.test(text) ? Number(text) : null;
}

function registered(dir, runner, runnerId) {
  try { return readFileSync(join(regsDir(dir), runner), 'utf8') === `${runnerId}\n`; } catch { return false; }
}

/**
 * The jobs in `file` (jobRecorder's `openFile`), each with every field it needs. No file reads as
 * none, and so does one whose text is not a list; a file that is there and cannot be read throws.
 */
function readOpen(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  let doc;
  try { doc = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(doc)) return [];
  return doc.filter((j) => Number.isSafeInteger(j?.id) && typeof j.repo === 'string' && ROW_NAME.test(String(j.runner ?? '')) && Number.isSafeInteger(j.runnerId) && Number.isFinite(j.startedAt));
}

/** How long a recorded job's id is kept: the 24 h the numbers cover (docs/method.md). */
export const RECORD_KEEP_MS = 86400000;
/** How long a job GitHub answered 404 for is left before it is asked about again. */
export const ABSENT_RETRY_MS = 600000;
/** How often the kept ids are gone through for the ones past RECORD_KEEP_MS. */
const SWEEP_MS = 600000;

/**
 * Records each started job, whichever shows it and however often: its `in_progress` delivery, or a
 * listing of the jobs in progress (docs/method.md). A job has two writes and each is tried apart, so
 * one that throws does not stop the other:
 *  - its wait entry (recordWait), once per job id. The ids are read back from the entries on start,
 *    so a job recorded before a restart gets no second entry after it. An entry from before ids were
 *    kept is matched by its repository, runner and start instead: a row starts one job at a time.
 *    The repository is matched in any case: a delivery spells it GitHub's way, a listing the
 *    manifest's.
 *    An entry that could not be written is written at the job's next sighting;
 *  - its row's record (writeJobRecord), which reads from the file whether it is still to write.
 * Ids are kept for keepMs. A delivery for a job older than that is recorded again, as it was before
 * ids were kept; listed() leaves a job that old alone, so a job in progress for longer than keepMs
 * gets no second entry from the listing. A timing with no job id gets an entry every time.
 *
 * It also keeps the jobs whose outcome is still to ask for, in the repositories no delivery comes
 * from (`asks(repo)`, docs/outcomes.md): each job it is shown on a row of this host that carries
 * its id and its runner's registration, from its first sighting until close(). The set is written
 * whole to `openFile` (root's alone, 0600) at each change and read back on start, so a restart
 * keeps it; a write that fails is said through `log` once, the set stays in memory, the file
 * stays as it was (a restart then would miss a job opened since and ask again about one closed
 * since), and the write
 * is tried again at each record(), listed() and ended() until it goes through, with or without a
 * change since. A file that is
 * there and cannot be read on start is said too and never written by this process, so the jobs in
 * it are there for the next start to read. ended() gives
 * the ones to ask about; a closed job is not opened again by a listing that still shows it. One
 * GitHub answered 404 for (absent()) is left out of ended() for absentMs, then asked about again:
 * a 404 is also what a token that has lost sight of a private repository gets. A restart asks at
 * once. A job
 * that started more than keepMs ago is dropped, with no outcome: ended() and keeps() read its age
 * at each call, not at the sweep. So is one whose repository `asks` no longer names: its
 * deliveries bring the outcomes. `now` is for tests.
 */
export function jobRecorder({ waits, jobs, rowsRoot, gid = readerGid(), now = Date.now, keepMs = RECORD_KEEP_MS, absentMs = ABSENT_RETRY_MS, openFile = null, asks = () => true, log = () => {} }) {
  /** job id -> its start, for every job with a wait entry inside keepMs. */
  const known = new Map();
  /**
   * job id -> { repo, runner, runnerId, startedAt }: a job of a row here whose outcome is still to
   * ask for. `askAt`, in memory only, is when one GitHub answered 404 for is asked about again.
   */
  const open = new Map();
  const fields = ({ repo, runner, runnerId, startedAt }) => ({ repo, runner, runnerId, startedAt });
  /** job id -> when it ended, for every job closed inside keepMs. */
  const closed = new Map();
  /** "<repo> <runner> <start>" of the entries on start that carry no job id. */
  const legacy = new Set();
  const legacyKey = (repo, runner, at) => `${String(repo).toLowerCase()} ${runner} ${at}`;
  const born = now();
  let swept = born;
  for (const e of readWaits(waits)) {
    if (!(e.at > born - keepMs)) continue;
    if (Number.isSafeInteger(e.job)) known.set(e.job, e.at);
    else legacy.add(legacyKey(e.repo, e.runner, e.at));
  }
  let kept = Boolean(openFile);
  if (openFile) {
    try {
      for (const { id, repo, runner, runnerId, startedAt } of readOpen(openFile)) {
        if (startedAt > born - keepMs) open.set(id, { repo, runner, runnerId, startedAt });
      }
    } catch (err) {
      kept = false;
      log(`the jobs still to ask about were not read from ${openFile} (${err?.message ?? err}): the file is left as it is for the next start, and the jobs seen from here on are kept in memory only`);
    }
  }
  /** Whether the last write of the set failed: what is on disk is not the set. */
  let unsaved = false;
  const save = () => {
    if (!kept) return;
    try {
      mkdirSync(dirname(openFile), { recursive: true, mode: 0o700 });
      writePrivate(openFile, `${JSON.stringify([...open].map(([id, j]) => ({ id, ...fields(j) })))}\n`, null);
      if (unsaved) log(`the jobs still to ask about are written to ${openFile} again`);
      unsaved = false;
    } catch (err) {
      if (!unsaved) log(`the jobs still to ask about were not written to ${openFile} (${err?.message ?? err}): a restart now would start from what the file held before; the write is tried again until it goes through`);
      unsaved = true;
    }
  };
  // Every id past keepMs, whatever order the jobs were seen in; at most once per SWEEP_MS, from
  // record(), listed() and ended(), so a host whose listings show no job still drops them.
  // A write of the set that failed is tried again first, at every call: the job it was for is in
  // the set already, so no later change may come to write it.
  const sweep = () => {
    if (unsaved) save();
    const t = now();
    if (t - swept < SWEEP_MS) return;
    swept = t;
    for (const [id, at] of known) if (at <= t - keepMs) known.delete(id);
    let dropped = false;
    for (const [id, j] of open) if (j.startedAt <= t - keepMs) dropped = open.delete(id);
    if (dropped) save();
    for (const [id, at] of closed) if (at <= t - keepMs) closed.delete(id);
    if (t - born >= keepMs) legacy.clear();
  };
  return {
    /** One sighting of a started job. Throws the first write error after trying both writes. */
    record(t) {
      sweep();
      const errors = [];
      const has = t.id !== null && (known.has(t.id) || legacy.has(legacyKey(t.repo, t.runner, t.startedAt)));
      if (!has) {
        try {
          recordWait(waits, t, gid);
          if (t.id !== null) known.set(t.id, t.startedAt);
        } catch (err) { errors.push(err); }
      }
      try { writeJobRecord(jobs, rowsRoot, t); } catch (err) { errors.push(err); }
      if (Number.isSafeInteger(t.id) && Number.isSafeInteger(t.runnerId) && typeof t.repo === 'string' && asks(t.repo) && !open.has(t.id) && !closed.has(t.id) && rowDir(rowsRoot, t.runner)) {
        open.set(t.id, { repo: t.repo, runner: t.runner, runnerId: t.runnerId, startedAt: t.startedAt });
        save();
      }
      if (errors.length) throw errors[0];
    },
    /** Whether a runner has had the job: its id is kept from its first sighting, or from the wait on file at a start. */
    ran(id) {
      return known.has(id);
    },
    /** The jobs of a listing to record: each with an id that started less than keepMs ago. */
    listed(started) {
      sweep();
      const old = now() - keepMs;
      return started.filter((t) => t.id !== null && t.startedAt > old);
    },
    /**
     * The open jobs their row has let go: a row runs a job while its listener is still the
     * registration that took it (regs/<row>) and holds a worker (`working(row)`: the row's cgroup
     * as the tick read it, not what a listing said). Any other open job has ended, or its worker
     * is not up yet; GitHub says which.
     */
    ended(working) {
      sweep();
      const out = [];
      let dropped = false;
      const t = now();
      const old = t - keepMs;
      for (const [id, j] of open) {
        if (!asks(j.repo) || j.startedAt <= old) { dropped = open.delete(id); continue; }
        if (j.askAt > t) continue;
        if (registered(jobs, j.runner, j.runnerId) && working(j.runner)) continue;
        out.push({ id, ...fields(j) });
      }
      if (dropped) save();
      return out;
    },
    /**
     * Whether the job is still one to record an outcome for: open, and started less than keepMs
     * ago. One past that is dropped here. A round of requests can take long; each answer is held
     * to this before it is recorded.
     */
    keeps(id) {
      const j = open.get(id);
      if (!j) return false;
      if (j.startedAt > now() - keepMs) return true;
      open.delete(id);
      save();
      return false;
    },
    /** GitHub answered 404 for the job: it stays open, and ended() leaves it out for absentMs. */
    absent(id) {
      const j = open.get(id);
      if (j) j.askAt = now() + absentMs;
    },
    /** A job whose outcome is recorded, or that has none to record: it is not asked about again. */
    close(id, at = now()) {
      if (open.delete(id)) save();
      closed.set(id, Number.isFinite(at) ? at : now());
    },
  };
}

/**
 * Every job record given its row's current group again, at 0640 (ownJobRecords). A record takes the
 * row directory's group when it is written, so a record written before the row had a group of its
 * own keeps the shared group it had, and every row in that group can read it until the row's next
 * job rewrites it; a row that stays idle keeps the leak. A record whose row directory is gone is
 * made root-only: no row owns it. A temp file beside a record is a write in progress and is left
 * alone. Called on start, before the first tick. Returns the number of records changed.
 */
export function ownJobRecords(dir, rowsRoot) {
  let names;
  try { names = readdirSync(dir); } catch { return 0; }
  let changed = 0;
  for (const name of names) {
    if (!ROW_NAME.test(name) || name.endsWith('.tmp')) continue;
    const file = join(dir, name);
    let rec;
    try { rec = lstatSync(file); } catch { continue; }
    if (!rec.isFile()) continue;
    let row = null;
    try { row = lstatSync(join(rowsRoot, name)); } catch { /* no row directory: the record has no reader */ }
    const gid = row?.isDirectory() ? row.gid : null;
    const mode = privateMode(gid);
    const sameGroup = gid === null || typeof process.getuid !== 'function' || rec.gid === gid;
    if (sameGroup && (rec.mode & 0o777) === mode) continue;
    ownPath(file, gid);
    chmodSync(file, mode);
    changed += 1;
  }
  return changed;
}

/**
 * The numbers anyone may read (docs/showcase.md): the 24 h totals from summarize().all and
 * summarizeOutcomes(), and when given, the last hour (summarize().all over one hour), the hour
 * buckets from hourly() and the record's days from dailyRecord() in pitlane-outcomes.mjs. Nothing
 * here names a repository or a row. Run and felt time come from the
 * outcome record (runMs, feltMs), so they count the jobs that finished in the window, while the queue
 * wait counts the jobs that started in it; every key a reader had before stays where it was.
 */
export function publicStats(waits24, outcomes24, now, { lastHour, hours, days } = {}) {
  const stats = {
    at: new Date(now).toISOString(),
    window: '24h',
    jobs: waits24?.n ?? 0,
    queueWaitMs: { p50: waits24?.p50 ?? null, p90: waits24?.p90 ?? null },
    targets: { ...TARGETS },
    finished: outcomes24?.n ?? null,
    runnerSuspect: outcomes24?.suspect?.n ?? null,
    ran: outcomes24?.runMs?.n ?? null,
    runMs: { p50: outcomes24?.runMs?.p50 ?? null, p90: outcomes24?.runMs?.p90 ?? null },
    feltMs: { p50: outcomes24?.feltMs?.p50 ?? null, p90: outcomes24?.feltMs?.p90 ?? null },
  };
  if (lastHour) stats.lastHour = { jobs: lastHour.n ?? 0, p50: lastHour.p50 ?? null, p90: lastHour.p90 ?? null };
  if (hours) stats.hours = hours.map((h) => ({ from: new Date(h.from).toISOString(), jobs: h.n, p50: h.p50, p90: h.p90 }));
  if (days) stats.days = days.map((d) => ({ day: d.day, jobs: d.jobs, p50: d.p50, p90: d.p90, runP50: d.runP50, runnerSuspect: d.runnerSuspect }));
  return stats;
}

const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * A shields.io endpoint badge with two 24 h receipts, the median start (queue wait) and the median run:
 * "start 2 s · run 18 s". The colour reads the start alone, against its targets: green inside both,
 * grey with no jobs. With no run number yet the message is the start alone.
 */
export const BADGE_LABEL = 'CI measured';
export function badgeDoc(stats) {
  const base = { schemaVersion: 1, label: BADGE_LABEL, cacheSeconds: 300 };
  const { p50, p90 } = stats?.queueWaitMs ?? {};
  if (!stats?.jobs || !Number.isFinite(p50)) return { ...base, message: 'no jobs in 24 h', color: 'lightgrey' };
  const color = p50 < TARGETS.p50Ms && p90 < TARGETS.p90Ms ? 'brightgreen'
    : p50 < TARGETS.p50Ms ? 'green'
      : p50 < 3 * TARGETS.p50Ms ? 'yellow' : 'orange';
  const run = stats?.runMs?.p50;
  return { ...base, message: Number.isFinite(run) ? `start ${fmtWait(p50)} · run ${fmtWait(run)}` : `start ${fmtWait(p50)}`, color };
}

/** The 24 h half of the run-page line, "p50 2 s, p90 16 s across 1,240 jobs"; '' with no jobs. */
export function summaryText(stats) {
  const { p50, p90 } = stats?.queueWaitMs ?? {};
  if (!stats?.jobs || !Number.isFinite(p50) || !Number.isFinite(p90)) return '';
  return `p50 ${fmtWait(p50)}, p90 ${fmtWait(p90)} across ${grouped(stats.jobs)} ${stats.jobs === 1 ? 'job' : 'jobs'}`;
}

/** stats.json, badge.json and summary.txt in dir, each replaced whole (readers never see half a file). */
export function writePublic(dir, stats) {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const [name, text] of [
    ['stats.json', `${JSON.stringify(stats)}\n`],
    ['badge.json', `${JSON.stringify(badgeDoc(stats))}\n`],
    ['summary.txt', `${summaryText(stats)}\n`],
  ]) {
    const f = join(dir, name);
    writeFileSync(`${f}.tmp`, text, { mode: 0o644 });
    renameSync(`${f}.tmp`, f);
  }
}
