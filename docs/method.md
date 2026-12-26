# How the published numbers are measured

Every number on [pitlane.askalf.org](https://pitlane.askalf.org/), in its
[stats.json](https://pitlane.askalf.org/stats.json) and on the badge comes from GitHub's own
timestamps for the jobs the runners took. Nothing is sampled and nothing is estimated. This page says
where each number comes from, what is left out, and how to check it.

## The sources

- **Start (queue wait).** When a runner starts a job, GitHub sends a `workflow_job` webhook with
  `action: in_progress`. Its `started_at` minus its `created_at` is the job's queue wait: from GitHub
  creating the job to a runner starting it. The dispatcher records one entry per job
  (`recordWait` in [runners/pitlane-waits.mjs](../runners/pitlane-waits.mjs)). A job whose delivery
  has not arrived when the dispatcher's own listing shows it in progress is recorded from that
  listing, which gives the same two times. With no deliveries, a job no listing showed in progress
  is looked for among the repository's newest runs and recorded from there, finished or not
  ([docs/showcase.md](showcase.md), "With no webhook"). The job's id is kept with the entry and keeps the job to
  one entry, across a restart of the dispatcher too (`jobRecorder` in
  [runners/pitlane-waits.mjs](../runners/pitlane-waits.mjs)). GitHub gives both times in whole
  seconds, so every wait is a whole number of seconds.
- **Run.** When the job finishes, the `workflow_job` webhook with `action: completed` gives its
  `completed_at`; run time is that minus `started_at`. It includes the runner's wrap-up after the last
  step ([docs/run-time.md](run-time.md)). For a repository no delivery comes from, the dispatcher
  asks GitHub for each job of its own rows once the row has let the job go, and the job as the API
  returns it gives the same times. The dispatcher keeps one line per finished job
  ([docs/outcomes.md](outcomes.md)), and a job recorded twice counts once.
- **Queued to done.** One job's wait plus its run, for the jobs where both are known.
- **Runner-suspected failures.** Each finished job is classed from its job object: a job that
  failed with no failing step (`runner-lost-suspect`) or whose setup failed (`setup-failed`) is
  counted against the runner. One class also reads the host's kernel log: a job that failed with no
  failing step while the kernel OOM-killed its runner is `oom-killed`, the job's own memory, and is
  not counted. It is a suspicion, not proof; [docs/outcomes.md](outcomes.md) lists every class.

## The window and the percentiles

- **Window.** The last 24 hours, rolling: an entry counts when its time is after now minus 24 h. The
  page and stats.json are rewritten every minute. `lastHour` uses the last 60 minutes and `hours`
  splits the 24 h into 24 one-hour buckets.
- **Percentiles.** Nearest rank: sort the values, and the p-th percentile is the value at position
  `ceil(p / 100 * n)`, counting from 1 (`percentile` in
  [runners/pitlane-waits.mjs](../runners/pitlane-waits.mjs)). The median is p50, the slow tail p90.
  No interpolation, so every published value is a real job's value.
- **Counts.** `jobs` counts the jobs that started in the window and `finished` (and `ran`) the jobs
  that finished in it, so the two differ by the jobs still running at either edge.

## The record

The 24 h window forgets: a burst on Monday is gone from it by Wednesday. The record keeps the same
measurements by the day, for the last 30 complete UTC days (`days` in stats.json, oldest first).

- **A day.** 00:00 to 24:00 UTC. Today is not in the record; the 24 h window has it, and a day is
  added at the first tick after it ends.
- **Its jobs.** The jobs that finished in that day and that one of this host's rows took, from the
  outcome files ([docs/outcomes.md](outcomes.md)), which are kept on disk for 45 days. The queue-wait
  file the 24 h start numbers read is not kept that long, so a day's start numbers come from the
  finished job's own `created_at` and `started_at`, the same two times. A job that waited before
  midnight and finished after it counts in the day it finished.
- **Its numbers.** `jobs` (finished), `p50` and `p90` (the start, over the jobs a runner started),
  `runP50` (the median run) and `runnerSuspect`. Nearest rank, as above. A day with no jobs has
  nulls, not zeros.
- **Met or not.** A day met its targets when its `p50` is under `targets.p50Ms` and its `p90` under
  `targets.p90Ms`. The page counts those days among the days that have a start number, and says
  how many days had no jobs and how many had jobs with no start time; neither is in either count. Nothing in stats.json carries the verdict: it is these two comparisons,
  for a reader to make again.
- **A day can still change.** A job's outcome that arrives late (a delivery GitHub sent again, or
  one the dispatcher found by asking) is written to the day the job finished, and the supervisor
  reads that day again (`dailyRecord` in [runners/pitlane-outcomes.mjs](../runners/pitlane-outcomes.mjs)).
  A row that leaves `runners.retired` takes its jobs out of every day it ran in, as it does out of
  the 24 h window.

## What is left out

- Jobs that ran anywhere else, on GitHub-hosted runners or another self-hosted pool, are not in the
  numbers: only jobs one of these runners took. Membership is decided by name. Each row registers
  under its own name, so a job counts only when the runner GitHub names for it (`runner_name` in the
  webhook) is one of the rows in this host's manifest, pool and persistent rows included, or a row
  this host retired (`runners.retired`), so a job a retired row took stays in the hour and day it ran
  in (`reportRowNames` and `ofHost` in [runners/pitlane-waits.mjs](../runners/pitlane-waits.mjs),
  applied by `hostNumbers` in [runners/pitlane-supervisor.mjs](../runners/pitlane-supervisor.mjs)). The
  self-hosted label alone is not enough: another self-hosted pool serving the same repositories
  carries it too. Two things follow from matching the name alone. A name on `runners.retired` stays
  this host's for as long as it is listed: a runner registered under it anywhere else, for a
  repository whose jobs this host records, would be counted here, so a listed name is not used
  again ([pools.md](pools.md), Retiring a row). And a row an install moves between the two files has
  to be found in one of them throughout. `install.sh` puts the list in place twice: first holding
  the rows it had and the rows it gets, then, after the manifest, as the config has it. The
  supervisor reads the manifest, the list, and the manifest again (`readReportRowNames`). A row moving
  either way is in one of those reads wherever they fall, and in one of the two files when an
  install stops partway.
- A job no runner took, such as one cancelled while it waited, has no runner name, so it is not
  counted either.
- Nothing published names a repository, a runner or a single job; the totals are all there is.

## Warm and cold

A *warm* row keeps an idle listener between jobs, so its next job starts in about 2 s. A *cold* row
registers first, about 15 s ([docs/pools.md](pools.md)). The median start reflects the warm rows; a
burst that needs cold rows, or more rows than are free, is what moves the p90. The hourly buckets show
which hours did.

## Checking it

`stats.json` holds the same numbers the page shows:

```
curl -s https://pitlane.askalf.org/stats.json
```

| Field | Meaning |
| --- | --- |
| `at` | when the numbers were written (UTC) |
| `window` | `24h` |
| `jobs` | jobs started in the window |
| `queueWaitMs.p50`, `.p90` | start, in milliseconds (whole seconds) |
| `targets.p50Ms`, `.p90Ms` | the start targets |
| `finished` | jobs finished in the window |
| `ran` | finished jobs with a run time |
| `runMs.p50`, `.p90` | run, in milliseconds |
| `feltMs.p50`, `.p90` | queued to done, in milliseconds |
| `runnerSuspect` | runner-suspected failures among the finished jobs |
| `lastHour` | `jobs`, `p50`, `p90` of the start over the last 60 minutes |
| `hours` | 24 buckets of `from`, `jobs`, `p50`, `p90` |
| `days` | the record: up to 30 days of `day` (UTC date), `jobs` (finished), `p50`, `p90` (start), `runP50`, `runnerSuspect` |

On your own host, the same numbers come from the files the supervisor reads: the job records under
`/run/askalf/pitlane` and the outcome files described in [docs/outcomes.md](outcomes.md).
