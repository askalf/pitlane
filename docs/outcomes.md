# Job outcomes

The target is no job lost to the runner. That needs a record of how every job ended, kept long enough to
read as weeks. This is that record.

## What is recorded

One line per finished self-hosted job, from the `workflow_job` `completed` delivery the dispatcher already
receives for the queue-wait record. It costs no GitHub requests.

A repository no delivery comes from gets its lines another way. The dispatcher keeps each job it
is shown on one of this host's rows: by a listing of the jobs in progress, or by its search for a
job a row took that no listing has shown, which finds it finished too
([docs/showcase.md](showcase.md), "With no webhook"). Once the row has let the job go (its listener
is a new registration, or its cgroup holds no worker) the dispatcher asks GitHub for that job: one
request a job, not kept in the dispatcher's cache. A tick starts a round of these requests and does
not wait for it, so GitHub answering slowly holds no start or park; the next round starts at the
first tick after the last one has ended. A job GitHub shows finished is recorded from the answer,
which has the delivery's fields. One it still shows running is asked about again in the next round,
as is one whose request failed, one the rate floor held back and one shown finished with no
completion time. One GitHub answers 404 for is left for ten minutes and then asked about again,
and so on until it is 24 h old: a token that cannot see a private repository gets 404 for a job
in it, and a round's request can meet that after the tick's listing went through. The ten minutes
are kept in memory, not in the file: a dispatcher that restarts asks about the job in its first
round. One that is gone (410) gets no line. A repository whose listing failed at the last tick is not asked about until a tick
lists it again.

The jobs still to ask about are kept in `open-jobs.json` beside the outcome files, written whole at
each change and read back when the dispatcher starts, so a restart loses none. A write that fails
leaves the file as it was, so a restart then starts from the jobs it held before: one opened since
is not in it, and one closed since still is. The write is tried again until it goes through, with or without a change to write: each time a delivery
shows a started job, each time a listing or a search reads a page of a run's jobs, and each time
a round of requests starts. A file that is
there and cannot be read at a start is left as it is for the next one. A job neither a
listing nor that search found gets no line, and neither does one that started more than 24 h ago,
whenever its answer comes. A
repository stops being asked about at the first delivery for a self-hosted job of it since the
dispatcher started; GitHub's spelling of its name and the manifest's may differ in case.

Lines go to
`/var/lib/askalf/pitlane/outcomes-YYYY-MM-DD.jsonl` (override with `PITLANE_STATE_DIR`), one file per UTC
day, files older than 45 days dropped. The queue-wait record in `/run` is gone at reboot; this one is not.
The lines name repositories and rows, so the directory is 0700 and each file 0600, root's alone
(`docs/isolation.md`, Host state files).

```json
{"id":123,"at":1792101000000,"repo":"askalf/dario","runner":"dario-exec-e1","conclusion":"failure","class":"job-failed","waitMs":2000,"runMs":61000}
```

A job recorded twice counts once (by `id`). A suspect line also carries `bad`: up to four non-success
step names with their conclusions, so the classes can be checked against real jobs.

## Classes

The class is read from the job object alone. It is a suspicion, not proof.

| Class | Meaning |
| --- | --- |
| `success`, `skipped` | as reported |
| `cancelled-queued` | cancelled before any runner took it |
| `cancelled`, `timed-out` | the job's own cancellation or time limit |
| `job-failed` | a step of the job failed |
| `setup-failed` | the "Set up job" step failed, so the runner could not start the job; an action that will not download lands here too, so this is an upper bound |
| `runner-lost-suspect` | the job failed and no step reports a failure: the runner went away |
| `oom-killed` | a job that would be `runner-lost-suspect`, whose runner's unit the kernel OOM-killed while it ran: the dispatcher reads the kernel log for that job's run when the delivery lands and counts a kill only inside the span the job was certainly running (one second after GitHub's whole-second start, to its completion); a job without both times is never reclassed |
| `other` | any other conclusion |

`setup-failed` and `runner-lost-suspect` are the suspect classes. The number to watch is their share of
all jobs. `oom-killed` is not one: the runner did its part and the job ran out of memory, which the
supervisor's slice-pressure finding reports from the slices.

## Where it shows

The supervisor reads the files each tick and puts `outcomes` (last hour and last 24 hours: counts by
class, the suspect share by runner, run and wait percentiles) in `status.json`, and in `metrics.prom` as
`pitlane_jobs{window,class}`, `pitlane_runner_suspect_jobs{window}` and `pitlane_job_run_p50_ms` and
`_p90_ms`. A `runner-suspect` warning names the rows when any job in the last hour is suspect.

The files are also the public record: each tick the supervisor summarizes the last 30 complete UTC
days from them, one line of numbers a day and no name (`dailyRecord`, [docs/method.md](method.md),
The record). It keeps each day's summary and reads a day's file again only when the file's size or
time changed or the host's rows did, so a tick does not read a month of jobs. A day's file that is
there and cannot be read is not a day with no jobs: that tick publishes no days at all and says so
in the journal, nothing is kept for the day, and the next tick reads it again.

## Limits

- For a repository whose deliveries arrive, it sees a job only through its `completed` delivery, so
  only while the dispatcher's webhook is up: a job whose delivery is lost is missing, not wrong. For
  a repository with no deliveries, it sees the jobs a listing showed in progress and the ones its
  search found. A pool row's job that no listing showed in progress is missing, and so is one the
  dispatcher was still looking for when it restarted, or one whose worker its once-a-second look
  never saw. The GitHub-side count of runs is the check on both.
- A job that dies with the runner may never produce a `completed` delivery that reflects it. If a
  job-level class turns out to miss this, the supervisor's journal check (failed exits per unit) is the
  second source; the two are compared before a claim rests on either.
- The classes are refined from the `bad` lines of real suspect jobs. Until a few exist, treat the share
  as a list of jobs to read, not a rate to quote.
