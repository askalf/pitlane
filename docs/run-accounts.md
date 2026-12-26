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
  it. Apply makes it for a row listed with the word `runas` in `runners.isolated` (a build-lane row),
  or with `runas=<repo>` (an upstream row, below).
- **The broker**: one socket per row, `pitlane-runas@<row account>.socket` at
  `/run/pitlane-runas/<row account>/broker.sock` (root, the row account's own group, 0660), and a
  per-connection service behind it (`Accept=yes`) that runs as root. Only the row's runner (and root)
  can connect, no run account can, and a row's connections, backlog and limit (64) are its own: no
  other row's job can fill the socket a row hands its commands to. The client finds its socket by its
  own account. While that socket's path is not there and the one socket the rows shared before
  (`/run/pitlane-runas/broker.sock`) still is, the client uses the shared one: the host deploy
  installs the client but does not run apply, and apply never closes the shared one: stopping a
  socket drops the connections queued on it, and a client that has connected cannot retry, since
  its command may have been sent. A path that is there may not be listening yet, or not yet have
  the row account's group (systemd binds it as root's, then sets its group, then listens), so when
  the one it chose refuses, denies access or is gone before its connection opens,
  the client tries the next in turn: after the shared one, the row's own; after the row's own, the
  shared one (if its path was there when it chose) and then the row's own again. Each is tried once and nothing was
  sent, so no command runs twice. A client given `PITLANE_RUNAS_SOCKET` connects there only. The client's error names the socket it
  last tried.
- **The command unit**: for each command the broker starts one transient unit with `systemd-run`, as
  the row's run account, always under the same name per row (`pitlane-run-<row account>`). systemd,
  not a process of the run account, holds the command's processes and reports how it ended.
- **No network.** A command unit has a loopback of its own and nothing else: no host service, no
  docker network, no internet. A build-lane repository whose install needs a package registry cannot
  use the lane yet (its install fails, so its test gate does); the first build-lane repository has
  no dependencies. The one way out is an upstream row's command asked with `--net`, which reaches the
  egress proxy and, through it, the names on its list (below).

The runner hands over a command with the client, `/opt/askalf/pitlane-runas [--net] -- <argv>`,
which behaves like `sudo -n -u <run account> --`: the command's stdout, stderr and exit status come
back, and nothing else. On a build-lane row `--net` is accepted and changes nothing: every command
gets the same network, none. A client that cannot reach the broker, or gets no status, exits 125.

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
The broker's own unit is small (`TasksMax=32`, `MemoryMax=256M`) and root without a capability,
and it runs in `gha-exec.slice`, as the egress proxy does: each connection starts a node process
before any request is read, so the connections a row's job opens count against the CI budget
rather than the host's.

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
- for every listed row, it starts that row's broker socket (enabled, so from boot on too), after
  checking that the broker, its client shim and its units are installed and that `/usr/bin/node`
  takes `--disable-sigusr1`; otherwise it fails apply. A row whose socket does not start is not ready
  (its runner is not enabled) and fails apply; no other row is held by it. The socket's group is the
  row account's, which the row's own turn makes, so a new row's socket starts, and its runner is
  enabled, at the apply after the one that makes its account;
- it closes the socket of a row no longer listed. It never closes the one socket the rows shared
  before (`pitlane-runas.socket`), and says so in a `note` line while that socket is enabled or
  listening (see below);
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

**Retiring the shared socket.** Once a row's own socket is there, the client picks it first. A
runner started while its drop-in still gave it `gha-runas` can still reach `pitlane-runas.socket`,
though: a request whose client chose it before the row's own path was there may be queued on it,
and the client falls back to it when the row's own socket refuses before it listens. Stopping the
socket drops what is queued on it. So it is stopped by hand, once each runas row's runner has been
restarted since apply rewrote its drop-in (the new one gives no `gha-runas`) and no broker command
is running: `systemctl list-units 'pitlane-run-*.service'` lists none, then
`systemctl disable --now pitlane-runas.socket`. A runner started after that apply has no group that
can reach the shared socket.

A row's token file is read by the mint step's own names and defaults (`GHA_REPO_ENV`, `GHA_ORG_ENV`).
apply and the mint service run in different environments, so a path other than the default is set in
both (apply's and the runner units').

Isolation and CPU drop-ins are written whole (to a temporary name, then renamed), and a write that
fails holds the row in its turn. A `runas` row's drop-in adds no group for the broker: its socket is
its own account's. The broker's socket and service are static files the host deploy installs.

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

## Upstream rows

A row whose jobs run code from outside (an open-source lane's clone of an upstream repository, its
install and its tests) is listed with `runas=<repo>`, for example `oss-1 groups=gha-oss runas=lane`.
It gets a run account and the broker as a build-lane row does (apply makes `gr-<row>`, starts the
row's broker socket, and revokes the same way), with these differences:

- **Who.** The broker admits an ephemeral row in its own directory of the named repository's owner
  (`org:owner`) or of that repository alone (`repo:owner/<repo>`), and refuses a build-lane row (a
  label `<name>-buildlane`, or `groups=gha-buildlane`): a build checkout must not reach the network.
  A row has one run account word; a row with `runas` and `runas=` together, or `runas=` twice, is
  refused.
  runner-config.mjs says the same first.
- **The workspace** is the named repository's, `/srv/gha/<row>/_work/<repo>/<repo>`: a job of
  another repository on an org row has its workspace elsewhere, so its working directory is refused.
- **No `.git` mount.** The workspace's checkouts are the runner's own (its lane's scripts among
  them); the run account cannot write them unless the job grants it, and the job grants it only the
  directories it makes for the upstream code.
- **No build-lane guard.** `runas=` makes no build-lane row: apply writes no build rule for it and
  its jobs are not held to the build workflow. The row keeps its lane's own guards. So the lane's
  workflow is no gate to the broker either: once apply opens the row's socket, any step of a job on
  the row can hand it a command, whether or not the lane's script does yet. It gets the run account,
  which has less than the step. What keeps other workflows off the row is its runner group.
- **`--net` reaches the egress proxy.** A command asked with `--net` gets its run account's own
  proxy socket directory, `/run/pitlane-egress/<run account>`, bound read-only at
  `/run/pitlane-egress` into its unit (no other row's), and its first process runs a forwarder on
  the unit's own loopback, `127.0.0.1:3128`, that hands each connection to the proxy's socket. The
  command gets `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy` and `http_proxy` naming it, beside the fixed
  environment; git, curl, npm, pip, go and cargo read them. It gets `NODE_USE_ENV_PROXY=1` too:
  Node's own `fetch` reads the proxy variables only with it, and corepack fetches pnpm and yarn with
  that `fetch`. Node reads the variable from 22.21.0 on the 22 line and from 24.0.0; corepack run
  by an older Node still looks the registry's name up itself, which fails. `NO_PROXY` and
  `no_proxy` name the loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`), so that Node's request to
  a server in the command's own unit goes to that server and not to the proxy. `YARN_HTTPS_PROXY`
  names the proxy too: yarn from version 2 on does not read `HTTPS_PROXY`. `NODE_NO_WARNINGS=1` keeps
  Node's repeated warning about its proxy support out of an install's output. The forwarder has 8
  connections open at the socket, which takes no more, and lets the others wait in order: an install
  opens dozens. While one waits, one the proxy has answered and nothing was sent on either way for 5
  seconds is closed for it, because npm keeps its connections open between requests. When the client
  sent last, a request may be waiting on a slow registry: that one is closed after 60 seconds of
  nothing, as long as pnpm and yarn give a request by default. One the socket
  took and closed before the proxy's first byte is made again after 100 ms, 100 times at most, and a
  client that sends more than 8 KiB before that byte is closed. The forwarder has 8192 clients at most,
  the waiting ones with them, and closes one past that (pnpm 12 opens one for each package at once). A forwarder that cannot listen fails the
  command before it starts: it never runs without its proxy. Without `--net` an upstream row's
  command has no network, as every other command.

### The egress proxy

`pitlane-egress.mjs`, behind one socket per upstream row's run account,
`pitlane-egress@<run account>.socket` (`/run/pitlane-egress/<run account>/proxy.sock`, root's, the
run account's group, 0660), one process per connection (`Accept=yes`, `pitlane-egress@.service`)
as a dynamic user with no capability, in `gha-exec.slice`, so its work counts against the CI
limits. At most 8 connections of one socket at once; systemd closes one past them unanswered. The proxy follows the upstream grant: when a
row is no longer listed with `runas=<repo>` (taken off, or listed with `runas`), apply stops and
disables its run account's socket, then stops the connections it accepted (systemd names each
`pitlane-egress@<n>-<pid>-<uid>.service`, the uid the run account's). A command admitted with
`--net` before the change keeps the socket's directory bound and reaches nothing through it. A row's
commands reach only their own socket: the broker binds its directory, and no other, into a `--net`
command's unit, and no account but the run account and root may connect to it. So the listener,
its backlog and its limits are the row's own, and one row's install, or its burst of short
connections, cannot take the proxy from another row. The socket has no trigger limit (systemd's
default would fail it after a burst, until the next apply); a burst only pauses it. A connection
lives at most an hour. One request per connection:
`CONNECT <host>:443 HTTP/1.1` and its headers, within 8 KiB and 10 seconds. Then:

1. **The name.** Lower-case labels, two or more, never an address; port 443 and no other.
2. **The list.** `/etc/askalf/egress.allow`, runner config (root's, 0640, from `install.sh
   --config`), which systemd hands to each connection as it starts (`LoadCredential=`): a name as it
   is, or a line `.domain` for the names below that domain. A list that is missing fails the
   connection's start; one that cannot be read, or has a line of any other shape, allows nothing. It
   names the registries the lanes' toolchains use (npm, PyPI, the Go module proxy and checksum
   database, crates.io) and GitHub's clone and download hosts. It names `storage.googleapis.com`
   too, where Go's module proxy redirects a toolchain download and, when it chooses to, a module
   zip. That name serves every bucket of Google Cloud Storage, not the module proxy's alone, so a
   `--net` command reaches any of them.
3. **The addresses.** The proxy resolves the name itself (through the host's resolver) and connects
   only when every address it gives is public unicast, to one of those addresses: never to loopback,
   private, shared, link-local, multicast, documentation, benchmark or reserved ranges, and in IPv6
   only inside 2000::/3, outside its protocol assignments (Teredo among them) and 6to4, which carry an
   IPv4 address of their own. The kernel refuses the service's own connections to exactly those
   ranges too (`IPAddressDeny=`, the same list as the code's, held together by a test), whatever the
   check says; the resolver's stub addresses are the one exception (`IPAddressAllow=`).
4. **The tunnel.** `200`, then the bytes both ways, never read; a tunnel that carries nothing for 5
   minutes is closed. Anything else is answered `400`, `403` or `502` and the connection dropped,
   whether or not the client closes its side. One journal line per connection says the name and the
   answer, never the bytes.

What the proxy guards is the host. The run account holds nothing of ours (no key file, no token,
no group), so what a command could send out is what it can read: the upstream code, its own output
and the job's workspace, which must hold no credential. Without the proxy a command reaches nothing;
with it, it reaches port 443 of the public addresses the listed names resolve to, and the host's own
services (every loopback and docker address, the browser bridge's among them), the cloud metadata
address and every other address stay out of reach.

The boundary is those addresses, not the listed names' own services. The tunnel is blind: inside
it the command chooses the TLS name and the HTTP host. A registry or GitHub host behind a shared
content network answers for other sites on the same address, and the proxy cannot tell them apart;
a command can reach such a site through a listed name's address. Every such site is outside the
host, as is everything the listed names serve; the listed hosts accept uploads as well as
downloads (a push to GitHub with credentials the code carries). That is accepted, since nothing of
ours is there to send. Holding a command to the listed services themselves would need a proxy that
ends TLS, which this is not.

apply starts each upstream row's socket (enabled, so from boot on too) once the row's run account
is ready, after checking that the proxy, its list and its units are installed. An upstream row
whose socket is not installed or does not start is not enabled; no other row, upstream or
build-lane, is held by it. A socket stopped later leaves its directory behind: the row's `--net`
commands still start, and their first connection through the forwarder fails, until apply starts
the socket again at its next run. A row no longer listed as an upstream row has its socket closed
and its connections stopped, as above; a connection a stop leaves running is looked for, by its
uid, at every apply after.

### How a lane uses it

The job's own steps run as the runner's account; only the upstream code runs as the run account.
The lane learns the run account's name with `id -un` through the client, grants it write access
(ACLs) to the directories it makes for the upstream code and to nothing else, hands over the clone
and the install with `--net`, and every other command (the tests, the model's commands, the lane's
own git over the clone) without it. The lane must read back what the run account wrote only after
its command's unit is gone, and only as regular files checked one by one, never following a link it
left: the runner's account reads the lane's key file, and a link would hand it over.

Rollout: this change, deployed; then the rows listed with `runas=<repo>` (apply makes the accounts
and starts each row's broker socket and proxy socket); then a canary through the client on the host (the proxy's answers for a
listed name, an unlisted one, a loopback name, an address and a plain request; a command without
`--net` reaching nothing; the run account unable to read the lane's key file or write its scripts);
then the lane's change that hands its upstream commands over.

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
| The connection's peer | Any local process that may open the row's socket (its runner account, and root) | The broker (root) | systemd's reading of the connection (the instance name): a `gx-` account the deployed lists give one row, a process inside that row's running runner unit; anything else is refused before the request is read |
| The request: argv and working directory | The job's script (as the row's account), steered by a model and a ticket | `systemd-run` argv and properties | argv: strings, no NUL, 64 KiB, base64 in an environment variable, never parsed by systemd; the directory: absolute, no `.` or `..`, inside the workspace; every other property fixed in the broker |
| The deployed lists | This repository, installed by the host deploy (`root:root` 0640) | The broker, at every connection | Read whole, as apply reads them; a malformed manifest admits nobody; the row's rules as `runner-config.mjs` checks them; the paths built from the names; the CPU shape and control group the runner unit's own, from systemd |
| The bind sources' paths | The runner's account (trusted, above) owns the workspace and its parents below the row's directory | systemd's mounts, as root | Built from the row's names; the command cannot reach them (its own view has empty directories above the workspace) |
| A command's output | The command | Framed by the broker, unframed by the client | The broker holds the connection; the command holds no descriptor of it and runs under another uid |
| A command's status | The unit's first process, as systemd records its exit | `systemd-run`'s exit code, framed by the broker | The command cannot reach the broker or systemd's record; it can signal the first process, which turns its own status into a failure or a wait |
| Files a command writes | The command | Read back by the job's script | As with `sudo`: modes reset after every command, a private copy of `.git`, every path checked reachable, nothing read before the next command's unit could start |
| The checkout's `.git` | Nobody in the unit (read-only mount) | A later step's git, as the runner | Cannot be written, renamed or replaced from the unit |
| A command's network | The command | Its own loopback | No interface but loopback; no socket of the host's under `/run` but, for an upstream row's `--net` command, the egress proxy's |
| An egress request | An upstream row's `--net` command | The egress proxy (a dynamic user) | `CONNECT` to a listed name on port 443, every address public, the kernel's own deny list behind the check; the bytes are never read |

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
- **A row's socket has 64 connections.** A row's job that opens many idle ones holds them for 5
  seconds each and blocks its own commands, no other row's.
- **A gate checkout's `.git` is writable** by the run account; the lane never reads it back (it
  removes the gate's directories), and only the build checkout's `.git` is mounted read-only. `runas`
  is for a build-lane row: the mount is the build workflow's checkout (`work/.git`). An upstream row
  has no such mount (below).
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
   runner account and the run account, gives the directory to the runner account, and (at the next
   apply, once the runner account is there) starts the row's socket;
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
  account as well (the run account broker admits build-lane rows and upstream rows).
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
