# Pools and caps

A repository's cap is the number of rows it has in `runners.manifest`. Each row is one
ephemeral runner slot: it takes one job, exits and registers again (about 15 s). The
dispatcher starts one stopped row per queued job that no idle listener can take, so a
burst of N jobs starts min(N, rows) listeners at once and the rest wait for a slot to
come back. The cap is the burst size a repository can absorb without queueing.

## What sets a cap

1. **The repository's own fan-out.** Count the self-hosted jobs a single push or pull
   request runs in parallel, from the workflow files. For example, dario's `ci.yml` runs
   one `validate-package-json` job, then five side by side (`build` for Node 18, 20 and
   22, `test`, `docker-inputs`), then `docker-cap-drop-smoke`. With two rows, two jobs
   run and three wait, each wait stretched by a 15 s re-registration. That is the queue tail
   a cap below the fan-out produces.
2. **The tier's budget.** `gha-exec.slice` has 700% CPU and 8 GB (`gha.slice` 10 GB). A cap is only useful
   while the repositories that burst together fit it. Rows that are not running cost
   nothing; a running Node test job is about 0.5 to 1 GB.
3. **Warm vs cold.** Warm rows (`WARM=` in the dispatcher's env) stay up between jobs and hold an
   idle listener's memory. A cap above the warm count is the cold, scale-to-zero part of the pool.

## Rule

`cap = max parallel self-hosted jobs of one push`, rounded up, then reduced until the
caps that burst together fit the tier's CPU and memory. Warm = 1 per repository that
queued 15 s or more at least once a day; add a second warm row only where the first job
of every burst is followed by a second at once.

## The exec cap, across repositories

Per-repository caps add up: one change pushed to several repositories at once can run many more exec
jobs than the slice has CPUs, and a job that takes 10 s alone takes several times longer. `EXEC_CAP`
in the dispatcher's env limits how many exec-tier rows hold a job slot at once, across
every repository it manages:

- a row holds a slot while it runs a job, or while it runs idle and is not warm (it was
  started for a job and has not parked yet);
- a start that would pass the cap does not happen; the job stays queued and the next tick
  tries again. While jobs wait, a finished job ticks the dispatcher at once (webhook);
- while jobs wait, an idle exec listener that no queued job can use, not warm and idle for
  10 s, is parked at once to make room instead of after `IDLE_MIN`. While there is one short of
  that, or still starting, the dispatcher looks again every 5 s and does not wait for the poll. A
  listener parked so starts again for its repository's next job, which takes 15 to 20 s;
- an idle warm listener holds no slot until it takes a job. GitHub hands a job straight to
  a warm listener, so the warm exec rows can carry the count past the cap by at most their
  number;
- org-scoped rows (OSS) and read and build tier rows are not counted. The fleet status job
  (label `fleet-status`) runs on a read-tier row of its repository for that reason: it takes a few
  seconds and reads only the API, and on an exec row each one held a slot a test job was waiting for.
  Each such repository has two status rows, since a PR burst fires status jobs faster than one
  ephemeral row takes them (a job plus its re-mint is about 18 s).

Start at about one job per CPU of the slice. The queue-wait alert will fire during a
burst that waits on the cap; read job duration next to it (`pitlane-outcomes`). `0` or
unset turns the cap off.

## The Redline cap

Redline's review rows (read tier, label `redline`, one or more per repository) are not under `EXEC_CAP`, and a
repository's rows are its limit on how many of its reviews run at once. A review is a checkout, a node process
and remote model calls, so it needs a little memory and almost no CPU, but every busy row holds a runner
listener, a worker and that process inside `gha-read.slice` (300% CPU, 3G), and a burst across many
repositories could add up to more than the slice holds. `REDLINE_CAP` in the dispatcher's env is the target:
how many `redline` rows hold a slot at once, across every repository, kept each tick and each webhook kick. A row holds a slot while it runs a job
or idles unparked; a review that would need one more waits (counted in `held`, with `heldBy` in the tick's
answer, and logged as `redline cap`), and an idle review listener is parked at once to make
room while reviews wait. It is counted apart from the exec cap, and the fleet status rows (read tier, label
`fleet-status`) are under neither. A Redline row is never warm (`WARM` is ignored for it): every running review
listener, busy or idle, holds a slot, and an idle one takes a review only while fewer than the cap have one.

It is a target, not a hard ceiling, because GitHub gives an idle listener a job on its own, between ticks. Review rows
are started only below the cap, so in steady state the busy ones never pass it. What can pass it is idle review
listeners already running above it, which exist only after the cap is lowered or when many rows are started
together (a boot, an `apply`): the dispatcher parks the excess at its next tick or kick (at most `POLL_SEC`, 30 s by
default), and a review that arrives before that can reach one. So busy rows are at most the cap plus the idle review
listeners above it at that moment. In steady state that is 8 rows, about 2.8G of the slice's 3G at the estimate; right
after an `apply` or a boot that starts every review row it is the number of rows for up to one tick, which the slice
would not hold if reviews arrived in those seconds, so run `apply --restart-idle` while the review queue is quiet.

Unset, `REDLINE_CAP` is 8, `DEFAULT_REDLINE_CAP` in the dispatcher: gha-read.slice allows 3G and a busy review row is
taken as 350 MB (an estimate, not a measurement), which makes 8 the most that fit; a test keeps the default inside
the slice's `MemoryMax`. So the review rows are never uncapped, whatever order the rows and the environment are
changed in; only an explicit `REDLINE_CAP=0` turns it off. Read `pitlane-waits` for the redline label next to the
slice's memory and set `REDLINE_CAP` to move it.

## Adding rows

Add the rows to `runners.manifest`, deploy, then on the host run `gha-runners-apply.sh bootstrap`
(creates each new row's `/srv/gha/<name>` directory; safe to rerun) and then
`gha-runners-apply.sh apply --restart-idle`. `apply` holds a row whose directory is missing
instead of enabling it: an enabled unit without its directory crash-loops (status 226).

On a host whose dispatcher runs, add `--parked` (`apply --restart-idle --parked`) when the new rows
are many or work is queued for them. Without it `apply` starts each new repository row, so the new
rows all listen at once, and GitHub gives a listening row a queued job whatever the dispatcher's caps
say, until the dispatcher has parked the idle ones. With it `apply` enables each new repository row
stopped, under a park mark, as it does a pool row: the dispatcher starts the row for a queued job,
inside the exec and Redline caps, and starts a row it keeps warm.

For a row in a repository the registration token does not cover yet, `apply` also holds the row and
says which token file and repository: add the repository to the fine-grained token (Administration read
and write; for an org row, Self-hosted runners write) and run `apply` again. An enabled unit without that
access fails at start with "could not remove stale registration". The check is one GitHub call per
repository per run, made only for a row about to be enabled; a rate limit or network error does not hold
a row.

## Where rows are spent

| Kind of repository | Exec rows | Why |
| --- | --- | --- |
| wide fan-out (a push runs a dozen jobs across workflows) | several of its own, up to its burst | the burst would otherwise go to the pool and compete with every other repository |
| every other repository with traffic | 1 and the pool | the own row is the warm, 2 s path for the first job; the burst goes to the pool |
| a repository that calls the Redline fix workflow | 1 extra `<repo>-fix-e1` | the fix workflow reads the fix lane's key file, so it runs on rows of its own (label `<repo>-fix`) that the dispatcher parks when idle; see isolation.md, Key files |

A repository folds into the pool by dropping its cold rows beyond the first (see Retiring a row).
Demand is checked before a repository's rows change (below).

## Measuring it again

Do not walk the GitHub API run by run for every repository: one pass over a dozen repositories
costs most of the 5,000 requests an hour. Read demand where it is cheap:

- the dispatcher's journal (`start ...` lines give the repository and time of every
  burst and how many rows it needed), and
- the workflow files, for the fan-out of one push.

## The shared pool

The queue tail is not the runner cycle (job done to the next job running on the same row takes seconds;
GitHub hands an already-queued job to a fresh listener in about 2 s) but the rows. A User account has no
runner group a warm listener could serve every repository from, and every repository row is bound to one
repository, so a repository with two rows queues while another repository's rows idle.

Pool rows (`pool-e1` .. `pool-e<n>`, scope `pool:<owner>`, tier exec, account `gha-exec`, their own
accounts through `runners.isolated`) belong to no repository. The repository is decided at each
start:

1. The dispatcher routes a queued job to the pool when no row of its repository can take it now
   (none idle, none stopped) and a plain exec row of the repository covers it: a job no row runs
   is not the pool's to guess at, the fix lane's jobs (label `<repo>-fix`) stay on the fix
   rows, the rows meant to hold that lane's key (isolation.md, Key files), and a Dependabot job
   (label `<repo>-deps`) stays on its row, because it runs a new dependency's code and a pool row
   goes on to serve other repositories. A row that carries the label `no-pool` is never a plain exec
   row, so a job that only such rows cover, whatever labels it asks for, waits for one of them: a
   pool row keeps its tool cache from one job to the next, whichever repository each came from, and
   a `no-pool` row runs jobs with secrets that must not read it. A job that asks for a label ending `-solo` stays on the
   rows that carry that label: it is too large to run beside its own repeat in `gha-exec.slice`
   (platform's Build & Typecheck, label `platform-solo`, peaks near 7 G of the slice's 8 G), so
   its rows decide how many run at once; the same rows' other jobs still reach the pool. It writes one entry per such job into
   `/run/askalf/pitlane/pool-queue/<job id>` (`repo:<owner>/<name> <labels>`) and starts one
   stopped pool row per job, under `EXEC_CAP` like any exec row. A verified webhook kick names
   its job, so every job of a burst is given its row before the next listing (`kickPlan`, in the
   tick's order: an idle row of the repository, a stopped one, the pool), and the row is marked
   promised, so the next kick does not count it again. A kick that looked only at the pool would see
   the same warm idle row on every kick of a burst and do nothing, and the burst's other jobs would wait
   for the listing, two starts per tick.

   A tick replaces the readings the kicks decide on, and neither its listing nor its unit readings
   show a job on its way to a row: the listing can miss a job announced while it was out, and the
   row reads idle until its worker starts. So the row a kick gave a job is kept by job id (a
   promise), and the tick and the kicks both read those readings with the promised rows counted as
   holding their jobs: such a row is given to no other job and keeps its exec slot. A promise ends,
   for the tick and the kicks alike,
   - 15 s after the delivery. A later delivery of the same job does not renew it, decides nothing
     while it lasts, and is decided afresh once it is over;
   - when the job is seen with a runner, on that row or another: its `in_progress` or `completed`
     delivery, or a tick's listing that shows it in progress;
   - at a tick that reads the row busy, or down when the kick took it for an idle listener (it was
     parked since the tick before, or parked itself), or whose manifest does not have it any more.
   A warm row whose promise ends without the job holds no slot any more, and a start that waits on a cap
   is looked at again then, not at the next poll. So it is when any job ends: a job a webhook
   announced counts as waiting while it has no row, though no tick has planned it yet. The cap can have
   been full, or another job can have taken the row promised to it. When a listing misses such a job
   the dispatcher looks again after 5 s, until one shows it or 15 s have passed since the webhook. If
   the repository's listing failed it waits for the poll, or for a job that ends. A cold row a kick started is a running listener and
   keeps its slot until it is parked, promise or not. A webhook for a job a tick planned decides
   nothing either: the tick gave the job its row and counted its slot. Nor does one for a job an
   `in_progress` or `completed` delivery has named, until a tick whose listing begins 15 s after that
   delivery or later. Until then no tick plans that job, which a listing read before it started still
   shows queued, and the row that has it counts as busy until its `completed` delivery, though its
   worker is not seen yet. A start that was planned before the delivery and waits for a park is made
   all the same. A webhook sent again later still decides nothing either when the job's wait is on
   record: for 24 h after its start, of which a restart keeps what the waits on file still show. If the promised job went to
   another listener and nothing has said so yet, the row stays counted for the rest of the 15 s, which
   can hold one start at a full exec cap. The cap limits starts: a job can still go to a warm row that
   is listening at a full cap, and the count is over by each warm row that takes one so. The pool entry a webhook wrote stays
   for 15 s, whatever becomes of the promise. In that time it is not written again while the row that
   claimed it, which can be any row of the pool, comes up for the job. Once that row has a job, or is
   down, a tick that routes the job to the pool writes the entry again, for the row that starts in its
   place. The state file shows the unit readings, not
   the promises; its `load` counts them.
2. The mint step of a pool row claims the oldest entry (the lowest job id) by renaming it to `.<row>` (its claim
   file, which the dispatcher reads to know which repository the row serves; one rename, so two
   rows never take one entry), mints a JIT config for that repository with the job's labels, and
   the row takes the job as a repository row would. After the job the unit restarts and claims
   again, so a burst is served at the plain cycle (seconds between jobs).
3. With nothing to claim the mint step lingers 20 s for the next entry, then parks the unit
   itself: it writes the park mark and exits 75, which under the templates' `ExecCondition=`
   leaves the unit inactive, not failed, and unrestarted (a `systemctl stop` from inside the mint
   step leaves the unit failed). A pool row that registered and found no job (its
   entry's job was taken by the repository's own row meanwhile) is parked by the dispatcher after
   45 s idle, not `IDLE_MIN`: its registration serves one repository, and the pool's worth is
   being free for the next. The 45 s count from the first tick that sees the unit `active` with no
   job, never from the start: a unit still activating (the mint step: claiming, minting, lingering)
   is not idle and is not parked, because a stop then kills the mint step with the unit's SIGINT
   (a mint that runs long under CPU pressure would be killed that way). `SuccessExitStatus=SIGINT` in
   the templates makes such a stop end inactive anyway, and the supervisor names a pool unit left
   failed (`failed-at-rest`). Pool rows are never warm.

   Every dispatcher park (a pool row's or a repository row's) removes the row's GitHub
   registration first, then marks and stops the unit. A stopped listener stays online to GitHub
   for about a minute, and a job queued in that minute is handed to it and waits for GitHub to
   take it back (a wait of over a minute for a job queued within seconds of a park). A registration
   GitHub lists busy, or whose removal it refuses with HTTP 422, already holds a job: the row is kept
   (`keep` in the journal, `park-kept` in the events) and takes it. A removal that fails any other way
   is logged and the stop goes ahead. The removal also spares the next start its 409 and the
   stale-registration listing.

   No park stops a listener a waiting job may be handed. GitHub picks which idle listener gets a
   queued job, and has picked by the time the job is listed or announced: with a repository's warm
   row and a pool row registered there both idle, the job goes to either. The dispatcher counts one
   of them as taking the job, and it used to park the other when its idle time was up; when that was
   the one GitHub had picked, the job waited out the hand-back above beside the listener that was
   kept (in one measured day, 25 of 1,683 jobs started exactly 77 s after queueing). So every running
   idle listener registered where a job waits, with labels that cover it, is kept while the job is
   queued or was announced by a webhook in the last 15 s (the listing can lag a delivery). A pool
   row's labels are those of the job it claimed, the ones it registered with, so a pool row
   registered for another kind of job is not kept for this one. Each park reads the announcements
   twice more: before it asks GitHub anything, and between listing the registration and removing it
   (or once the listing or the removal has failed). A job announced while a removal that succeeds
   is out is not seen; that is the window left. The one
   park that still stops such a listener is the review cap's: it is there so that GitHub cannot
   give a review to a listener above the cap.

   An exec start that spends a slot the parks free at the exec cap is made after them, one for
   each slot they did free past the cap. A park that left its listener running (a job reached it,
   or one was announced for it) frees none: the listener still holds its slot. Parks pay off a
   load above the cap before they pay for a start. A warm row holds a slot from the moment it is
   given a job, listed or announced, though its unit shows none yet: one given a listed job is in
   the count a webhook's start is checked against, and one that takes an announced job while the
   parks are out takes its slot from these starts. A job whose start is left counts as held, and
   is planned again at the next tick, about 5 s later at most.
4. Leftovers: a registration a pool row left in a repository where it took no job is removed by
   the mint step at its next start (one listing, only on a repository switch after an empty
   cycle) and by the supervisor's stale-registration heal (it joins a pool row's name over every
   repository of its owner).

A pool row starts for a job the dispatcher routes to it and at no other time. `apply` enables a
new pool row without starting it and parks it (a repository row is enabled with `--now` and parks
itself after `IDLE_MIN`), and the supervisor never counts a stopped pool row as down. At boot the
park marks are gone with `/run`, so the enabled pool rows start, find nothing queued, and park
themselves after the linger.

`POOL_MAX` in the dispatcher's env is the roll-in knob: how many pool rows it uses, in manifest
order (unset: all of them; `0`: the pool is off and jobs wait for their repository's rows as before).
Pool rows past the limit are enabled units like any other, parked by `apply`; one that starts
anyway (boot, a hand start) lingers 20 s, finds nothing to claim and parks itself, and the
dispatcher leaves the mark of a unit it does not manage alone.

With the pool, the cap is the pool: a repository bursts into as many pool rows as the cap leaves free,
and its own rows are the warm, 2 s path for the first job. The static cold exec rows beyond a
repository's first are folded into the pool, and `runners/runners.retired` names them. The fix rows
stay: the pool never carries the fix label, because the fix lane's key is readable only on the fix
rows (isolation.md, Key files).

## Retiring a row

1. Take the row out of `runners.manifest`, `runners.cpu` and `runners.isolated`, and add it to
   `runners.retired` (name, the day, why). `gha-runners-apply.test.mjs` and the host repository's
   manifest check fail when a retired row is still in one of the three. A name on that list stays
   reserved to this host: the report counts jobs by runner name (method.md, What is left out), so a
   runner another host registered under a listed name would be counted here. To use the name
   anywhere else, take its line off this host's list first, after step 3 and once the row's last
   job is a day old.
2. Merge, bump `PITLANE_REF` in the host repository, run the host deploy. The row has to be on the
   installed `runners.retired` before it leaves the installed manifest, so that it is in one of the
   two files throughout and the report keeps the jobs it took: `install.sh` puts the list in place
   holding both its old rows and its new ones, then the manifest, then the list as the config has
   it, and a host that installs the files its own way keeps that order. The dispatcher and the
   supervisor read the manifest every tick, so the row leaves the grid at the next tick. `apply`
   never removes a unit (a manifest typo must not delete runners), so the unit stays enabled and
   parked; at the next boot it would start, fail its mint step (no row) and restart to the start
   limit. So:
3. Run the retire-rows press (`pitlane-retire-rows`, a host deploy fix). For every row of
   `/etc/askalf/runners.retired` that the manifest no longer lists, it disables and stops the unit
   (every ephemeral template's instance of that name), removes the drop-ins, the runner directory,
   the tool cache, the park mark and the `gx-` account, then reloads systemd once. A row with a job
   running is left for the next press; a row still in the manifest is refused. A JIT registration
   lives one job, so nothing on GitHub is left behind.

Rollback: take the row off `runners.retired`, put it back in the three files, deploy, run
`gha-runners-apply.sh bootstrap` (directory, account) and `apply --restart-idle` (drop-ins, unit).
The same order covers it: the row is back in the installed manifest before it is off the installed
list.

## Later

A `pool` line in the manifest (`pool askalf exec max=12`) that expands to rows, so the pool's size
is one number instead of one line per row.
