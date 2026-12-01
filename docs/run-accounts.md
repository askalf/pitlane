# Run accounts

A job that runs commands chosen by a model (the fix and build lanes of askalf/ci) must not run them
as the runner's account. That account holds the job's Actions runtime credential (artifacts and
caches), reads the lane's key file, and owns the runner's files. The exec rows' sandbox (no new
privileges, no setuid, an empty capability set) rules out `sudo`, and that sandbox is not loosened
here. This document describes how a listed row gets a second account, its run account, and a small
root-owned broker that runs the runner's commands as it; and the review door, through which a fix
row's job has Redline review its fix before the push.

## The shape

- **The run account** `gr-<row>`: the row's account with `gx-` made `gr-`, so the same 32 character
  limit holds. A system account with no shell, no home and no group but its own. No key file names
  it. Apply makes it for a row listed with the word `runas` in `runners.isolated`.
- **The broker**: one socket, `/run/pitlane-runas/broker.sock` (`root:gha-runas` 0660), and a
  per-connection service behind it (`Accept=yes`) that runs as root. A `runas` row's runner gets the
  supplementary group `gha-runas` so it can connect; no run account is in it.
- **The command unit**: for each command the broker starts one transient unit with `systemd-run`, as
  the row's run account, always under the same name per row (`pitlane-run-<row account>`). systemd,
  not a process of the run account, holds the command's processes and reports how it ended.
- **No network.** A command unit has a loopback of its own and nothing else: no host service, no
  docker network, no internet. A repository whose install needs a package registry cannot use the
  lane yet (its install fails, so its test gate does); the first build-lane repository has no
  dependencies. An egress proxy for the registries is the item that would change that (Later).

The runner hands over a command with the client, `/opt/askalf/pitlane-runas [--net] -- <argv>`,
which behaves like `sudo -n -u <run account> --`: the command's stdout, stderr and exit status come
back, and nothing else. `--net` is accepted and changes nothing: every command gets the same
network, none. A client that cannot reach the broker, or gets no status, exits 125.

## The broker

`pitlane-runas.mjs --broker <instance> <own unit>`, as root, on one connection:

1. **Who is asking.** systemd names each connection's unit `<n>-<peer pid>-<peer uid>`, from the
   connection's own credentials. The uid must belong to an account `gx-<...>`, and the deployed
   lists (`/etc/askalf/runners.isolated` and `/etc/askalf/gha-runners.manifest`, root's, read as
   apply reads them, at every connection) must give it exactly one row: listed with `runas`,
   ephemeral, of one repository (`repo:owner/repo`), labelled exactly `<repo>-buildlane` for that
   repository, in `/srv/gha/<row>`, the same rules `runner-config.mjs` checks. A manifest line that
   is not seven fields, or a `runas` row whose `account=` is empty or given twice, admits nobody. The peer process's own cgroup must name the row's runner instance
   (`gha-ephemeral[-tier]@<row>.service`), which must be running, and the peer must be in that unit's
   control group as systemd reports it (`ControlGroup=`), or below it. The run account must exist,
   be neither root nor the peer, and have one group, the group of its own name. So a login as the
   row's account, anything outside the runner's job, and a row taken off the lists are refused.
2. **The request.** One JSON line within 5 seconds (else the connection is answered and closed):
   argv (strings, no NUL, at most 64 KiB in all) and a working directory, which must be a plain
   absolute path (letters, digits, `.`, `_`, `-` and `/`; no `.` or `..` part, no trailing `/`)
   inside the row's workspace.
3. **The command.** `systemd-run --unit=pitlane-run-<account> --uid=<run account>
   --gid=<run account> --pipe --wait --collect --quiet` with the properties below, fixed in the
   broker; only argv and the working directory come from the request, and argv reaches the unit in
   an environment variable, base64 encoded, so no specifier or variable in it is ever expanded.
   The unit's stdin is empty; its stdout and stderr come to the broker, which frames them to the
   client; the status is `systemd-run`'s exit code: the exit code of the unit's first process as
   systemd recorded it (`systemd-run` killed by a signal is no status at all).
4. **One at a time.** The unit name is the row's. Before it starts one, the broker waits up to five
   seconds for the row's last unit to be unloaded (a command that just ended is, a moment later)
   and refuses at once while one is running. Two requests that race past that check meet
   `systemd-run`'s own refusal of a second unit of the name: a failure exit, which the lane takes
   as one (it never runs two at once). The broker never stops a unit by name. A command's unit is
   gone, every process of it ended, by the time `systemd-run --wait` returns: the unit stops only
   once its control group is empty, and `KillMode=control-group` with `SIGKILL` empties it.
5. **The client goes away.** The command unit is bound to the broker's own connection unit
   (`BindsTo=`), so when the broker exits for any reason, systemd stops the command and everything
   it started.

6. **Revoked since admission.** The unit asserts that its account has no revoked mark
   (`AssertPathExists=!/run/pitlane-runas-revoked/<account>`): systemd checks it, on the host, as it
   starts the unit, and a failed assert is a failed start, so a failure status. apply writes the mark
   before it stops anything (below), so a broker that admitted a request before the row came off the
   list starts nothing after that.

The broker keeps no state of its own: what decides is the deployed lists and the live runner, read
at the connection, and the revoked marks, read by systemd at the start.

The command cannot reach the broker: a different uid (root), no shared socket or descriptor, and
the broker runs nothing of the command's. A process of the run account exists only inside a
command unit (systemd starts none elsewhere, and the run account has no login), and a command unit
exists only while the broker that started it does (`BindsTo=`, then the control group's `SIGKILL`).
The broker's own unit is small (`TasksMax=32`, `MemoryMax=256M`) and root without a capability.

## The command unit

| | Setting |
|---|---|
| Identity | the run account, its one group the group of its own name (the broker refuses a row whose run account has any other, and apply reports it), `NoNewPrivileges`, empty capability set, `RestrictSUIDSGID`, `RestrictNamespaces` |
| Files | `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `PrivateIPC`. `/run`, `/srv/gha`, `/var/lib/gha` and `/etc/askalf` are empty read-only directories; bound back: the row's job workspace, its checkout's `.git` read-only, and the row's tool cache read-only |
| Processes | `ProtectProc=invisible`; a uid of its own, so it can neither read nor signal the runner's |
| Lifetime | `KillMode=control-group`, `KillSignal=SIGKILL`, `RuntimeMaxSec=1h`, `BindsTo=` the broker's connection unit, `AssertPathExists=!` its account's revoked mark |
| System calls | no kernel keyring, no debug, mount, module, raw I/O, swap, clock or reboot calls; `LimitCORE=0`; `LockPersonality`, native architecture only |
| CPU | the row's `CPUAffinity` and `CPUWeight` from `runners.cpu` |
| Network | `PrivateNetwork=yes`: a loopback of its own and no other interface |
| First process | `pitlane-runas.mjs --inner`, as the run account: it reads argv from the environment the broker set (base64), runs the command from a fixed environment (that variable not in it) and exits with the command's code, or 128 + the signal that killed the command |

Writable, then: what the runner grants it with an ACL in the job workspace (the checkout, never its
`.git`, and the directories askalf/ci makes for it) and its own `/tmp`, which goes with the unit.
Not in its view: the instance directory (the runner's registration and its key), `_work/_temp`
(step scripts and file commands), `_work/_actions`, the key files, other rows' directories, and
every socket under `/run`. The `.git` mount matters beyond reads: the checkout's
directory is writable, and a `.git` put in its place would be read by a later step's git as the
runner.

The first process runs as the run account, so the command can signal it: killed, the status is a
failure (systemd-run's number for a unit whose main process was killed, not the command's);
stopped, the command waits until the unit's time is up. It installs no
signal handler and maps any end it cannot read to a failure, so the command can stop its own job
and gain nothing else. Node runs it with `--disable-sigusr1`, so the command cannot open an
inspector in it either.

## How apply keeps it

apply keeps no authorization: whether a row may hand over commands is the broker's to decide at
every connection. apply's run accounts step runs first, before any row's turn (so a new runner's
run account and the broker's socket stand before it can take a job, and nothing in a row's turn can
skip a revocation); its failure fails apply after the turns. It reads runners.isolated once, and a
list that is missing or cannot be read changes nothing (a list lost in a deploy is not an empty one;
an empty file that reads is). From that one read:

- for every row listed with `runas`, it makes the run account `gr-<row>` if there is none (a
  system account, no home, no shell, a group of its own) and reports, failing apply, one the broker
  would refuse (another group, a key file's group as its one group, root, the row's own uid);
- once a row is listed, it starts the broker's socket (enabled, so from boot on too), after checking
  that the broker, its client shim and its units are installed and that `/usr/bin/node` takes
  `--disable-sigusr1`; otherwise it fails apply;
- a `runas` row whose `account=` is empty, given twice or not a `gx-` account gets nothing and
  fails apply;
- it marks every run account (`gr-*`) whose row is not listed now revoked, in
  `/run/pitlane-runas-revoked` (root's, 0700), and takes a listed row's mark away; then it stops
  every command unit systemd lists (systemd's own list) of an account not listed, checks that none
  is left running, starting or stopping, and fails apply when one is, or when systemd cannot give
  the list; the next apply looks again.

Taking a row off the list (or off `runas`) is the revocation: the broker refuses its next
connection at once, the deploy that installs the list being the change; the next apply marks the
account, so a request admitted just before cannot start a unit after it, and stops a command it
still has.

A row's token file is read by the mint step's own names and defaults (`GHA_REPO_ENV`, `GHA_ORG_ENV`).
apply and the mint service run in different environments, so a path other than the default is set in
both (apply's and the runner units').

apply also adds `gha-runas` to a `runas` row's drop-in; isolation and CPU drop-ins are written whole
(to a temporary name, then renamed), and a write that fails holds the row in its turn. The broker's
socket and service are static files the host deploy installs.

## How askalf/ci uses it

`FIX_RUN_VIA=/opt/askalf/pitlane-runas` in a lane's env file (and no `FIX_PROXY`: there is no network).
The lane learns the run account's name from `id -un` through it, proves the account (not root, not
itself, cannot read the key file or the prompt, can write the checkout, cannot write `.git`), makes
the directories it grants the account beside the checkout, and after every command runs one more
through it (`true`), which must succeed before anything the run account wrote is read. Here that
succeeds only once the previous command's unit is gone.

A shared env file serves every row of its lane, so every row a lane runs on must be listed with
`runas` before the file names `FIX_RUN_VIA`; a row not listed is refused at the first probe, never
run without a run account.

## Threat model

**Who is trusted.** The attacker is the command, as the run account, and the model's text behind
it. The runner's account is the side this protects, and it is trusted: what only it can do to its
own workspace (rename the folders above the checkout, or put links there, before or while systemd
sets up a command's mounts) could only undo its own protection. The model reaches the runner's
account only through askalf/ci, which writes the model's edits as files inside the checkout,
refuses links and paths outside it, and runs its own git on a private copy of `.git`. So the
broker takes the bind sources by their paths, as systemd resolves them, and does not guard them
against the runner's account.

| Input | Who controls it | Where it goes | Rule |
|---|---|---|---|
| The connection's peer | Any local process that may open the socket (`gha-runas`: a `runas` row's runner) | The broker (root) | systemd's reading of the connection (the instance name): a `gx-` account the deployed lists give one row, a process inside that row's running runner unit; anything else is refused before the request is read |
| The request: argv and working directory | The job's script (as the row's account), steered by a model and a ticket | `systemd-run` argv and properties | argv: strings, no NUL, 64 KiB, base64 in an environment variable, never parsed by systemd; the directory: absolute, no `.` or `..`, inside the workspace; every other property fixed in the broker |
| The deployed lists | This repository, installed by the host deploy (`root:root` 0640) | The broker, at every connection | Read whole, as apply reads them; a malformed manifest admits nobody; the row's rules as `runner-config.mjs` checks them; the paths built from the names; the CPU shape and control group the runner unit's own, from systemd |
| The bind sources' paths | The runner's account (trusted, above) owns the workspace and its parents below the row's directory | systemd's mounts, as root | Built from the row's names; the command cannot reach them (its own view has empty directories above the workspace) |
| A command's output | The command | Framed by the broker, unframed by the client | The broker holds the connection; the command holds no descriptor of it and runs under another uid |
| A command's status | The unit's first process, as systemd records its exit | `systemd-run`'s exit code, framed by the broker | The command cannot reach the broker or systemd's record; it can signal the first process, which turns its own status into a failure or a wait |
| Files a command writes | The command | Read back by the job's script | As with `sudo`: modes reset after every command, a private copy of `.git`, every path checked reachable, nothing read before the next command's unit could start |
| The checkout's `.git` | Nobody in the unit (read-only mount) | A later step's git, as the runner | Cannot be written, renamed or replaced from the unit |
| A command's network | The command | Its own loopback | No interface but loopback; no socket of the host's under `/run` |

What it does not do:

- **The runner's account is not guarded against** (above): a job step that renamed or linked
  its own workspace's folders could move a command's mounts, the read-only `.git` included.
- **The kernel is shared.** A kernel bug is outside this boundary; gVisor for the OSS exec rows
  (isolation.md) is the item for that.
- **World-readable host files stay readable**, as for any unprivileged account: system files and
  the scripts in `/opt/askalf`. Key files are `root:<group>` 0640 and the run account is in no group.
- **The workspace is readable.** Besides the checkout it holds askalf/ci's own checkout and the
  job's outputs; neither holds a credential (the outputs are checked for the key before they are
  written), and the run account cannot write them.
- **One job's commands share the account**, one after another: a command can read what an earlier
  command of the same job wrote. The workspace goes with the job.
- **No registry.** A repository whose install needs one cannot use the lane until an egress proxy
  for the registries is added; that proxy would also be a way out for what the checkout holds.
- **The broker is root code.** It is small, it reads only the connection, the request and the
  deployed lists, and every property of a command unit is its own; it is the part to read first.
- **A revocation reaches a command already started, or admitted, at the next apply**, not at once:
  the broker refuses new connections the moment the list changes, and apply marks the account and
  stops what is running.
- **A command's argv is not secret.** The unit's environment (argv, base64) and command line can
  be read by any local account through systemd. askalf/ci puts no credential in a command's argv or
  environment (it says so in its own checks), and that must stay so.
- **Any process of the row's job can use the broker**, not only the lane's script: a workflow
  step runs inside the runner unit too. It gets the run account, which has less than the step.
- **One workflow runs on a build-lane row.** Its job account reads the build lane's key file, so a
  job that asked only for `self-hosted` must not run its steps there. apply writes the one job such a
  row runs (the row's own repository, `main`, `redline-build.yml`, the workflow the build lane
  dispatches) to `/etc/askalf/buildlane-rules/<row>`, root's, 0640 to the row's account's group,
  before the drop-in that names the file (`PITLANE_ROW_ALLOW_FILE`), for every row in the key file's
  group or listed with `runas`: taking `runas` away alone keeps the guard, and a row without a
  `repo:` scope is held. No other account reads the file. Every apply also takes away each rule
  whose row the list no longer makes a build-lane row, before any row's turn, so a row taken off
  both lists at once loses its rule too; a removal that fails fails apply. And an account whose own
  groups (as the system gives them to its listener) include the key file's group, but whose row
  names no rule, starts no listener. The runner runs `pitlane-build-guard.sh`
  as its job-started hook for every job the row is given, and the hook refuses the job unless its
  event is `workflow_dispatch` (the build lane's) and the job is the rule's, which
  stops any other job before its first step: its worker, or when it finds none every process of its
  own unit. With no guard on the host the row starts no listener: the registration it minted stays
  offline, and the next cycle tries again. apply runs one reconcile at a time, by a lock it takes
  before reading the list, in a directory of root's own (`/run/gha-runners-apply`, 0700) that no
  job's account can open, so two overlapping applies cannot undo each other's revocation.
- **The broker is shared.** One socket for every `runas` row (64 connections); a row's job that
  opens many idle ones holds them for 5 seconds each.
- **A gate checkout's `.git` is writable** by the run account; the lane never reads it back (it
  removes the gate's directories), and only the build checkout's `.git` is mounted read-only. Only a
  build-lane row may be listed with `runas` for now: the mount is the build workflow's checkout
  (`work/.git`).
- **What a command leaves in the workspace stays until the next cycle**, when the runner's root
  mint step resets the instance directory, whatever modes the run account set.

## Proof, then rollout

A canary on the listed row, through the client, before any lane uses it. It passes only if each of
these holds:

- `id -u` is the run account's uid, not root and not the runner's; `id -G` is one group, and
  `id -gn` is the run account's own name;
  `/proc/self/status` shows no capability and `NoNewPrivs: 1`;
- a connection from any other account (the run account's included, from a shell as root that drops
  to it) is refused before a request is read; a row off the lists, or not `runas`, is refused;
- a command holds no descriptor above 2 but its own;
- signals, by who gets them and what their default does. Sent to the command, one that ends it
  gives a failure (the first process exits 128 + the signal). Sent to the first process, one that
  ends it gives a failure status, whatever its number (systemd-run's); Node ignores `PIPE`, so
  that one, like those ignored by default (`CHLD`, `CONT`, `URG`, `WINCH`), changes nothing and the
  command's own status stands. One that stops either holds the command until `RuntimeMaxSec`, a
  failure. No abnormal end gives status 0: a command killed by `SIGKILL`, one past
  `RuntimeMaxSec`, and one the kernel kills for memory each give a failure;
- the lane's env file, the instance directory, `_work/_temp`, another row's workspace and `/run`'s
  sockets cannot be reached from a command; the checkout's `.git` and the workspace's root cannot
  be written; and outside a unit too, as the run account (`runuser`), the lane's env file and prompt
  cannot be read and no socket it could write (`find / -xdev -type s -writable`) gives it more;
- `/proc` shows no process of the runner's;
- nothing but the unit's own loopback answers: not `127.0.0.1:3456`, `127.0.0.1:9222`, the host's
  public address, `169.254.169.254`, a docker network address or a name lookup; a suite's own
  server on the unit's loopback does; the first repository's own test command passes (with no
  network, a repository whose install needs a registry cannot use the lane; one with no
  dependencies runs its tests with no install step);
- a second command of the row while one runs is refused, and the first is not touched;
- a command that leaves a background process behind, holding its output, returns at once and the
  process is gone; a client killed mid-command takes its command with it; a command that kills
  the first process fails;
- a row taken off the list refuses its next command, and apply stops a running one; apply fails
  while one is left, and the next apply stops it; a request admitted before apply marked the account
  fails to start after it (the assert), with a failure status;
- a fresh runner's first job finds its run account and the broker's socket.
- a job of the row's repository that asked only for `self-hosted`, from any workflow but the listed
  one, stops at the guard before its first step;

Then:

0. The row's repository has its build caller on `main` (`.github/workflows/redline-build.yml`):
   the guard lets only that workflow's job past, so the canary's items that run on the row, and
   any real run, need it. (Its last item, a job of another workflow that the guard must refuse,
   does not.)
1. This change, with one row listed. bootstrap makes the row's directory; apply then makes its isolated
   runner account and the run account, gives the directory to the runner account, makes the group and
   starts the socket;
   nothing uses them.
2. The canary, by hand, on that row.
3. askalf/ci reads `FIX_RUN_VIA`.
4. The lane's env file names it; one real run.

## The review door

askalf/ci's fix lane can have Redline review its fix before it pushes it (`FIX_REVIEW_VIA`): it packs
the commit it would push, hands the pack to a host command, and pushes only a commit that review
approved. The review needs Redline's env file, prompt and model pins (`root:gha-redline` 0640), which
no fix row reads, and the exec rows' sandbox rules out `sudo`. The review door is a second door from
a job into the host, beside the run account broker: one socket, `/run/pitlane-review/broker.sock`
(`root:gha-review-broker` 0660), and a per-connection service behind it (`Accept=yes`).

- **Its account**, `pitlane-review`: a system account with no shell, no home and, on file, no group
  but its own. Its unit adds Redline's group (`SupplementaryGroups=gha-redline`), so the review reads
  what the gate's runners read. The service never runs as root: systemd, as root, owns the socket
  and reads the runner lists (root's, 0640) for each connection, handing them over
  (`LoadCredential=`).
- **Who may ask**: a row listed with the word `review` in `runners.isolated`; its runner gets
  `gha-review-broker` beside its lane's group. A build-lane row (labelled `<repo>-buildlane`, or in
  the build lane's key file group, `groups=gha-buildlane`) is refused: it holds no fix, and must not
  spend review budget. `runas` alone does not make a build-lane row, so a fix row may have a run
  account as well (the run account broker admits build-lane rows only, for now).
- **The client**, `/opt/askalf/pitlane-review`, which a fix lane's env file names as
  `FIX_REVIEW_VIA`: the pack on stdin, the review on stdout, and exit 0 (approve), 1 (request changes)
  or 2 (no review, for any reason: a refusal, no broker, a connection that ends without a status,
  any other status of the review). After an early answer it reads the rest of the pack and drops
  it, so the command writing the pack never meets a closed pipe.

The broker, as `pitlane-review`, on one connection:

1. **Who is asking**, decided by the run account broker's own code (`pitlane-runas.mjs`, imported):
   a `gx-` account the deployed lists give exactly one row, that row listed with `review` and not in
   `gha-buildlane`, ephemeral, of one repository (`repo:owner/repo`), not labelled `<repo>-buildlane`,
   in `/srv/gha/<row>`; and a process of that row's runner unit, which must be running, inside the
   unit's control group as systemd reports it. Read at every connection, so a row taken off `review`
   is refused at its next one. Nothing the client sends is read before this.
2. **One at a time.** The row's lock: `flock` on a file in the broker's own directory, taken on a
   descriptor the connection holds; it goes with the answer, or when the connection's process ends,
   however it ends. A second connection of the row while one runs is refused.
3. **The hour's count.** At most 6 reviews of a row start in any hour; past that every request is
   refused until one ages out. A review is counted as it starts, under the lock; a count that
   cannot be read refuses rather than counts from nothing.
4. **The pack.** Kept, and never read by the broker, in a directory made for this connection under
   its private `/tmp`: at most 512 MiB (the fix lane's own limit and `redline-local.sh`'s), whole
   within 2 minutes of the connection; an empty one is refused.
5. **The review.** `/opt/askalf/redline-local.sh`, the host's own review command, the one a workstation
   reaches over ssh, with the pack on its stdin, in the broker's own directory, from a fixed
   environment: `PATH`, `LANG`, `HOME=/nonexistent`, `REDLINE_LOCAL_STATE` (its working copy of
   askalf/ci, under the broker's own directory) and `REDLINE_LOCAL_REPO`, the row's own repository
   from the manifest, so the host's review refuses a pack of any other repository and puts an
   approval on record for this one only. Nothing of the broker's environment reaches it, and
   no part of the pack reaches an argv, a path or an environment. Its stdout is framed back to the
   client; its stderr goes to the journal, never to the client; its exit code is the status. The
   pack and the lock go as the status is sent.
6. **The client goes away.** The client has ended its side once the pack is sent, so nothing says it
   left until the broker writes: while the review runs, the broker sends an empty output frame
   every 5 seconds. Once one of those fails, the broker ends, and systemd stops the review with it
   (`KillMode=control-group`). A connection lives at most 20 minutes (`RuntimeMaxSec`); the fix lane
   gives a review 15.

An approving review is put on record for the gate's hold (askalf/ci, `REDLINE_LOCAL_READS`), as one
run by hand is, when the host sets that directory: the unit may write
`/var/lib/askalf/redline-approved` and nothing else outside its own directories. apply makes that
directory, `pitlane-review:gha-redline` 2750 (setgid), and puts it back to that when it finds it
otherwise, so the gate's runners read it and only this account and root write it. A record names
the commit, its repository and the model it was read on, and the gate takes one only for the pull
request's own repository and a model it pins.

apply, once a row is listed with `review`, makes `gha-review-broker` (before the socket, whose
`SocketGroup=` must exist) and the account (`useradd --system --user-group`, no home, no shell),
checks that the account is not root and has only its own group on file, that `gha-redline` exists,
and that the broker, the `pitlane-runas.mjs` it imports, the client and both units are installed,
then starts and enables the socket; any failure fails apply. A review row's runner gets
`gha-review-broker` in its drop-in, and is enabled whether or not the door is ready: a fix that gets
no review is not pushed.

What it exposes:

| Input | Who controls it | Where it goes | Rule |
|---|---|---|---|
| The connection's peer | Any local process that may open the socket (`gha-review-broker`: a `review` row's runner) | The broker (`pitlane-review`) | As the run account broker decides it, before anything the client sends is read |
| The pack | The fix job: the model's edits, the pull request's text and Redline's earlier reviews | A file in the connection's own directory, then the review's stdin | The size and time limits; never parsed by the broker; never an argv, a path or an environment |
| The deployed lists | This repository (`root:root` 0640) | systemd hands them to the broker at each connection | Read as the run account broker reads them; a malformed manifest admits nobody |
| The review's output | The review, from the model's answer to the pack | Framed to the client | stdout only; stderr to the journal |
| The review's record | An approving review | The record directory, when the host made it | A record lets the gate read that head past the hold, under its full round cap; it never approves a head |

What it does not do:

- **It spends Redline's budget for a fix row, within the cap.** A row's job can start at most 6
  reviews an hour, one at a time; a job that opens connections in a loop is refused at the lock or
  the count, before any model call.
- **A record names a head, and nothing checks that the pack is that head.** The pack says which
  head it is; the review reads the tree the pack carries. A job could have a record put for a head
  it did not pack. A record buys only a read of that head, which the gate then reviews as any head,
  under its full round cap; it never buys an approval.
- **`pitlane-review` reads what Redline's runners read**: every file group `gha-redline` may read, the
  gate's and the second reviewer's env files, prompts and model pins among them, and it holds a model key
  while it reviews. Its unit has no capability and a read-only system, and writes only its own
  directory, its private `/tmp` and `/var/tmp`, and the record directory.
- **Without a run account, the job's own commands can reach the door.** On a fix row not listed
  with `runas`, the commands the fix job runs (the repository's tests among them, which the model may
  have written) run as the runner's account inside its unit, so they can ask the door for reviews
  too, within the row's lock and count. On a fix row with a run account they run as that account,
  which is no `gx-` account and not in `gha-review-broker`, so they cannot.
- **The review reaches the network**, as the gate's runners do: it fetches askalf/ci and calls the
  model.
- **The door is shared** by every `review` row: 16 connections at once.
- **Every fix row is listed with `review`**: the fix lane's one env file names `FIX_REVIEW_VIA` for
  all of its rows, so a row not listed would be refused at every fix it makes, and nothing would be
  pushed there. box-config.test.mjs holds every fix row to it.

Rollout. A fix row's runner starts only when a job is queued for it, so no job of ours runs on one
on demand; the canary is on the host, before the fix lane's env file names the door. Through the
socket: a connection from any account but a listed row's runner (root, a run account, the door's own
account, a login as a fix row's account outside its runner) is refused before anything it sends is
read. As the door's account, with the unit's own properties: the host's review runs on a pack,
reads Redline's env file, reaches the model and the network, writes its working copy under the
door's directory, and, with `REDLINE_LOCAL_REPO` set to another repository, refuses the pack. What a
job alone can show (a pack reviewed through the socket, a second connection refused while one runs,
the review's environment, stderr kept from the client, a client that leaves taking the review with
it) the tests show on a real socket, `flock` and process, and the first real fix run shows on the
host: its notes carry the review's verdict, and the journal the broker's lines. Then: every fix row
listed with `review` (apply makes the group, the account, the record directory and the socket), the
host canary, and the fix lane's env file naming `FIX_REVIEW_VIA`.
