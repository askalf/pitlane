# Changelog

## Unreleased

### Published numbers

- The public page and badge now carry run time beside the start: the badge reads
  **CI measured | start 2 s · run 18 s** (the 24 h medians), and `stats.json` gains `ran`, `runMs`
  and `feltMs` (queued to done). Every earlier field is kept. The page is reorganised into Start,
  Run, Stable, how it is measured, and the method.
- [docs/method.md](docs/method.md) says where every published number comes from and how to check it.
- The record: the page and `stats.json` (`days`) carry each of the last 30 complete UTC days, with
  the jobs that finished in it, their median and p90 start, their median run and the
  runner-suspected failures. The page counts the days that met both start targets and draws one bar
  a day. Before, the last 24 hours were all a reader could check, so a bad week left no trace a day
  later. The days come from the outcome files the host already keeps for 45 days, so a host that
  has run for a month shows a full record at the first tick after the upgrade.
- The numbers behind the hourly and the daily bars are in two tables at the end of the page. Before, a
  sighted reader saw them only by holding a mouse over a bar.

### Install

- `runners/install.sh`: `check` reports the prerequisites; `install --config DIR` checks the
  config as one set, lays out the code, the units and the config at the paths the units name, and
  writes the dispatcher's and the supervisor's settings once (dry mode, a fresh webhook secret,
  observe-only), starting nothing. Without `--config` it upgrades the code and units in place.

### Runners

- The dispatcher no longer parks an idle listener that a waiting job may be handed. GitHub picks which
  idle listener gets a queued job; with two of them idle for one job (a repository's warm row and a
  pool row registered there, or two rows of the repository), the dispatcher counted one as taking the
  job and parked the other at its idle time, and a job GitHub had given to that one waited about 75 s
  for GitHub to take it back. A job a webhook has just announced keeps its listeners the same way
  while the listing catches up. The review cap still stops an idle review listener a waiting review
  could reach: that park is what keeps reviews at the cap.
- A row started for a slot that a park frees at the exec cap is started after the park, and waits for
  the next tick when the park left its listener running. Before, the start came first, and a listener
  that a job reached during its park put the host one over the cap.
- The row a webhook gives a job is kept for that job across ticks, until the job is seen with a
  runner, 15 s at most. A warm row with a job on its way reads idle, and a tick whose listing missed
  the job gave the row, or its exec slot, to another start; now the tick plans with the row taken.
  A webhook for a job the tick already listed, or one delivered again in those 15 s, decides nothing:
  before, it could count a warm row a second time and hold another start for a tick. When the job
  goes to another runner or the 15 s are over, the row can be given to another job at once. If it is a
  warm row its slot is free too, and a start that waited for a slot is made then, not at the next poll.
- A tick or a repeated webhook that comes just after a webhook said a job started gives it no second
  row. A listing read just before the start still showed the job queued, with its row busy, and
  another row could be started for it. The row that has the job holds its slot from that webhook on,
  also before its worker is seen. A webhook repeated for a job whose start is on
  record starts nothing for a day. After a restart that holds for the starts of that day still on file.
- A job a webhook announced that has no row, because the exec cap was full or another job took its
  row, is looked for again after 5 s when the listing missed it, and when any job ends. Before, it
  could wait for the next poll with a slot free.
- A job whose webhook comes just after its row was parked is started by the next tick that lists it, if
  the exec cap has room. The row was kept for the job as if it still listened, and the job waited 15 s
  for it.
- A webhook that spells the repository in another case than the manifest starts its row at once. The
  job used to wait for the listing.
- A pool entry that a pool row has claimed is not written again by a webhook, for that job or another.
  A second pool row could register for the same job.
- While jobs wait on the exec cap, an idle listener none of them can use is parked after 10 s, where
  it kept its slot for 30 s. The dispatcher looks again every 5 s until then: with no job ending it
  used to look at the next poll only.
- The supervisor reports `jobs-stopped`, critical, when a job in the dispatcher's queue that an enabled
  row could take has waited 15 minutes and no job ran on the host in that time, whatever the cause.
- A runner whose token has spent GitHub's hourly requests waits for the hour to start over instead of
  asking again every 30 seconds, and is no longer held for those failures. The supervisor no longer
  stops checking a repository's registrations until its next restart because of one such refusal, and a
  hold made under one runner version is lifted once the row runs another.
- The supervisor asks GitHub once an hour when the pinned runner version stops getting jobs, and
  reports it (`version-ending`) from the moment a day is named. A row whose runs keep ending without
  a job is reported as a crash loop from 5 in 5 minutes, and in heal mode it is held for an hour from
  10. A runner whose version GitHub refuses exits 0, so it was started again at once, without end,
  and used up the GitHub App's hourly requests.
- The dispatcher and the supervisor manage the rows of any owner the manifest names
  (`repo:<owner>/<repo>`, `pool:<owner>`); before, only the `askalf` owner's rows were managed and
  any other was skipped without a word. `gha-runners-apply.sh status` reads the token file
  `GHA_TOKEN_ENV` names, as the dispatcher and the supervisor do.
- The mint step keeps a digest of the previous job's worker log before each cycle's reset, so the
  time between a job's last step and the runner reporting it done can be attributed
  ([docs/run-time.md](docs/run-time.md)).
- A new runner version is unpacked beside its place and moved in at once, so a row that starts during the
  upgrade copies the whole version or the old one. A row whose pinned version is not installed yet goes on
  with the version it has; before, a new pin stopped every row until `upgrade` had run.
- Rows whose labels are listed in `PITLANE_SUMMARY_SKIP_LABELS` (default `fleet-status`) run no
  job-completed hook: two fewer uploaded files on short status jobs.
- Rows for status-check jobs run on the read tier, off the exec tier's cap, with a second such row per
  repository so a burst of them does not queue behind one.

### Fuzzing

- Four Jazzer.js targets in `fuzz/` feed hostile input to the code that reads input pitlane does not
  control: webhook deliveries (`webhook_delivery`), the runner config files (`runner_config`), the
  act log and config box-ci reads (`box_ci`), and the host text and records the supervisor reads
  back (`host_state`). `.github/workflows/fuzz.yml` runs them weekly, on demand, and on a pull
  request that touches a target or the code under one (60 s per target; a pull request that touches
  neither reports green without fuzzing). `node fuzz/run.mjs` runs the same targets locally. The
  ClusterFuzzLite config in `.clusterfuzzlite/` backs a weekly coverage report (`cflite.yml`),
  which cannot fuzz JavaScript; `fuzz.yml` is the fuzzer.

### Fixes

- A webhook delivery whose `workflow_job` fields are objects instead of text (`runner_name`,
  `conclusion`, a step's `name` or `conclusion`, a timestamp) threw inside the dispatcher's request
  handler. They now read as absent.
- `runner-config.mjs` took a manifest account named `constructor`, `toString` or `__proto__` for a
  known account; it now reports that no unit template runs as it.
- box-ci threw on an act log whose `step`, `time` or matrix values were objects, on a config whose
  events, labels, branches, workflows or vars were objects, and on a pull request or branch head
  whose sha or branch was not text. An object or list in one of those config fields is now a `config:`
  error (a number or boolean is still converted to text, as before); a head that is not text is not
  planned.
- The supervisor threw on a `dispatcher.json` queue holding a non-object entry or non-text labels,
  and on a wait or outcome line whose `runner` was not text.

### Docs

- The README states exactly what is isolated and what is not, which modes keep state between jobs,
  that build rows run as root, and that exec rows have no docker socket.
- A minimal one-repository example ([docs/example-minimal.md](docs/example-minimal.md)), a docs
  index with a glossary ([docs/README.md](docs/README.md)), and a comparison with other self-hosted
  runner designs.
- Issue forms, a pull request template and CODEOWNERS.

## 1.0.0

The first public release: the runner core (manifest, apply script, JIT mint and run scripts, the
scale-to-zero dispatcher, the supervisor, CPU windows, per-row accounts and the isolation canary),
box-ci, and the public page and badge with the 24 h queue wait. The source tarball is attested
through GitHub OIDC; `gh attestation verify pitlane-1.0.0.tar.gz --owner askalf`.
