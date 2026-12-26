#!/usr/bin/env bash
# gha-runners-apply.sh: reconcile the host's GitHub Actions runners against
# /etc/askalf/gha-runners.manifest (installed by the host deploy from runners.manifest).
#
#   plan                    print what apply would change; touches nothing (default)
#   apply [--restart-idle]  write the per-unit slice drop-ins and daemon-reload; with
#                           --restart-idle also restart, when no job is running, the units whose
#                           drop-ins changed and the ones an earlier apply left to restart
#   apply --parked          with or without --restart-idle: a repository's ephemeral row this run
#                           enables is left stopped under a park mark, as a pool row is, and not
#                           started. For a host whose dispatcher (gha-ondemand) runs: it starts
#                           the row for a queued job, inside its caps (docs/pools.md, Adding rows).
#                           plan --parked prints the same
#   apply-cpu               write only the ephemeral rows' CPU drop-ins (runners.cpu) and
#                           daemon-reload: no account, group, directory or enable, no restart.
#                           Run it after installing a changed runners.cpu (docs/cpu.md)
#   bootstrap               create the gha-oss account, /srv/gha, the tool cache, and install
#                           the pinned runner release under /opt/actions-runner/<version>
#   upgrade [--restart-idle] install the version now pinned in /etc/askalf/gha-runner-version,
#                           repoint /opt/actions-runner/current, lay the instances out, restart
#                           idle ephemeral units
#   layout                  lay every ephemeral instance's bin/ and externals/ out as hard links
#                           to the pinned install (bootstrap and upgrade run it too)
#   register <name>         configure a NEW `managed` row; reads the registration token on STDIN
#   status                  every row: unit state, busy, and GitHub-side status
#
# Runs as root. Never takes a token in argv. Never re-registers an `adopt` row: those
# runners predate this script and keep their own self-updating install; apply only
# puts them in their slice. The slice units themselves are deployed by
# the host deploy (docs/ops-tier.md), so apply checks they exist rather than
# writing them.
set -euo pipefail

MANIFEST="${GHA_MANIFEST:-/etc/askalf/gha-runners.manifest}"
VERSION_FILE="${GHA_VERSION_FILE:-/etc/askalf/gha-runner-version}"
INSTALL_ROOT="${GHA_INSTALL_ROOT:-/opt/actions-runner}"
POOL_ROOT="${GHA_POOL_ROOT:-/srv/gha}"
TOOLCACHE="${GHA_TOOLCACHE:-/var/lib/gha/toolcache}"
EXEC_USER="${GHA_EXEC_USER:-gha-oss}"
UNIT_DIR=/etc/systemd/system
DROPIN=10-gha-managed.conf
ISOLATED_FILE="${GHA_ISOLATED:-/etc/askalf/runners.isolated}"
ISO_DROPIN=20-isolated.conf
CPU_FILE="${GHA_CPU:-/etc/askalf/runners.cpu}"
CPU_DROPIN=30-cpu.conf
RUNAS_BROKER="${GHA_RUNAS_BROKER:-/opt/askalf/pitlane-runas.mjs}"
RUNAS_CLIENT="${GHA_RUNAS_CLIENT:-/opt/askalf/pitlane-runas}"   # what a lane's FIX_RUN_VIA names
# The egress proxy an upstream row's command reaches with --net (pitlane-egress.mjs, docs/run-accounts.md).
EGRESS_PROXY="${GHA_EGRESS_PROXY:-/opt/askalf/pitlane-egress.mjs}"
EGRESS_ALLOW="${GHA_EGRESS_ALLOW:-/etc/askalf/egress.allow}"
# The build lane's key file group: a row in it (or listed with runas) runs only the build lane's one
# workflow of its repository (pitlane-build-guard.sh). That one job is in a file of the row's own
# under BUILDLANE_RULES, root's, that only the row's account reads; its drop-in names only the file.
BUILDLANE_GROUP=gha-buildlane
BUILDLANE_WORKFLOW="main redline-build.yml"   # the branch and file the build lane dispatches
BUILDLANE_RULES="${GHA_BUILDLANE_RULES:-/etc/askalf/buildlane-rules}"
# The fix lane's key file group: a row in it runs only the fix lane's one workflow of its repository,
# and only when it is dispatched (pitlane-build-guard.sh), by a rule file under BUILDLANE_RULES like a
# build-lane row's. The lane dispatches that workflow at the pull request's own branch, so the rule
# names no branch: `-` in the branch's place.
FIX_GROUP=gha-fix
FIXLANE_WORKFLOW="- redline-fix.yml"
# The probe lane's key file group: a row in it runs its repository's workflows on the host's list of
# workflows (PROBE_ALLOW, the list a root row's guard reads) and no other job, for a push, a schedule
# or a workflow_dispatch (pitlane-build-guard.sh). Its account cannot read that list, which is
# root's, so apply writes the list's lines for the row's repository to a rule file under
# BUILDLANE_RULES, like a build-lane row's. A row whose repository has no line there is held.
PROBE_GROUP=gha-probe
PROBE_ALLOW="${GHA_PROBE_ALLOW:-/etc/askalf/runners.build-allow}"
# One reconcile at a time, by a lock in a directory of root's own, 0700: a job's account, which can
# read /run, cannot open the lock to hold it.
APPLY_LOCK_DIR="${GHA_APPLY_LOCK_DIR:-/run/gha-runners-apply}"
APPLY_LOCK_WAIT="${GHA_APPLY_LOCK_WAIT:-600}"
# A restart apply queued and did not do (no --restart-idle, a job running, an enable or a restart that
# failed) is kept here, a file per unit naming its directory, until an apply with --restart-idle
# restarts the unit with no job or finds it stopped. A unit whose drop-in is on disk is not queued by a
# changed drop-in again, so without this it would keep running as it was started. In the lock's
# directory (root's own, 0700, under /run: a boot starts every unit from the drop-ins on disk).
RESTART_PENDING="$APPLY_LOCK_DIR/restart"
# A mark per revoked run account. Fixed, not a setting: it must be the path the command unit asserts
# (pitlane-runas.mjs REVOKED_DIR), which the broker does not take from here.
RUNAS_REVOKED=/run/pitlane-runas-revoked
RUNAS_NODE="${GHA_RUNAS_NODE:-/usr/bin/node}"   # the node the broker's units run
RUNAS_GROUP=gha-runas   # a groups= word that makes a build-lane row (once the shared broker socket's group)
# The review door (docs/run-accounts.md): a row listed with the word `review` asks it for Redline's
# review of a fix before the push. Its broker runs as REVIEW_ACCOUNT, never root, with Redline's group
# added by its unit (pitlane-review@.service); only a review row's runner is in REVIEW_GROUP, the
# group that may connect to its socket.
REVIEW_BROKER="${GHA_REVIEW_BROKER:-/opt/askalf/pitlane-review.mjs}"
REVIEW_CLIENT="${GHA_REVIEW_CLIENT:-/opt/askalf/pitlane-review}"   # what a fix lane's FIX_REVIEW_VIA names
REVIEW_GROUP=gha-review-broker
REVIEW_ACCOUNT=pitlane-review
# The group of Redline's env file, prompt and model pins, and the group of the Redline rows' metadata
# token. Fixed names, with no setting: the listener (gha-ephemeral-run.sh) tells a Redline row's
# account by these same two names. The job-start guard (pitlane-build-guard.sh) checks the first
# name itself and otherwise goes by the mark the listener exports (PITLANE_REDLINE_ROW).
REDLINE_GROUP=gha-redline
REDLINE_META_GROUP=gha-redline-meta
# Where the door's approving reviews go on record for the gate's hold (askalf/ci REDLINE_LOCAL_READS):
# the one path the door's unit may write outside its own (pitlane-review@.service ReadWritePaths=).
REVIEW_RECORDS="${GHA_REVIEW_RECORDS:-/var/lib/askalf/redline-approved}"
PARK_DIR="${GHA_PARK_DIR:-/run/askalf/gha-ondemand}"   # the dispatcher's park marks (gha-ondemand.mjs)
ENABLE_PARKED=0   # 1 with --parked: a repository row this run enables is parked, not started

log() { printf '%s\n' "$*"; }
die() { printf 'gha-runners: %s\n' "$*" >&2; exit 1; }

# ── manifest ────────────────────────────────────────────────────────────────
# rows: one line per runner: name scope tier user dir labels mode
rows() {
  [ -r "$MANIFEST" ] || die "manifest not readable: $MANIFEST"
  awk '!/^[[:space:]]*(#|$)/ { if (NF != 7) { print "gha-runners: bad manifest row (" NF " fields): " $0 > "/dev/stderr"; exit 2 } print }' "$MANIFEST"
}

scope_kind() { printf '%s' "${1%%:*}"; }          # repo | org | pool
scope_target() { printf '%s' "${1#*:}"; }         # owner/repo | org | owner (a pool: docs/pools.md)

# token_sees <scope> <env file>: can the token the mint step will use list the scope's runners?
# 0 yes, 1 no (the token cannot see it), 2 could not tell (network, rate limit). A repository the
# token does not cover makes the row's unit fail at start with "could not remove stale
# registration", so apply holds the row instead. The mint step asks the runner App first
# (gha-ephemeral-mint.sh, the same narrow ask) and falls back to the token file, so this check does
# too: a repository the App is installed on is seen even when the file's token does not list it.
# Exit 3 (App not configured) and 4 (not installed on the owner) fall back to the file. The token
# reaches gh in its environment, never in an argument. One answer per scope per run.
# scope_app_token <scope>: the runner App's token for a repo: or org: scope, with the mint step's
# narrow ask, on stdout; its exit is gha-app-token.sh's (3 not configured, 4 not installed on the
# owner), 3 with no helper on the host, 2 for any other scope.
scope_app_token() {
  local app_cmd="${GHA_APP_TOKEN:-/opt/askalf/gha-app-token.sh}" target
  [ -x "$app_cmd" ] || return 3
  target=$(scope_target "$1")
  case "$(scope_kind "$1")" in
    repo) "$app_cmd" "${target%%/*}" "${target#*/}" administration=write 2>/dev/null ;;
    org)  "$app_cmd" "$target" - organization_self_hosted_runners=write 2>/dev/null ;;
    *)    return 2 ;;
  esac
}

declare -A TOKEN_SEES=()
token_sees() {
  local scope=$1 envf=$2 kind target api key tok out
  [ -z "${TOKEN_SEES[$scope]:-}" ] || return "${TOKEN_SEES[$scope]}"
  kind=$(scope_kind "$scope"); target=$(scope_target "$scope")
  case "$kind" in
    repo) api="repos/$target"; key=GH_REPO_RUNNER_TOKEN ;;
    org)  api="orgs/$target"; key=GH_ORG_RUNNER_TOKEN ;;
    # A pool row registers in the repository of the job it claims, one of the owner's, each of which
    # has rows of its own that this check covers; there is no one scope to ask for the pool.
    pool) TOKEN_SEES[$scope]=0; return 0 ;;
    *) return 2 ;;
  esac
  tok=$(scope_app_token "$scope") || tok=""
  [ -n "$tok" ] || tok=$(grep -m1 "^$key=" "$envf" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
  if [ -z "$tok" ]; then TOKEN_SEES[$scope]=1; return 1; fi
  local rc=2
  if out=$(GH_TOKEN="$tok" gh api "$api/actions/runners?per_page=1" -q .total_count 2>&1); then
    rc=0
  else
    case "$out" in
      *[Rr]ate\ limit*) rc=2 ;;
      *"HTTP 404"*|*"HTTP 403"*|*"HTTP 401"*) rc=1 ;;
    esac
  fi
  TOKEN_SEES[$scope]=$rc
  return "$rc"
}

# Ephemeral rows run under one template per ACCOUNT (the account is what a job can read; the
# slice comes from the tier). The pool name is also the tool cache suffix. root is the build
# tier's account (docs/ops-tier.md): the deploys need the docker socket and the host's files.
pool_of() {  # pool_of <user> -> exec | read | write | redline | first-party | build
  case "$1" in
    gha-oss) printf 'exec' ;;
    gha-oss-read) printf 'read' ;;
    gha-oss-write) printf 'write' ;;
    gha-redline) printf 'redline' ;;
    gha-exec) printf 'first-party' ;;
    root) printf 'build' ;;
    *) die "no ephemeral template for account $1 (known: gha-oss, gha-oss-read, gha-oss-write, gha-redline, gha-exec, root)" ;;
  esac
}
# Every ephemeral template, so a row that moved to another account can retire its old unit.
# The review's keys are this group's (redline.env and the lens files). A Redline row runs only its
# review's dispatch (dispatch_rule; the listener, gha-ephemeral-run.sh, enforces it at every start), but
# the rows of a whole org named here, each as <row>:<org>, the one org it is for: a row whose manifest
# names another org is not the exception (docs/isolation.md).
REDLINE_UNGUARDED_ROWS="${GHA_REDLINE_UNGUARDED_ROWS-oss-lane-redline-e1:sprayberry-code}"
EPHEMERAL_TEMPLATES="gha-ephemeral@ gha-ephemeral-read@ gha-ephemeral-write@ gha-ephemeral-redline@ gha-ephemeral-first-party@ gha-ephemeral-build@"
template_for() {  # template_for <user> -> unit template name without the instance
  case "$(pool_of "$1")" in
    exec) printf 'gha-ephemeral@' ;;
    read) printf 'gha-ephemeral-read@' ;;
    write) printf 'gha-ephemeral-write@' ;;
    redline) printf 'gha-ephemeral-redline@' ;;
    first-party) printf 'gha-ephemeral-first-party@' ;;
    build) printf 'gha-ephemeral-build@' ;;
  esac
}

unit_for() {  # unit_for <name> <scope> <mode> [user]
  local name=$1 scope=$2 mode=$3 user=${4:-gha-oss}
  case "$mode" in
    ephemeral) printf '%s%s.service' "$(template_for "$user")" "$name" ;;
    *) case "$(scope_kind "$scope")" in
         repo) printf 'actions.runner.%s.%s.service' "$(scope_target "$scope" | tr '/' '-')" "$name" ;;
         org)  printf 'actions.runner.%s.%s.service' "$(scope_target "$scope")" "$name" ;;
         *) die "unknown scope kind in $scope" ;;
       esac ;;
  esac
}

slice_for() {  # slice_for <tier>
  case "$1" in
    read|exec|build) printf 'gha-%s.slice' "$1" ;;
    *) die "unknown tier: $1" ;;
  esac
}

dropin_for() {  # dropin_for <tier> -> the drop-in body for an adopt/managed unit
  printf '# Managed by gha-runners-apply.sh from %s. Do not edit here.\n[Service]\nSlice=%s\n' "$MANIFEST" "$(slice_for "$1")"
}

# ── one account per row (docs/isolation.md) ───────────────────────────────
# The list's text: reconcile's one read of it (ISOLATED_SNAP) when it took one, else the file. Status
# 1 when neither can be read.
isolated_text() {  # isolated_text
  if [ -n "${ISOLATED_SNAP+x}" ]; then printf '%s\n' "$ISOLATED_SNAP"; else [ -r "$ISOLATED_FILE" ] && cat -- "$ISOLATED_FILE"; fi
}
# A row named in $ISOLATED_FILE (one name per line, # comments) runs as its own account gx-<row>,
# with its own tool cache, through a drop-in on its unit. The drop-in also sets GHA_ROW_ACCOUNT,
# which the mint step reads, so the account the files are given to is always the account the unit
# runs as; the list is only read here. A row taken off the list loses the drop-in and goes back to
# the tier account.
is_isolated() {  # is_isolated <row>
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n { f = 1 } END { exit !f }'
}
# A listed row keeps the tier's group as a supplementary group, which is what lets it read the tier's
# key files (root:<tier account> 0640). `groups=none` after the name drops it, for a row whose
# repository reads none of them. `groups=<group>` puts that group in its place, for a row that reads
# one lane's key file (root:<group> 0640) and must read nothing else of the tier's: the tier's group
# also opens every unisolated row's directory (root:<tier account> 1770).
isolated_groups() {  # isolated_groups <row> -> its whole groups= word, or empty (the tier's group)
  # The whole list is read (the value printed at the end): an awk that stopped at its match would
  # leave the writer a closed pipe, which pipefail reads as a failure of the lookup.
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n && v == "" { for (i = 2; i <= NF; i++) if ($i ~ /^groups=/) { v = $i; break } } END { if (v != "") print v }' || true
}
# A row's account is gx-<row>, or the `account=` word's value where the name would be over useradd's 32
# characters (gx-acme-marketing-site-redline-e1 is 33). isolate_row holds a row whose value is not a
# gx- name or is also another listed row's account.
isolated_dispatch() {  # isolated_dispatch <row> -> the branch its dispatch= word names, or empty
  # A Redline row listed with dispatch=<branch> runs only the workflow_dispatch of its repository's
  # redline.yml on that branch: the job-start guard refuses every other job before its first step.
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n && v == "" { for (i = 2; i <= NF; i++) if ($i ~ /^dispatch=/) { v = substr($i, 10); break } } END { if (v != "") print v }' || true
}
isolated_dispatch_words() {  # isolated_dispatch_words <row> -> how many dispatch= words its line has
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n { for (i = 2; i <= NF; i++) if ($i ~ /^dispatch=/) c++ } END { print c + 0 }'
}

valid_branch() {  # valid_branch <name>: the guard's rule characters, and a branch name git itself takes
  printf '%s' "$1" | grep -Eqx '[A-Za-z0-9._/-]+' || return 1
  # git branch refuses these two; check-ref-format takes them.
  case "$1" in -*|HEAD) return 1 ;; esac
  # No git, no answer: the row is refused rather than given a rule no dispatch could match.
  git check-ref-format "refs/heads/$1" >/dev/null 2>&1
}
# The one decision on a row's guard, which reconcile, the sweep (rule_line) and isolate_row share.
# dispatch_rule <row> <manifest text>: status 0 and `<owner/repo> <branch> redline.yml` for a row it
# describes; status 2 and nothing for a row that needs no guard; status 3 and nothing for an org row
# named in REDLINE_UNGUARDED_ROWS with no word; status 1 and the reason for any other row: apply fails,
# and the listener starts no job there (gha-ephemeral-run.sh). A Redline row (labelled redline, or
# whose unit gets the keys' group: an isolated ephemeral row's groups= word, none for none, else its
# tier account's) needs the word. This decides the rule apply writes; the listener's own check, on the
# groups and labels it really has, is what stops a job.
# redline_fields <row> <user> <labels> <mode>: status 0 for a Redline row: labelled redline (runner
# labels match ignoring case), or its service gets the keys' group. An isolated ephemeral row's unit
# runs as its own account with its groups= word (none for none, else its tier account's) and that
# account's own groups on the host; any other row's service runs as the manifest's account, with its
# groups on the host. An account that exists but whose groups cannot be read counts as in the group.
redline_fields() {
  local g eff=$2 acct
  printf ',%s,' "$3" | tr '[:upper:]' '[:lower:]' | grep -q ',redline,' && return 0
  if [ "$4" = ephemeral ] && is_isolated "$1"; then
    g=$(isolated_groups "$1")
    case "$g" in '') ;; groups=none) eff="" ;; *) eff=${g#groups=} ;; esac
    [ -z "$eff" ] || [ "$eff" != "$REDLINE_GROUP" ] || return 0
    acct=$(isolated_account "$1")
    id "$acct" >/dev/null 2>&1 || return 1
    g=$(id -Gn "$acct" 2>/dev/null) || return 0
    case " $g " in *" $REDLINE_GROUP "*|*" $REDLINE_META_GROUP "*) return 0 ;; esac
    return 1
  fi
  [ "$eff" != "$REDLINE_GROUP" ] || return 0
  id "$eff" >/dev/null 2>&1 || return 1
  g=$(id -Gn "$eff" 2>/dev/null) || return 0
  case " $g " in *" $REDLINE_GROUP "*|*" $REDLINE_META_GROUP "*) return 0 ;; esac
  return 1
}
redline_row_of() {  # redline_row_of <row> <manifest text>: redline_fields on the row's manifest line
  local row scope user labels rmode
  row=$(printf '%s\n' "$2" | awk -v n="$1" '$1 == n { print $2, $4, $6, $7; exit }')
  read -r scope user labels rmode <<<"$row"
  [ -n "$rmode" ] || return 1
  redline_fields "$1" "$user" "$labels" "$rmode"
}
dispatch_rule() {
  local n branch row scope user labels rmode repo red=0 acct ag
  row=$(printf '%s\n' "$2" | awk -v n="$1" '$1 == n { print $2, $4, $6, $7; exit }')
  read -r scope user labels rmode <<<"$row"
  ! redline_row_of "$1" "$2" || red=1
  # An account also in the build lane's key group would give a review both sets of keys (its listener
  # refuses it too, gha-ephemeral-run.sh).
  if [ "$red" = 1 ] && is_isolated "$1"; then
    [ "$(isolated_groups "$1")" != "groups=${BUILDLANE_GROUP:-gha-buildlane}" ] || { printf 'a Redline row is given %s' "${BUILDLANE_GROUP:-gha-buildlane}"; return 1; }
    acct=$(isolated_account "$1")
    if id "$acct" >/dev/null 2>&1; then
      # The lookup's own status first: one that fails can still print the groups it found.
      ag=$(id -Gn "$acct" 2>/dev/null) || { printf 'the groups of its account %s cannot be read' "$acct"; return 1; }
      case " $ag " in
        *" ${BUILDLANE_GROUP:-gha-buildlane} "*) printf 'its account %s is in %s' "$acct" "${BUILDLANE_GROUP:-gha-buildlane}"; return 1 ;;
      esac
    fi
  fi
  n=$(isolated_dispatch_words "$1")
  if [ "$n" = 0 ]; then
    [ "$red" = 1 ] || return 2
    # The exception's mark (its org) is in its isolated drop-in, so it must be an isolated row, and never
    # one the list gives the build lane's key group or the run account broker.
    case " $REDLINE_UNGUARDED_ROWS " in *" $1:${scope#org:} "*)
      if [ "${scope%%:*}" = org ] && [ "$rmode" = ephemeral ] && is_isolated "$1"; then
        if isolated_keyrow "$1" || isolated_runas "$1"; then printf 'a row in REDLINE_UNGUARDED_ROWS is never a build-lane or runas row'; return 1; fi
        # Nor one whose account reads the metadata token: its listener refuses it the exception.
        acct=$(isolated_account "$1")
        if id "$acct" >/dev/null 2>&1; then
          ag=$(id -Gn "$acct" 2>/dev/null) || { printf 'the groups of its account %s cannot be read' "$acct"; return 1; }
          case " $ag " in *" $REDLINE_META_GROUP "*) printf 'a row in REDLINE_UNGUARDED_ROWS never has an account in %s' "$REDLINE_META_GROUP"; return 1 ;; esac
        fi
        printf '%s' "${scope#org:}" | grep -Eqx '[A-Za-z0-9-]+' && return 3
      fi ;;
    esac
    printf 'a Redline row needs dispatch=<its default branch> (only an ephemeral, isolated org row named in REDLINE_UNGUARDED_ROWS runs without one)'; return 1
  fi
  [ "$n" = 1 ] || { printf 'dispatch= is given %s times' "$n"; return 1; }
  branch=$(isolated_dispatch "$1")
  valid_branch "$branch" || { printf 'dispatch=%s is not a branch name' "$branch"; return 1; }
  if isolated_keyrow "$1"; then printf 'dispatch= is on a build-lane row, which runs only the build lane'"'"'s workflow'; return 1; fi
  repo=${scope#repo:}
  { [ "$scope" != "$repo" ] && printf '%s' "$repo" | grep -Eqx '[A-Za-z0-9-]+/[A-Za-z0-9._-]+'; } || { printf 'a dispatch= row needs its repo: scope'; return 1; }
  [ "$red" = 1 ] || { printf 'dispatch= is for a Redline row (label redline, or the group %s)' "$REDLINE_GROUP"; return 1; }
  [ "$rmode" = ephemeral ] || { printf 'dispatch= is for an ephemeral row'; return 1; }
  printf '%s %s redline.yml' "$repo" "$branch"
}

isolated_account() {  # isolated_account <row> -> its account= value, else gx-<row>
  local a=""
  a=$(isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n && v == "" { for (i = 2; i <= NF; i++) if ($i ~ /^account=/) { v = $i; break } } END { if (v != "") print v }') || a=""
  if [ -n "$a" ]; then printf '%s' "${a#account=}"; else printf 'gx-%s' "$1"; fi
}
# How many listed rows run as <account>: two rows on one account would read each other's directories.
isolated_account_rows() {  # isolated_account_rows <account> -> a count
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v a="$1" 'NF { x = "gx-" $1; for (i = 2; i <= NF; i++) if ($i ~ /^account=/) x = substr($i, 9); if (x == a) c++ } END { print c + 0 }'
}
# The group an instance directory carries: the row's own account where the row is isolated and the
# account exists (bootstrap runs before apply creates one), else the tier's. The mint step sets the
# same at every start; bootstrap and apply set it too, so a row that does not start for a while (a
# warm listener between jobs, a parked pool row) is not left on the tier's group by a bootstrap that
# reset it, which would show as isolation drift.
instance_dir_group() {  # instance_dir_group <row> <tier account>
  local acct
  if is_isolated "$1"; then
    acct=$(isolated_account "$1")
    if id "$acct" >/dev/null 2>&1; then printf '%s' "$acct"; return 0; fi
  fi
  printf '%s' "$2"
}

isolated_dropin() {  # isolated_dropin <row> <supplementary group or empty> <tool cache dir> <instance dir> [<the file with the one job it runs>] [the org of a Redline row of REDLINE_UNGUARDED_ROWS]
  local acct; acct=$(isolated_account "$1")
  printf '# Managed by gha-runners-apply.sh from %s. Do not edit here.\n[Service]\nUser=%s\nGroup=%s\n' "$ISOLATED_FILE" "$acct" "$acct"
  [ -z "$2" ] || printf 'SupplementaryGroups=%s\n' "$2"
  # A build-lane row, a fix row, or a Redline row listed with dispatch=, runs only its one job: its job account
  # reads a key file. The drop-in, which every account can read, names only the file the job is in.
  [ -z "${5:-}" ] || printf 'Environment=PITLANE_ROW_ALLOW_FILE=%s\n' "$5"
  # The listener (gha-ephemeral-run.sh) starts no Redline row without a rule, but an org row this marks
  # as a known exception (it checks the registration's scope itself).
  [ -z "${6:-}" ] || printf 'Environment=PITLANE_REDLINE_UNGUARDED=%s\n' "$6"
  printf 'Environment=GHA_ROW_ACCOUNT=%s\nEnvironment=RUNNER_TOOL_CACHE=%s\nEnvironment=AGENT_TOOLSDIRECTORY=%s\nProtectProc=invisible\nReadWritePaths=\nReadWritePaths=%s %s\n' "$acct" "$3" "$3" "$4" "$3"
}

# The uid a unit's main process runs as, or nothing when the unit is not running.
running_uid() {  # running_uid <unit>
  local pid
  pid=$(systemctl show -p MainPID --value "$1" 2>/dev/null)
  case "$pid" in ''|0) return 0 ;; esac
  ps -o uid= -p "$pid" 2>/dev/null | tr -d ' '
}
# Whether a row's instance directory may change group now. Not while its unit runs as another account:
# a row moving onto or off the list still runs as its old account until its next start, and its job
# (or a warm listener's next job) would lose its own directory. The mint step gives the directory to
# the unit's account at every start (GHA_ROW_ACCOUNT), so the move is only deferred, never skipped.
moves_now() {  # moves_now <unit> <account> <dir>; logs when it defers
  local now
  now=$(running_uid "$1")
  if [ -z "$now" ] || [ "$now" = "$(id -u "$2" 2>/dev/null)" ]; then return 0; fi
  log "  later   $3: $1 still runs as uid $now; its mint step gives the directory to $2 at the next start"
  return 1
}

write_dropin() {  # write_dropin <path> <text>: the text and a newline, to a temporary file of its own, then renamed; status 1 when any step fails
  # Its own name (mktemp), so two applies that overlap never rename each other's unfinished file.
  local tmp
  mkdir -p "$(dirname "$1")" && tmp=$(mktemp "$(dirname "$1")/.$(basename "$1").XXXXXX") || return 1
  # -T: a directory at the path fails the rename, never takes the file inside it.
  { printf '%s\n' "$2" > "$tmp" && chmod 644 "$tmp" && mv -fT "$tmp" "$1"; } || { rm -f "$tmp"; return 1; }
}

write_rule() {  # write_rule <path> <line> <account>: the line to a file root owns and only <account>'s group reads (0640), written whole and renamed; status 1 when any step fails
  local d tmp
  d=$(dirname "$1")
  install -d -m 0711 -o root -g root "$d" && tmp=$(mktemp "$d/.$(basename "$1").XXXXXX") || return 1
  { printf '%s\n' "$2" > "$tmp" && chown "root:$3" "$tmp" && chmod 0640 "$tmp" && mv -fT "$tmp" "$1"; } || { rm -f "$tmp"; return 1; }
}

isolated_keyrow() {  # isolated_keyrow <row>: the list gives the row the build lane's key file or the run account broker (its group, or runas); the one test the sweep and isolate_row share
  local g
  is_isolated "$1" || return 1
  g=$(isolated_groups "$1")
  # runas= makes an upstream row, which is no build-lane row (docs/run-accounts.md, "Upstream rows").
  [ "$g" = "groups=${BUILDLANE_GROUP:-gha-buildlane}" ] || [ "$g" = "groups=${RUNAS_GROUP:-gha-runas}" ] || isolated_buildrunas "$1"
}

probe_rule() {  # probe_rule <owner/repo>: the lines of the host's list of workflows for that repository, as the guard reads a line (# starts a comment, three fields, no CR, its shapes), in the list's order, none twice and never a redline.yml
  printf '%s\n' "${PROBE_ALLOW_SNAP-}" | awk -v r="$1" -v shape='^[A-Za-z0-9-]+/[A-Za-z0-9._-]+ [A-Za-z0-9._/-]+ [A-Za-z0-9._-]+[.]ya?ml$' '
    { sub(/#.*/, "") }
    /\r/ { next }
    NF == 3 && $1 == r && $3 != "redline.yml" && ($1 " " $2 " " $3) ~ shape && !seen[$2 " " $3]++ { print $1, $2, $3 }'
}

rule_line() {  # rule_line <row> <manifest text>: the jobs the lists give a guarded row: one line `<owner/repo> <branch> <file>` for a build-lane row, a fix row or a Redline row with dispatch=, the host's list's lines for its repository for a probe row; nothing for any other row
  local scope repo line rc=0 wf
  # A dispatch= word decides first (dispatch_rule, isolate_row's own test): a rule for a row it
  # describes, none for one it cannot (that row runs no job).
  line=$(dispatch_rule "$1" "$2") || rc=$?
  if [ "$rc" = 0 ]; then printf '%s\n' "$line"; return 0; fi
  [ "$rc" = 2 ] || [ "$rc" = 3 ] || return 0
  # isolate_row's own order: the build lane's test, then (for a row dispatch_rule gives no guard) the
  # fix lane's group.
  if isolated_keyrow "$1"; then wf=${BUILDLANE_WORKFLOW:-main redline-build.yml}
  elif [ "$rc" = 2 ] && [ "$(isolated_groups "$1")" = "groups=${FIX_GROUP:-gha-fix}" ]; then wf=${FIXLANE_WORKFLOW:-- redline-fix.yml}
  elif [ "$rc" = 2 ] && [ "$(isolated_groups "$1")" = "groups=${PROBE_GROUP:-gha-probe}" ]; then wf=""
  else return 0; fi
  scope=$(printf '%s\n' "$2" | awk -v n="$1" '$1 == n { print $2; exit }')
  repo=${scope#repo:}
  { [ "$scope" != "$repo" ] && printf '%s' "$repo" | grep -Eqx '[A-Za-z0-9-]+/[A-Za-z0-9._-]+'; } || return 0
  if [ -z "$wf" ]; then probe_rule "$repo"; return 0; fi
  printf '%s %s\n' "$repo" "$wf"
}

rules_sweep() {  # rules_sweep <mode>: keeps a rule only when its bytes, owner, group and mode are the ones both lists give its row now; takes away every other
  # Before any row's turn, from reconcile's one read of each list, so a row the loop holds, skips or
  # never reaches (off both lists, off the manifest alone, out of a repo: scope, its account
  # changed) keeps no rule it had. drop_rule fails apply when one cannot be removed.
  local f name want
  # The rows whose rule line changes this apply (the sweep takes the old line away first): isolate_row
  # restarts such a row once it writes the new one, since its listener verified the old one.
  RULE_LINE_CHANGED=" "
  [ -d "$BUILDLANE_RULES" ] || return 0
  for f in "$BUILDLANE_RULES"/* "$BUILDLANE_RULES"/.[!.]*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    name=${f##*/} want=""
    case "$name" in .*) ;; *) want=$(rule_line "$name" "${MANIFEST_SNAP-}") ;; esac
    if [ -n "$want" ] && [ -f "$f" ] && [ ! -L "$f" ] && printf '%s\n' "$want" | cmp -s - "$f" \
      && [ "$(stat -c '%U %G %a' -- "$f" 2>/dev/null)" = "root $(isolated_account "$name") 640" ]; then continue; fi
    if [ -n "$want" ]; then
      [ ! -f "$f" ] || printf '%s\n' "$want" | cmp -s - "$f" || RULE_LINE_CHANGED+="$name "
      drop_rule "$1" "$name" "$BUILDLANE_RULES" "holds a rule the lists no longer give it" || true
    else drop_rule "$1" "$name" "$BUILDLANE_RULES" || true; fi
  done
  return 0
}

drop_rule() {  # drop_rule <mode> <row> <unit> [<why>]: takes away a row's workflow rule; status 1 (and apply fails) when it is there and cannot be
  # Whether or not the row is still isolated: a listener still running with the old drop-in finds no
  # rule, and its guard then lets no job run.
  local f="$BUILDLANE_RULES/$2"
  [ -e "$f" ] || [ -L "$f" ] || return 0
  log "  RULE-   $f: $2 ${4:-no longer has a workflow rule in the lists}"
  [ "$1" = apply ] || return 0
  if ! rm -f -- "$f" || [ -e "$f" ] || [ -L "$f" ]; then
    log "  ERR     $3: its workflow rule $f could not be removed"; failed=1; return 1
  fi
}

isolate_row() {  # isolate_row <mode> <row> <unit> <tier account> <dir> [<scope>]; adds to reconcile's changed and to_restart
  local mode=$1 name=$2 unit=$3 tier_user=$4 dir=$5 scope=${6:-} path acct cache want have grp line="" rule="" repo rc=0 unguarded="" prev_line="" relined=""
  path="$UNIT_DIR/$unit.d/$ISO_DROPIN"
  if is_isolated "$name"; then
    acct=$(isolated_account "$name")
    # One identity per row: isolated_account takes the first account= and isolated_account_rows the
    # last, so a line with two is held rather than isolated as either.
    [ "$(isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$name" '$1 == n { for (i = 2; i <= NF; i++) if ($i ~ /^account=/) c++ } END { print c + 0 }')" -le 1 ] \
      || { log "  hold    $unit: account= is given twice for $name"; return 1; }
    [ "${#acct}" -le 32 ] || { log "  hold    $unit: account name $acct is over 32 characters; give the row an account= word"; return 1; }
    printf '%s' "$acct" | grep -Eqx 'gx-[a-z0-9][a-z0-9-]*' || { log "  hold    $unit: account=$acct is not a gx- account name"; return 1; }
    [ "$(isolated_account_rows "$acct")" = 1 ] || { log "  hold    $unit: account $acct is also another listed row's"; return 1; }
    cache="$TOOLCACHE/$name"
    grp=$(isolated_groups "$name")
    case "$grp" in
      '') grp=$tier_user ;;
      groups=none) grp="" ;;
      *)
        # A value that is not a group name (an empty `groups=`, a stray character) holds the row:
        # it must reach neither groupadd nor the drop-in.
        grp=${grp#groups=}
        printf '%s' "$grp" | grep -Eqx '[a-z_][a-z0-9_-]{0,31}' || { log "  hold    $unit: groups=$grp is not a group name"; return 1; }
        # The metadata token's group is apply's to give, to a Redline row with its rule only.
        [ "$grp" != "$REDLINE_META_GROUP" ] || { log "  ERR     $unit: groups=$grp is given by apply alone, to a Redline row with its rule"; failed=1; return 1; }
        if ! getent group "$grp" >/dev/null 2>&1; then
          log "  GROUP+  $grp for $name"
          # errexit is off inside `isolate_row || continue`, and a unit whose group does not exist
          # fails at every start, so a failed groupadd holds the row.
          if [ "$mode" = apply ] && ! groupadd --system "$grp"; then log "  hold    $unit: could not create group $grp"; return 1; fi
        fi
        ;;
    esac
    # A Redline row with its rule reads the metadata token the job-start guard asks GitHub with, whose
    # group (REDLINE_META_GROUP) no other row gets: not the org exception, which runs pull requests.
    if dispatch_rule "$name" "${MANIFEST_SNAP-}" >/dev/null 2>&1; then
      if ! getent group "$REDLINE_META_GROUP" >/dev/null 2>&1; then
        log "  GROUP+  $REDLINE_META_GROUP for the Redline rows' metadata token"
        if [ "$mode" = apply ] && ! groupadd --system "$REDLINE_META_GROUP"; then log "  ERR     $unit: could not create group $REDLINE_META_GROUP"; failed=1; return 1; fi
      fi
      grp="${grp:+$grp }$REDLINE_META_GROUP"
    fi
    # A review row's runner asks the review door, whose socket only gha-review-broker opens.
    if isolated_review "$name"; then
      if ! getent group "$REVIEW_GROUP" >/dev/null 2>&1; then
        log "  GROUP+  $REVIEW_GROUP for the review door's socket"
        if [ "$mode" = apply ] && ! groupadd --system "$REVIEW_GROUP"; then log "  hold    $unit: could not create group $REVIEW_GROUP"; return 1; fi
      fi
      grp="${grp:+$grp }$REVIEW_GROUP"
    fi
    # A Redline row listed with dispatch=<branch> runs only the workflow_dispatch of its repository's
    # redline.yml on that branch (the review keys are in gha-redline's files). For a row dispatch_rule
    # refuses (reconcile fails apply), the drop-in still names a rule file that is never written, so
    # the guard stops every job there.
    line=$(dispatch_rule "$name" "${MANIFEST_SNAP-}") || rc=$?
    if [ "$rc" = 0 ]; then
      rule="$BUILDLANE_RULES/$name"
    elif [ "$rc" = 1 ]; then
      line="" rule="$BUILDLANE_RULES/$name"
    elif [ "$rc" = 3 ]; then
      line="" unguarded=${scope#org:}
    # A row that reads the build lane's key file (its group, or runas) runs only the build lane's
    # workflow of its own repository; without a repo: scope it is held rather than run unguarded.
    elif isolated_keyrow "$name"; then
      repo=${scope#repo:}
      printf '%s' "$repo" | grep -Eqx '[A-Za-z0-9-]+/[A-Za-z0-9._-]+' && [ "$scope" != "$repo" ] \
        || { log "  hold    $unit: a build-lane row needs its repo: scope for its workflow guard"; return 1; }
      line="$repo ${BUILDLANE_WORKFLOW:-main redline-build.yml}"
      rule="$BUILDLANE_RULES/$name"
    # A row that reads the fix lane's key file (its group) runs only the fix lane's workflow of its
    # own repository, dispatched at any branch; without a repo: scope it is held rather than run
    # unguarded.
    elif [ "$(isolated_groups "$name")" = "groups=${FIX_GROUP:-gha-fix}" ]; then
      repo=${scope#repo:}
      printf '%s' "$repo" | grep -Eqx '[A-Za-z0-9-]+/[A-Za-z0-9._-]+' && [ "$scope" != "$repo" ] \
        || { log "  hold    $unit: a fix row needs its repo: scope for its workflow guard"; return 1; }
      line="$repo ${FIXLANE_WORKFLOW:-- redline-fix.yml}"
      rule="$BUILDLANE_RULES/$name"
    # A row that reads the probe lane's key file (its group) runs only its repository's workflows on
    # the host's list; without a repo: scope, or with no line of its repository there, it is held
    # rather than run unguarded.
    elif [ "$(isolated_groups "$name")" = "groups=${PROBE_GROUP:-gha-probe}" ]; then
      repo=${scope#repo:}
      printf '%s' "$repo" | grep -Eqx '[A-Za-z0-9-]+/[A-Za-z0-9._-]+' && [ "$scope" != "$repo" ] \
        || { log "  hold    $unit: a probe row needs its repo: scope for its workflow guard"; return 1; }
      line=$(probe_rule "$repo")
      [ -n "$line" ] || { log "  hold    $unit: a probe row needs a line of its repository in ${PROBE_ALLOW:-/etc/askalf/runners.build-allow} for its workflow guard"; return 1; }
      rule="$BUILDLANE_RULES/$name"
    fi
    want=$(isolated_dropin "$name" "$grp" "$cache" "$dir" "$rule" "$unguarded")
    have=$(cat "$path" 2>/dev/null || true)
    if ! id "$acct" >/dev/null 2>&1; then
      log "  USER    $acct for $name"
      if [ "$mode" = apply ] && ! useradd --system --home-dir "$dir" --no-create-home --shell /usr/sbin/nologin "$acct"; then
        log "  hold    $unit: could not create $acct"; failed=1; return 1
      fi
    fi
    if [ "$mode" = apply ] && [ ! -d "$cache" ]; then
      { install -d -m 0755 -o root -g root "$TOOLCACHE" && install -d -m 0755 -o "$acct" -g "$acct" "$cache"; } \
        || { log "  hold    $unit: could not create its tool cache $cache"; failed=1; return 1; }
      log "  CACHE   $cache"
    fi
    # The row's one job, written before the drop-in that points its guard at it (and so before the
    # row is enabled below); a row no longer in the build lane has its file taken away.
    if [ -n "$rule" ] && [ -n "$line" ]; then
      # Its owner too: a file the row's account owned, at 0640, it could write.
      prev_line=$(cat -- "$rule" 2>/dev/null || true)
      if [ "$prev_line" != "$line" ] || [ "$(stat -c '%U %G %a' -- "$rule" 2>/dev/null)" != "root $acct 640" ]; then
        log "  RULE    $rule for $name"
        # A listener verifies its rule when it starts: a rule whose line changed under an unchanged
        # drop-in is picked up at the row's next start, so the row is restarted like one whose drop-in
        # changed. (A first rule, or one only re-owned, changes no line a running listener holds.)
        relined=""
        if { [ -n "$prev_line" ] && [ "$prev_line" != "$line" ]; } || [[ "${RULE_LINE_CHANGED- }" == *" $name "* ]]; then relined=1; fi
        if [ "$mode" = apply ] && ! write_rule "$rule" "$line" "$acct"; then
          # The sweep has taken the old line away by now, so the apply that does write the new one
          # finds no old line to tell the change by: the restart is kept for it here.
          if [ -n "$relined" ] && ! keep_restart "$unit" "$dir"; then
            log "  ERR     $unit: its restart could not be kept for the next apply ($RESTART_PENDING)"
          fi
          log "  hold    $unit: its workflow rule $rule could not be written"; failed=1; return 1
        fi
        if [ "$want" = "$have" ] && [ -n "$relined" ]; then
          changed=$((changed + 1)); to_restart+=("$unit|$dir")
        fi
      fi
    else
      drop_rule "$mode" "$name" "$unit" || return 1
    fi
    # The directory goes to the row's account here, not only at the row's next mint: a warm listener
    # between jobs or a parked pool row may not start for hours after a bootstrap reset it.
    if [ -d "$dir" ] && [ "$(stat -c %G "$dir" 2>/dev/null)" != "$acct" ] && moves_now "$unit" "$acct" "$dir"; then
      log "  GROUP   $dir to $acct (was $(stat -c %G "$dir" 2>/dev/null || echo '?'))"
      [ "$mode" = apply ] && chown "root:$acct" "$dir"
    fi
    if [ "$want" = "$have" ]; then
      log "  ok      $unit isolated as $acct"
    else
      log "  ISOLATE $unit as $acct (drop-in $path)"
      # Written whole and renamed into place; a write that fails holds the row for the rest of this
      # apply's turn, so nothing after it here stands on a drop-in that is not there.
      if [ "$mode" = apply ] && ! write_dropin "$path" "$want"; then
        log "  hold    $unit: its drop-in $path could not be written"; return 1
      fi
      changed=$((changed + 1)); to_restart+=("$unit|$dir")
    fi
  else
    # The rule goes first, before the drop-in that names it.
    drop_rule "$mode" "$name" "$unit" || return 1
    if [ -f "$path" ]; then
      log "  UNISOLATE $unit (back to $tier_user)"
      [ "$mode" = apply ] && rm -f "$path"
      if [ "$mode" = apply ] && [ -d "$dir" ] && moves_now "$unit" "$tier_user" "$dir"; then chown "root:$tier_user" "$dir"; fi
      changed=$((changed + 1)); to_restart+=("$unit|$dir")
    fi
  fi
  return 0
}

# ── a run account per row (docs/run-accounts.md) ─────────────────────────────
# A row listed with the word `runas` (a build-lane row) or `runas=<repo>` (an upstream row) gets a
# second account, gr-<row>, that the run account broker (pitlane-runas.mjs, one socket per row,
# pitlane-runas@<row account>.socket)
# runs the row's commands as. Whether a row may hand over commands is the broker's to decide, at every
# connection, from the deployed lists and the live runner; apply keeps no state for it. apply makes
# each listed row's run account, starts each row's broker socket (and each upstream row's own egress
# proxy socket), and stops what an account no longer listed still runs. A line in runners.isolated
# is what isolates a row, so a runas row is always an isolated one.
isolated_runas() {  # isolated_runas <row>: listed with the word runas or runas=<repo>
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n { for (i = 2; i <= NF; i++) if ($i == "runas" || $i ~ /^runas=/) f = 1 } END { exit !f }'
}
isolated_buildrunas() {  # isolated_buildrunas <row>: listed with the word runas itself, a build-lane row's
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n { for (i = 2; i <= NF; i++) if ($i == "runas") f = 1 } END { exit !f }'
}
# The run account: the row's account with gx- made gr-, so it is as long and as unique.
runas_account() { printf 'gr-%s' "${1#gx-}"; }  # runas_account <row account>
runas_is_ready() {  # runas_is_ready <row account>: runas_accounts found its run account and the broker ready
  local v
  for v in "${runas_ready[@]}"; do [ "$v" = "$1" ] && return 0; done
  return 1
}
runas_rows() {  # runas_rows: "<row> <account> <build|upstream>" for every row listed with runas or runas=<repo>; the account "-" when the line names none or several
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk '{ r = ""; n = 0; a = ""
    for (i = 2; i <= NF; i++) { if ($i == "runas") r = r "b"; if ($i ~ /^runas=/) r = r "u"; if ($i ~ /^account=/) { n++; a = substr($i, 9) } }
    if (r == "") next
    if (n == 0) a = "gx-" $1; else if (n > 1 || a == "") a = "-"
    print $1, a, (r == "u" ? "upstream" : "build") }'
}

# The run accounts, before any row's turn (reconcile calls it first). Status 1 when a run account could not be made or is not
# as the broker needs it, the broker is not installed or its socket did not start, or a command of
# an account no longer listed is left running.
runas_accounts() {  # runas_accounts <plan|apply>
  local mode=$1 rows name acct kind run uid u a st rc units v keep pw failed=0
  # Candidates for runas_ready: published at the end, once the broker is ready and each one's
  # revoked mark is gone; a return before that leaves runas_ready empty, so no runas row is enabled.
  local -a listed=() ready=() upstream=()
  runas_ready=()
  # One read of the list, and a list that is not there or cannot be read says nothing about which
  # rows are off it: nothing changes. An empty one that reads is an empty list.
  if { [ -z "${ISOLATED_SNAP+x}" ] && [ ! -r "$ISOLATED_FILE" ]; } || ! rows=$(runas_rows); then
    log "  ERR     $ISOLATED_FILE is missing or cannot be read, so no run account changes this time"; return 1
  fi
  while read -r name acct kind <&3; do
    [ -n "$name" ] || continue
    printf '%s' "$acct" | grep -Eqx 'gx-[a-z0-9][a-z0-9-]*' || { log "  ERR     $name: its account= is empty, doubled or not a gx- account, so it gets no run account"; failed=1; continue; }
    listed+=("$acct")
    [ "$kind" != upstream ] || upstream+=("$acct")
    run=$(runas_account "$acct")
    if ! id "$run" >/dev/null 2>&1; then
      log "  USER    $run, $name's run account"
      # A plan makes nothing; the account it would make counts as ready for the plan's own turns.
      [ "$mode" = apply ] || { ready+=("$acct"); continue; }
      # No home, no shell, a group of its own and no other: it must read no key file and open no row.
      useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$run" || { log "  ERR     $name: could not create $run"; failed=1; continue; }
    fi
    # What the broker checks at every command, said here too: one group, the group of its own name
    # (a key file's group as its only group would read the key), and neither root nor the row's uid.
    uid=$(id -u "$run" 2>/dev/null || true)
    if [ "$(id -G "$run" 2>/dev/null)" != "$(id -g "$run" 2>/dev/null)" ] || [ "$(id -gn "$run" 2>/dev/null)" != "$run" ]; then
      log "  ERR     $name: $run has a group besides its own, so the broker refuses the row; fix the account"; failed=1
    elif [ -z "$uid" ] || [ "$uid" = 0 ] || [ "$uid" = "$(id -u "$acct" 2>/dev/null)" ]; then
      log "  ERR     $name: $run is root or the row's own account, so the broker refuses the row; fix the account"; failed=1
    else
      ready+=("$acct")
    fi
  done 3<<< "$rows"
  local broker_ok=1 bsock
  if [ "${#listed[@]}" -gt 0 ]; then
    if ! { [ -r "$RUNAS_BROKER" ] && [ -x "$RUNAS_CLIENT" ] && [ -r "$UNIT_DIR/pitlane-runas@.socket" ] && [ -r "$UNIT_DIR/pitlane-runas@.service" ]; }; then
      log "  ERR     the run account broker is not installed (deploy it first); listed rows' commands are refused"; failed=1; broker_ok=0
    elif ! "$RUNAS_NODE" --disable-sigusr1 -e 0 >/dev/null 2>&1; then
      log "  ERR     $RUNAS_NODE does not take --disable-sigusr1, so no broker socket is started"; failed=1; broker_ok=0
    fi
  fi
  # No broker, no ready row: their runners are not enabled below.
  [ "$broker_ok" = 1 ] || ready=()
  # Each ready row's runner has its own broker socket, pitlane-runas@<row account>.socket
  # (/run/pitlane-runas/<row account>/broker.sock, root and the row account's own group, 0660),
  # listening from boot on too: a row's connections, backlog and limit are its own, so no other row's
  # job can fill the socket a row hands its commands to. A row whose socket does not start is not
  # ready, and no other row is touched by it. The socket's group is the row account's, which the
  # row's own turn makes: a new row's socket starts at the apply after the one that makes its account.
  local -a broker_down=()
  for a in "${ready[@]}"; do
    bsock="pitlane-runas@$a.socket"
    if ! id -u "$a" >/dev/null 2>&1; then
      log "  hold    $a: its runner account is not made yet, so $bsock starts at the next apply"; broker_down+=("$a"); continue
    fi
    ! { systemctl is-enabled --quiet "$bsock" && systemctl is-active --quiet "$bsock"; } 2>/dev/null || continue
    log "  LISTEN  $bsock (the run account broker for $a's runner)"
    if [ "$mode" = apply ] && ! systemctl enable --now "$bsock"; then
      log "  ERR     $bsock did not start; $a is not enabled"; failed=1; broker_down+=("$a")
    fi
  done
  if [ "${#broker_down[@]}" -gt 0 ]; then
    local -a keep_b=()
    for v in "${ready[@]}"; do keep=1; for a in "${broker_down[@]}"; do [ "$a" = "$v" ] && keep=0; done; [ "$keep" = 0 ] || keep_b+=("$v"); done
    ready=("${keep_b[@]}")
  fi
  # The one socket every runas row shared before, pitlane-runas.socket, is never closed by apply. A
  # runner started before its row had a socket of its own may still hand its commands to it, and
  # stopping a socket drops the connections queued on it, which a client that has connected cannot
  # retry (the command may have been sent). It is retired by hand once no such runner is left: see
  # docs/run-accounts.md.
  if systemctl is-active --quiet pitlane-runas.socket 2>/dev/null; then
    log "  note    pitlane-runas.socket, the broker socket the rows shared, stays open; retire it by hand (docs/run-accounts.md)"
  elif systemctl is-enabled --quiet pitlane-runas.socket 2>/dev/null; then
    log "  note    pitlane-runas.socket, the broker socket the rows shared, is enabled but not listening, and apply does not start it; disable it by hand (docs/run-accounts.md)"
  fi
  # Each upstream row's run account has its own egress proxy socket, pitlane-egress@<run account>.socket,
  # listening from boot on too. A row's command asked with --net binds that socket's directory, so
  # without it the command fails to start: a row whose socket is not there is not ready, and no other
  # row, upstream or build-lane, is touched by it. Only a ready row's socket is started (its run
  # account, the socket's group, is there).
  if [ "${#upstream[@]}" -gt 0 ]; then
    local sock
    local -a egress_down=()
    if ! { [ -r "$EGRESS_PROXY" ] && [ -r "$EGRESS_ALLOW" ] && [ -r "$UNIT_DIR/pitlane-egress@.socket" ] && [ -r "$UNIT_DIR/pitlane-egress@.service" ]; }; then
      log "  ERR     the egress proxy is not installed (deploy it first); upstream rows are not enabled"; failed=1; egress_down=("${upstream[@]}")
    else
      for a in "${upstream[@]}"; do
        keep=0; for v in "${ready[@]}"; do [ "$v" = "$a" ] && keep=1; done
        [ "$keep" = 1 ] || continue
        sock="pitlane-egress@$(runas_account "$a").socket"
        ! { systemctl is-enabled --quiet "$sock" && systemctl is-active --quiet "$sock"; } 2>/dev/null || continue
        log "  LISTEN  $sock (the egress proxy for $a's run account)"
        if [ "$mode" = apply ] && ! systemctl enable --now "$sock"; then
          log "  ERR     $sock did not start; $a is not enabled"; failed=1; egress_down+=("$a")
        fi
      done
    fi
    local -a keep_up=()
    for v in "${ready[@]}"; do keep=1; for a in "${egress_down[@]}"; do [ "$a" = "$v" ] && keep=0; done; [ "$keep" = 0 ] || keep_up+=("$v"); done
    ready=("${keep_up[@]}")
  fi
  # Every run account whose row is not listed now is marked revoked before anything is stopped: a
  # broker that admitted it before the list changed can start no unit after this (the unit asserts
  # no mark), and a unit it started before is on the list below. A listed row's mark goes.
  if [ "$mode" = apply ]; then
    if ! { install -d -m 0700 -o root -g root "$RUNAS_REVOKED" && chmod 0700 "$RUNAS_REVOKED"; }; then
      log "  ERR     $RUNAS_REVOKED could not be made, so no command is stopped this time"; return 1
    fi
  fi
  # Every account, or nothing is marked: an account list cut short would leave a revoked one free.
  if ! pw=$(getent passwd); then log "  ERR     the account list could not be read, so no command is stopped this time"; return 1; fi
  while IFS=: read -r u _; do
    case "$u" in gr-*) ;; *) continue ;; esac
    a="gx-${u#gr-}"
    keep=0
    for v in "${listed[@]}"; do [ "$v" = "$a" ] && keep=1; done
    if [ "$keep" = 1 ]; then
      # A mark left in place makes every command of the row fail to start: the row is not ready.
      if [ "$mode" = apply ] && ! rm -f -- "$RUNAS_REVOKED/$a"; then
        log "  ERR     $a: its revoked mark could not be removed, so its runner is not enabled"; failed=1
        local -a keep_ready=(); for v in "${ready[@]}"; do [ "$v" = "$a" ] || keep_ready+=("$v"); done; ready=("${keep_ready[@]}")
      fi
    elif [ ! -e "$RUNAS_REVOKED/$a" ]; then
      log "  REVOKE  $a: not listed with runas, so systemd starts no command of it"
      [ "$mode" != apply ] || : > "$RUNAS_REVOKED/$a" || { log "  ERR     $a: its revoked mark could not be written"; failed=1; }
    fi
  done <<< "$pw"
  # A row taken off the list has its broker socket closed too. The broker refuses it at every
  # connection either way; this leaves no listener behind for it.
  while IFS=: read -r u _; do
    case "$u" in gr-*) ;; *) continue ;; esac
    a="gx-${u#gr-}"
    keep=0
    for v in "${listed[@]}"; do [ "$v" = "$a" ] && keep=1; done
    [ "$keep" = 0 ] || continue
    bsock="pitlane-runas@$a.socket"
    { systemctl is-enabled --quiet "$bsock" || systemctl is-active --quiet "$bsock"; } 2>/dev/null || continue
    log "  CLOSE   $bsock: $a is not listed with runas now"
    if [ "$mode" = apply ] && ! systemctl disable --now "$bsock"; then log "  ERR     $bsock could not be closed"; failed=1; fi
  done <<< "$pw"
  # The egress proxy follows the upstream grant. A run account whose row is not listed with
  # runas=<repo> now (taken off the list, or listed with runas, a build-lane row) has its socket
  # stopped and disabled, then the proxy connections it accepted are stopped: a command admitted with
  # --net before the change still has the socket's directory bound, and reaches nothing through it.
  # systemd names each connection pitlane-egress@<n>-<pid>-<uid>.service, the uid the client's, so
  # the run account's uid finds its connections.
  # Two passes: every such socket is closed first, and only then are the connections listed, so no
  # socket can accept a connection after the list was taken. Connections are looked for at every
  # apply, not only when a socket was open: one a stop left running outlives its socket, and the
  # closed socket no longer marks its account.
  local esock ruid c conns
  local -a closed=()
  while IFS=: read -r u _; do
    case "$u" in gr-*) ;; *) continue ;; esac
    a="gx-${u#gr-}"
    keep=0
    for v in "${upstream[@]}"; do [ "$v" = "$a" ] && keep=1; done
    [ "$keep" = 0 ] || continue
    closed+=("$u")
    esock="pitlane-egress@$u.socket"
    if { systemctl is-enabled --quiet "$esock" || systemctl is-active --quiet "$esock"; } 2>/dev/null; then
      log "  CLOSE   $esock: $a is not listed with runas=<repo> now"
      if [ "$mode" = apply ] && { ! systemctl disable --now "$esock" >/dev/null 2>&1 || systemctl is-active --quiet "$esock" 2>/dev/null; }; then
        log "  ERR     $esock is still listening; the next apply closes it again"; failed=1
      fi
    fi
  done <<< "$pw"
  conns=''
  if [ "$mode" = apply ] && [ "${#closed[@]}" -gt 0 ]; then
    if conns=$(systemctl list-units --all --plain --no-legend --full 'pitlane-egress@*.service' 2>/dev/null); then
      conns=$(printf '%s\n' "$conns" | awk '$1 ~ /^pitlane-egress@[0-9]+-[0-9]+-[0-9]+\.service$/ { print $1 }')
    else
      log "  ERR     systemd could not list the egress proxy's connections; the next apply looks again"; failed=1; conns=''
    fi
  fi
  for u in "${closed[@]}"; do
    [ -n "$conns" ] || break
    if ! ruid=$(id -u "$u" 2>/dev/null) || [ -z "$ruid" ]; then
      log "  ERR     $u: its uid could not be read, so its proxy connections are not stopped this time"; failed=1; continue
    fi
    while read -r c; do
      [ -n "$c" ] || continue
      log "  STOP    $c: a proxy connection of $u"
      systemctl stop "$c" >/dev/null 2>&1 || true
      rc=0; st=$(systemctl show -p ActiveState --value "$c" 2>/dev/null) || rc=$?
      case "$rc" in 0) ;; 4) st=inactive ;; *) st=unknown ;; esac
      case "$st" in
        inactive|failed) ;;
        *) log "  ERR     $c is $st; the next apply stops it again"; failed=1 ;;
      esac
    done < <(printf '%s\n' "$conns" | awk -v s="-$ruid.service" 'substr($1, length($1) - length(s) + 1) == s { print $1 }')
  done
  runas_ready=("${ready[@]}")
  # A command of an account no longer listed is stopped (the broker hands it nothing new already).
  # systemd's own list, so a stop that failed is tried again at the next apply; a list systemd could
  # not give is not an empty one.
  if ! units=$(systemctl list-units --all --plain --no-legend --full 'pitlane-run-*.service' 2>/dev/null); then
    log "  ERR     systemd could not list the run accounts' command units; the next apply looks again"; return 1
  fi
  while read -r u; do
    [ -n "$u" ] || continue
    a=${u#pitlane-run-}; a=${a%.service}
    keep=0
    for v in "${listed[@]}"; do [ "$v" = "$a" ] && keep=1; done
    [ "$keep" = 1 ] && continue
    log "  STOP    $u: a command of $a, which is not listed with runas now"
    [ "$mode" = apply ] || continue
    systemctl stop "$u" >/dev/null 2>&1 || true
    # Gone or ended is done; running, starting, stopping or unknown is left. A unit stop collected is
    # unknown to systemd: inactive with status 0 (systemd 255), or status 4 (no such unit).
    rc=0; st=$(systemctl show -p ActiveState --value "$u" 2>/dev/null) || rc=$?
    case "$rc" in 0) ;; 4) st=inactive ;; *) st=unknown ;; esac
    case "$st" in
      inactive|failed) ;;
      *) log "  ERR     $u is $st; the next apply stops it again"; failed=1 ;;
    esac
  done < <(printf '%s\n' "$units" | awk '$1 ~ /^pitlane-run-gx-[a-z0-9-]+\.service$/ { print $1 }')
  return "$failed"
}

# ── the review door (docs/run-accounts.md) ───────────────────────────────────
# A row listed with the word `review` asks the review door (pitlane-review.mjs, socket
# pitlane-review.socket) for Redline's review of a fix before its push. apply keeps no authorization
# here either: whether a row may ask is the broker's to decide at every connection, from the deployed
# lists. apply makes what the broker's unit needs once a row is listed: its socket's group, its
# account (no home, no shell, a group of its own and no other on file; the unit adds Redline's), and
# the socket, started and enabled. Taking every row off the list leaves the socket listening and
# refusing.
isolated_review() {  # isolated_review <row>: listed with the word review
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk -v n="$1" '$1 == n { for (i = 2; i <= NF; i++) if ($i == "review") f = 1 } END { exit !f }'
}
review_rows() {  # review_rows: every row listed with the word review
  isolated_text | sed 's/[[:space:]]*#.*$//' | awk '{ for (i = 2; i <= NF; i++) if ($i == "review") { print $1; next } }'
}

# The review door, before any row's turn (reconcile calls it after the run accounts). Status 1 when
# its account could not be made or is not as the unit needs it, Redline's group is missing, the
# broker is not installed, or its socket did not start.
review_door() {  # review_door <plan|apply>
  local mode=$1 rows uid
  # One read of the list; a list that is not there or cannot be read changes nothing.
  if { [ -z "${ISOLATED_SNAP+x}" ] && [ ! -r "$ISOLATED_FILE" ]; } || ! rows=$(review_rows); then
    log "  ERR     $ISOLATED_FILE is missing or cannot be read, so the review door is not checked this time"; return 1
  fi
  [ -n "$rows" ] || return 0
  # The socket's group first: a socket whose SocketGroup= does not exist does not start.
  if ! getent group "$REVIEW_GROUP" >/dev/null 2>&1; then
    log "  GROUP+  $REVIEW_GROUP for the review door's socket"
    if [ "$mode" = apply ] && ! groupadd --system "$REVIEW_GROUP"; then log "  ERR     could not create group $REVIEW_GROUP"; return 1; fi
  fi
  if ! id "$REVIEW_ACCOUNT" >/dev/null 2>&1; then
    log "  USER    $REVIEW_ACCOUNT, the review door's account"
    [ "$mode" = apply ] || return 0
    useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$REVIEW_ACCOUNT" \
      || { log "  ERR     could not create $REVIEW_ACCOUNT"; return 1; }
  fi
  # On file it has its own group alone, so what it reads beyond that is only what its unit adds.
  uid=$(id -u "$REVIEW_ACCOUNT" 2>/dev/null || true)
  if [ -z "$uid" ] || [ "$uid" = 0 ]; then
    log "  ERR     $REVIEW_ACCOUNT is root or has no uid; fix the account"; return 1
  fi
  if [ "$(id -G "$REVIEW_ACCOUNT" 2>/dev/null)" != "$(id -g "$REVIEW_ACCOUNT" 2>/dev/null)" ] || [ "$(id -gn "$REVIEW_ACCOUNT" 2>/dev/null)" != "$REVIEW_ACCOUNT" ]; then
    log "  ERR     $REVIEW_ACCOUNT has a group besides its own on file; fix the account"; return 1
  fi
  if ! getent group "$REDLINE_GROUP" >/dev/null 2>&1; then
    log "  ERR     $REDLINE_GROUP does not exist, so the review door's unit cannot start"; return 1
  fi
  # The broker reads pitlane-runas.mjs's admission, so both must be there.
  if ! { [ -r "$REVIEW_BROKER" ] && [ -r "$RUNAS_BROKER" ] && [ -x "$REVIEW_CLIENT" ] && [ -r "$UNIT_DIR/pitlane-review.socket" ] && [ -r "$UNIT_DIR/pitlane-review@.service" ]; }; then
    log "  ERR     the review door is not installed (deploy it first); listed rows get no review"; return 1
  fi
  # The record directory: the door's account writes it and Redline's group reads it (the gate's
  # runners), setgid so a record a root review writes there takes that group too. It is made, or put
  # back to that owner, group and mode, before the socket starts.
  if [ ! -d "$REVIEW_RECORDS" ] || [ -L "$REVIEW_RECORDS" ]; then
    log "  RECORDS $REVIEW_RECORDS ($REVIEW_ACCOUNT:$REDLINE_GROUP 2750)"
    if [ "$mode" = apply ] && ! { [ ! -L "$REVIEW_RECORDS" ] && install -d -m 2750 -o "$REVIEW_ACCOUNT" -g "$REDLINE_GROUP" "$REVIEW_RECORDS"; }; then
      log "  ERR     $REVIEW_RECORDS could not be made"; return 1
    fi
  elif [ "$(stat -c '%U:%G %a' "$REVIEW_RECORDS" 2>/dev/null)" != "$REVIEW_ACCOUNT:$REDLINE_GROUP 2750" ]; then
    log "  RECORDS $REVIEW_RECORDS back to $REVIEW_ACCOUNT:$REDLINE_GROUP 2750 (was $(stat -c '%U:%G %a' "$REVIEW_RECORDS" 2>/dev/null || echo '?'))"
    if [ "$mode" = apply ] && ! { chown "$REVIEW_ACCOUNT:$REDLINE_GROUP" "$REVIEW_RECORDS" && chmod 2750 "$REVIEW_RECORDS"; }; then
      log "  ERR     $REVIEW_RECORDS could not be given to $REVIEW_ACCOUNT:$REDLINE_GROUP"; return 1
    fi
  fi
  if ! { systemctl is-enabled --quiet pitlane-review.socket && systemctl is-active --quiet pitlane-review.socket; } 2>/dev/null; then
    log "  LISTEN  pitlane-review.socket (the review door)"
    if [ "$mode" = apply ] && ! systemctl enable --now pitlane-review.socket; then
      log "  ERR     pitlane-review.socket did not start"; return 1
    fi
  fi
  return 0
}

# ── CPU shape per row (docs/cpu.md) ──────────────────────────────────────────
# A row named in $CPU_FILE gets a drop-in with CPUAffinity= (cpus=N) and/or CPUWeight= (weight=W).
# Test runners, tsc, esbuild and make size their worker pools from the CPU count the process can
# run on (Node: os.availableParallelism(), which follows affinity and ignores the slice quota), so
# a job on a row pinned to 4 of the 8 CPUs starts 3 test workers, not 7. Windows rotate by the
# row's position among the cpus= lines, so rows spread over every CPU instead of piling on the first
# few. A row not listed has no drop-in; taking a row off the list removes it.
cpu_line() {  # cpu_line <row> -> that row's options, or nothing
  [ -r "$CPU_FILE" ] || return 0
  sed 's/[[:space:]]*#.*$//' "$CPU_FILE" | awk -v n="$1" '$1 == n { $1 = ""; print; exit }'
}
cpu_opt() {  # cpu_opt <row> <key> -> the value of key=value, or nothing
  cpu_line "$1" | tr ' ' '\n' | awk -F= -v k="$2" '$1 == k { print $2; exit }'
}
cpu_total() { printf '%s' "${GHA_CPU_TOTAL:-$(nproc --all)}"; }
cpu_window() {  # cpu_window <row> <count> -> CPU numbers, space separated, wrapping around the host
  local n=$2 total idx i out=""
  total=$(cpu_total)
  idx=$(sed 's/[[:space:]]*#.*$//' "$CPU_FILE" | awk -v n="$1" '/(^|[[:space:]])cpus=/ { if ($1 == n) { print c; exit } c++ }')
  for ((i = 0; i < n; i++)); do out="$out $(( (idx + i) % total ))"; done
  printf '%s' "${out# }"
}
cpu_dropin() {  # cpu_dropin <row> <count or empty> <weight or empty>
  printf '# Managed by gha-runners-apply.sh from %s. Do not edit here.\n[Service]\n' "$CPU_FILE"
  [ -z "$2" ] || printf 'CPUAffinity=%s\n' "$(cpu_window "$1" "$2")"
  [ -z "$3" ] || printf 'CPUWeight=%s\n' "$3"
}

cpu_row() {  # cpu_row <mode> <row> <unit> <dir>; adds to reconcile's changed and to_restart
  local mode=$1 name=$2 unit=$3 dir=$4 path want have cpus weight total q queued=0
  path="$UNIT_DIR/$unit.d/$CPU_DROPIN"
  cpus=$(cpu_opt "$name" cpus); weight=$(cpu_opt "$name" weight)
  if [ -n "$cpus$weight" ]; then
    total=$(cpu_total)
    case "$cpus" in ''|*[!0-9]*) [ -z "$cpus" ] || { log "  hold    $unit: cpus=$cpus is not a number"; return 1; } ;; esac
    if [ -n "$cpus" ] && { [ "$cpus" -lt 1 ] || [ "$cpus" -gt "$total" ]; }; then
      log "  hold    $unit: cpus=$cpus is outside 1..$total"; return 1
    fi
    case "$weight" in ''|*[!0-9]*) [ -z "$weight" ] || { log "  hold    $unit: weight=$weight is not a number"; return 1; } ;; esac
    if [ -n "$weight" ] && { [ "$weight" -lt 1 ] || [ "$weight" -gt 10000 ]; }; then
      log "  hold    $unit: weight=$weight is outside 1..10000"; return 1
    fi
    want=$(cpu_dropin "$name" "$cpus" "$weight")
    have=$(cat "$path" 2>/dev/null || true)
    if [ "$want" = "$have" ]; then
      log "  ok      $unit cpu shape ($(cpu_line "$name" | xargs))"
    else
      log "  CPU     $unit $(cpu_line "$name" | xargs) (drop-in $path)"
      if [ "$mode" = apply ] && ! write_dropin "$path" "$want"; then
        log "  hold    $unit: its drop-in $path could not be written"; return 1
      fi
      changed=$((changed + 1))
      for q in "${to_restart[@]}"; do [ "${q%%|*}" != "$unit" ] || queued=1; done
      [ "$queued" = 1 ] || to_restart+=("$unit|$dir")
    fi
  elif [ -f "$path" ]; then
    log "  UNCPU   $unit (back to the whole host)"
    [ "$mode" = apply ] && rm -f "$path"
    changed=$((changed + 1))
    for q in "${to_restart[@]}"; do [ "${q%%|*}" != "$unit" ] || queued=1; done
    [ "$queued" = 1 ] || to_restart+=("$unit|$dir")
  fi
  return 0
}

# A restart an earlier apply queued and did not do: queued again in this run, once.
pending_restart() {  # pending_restart <unit> <dir>; adds to reconcile's to_restart
  local q
  [ -e "$RESTART_PENDING/$1" ] || return 0
  for q in "${to_restart[@]}"; do [ "${q%%|*}" != "$1" ] || return 0; done
  log "  pending $1: a restart an earlier apply did not do; apply --restart-idle restarts it when it has no job"
  to_restart+=("$1|$2")
}
keep_restart() {  # keep_restart <unit> <dir>: the restart waits for the next apply; status 1 when it cannot be kept
  { [ -d "$RESTART_PENDING" ] || mkdir -m 0700 -- "$RESTART_PENDING"; } && printf '%s\n' "$2" > "$RESTART_PENDING/$1"
}
done_restart() {  # done_restart <unit>: it runs from its drop-ins now, or reads them at its next start
  rm -f -- "$RESTART_PENDING/$1"
}

busy() {  # busy <dir> -> 0 when a job is running out of that runner directory
  pgrep -f "^${1%/}/bin/Runner.Worker" >/dev/null 2>&1
}

require_slices() {
  local s missing=""
  for s in gha.slice gha-read.slice gha-exec.slice gha-build.slice; do
    [ -f "$UNIT_DIR/$s" ] || missing="$missing $s"
  done
  [ -z "$missing" ] || die "slice unit(s) not deployed:$missing (run the host deploy first)"
}

# ── plan / apply ────────────────────────────────────────────────────────────
lock_dir() {  # makes $APPLY_LOCK_DIR and checks it: this account's own, 0700, so no other account can open a lock in it to hold it
  # Two runs that both find it missing: the one whose mkdir loses takes the winner's directory.
  { [ -d "$APPLY_LOCK_DIR" ] || mkdir -m 0700 -- "$APPLY_LOCK_DIR" 2>/dev/null || [ -d "$APPLY_LOCK_DIR" ]; } && [ ! -L "$APPLY_LOCK_DIR" ] \
    && [ "$(stat -c '%u %a' -- "$APPLY_LOCK_DIR")" = "$EUID 700" ] \
    || die "$APPLY_LOCK_DIR is not a directory of this account's own with mode 0700; nothing was changed"
}
reconcile() {  # reconcile <plan|apply> [--restart-idle]
  local mode=$1 restart=${2:-} changed=0 unit dir path want have failed=0 seen=' '
  # to_restart: the units this run restarts when they have no job; kept: the ones whose restart waits
  # for a later apply (RESTART_PENDING).
  local -a to_restart=() kept=()
  require_slices
  # One reconcile at a time: two that overlap could undo each other's revocation (an older one's list
  # taking a newer one's revoked mark back). The lock is taken before the list is read and holds
  # until this process ends.
  lock_dir
  exec 9>"$APPLY_LOCK_DIR/lock" && flock -w "$APPLY_LOCK_WAIT" 9 || die "another apply holds $APPLY_LOCK_DIR/lock; nothing was changed"
  # The manifest, read once and whole under the lock: a row that cannot be read (a bad line after
  # good ones included) changes nothing at all, and the rules' sweep and the rows' loop below read
  # these same bytes.
  MANIFEST_SNAP=$(rows) || die "the manifest $MANIFEST could not be read whole; nothing was changed"
  # A list that is not there, or cannot be read, is not an empty one: read as one, every row below
  # would lose its isolation and restart as its tier's shared account. Nothing changes until it
  # reads; an empty file is how no row is isolated.
  # Read once, whole: a read that fails stops apply, and every row's turn reads the same bytes, so a
  # file replaced after the read changes nothing in this run. A file rewritten in place while it is
  # read can still be read short, so an update that can overlap an apply replaces the list whole
  # (written elsewhere, then renamed over it).
  [ -f "$ISOLATED_FILE" ] && ISOLATED_SNAP=$(cat -- "$ISOLATED_FILE") \
    || die "$ISOLATED_FILE is missing or cannot be read; nothing was changed (an empty file means no row is isolated)"
  # The host's list of workflows, read once: the probe rows' rules are its lines. A list that is not
  # there, is a link or cannot be read gives no line, so each probe row loses its rule in the sweep and
  # is held in its turn: its guard then lets no job run.
  local probe_allow=${PROBE_ALLOW:-/etc/askalf/runners.build-allow}
  PROBE_ALLOW_SNAP=""
  if [ -f "$probe_allow" ] && [ ! -L "$probe_allow" ]; then
    PROBE_ALLOW_SNAP=$(cat -- "$probe_allow" 2>/dev/null) || PROBE_ALLOW_SNAP=""
  fi
  # The run accounts next, from that same read: a listed row's account and the broker's socket stand
  # before any runner below can start and take a job, and a revoked row's commands are stopped
  # whatever happens below. A runas row whose run account or broker is not ready is not enabled
  # below (runas_ready). Its failure fails apply, after the rows' turns.
  local runas_failed=0
  local -a runas_ready=()
  runas_accounts "$mode" || runas_failed=1
  # The review door from the same read. A review row is enabled whether or not the door is ready:
  # a fix that asks a door that is not there gets no review, and the fix lane then pushes nothing.
  local review_failed=0
  review_door "$mode" || review_failed=1
  # Every rule the list no longer stands behind, from that same read, before any row's turn.
  rules_sweep "$mode"
  while read -r name scope tier user dir labels rmode; do
    unit=$(unit_for "$name" "$scope" "$rmode" "$user")
    seen+="$unit "
    # A Redline row apply cannot give its rule fails apply, and so does one whose rule, mark or drop-in
    # it could not install (guard_rc 0 or 3 below). apply stops nothing for it: its listener starts no
    # job without its rule (gha-ephemeral-run.sh).
    # A Redline row runs only as an ephemeral row, whose listener checks its rule at every start: a
    # managed or adopted one fails apply and is not reconciled. apply retires no persistent service
    # (the box runs none, and register configures no Redline row), so an ephemeral row whose persistent
    # service (actions.runner.*.<row>.service, from register or a managed past) is still installed is
    # not reconciled either: apply fails until that service is removed (svc.sh uninstall), so a move
    # from managed never leaves the old listener serving beside the new one.
    if [ "$rmode" = ephemeral ]; then
      persist=""
      for f in "$UNIT_DIR"/actions.runner.*."$name".service; do [ -e "$f" ] && persist+=" ${f##*/}"; done
      # A unit file renamed or removed while its listener still runs is found by the manager; a manager
      # that cannot answer holds the row too.
      if ! live=$(systemctl list-units --all --plain --no-legend --full "actions.runner.*.$name.service" 2>/dev/null); then
        persist+=" (systemd could not list its units)"
      else
        while read -r u _ _ sub _; do
          case "$u" in actions.runner.*."$name".service) [ "$sub" = dead ] || persist+=" $u ($sub)" ;; esac
        done <<<"$live"
      fi
      if [ -n "$persist" ]; then
        log "  ERR     $unit: its persistent runner service is still installed ($persist ); remove it (svc.sh uninstall) before this row runs as ephemeral"; failed=1
        continue
      fi
    fi
    if [ "$rmode" != ephemeral ] && redline_row_of "$name" "$MANIFEST_SNAP"; then
      log "  ERR     $unit: a Redline row runs only as an ephemeral row; take it out of the manifest or make it ephemeral"; failed=1
      continue
    fi
    guard_rc=0
    guard_why=$(dispatch_rule "$name" "$MANIFEST_SNAP") || guard_rc=$?
    if [ "$guard_rc" = 1 ]; then log "  ERR     $unit: $guard_why; its listener runs no job until that is fixed"; failed=1; fi
    case "$rmode" in
      ephemeral)
        # The template unit carries its slice and hardening; nothing to drop in.
        # apply enables the instance once the org token file exists.
        local tmpl="${unit%@*}@.service"
        if [ ! -f "$UNIT_DIR/$tmpl" ]; then
          log "  MISSING template $tmpl for $unit (deploy it first)"; [ "$guard_rc" = 2 ] || failed=1; continue
        fi
        if ! id "$user" >/dev/null 2>&1; then
          log "  hold    $unit: user $user missing (run bootstrap)"; [ "$guard_rc" = 2 ] || failed=1; continue
        fi
        # A build row runs as root; there is no per-row account to move it into, and a drop-in
        # that set one would take the docker socket and the host's files away from its deploys.
        if [ "$user" = root ] && is_isolated "$name"; then
          log "  hold    $unit: a build row runs as root and cannot be isolated; take $name out of $ISOLATED_FILE"; [ "$guard_rc" = 2 ] || failed=1; continue
        fi
        isolate_row "$mode" "$name" "$unit" "$user" "$dir" "$scope" || { [ "$guard_rc" = 2 ] || failed=1; continue; }
        cpu_row "$mode" "$name" "$unit" "$dir" || continue
        pending_restart "$unit" "$dir"
        # A row whose account changed runs under another template now. The old template's
        # instance of this name would keep minting the same registration into the same
        # directory, so it is retired first; with a job running it waits for the next apply,
        # and the new unit is not enabled beside it.
        local other old retire_wait=0
        for other in $EPHEMERAL_TEMPLATES; do
          old="${other}${name}.service"
          [ "$old" = "$unit" ] && continue
          systemctl is-enabled --quiet "$old" 2>/dev/null || systemctl is-active --quiet "$old" 2>/dev/null || continue
          if busy "$dir"; then
            log "  defer   $old: a job is running; it is retired, and $unit enabled, on the next apply"
            retire_wait=1; continue
          fi
          log "  RETIRE  $old (this row now runs as $user under $unit)"
          [ "$mode" = apply ] && systemctl disable --now "$old"
        done
        [ "$retire_wait" = 0 ] || continue
        # The registration token file depends on the scope (see gha-ephemeral-mint.sh).
        local envf
        # The same defaults and override names as gha-ephemeral-mint.sh. The two run in different
        # environments (a unit does not get apply's), so a custom path is set for apply and in the
        # runner units' environment both.
        case "$(scope_kind "$scope")" in repo|pool) envf="${GHA_REPO_ENV:-/etc/askalf/gha-repo.env}" ;; *) envf="${GHA_ORG_ENV:-/etc/askalf/gha-org.env}" ;; esac
        if [ ! -r "$envf" ]; then
          log "  hold    $unit: $envf not present, not enabling"; continue
        fi
        # A new row's directory comes from bootstrap; enabling the unit first only makes it
        # crash-loop on the missing bind mount (status 226/NAMESPACE).
        if [ ! -d "$dir" ]; then
          log "  hold    $unit: $dir does not exist yet; run bootstrap, then apply"; continue
        fi
        # A runas row's runner is enabled only once its run account and the broker are ready
        # (runas_accounts, above): its first job hands its commands to them.
        if isolated_runas "$name" && ! runas_is_ready "$(isolated_account "$name")"; then
          log "  hold    $unit: its run account or the run account broker is not ready (above), so it is not enabled now"; continue
        fi
        if systemctl is-enabled --quiet "$unit" 2>/dev/null; then
          log "  ok      $unit enabled"
        else
          local sees=0
          token_sees "$scope" "$envf" || sees=$?
          if [ "$sees" = 1 ]; then
            log "  hold    $unit: neither the runner App nor the token in $envf can see $(scope_target "$scope"); install the App there or add it to that token (repository: Administration read and write; org: Self-hosted runners write), then run apply again"
            continue
          fi
          [ "$sees" = 0 ] || log "  note    $unit: could not check the token's access to $(scope_target "$scope"); enabling anyway"
          if [ "$(scope_kind "$scope")" = pool ]; then
            # A pool row starts when the dispatcher hands it a job and at no other time: enabled
            # so that boot and the supervisor know it, parked so that nothing starts it meanwhile.
            # `enable --now` here would start every pool row at once, those past POOL_MAX
            # included, and each would claim from the queue during its linger.
            log "  ENABLE  $unit (parked: a pool row starts for a job the dispatcher routes to it)"
            if [ "$mode" = apply ]; then
              systemctl enable "$unit"
              mkdir -p -m 700 "$PARK_DIR"   # root's alone: a mark names its row (docs/isolation.md)
              date -u +%Y-%m-%dT%H:%M:%SZ > "$PARK_DIR/$unit"
            fi
          else
            # --parked, for a row the dispatcher manages (gha-ondemand.mjs managedRows: ephemeral,
            # one repository): enabled under a park mark, as the pool row above. Started here, every
            # new row listens at once and GitHub hands a listening row a queued job whatever the
            # dispatcher's caps say, until it has parked the idle ones.
            local park_new=0
            if [ "${ENABLE_PARKED:-0}" = 1 ] && [ "$(scope_kind "$scope")" = repo ]; then park_new=1; fi
            if [ "$park_new" = 1 ]; then
              log "  ENABLE  $unit (parked: the dispatcher starts it for a queued job, or because it is kept warm)"
            else
              log "  ENABLE  $unit"
            fi
            # Enable, then start, as two steps. An enable that fails has started nothing, so nothing is
            # stopped (the unit may already be running, started by hand). A unit enabled that then
            # does not start would read as done at the next apply (is-enabled), which would never
            # start it, and its Restart=always could start it again meanwhile: the start and the
            # enable are both undone (disable --now stops it, which cancels a pending restart), so the
            # next apply takes the row from the start again. A pool row above is enabled and never
            # started here.
            if [ "$mode" = apply ]; then
              if ! systemctl enable "$unit"; then
                # Nothing of this unit is touched after it, the idle restart pass below included (a
                # changed drop-in queued it), since it may be running, started by hand. Its queued
                # restart is kept for a later apply: the drop-in is on disk by then, so nothing would
                # queue it again, and once the enable and the start succeed a unit already running
                # would go on as it was started (a start does not restart a running unit).
                log "  ERR     $unit could not be enabled; nothing was started, stopped or restarted"
                local -a keep=()
                for q in "${to_restart[@]}"; do if [ "${q%%|*}" = "$unit" ]; then kept+=("$q"); else keep+=("$q"); fi; done
                to_restart=("${keep[@]}")
                failed=1
              elif [ "$park_new" = 1 ]; then
                mkdir -p -m 700 "$PARK_DIR"   # root's alone: a mark names its row (docs/isolation.md)
                date -u +%Y-%m-%dT%H:%M:%SZ > "$PARK_DIR/$unit"
              elif ! systemctl start "$unit"; then
                if systemctl disable --now "$unit"; then
                  log "  ERR     $unit did not start; it is stopped and its enable undone, so the next apply tries it again"
                else
                  log "  ERR     $unit did not start, and could not be stopped and disabled: run systemctl disable --now $unit"
                fi
                failed=1
              fi
            fi
          fi
        fi
        continue ;;
      adopt|managed) ;;
      *) die "unknown mode '$rmode' for $name" ;;
    esac
    if [ ! -f "$UNIT_DIR/$unit" ]; then
      log "  MISSING $unit (dir $dir): unit not installed; for a managed row run: register $name"; continue
    fi
    path="$UNIT_DIR/$unit.d/$DROPIN"
    want=$(dropin_for "$tier")
    have=$(cat "$path" 2>/dev/null || true)
    if [ "$want" = "$have" ]; then
      log "  ok      $unit -> $(slice_for "$tier")"
    else
      log "  SLICE   $unit -> $(slice_for "$tier") (drop-in $path)"
      if [ "$mode" = apply ]; then
        mkdir -p "$(dirname "$path")"
        printf '%s' "$want" > "$path"
        chmod 644 "$path"
      fi
      changed=$((changed + 1))
      to_restart+=("$unit|$dir")
    fi
    pending_restart "$unit" "$dir"
  done < <([ -z "$MANIFEST_SNAP" ] || printf '%s\n' "$MANIFEST_SNAP")

  if [ "$mode" = apply ]; then
    if [ "$changed" -gt 0 ]; then
      systemd-analyze verify "$UNIT_DIR"/gha*.slice >/dev/null
      systemctl daemon-reload
      log "  daemon-reload ($changed drop-in(s) written)"
    fi
    local e u d f
    if [ "$restart" = "--restart-idle" ]; then
      for e in "${to_restart[@]}"; do
        u=${e%%|*}; d=${e#*|}
        # A stopped unit (parked by gha-ondemand) reads the drop-in at its next start; restart would start it.
        if ! systemctl is-active --quiet "$u"; then
          log "  later   $u: not running, takes the drop-in at its next start"; done_restart "$u"
        elif busy "$d"; then
          log "  defer   $u: job running; the next apply --restart-idle restarts it when it has none"; kept+=("$e")
        elif systemctl restart "$u"; then
          log "  restart $u"; done_restart "$u"
        else
          log "  ERR     $u did not restart; the next apply --restart-idle tries it again"; kept+=("$e"); failed=1
        fi
      done
    else
      kept+=("${to_restart[@]}")
      [ "${#to_restart[@]}" = 0 ] || log "  note: slices take effect at each unit's next restart (apply --restart-idle restarts the ones queued here when they have no job, or the runner's own self-update restart)"
    fi
    for e in "${kept[@]}"; do
      keep_restart "${e%%|*}" "${e#*|}" || { log "  ERR     ${e%%|*}: its restart could not be kept for the next apply ($RESTART_PENDING)"; failed=1; }
    done
    # A unit no row names any more is not restarted by a later apply.
    if [ -d "$RESTART_PENDING" ]; then
      for f in "$RESTART_PENDING"/*; do
        [ -e "$f" ] || continue
        case "$seen" in *" ${f##*/} "*) ;; *) rm -f -- "$f" ;; esac
      done
    fi
  elif [ "$changed" -gt 0 ] || [ "${#to_restart[@]}" -gt 0 ]; then
    log "  plan: $changed drop-in(s) would be written and ${#to_restart[@]} unit(s) restarted; run: apply [--restart-idle]"
  fi
  [ "$runas_failed" = 0 ] || log "  ERR     the run accounts' step failed (above)"
  [ "$review_failed" = 0 ] || log "  ERR     the review door's step failed (above)"
  [ "$failed" = 0 ] || log "  ERR     a runner could not be enabled, did not start or did not restart (above)"
  { [ "$runas_failed" = 0 ] && [ "$review_failed" = 0 ] && [ "$failed" = 0 ]; } || { log "  ERR     apply failed"; return 1; }
}

# The CPU drop-ins alone. A row's window comes from its line's position in runners.cpu, so a line
# added or taken out moves the windows of the rows after it; this writes those drop-ins and reloads,
# and touches nothing else. A row whose template or account is not there yet is skipped: apply sets it
# up. Each unit takes its window at its next start (an ephemeral row starts again after every job).
reconcile_cpu() {
  local changed=0 unit
  local -a to_restart=()
  while read -r name scope tier user dir labels rmode; do
    [ "$rmode" = ephemeral ] || continue
    unit=$(unit_for "$name" "$scope" "$rmode" "$user")
    [ -f "$UNIT_DIR/${unit%@*}@.service" ] || continue
    id "$user" >/dev/null 2>&1 || continue
    cpu_row apply "$name" "$unit" "$dir" || continue
  done < <(rows)
  if [ "$changed" -gt 0 ]; then
    systemctl daemon-reload
    log "  daemon-reload ($changed CPU drop-in(s) written); each unit takes its window at its next start"
  else
    log "  apply-cpu: every CPU drop-in matches $CPU_FILE"
  fi
}

# ── bootstrap / upgrade ─────────────────────────────────────────────────────
pinned() {  # -> "<version> <sha256>"
  [ -r "$VERSION_FILE" ] || die "version file not readable: $VERSION_FILE"
  awk '!/^[[:space:]]*(#|$)/ { print $1, $2; exit }' "$VERSION_FILE"
}

install_pinned() {  # installs $INSTALL_ROOT/<version> if absent, repoints current
  local ver sha
  read -r ver sha < <(pinned)
  [ -n "$ver" ] && [ -n "$sha" ] || die "version file has no '<version> <sha256>' row"
  mkdir -p "$INSTALL_ROOT"
  if [ -x "$INSTALL_ROOT/$ver/bin/Runner.Listener" ]; then
    log "  ok      runner $ver installed"
  else
    # One install at a time: a second one waits here, and finds the version the first put in place. Nothing
    # follows the subshell on its line: with an || there a command that fails inside would not end it.
    lock_dir
    ( flock -w "$APPLY_LOCK_WAIT" 8 || die "another install holds $APPLY_LOCK_DIR/install; nothing was changed"; unpack_pinned "$ver" "$sha" ) 8>"$APPLY_LOCK_DIR/install"
  fi
  if [ "$(readlink -f "$INSTALL_ROOT/current" 2>/dev/null)" != "$INSTALL_ROOT/$ver" ]; then
    ln -sfn "$INSTALL_ROOT/$ver" "$INSTALL_ROOT/current"
    log "  LINK    $INSTALL_ROOT/current -> $ver"
  fi
}

unpack_pinned() {  # unpack_pinned <version> <sha256>: the version's directory, whole; the caller holds the install lock
  # Unpacked beside its place and moved in with one rename: a mint step copies the pinned version whenever
  # it finds one, and one that ran during the unpack kept a copy with half the files and closed modes.
  local ver=$1 sha=$2 tmp tarball new
  if [ -x "$INSTALL_ROOT/$ver/bin/Runner.Listener" ]; then log "  ok      runner $ver installed by another run"; return 0; fi
  log "  INSTALL runner $ver"
  tmp=$(mktemp -d); tarball="$tmp/actions-runner-linux-x64-$ver.tar.gz"
  curl -fsSL -o "$tarball" "https://github.com/actions/runner/releases/download/v$ver/actions-runner-linux-x64-$ver.tar.gz"
  printf '%s  %s\n' "$sha" "$tarball" | sha256sum -c --quiet - || die "sha256 mismatch for runner $ver"
  new=$(mktemp -d "$INSTALL_ROOT/.new.XXXXXX")
  { tar -xzf "$tarball" -C "$new" && [ -x "$new/bin/Runner.Listener" ] && chown -R root:root "$new" && chmod 755 "$new"; } \
    || { rm -rf -- "$new" "$tmp"; die "runner $ver could not be unpacked; nothing changed"; }
  rm -rf -- "$tmp" "${INSTALL_ROOT:?}/$ver"   # what is there has no listener: an unpack that was cut short
  mv -T -- "$new" "$INSTALL_ROOT/$ver"
}

layout_pool() {  # every ephemeral instance: bin/ and externals/ as hard links to the pinned install
  # This runs here, on the host, and not in gha-ephemeral-mint.sh, because the mint step runs
  # inside the unit's mount namespace: ProtectSystem=strict with ReadWritePaths= bind-mounts the
  # instance directory, and link(2) across two mounts of one filesystem is EXDEV. The mint step
  # tried it and every ephemeral unit start-limited with an emptied instance. So the mint step
  # lays a plain copy when an instance has no runner of the pinned version, and this lays links
  # over copies whenever it runs: once per pin, a full copy per instance becomes directory entries. A busy instance is skipped (its worker runs out of bin/);
  # an idle listener keeps the inodes it has open and finds the same content at the same paths.
  local ver src n=0
  read -r ver _ < <(pinned)
  src="$INSTALL_ROOT/$ver"
  [ -x "$src/bin/Runner.Listener" ] || die "pinned runner $ver not installed; run bootstrap first"
  while read -r name scope tier user dir labels rmode; do
    [ "$rmode" = ephemeral ] || continue
    [ -d "$dir" ] || continue
    if [ "$(cat "$dir/.pinned" 2>/dev/null)" = "$ver link" ] && [ "$dir/bin/Runner.Listener" -ef "$src/bin/Runner.Listener" ]; then
      continue
    fi
    if busy "$dir"; then log "  defer   $dir: job running, laid out on the next layout/upgrade"; continue; fi
    rm -rf -- "$dir/bin" "$dir/externals" "$dir/.pinned"
    rm -f -- "$dir"/*.sh "$dir"/*.template
    cp -al "$src/bin" "$dir/bin"
    cp -al "$src/externals" "$dir/externals"
    local f
    for f in "$src"/*.sh "$src"/*.template; do
      case "$(basename "$f")" in run-helper.sh) continue ;; esac   # run.sh generates it per start, as the exec user
      cp -a "$f" "$dir/"
    done
    chown -h root:root "$dir/bin" "$dir/externals" "$dir"/*.sh "$dir"/*.template
    printf '%s link\n' "$ver" > "$dir/.pinned"
    log "  LINK    $dir <- $src"
    n=$((n+1))
  done < <(rows)
  log "  ok      $n instance(s) laid out as hard links to runner $ver; the rest already were"
}

bootstrap() {
  # One system account per ephemeral row's user (the manifest names them; today gha-oss
  # for the exec tier and gha-oss-read for the read tier). The pool root is root-owned and
  # world-traversable; each instance dir below it is what an account can enter.
  local u
  while read -r u; do
    if ! id "$u" >/dev/null 2>&1; then
      useradd --system --home-dir "$POOL_ROOT" --no-create-home --shell /usr/sbin/nologin "$u"
      log "  USER    $u created"
    else
      log "  ok      user $u"
    fi
  done < <(rows | awk '$7=="ephemeral" { print $4 }' | sort -u)
  mkdir -p "$POOL_ROOT" "$POOL_ROOT/.mint"
  # 755, not 711: before each job the runner lists every directory above its _work and fails the job
  # at start when one refuses ("Permission to read the directory contents is required for ... and
  # each directory up the hierarchy"), so a job's account must be able to list /srv/gha.
  chown root:root "$POOL_ROOT" "$POOL_ROOT/.mint"; chmod 755 "$POOL_ROOT"; chmod 700 "$POOL_ROOT/.mint"
  # One tool cache per tier, owned by that tier's account and writable by it alone: a shared
  # world-writable cache was a path from an untrusted exec job into the credentialed tier.
  local pool_user pool grp
  while read -r pool_user; do
    pool=$(pool_of "$pool_user")
    mkdir -p "$TOOLCACHE-$pool"; chown "$pool_user:$pool_user" "$TOOLCACHE-$pool"; chmod 755 "$TOOLCACHE-$pool"
  done < <(rows | awk '$7=="ephemeral" { print $4 }' | sort -u)
  if [ -d "$TOOLCACHE" ] && [ -z "$(ls -A "$TOOLCACHE" 2>/dev/null)" ]; then rmdir "$TOOLCACHE" && log "  removed the empty shared tool cache $TOOLCACHE"; fi
  install_pinned
  while read -r name scope tier user dir labels rmode; do
    [ "$rmode" = ephemeral ] || continue
    # Root-owned and sticky, group-writable: the row's account (its own where the row is isolated,
    # the tier's otherwise) writes its own files here but cannot rename or remove the root-owned
    # runner copy the mint step lays out. A group change waits while the row's unit still runs as the
    # other account (moves_now): a row apply has just isolated keeps the tier's group until its next start.
    if [ ! -d "$dir" ]; then
      mkdir -p "$dir"
      log "  DIR     $dir for $name"
    fi
    grp=$(instance_dir_group "$name" "$user")
    if [ "$(stat -c %G "$dir" 2>/dev/null)" = "$grp" ] || moves_now "$(unit_for "$name" "$scope" "$rmode" "$user")" "$grp" "$dir"; then
      chown "root:$grp" "$dir"
    fi
    chmod 1770 "$dir"
  done < <(rows)
  layout_pool
  log "  note: tool caches are per account under $TOOLCACHE-<pool>; the mint step resets each instance dir every cycle"
  log "  note: the runner's OS deps (libicu etc.) are already present for the adopted runners; if a fresh host, run $INSTALL_ROOT/current/bin/installdependencies.sh"
}

upgrade() {
  local restart=${1:-} unit
  install_pinned
  layout_pool
  if [ "$restart" = "--restart-idle" ]; then
    while read -r name scope tier user dir labels rmode; do
      [ "$rmode" = ephemeral ] || continue
      unit=$(unit_for "$name" "$scope" "$rmode" "$user")
      systemctl is-active --quiet "$unit" || continue
      # Not waited for: each start runs its mint step, which can wait minutes for GitHub, one after another here.
      if busy "$dir"; then log "  defer   $unit: job running"; else systemctl restart --no-block "$unit" && log "  restart $unit (picks up current)"; fi
    done < <(rows)
  else
    log "  note: ephemeral units pick up $INSTALL_ROOT/current on their next cycle; adopted runners self-update on GitHub's schedule"
  fi
}

# ── register (managed rows only) ────────────────────────────────────────────
register() {
  local want=$1 found=0 token
  while read -r name scope tier user dir labels rmode; do
    [ "$name" = "$want" ] || continue
    found=1
    [ "$rmode" = managed ] || die "$name is mode '$rmode'; register only configures 'managed' rows"
    # Before anything is configured or started, on the fields this configures: a Redline row runs only
    # as an ephemeral row.
    ! redline_fields "$name" "$user" "$labels" "$rmode" || die "$name is a Redline row, which runs only as an ephemeral row; register configures none"
    [ "$(scope_kind "$scope")" = repo ] || die "$name: register handles repo scope; org pools are ephemeral (JIT) rows"
    [ -e "$dir/.runner" ] && die "$name: $dir is already configured"
    [ -x "$INSTALL_ROOT/current/bin/Runner.Listener" ] || die "pinned runner not installed; run bootstrap first"
    id "$user" >/dev/null 2>&1 || die "user $user does not exist"
    log "  registration token for $scope on stdin (single use, 1h): "
    IFS= read -r token
    [ -n "$token" ] || die "empty token"
    mkdir -p "$dir"
    # bin/ and externals/ are shared from the pinned install; the rest is per-runner.
    ln -sfn "$INSTALL_ROOT/current/bin" "$dir/bin"
    ln -sfn "$INSTALL_ROOT/current/externals" "$dir/externals"
    cp -n "$INSTALL_ROOT"/current/*.sh "$INSTALL_ROOT"/current/*.template "$dir/" 2>/dev/null || true
    chown -R "$user:$user" "$dir"
    # config.sh takes the token as its own argument; the token is single-use and expires
    # in an hour, and it never touches this script's argv or the shell history.
    (cd "$dir" && runuser -u "$user" -- ./config.sh --unattended --replace --disableupdate \
        --url "https://github.com/$(scope_target "$scope")" --token "$token" \
        --name "$name" --labels "$labels" --work _work)
    (cd "$dir" && ./svc.sh install "$user" && ./svc.sh start)
    log "  REGISTERED $name ($scope) as $user in $dir; now run: apply --restart-idle"
  done < <(rows)
  [ "$found" = 1 ] || die "no manifest row named $want"
}

# ── status ──────────────────────────────────────────────────────────────────
# status_token <scope> <token file>: the token status lists <scope>'s registrations with, on stdout:
# GH_TOKEN when set, else the runner App's (scope_app_token), else GITHUB_TOKEN in <token file>, the
# file the dispatcher and the supervisor fall back to. Nothing for a pool scope: it registers in the
# repository of the job it claims and has no list of its own.
status_token() {
  local t
  case "$(scope_kind "$1")" in repo|org) ;; *) return 0 ;; esac
  t="${GH_TOKEN:-}"
  [ -n "$t" ] || t=$(scope_app_token "$1") || t=""
  [ -n "$t" ] || t=$(grep -m1 '^GITHUB_TOKEN=' "$2" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
  printf '%s' "$t"
}

status() {
  local unit ustate b gstate api
  local -A tok_of=()
  printf '%-32s %-32s %-9s %-5s %s\n' NAME SCOPE UNIT BUSY GITHUB
  while read -r name scope tier user dir labels rmode; do
    unit=$(unit_for "$name" "$scope" "$rmode" "$user")
    ustate=$(systemctl is-active "$unit" 2>/dev/null || true)
    if busy "$dir"; then b=yes; else b=no; fi
    gstate="-"
    # GHA_TOKEN_ENV: the token file the dispatcher and the supervisor read (their default too).
    [ -n "${tok_of[$scope]+x}" ] || tok_of[$scope]=$(status_token "$scope" "${GHA_TOKEN_ENV:-/root/.askalf/.env}")
    if [ -n "${tok_of[$scope]}" ] && command -v gh >/dev/null 2>&1; then
      case "$(scope_kind "$scope")" in
        repo) api="repos/$(scope_target "$scope")/actions/runners" ;;
        org)  api="orgs/$(scope_target "$scope")/actions/runners" ;;
      esac
      gstate=$(GH_TOKEN="${tok_of[$scope]}" gh api "$api" --paginate -q ".runners[] | select(.name==\"$name\") | .status" 2>/dev/null | head -1)
      [ -n "$gstate" ] || gstate="unregistered"
    fi
    printf '%-32s %-32s %-9s %-5s %s\n' "$name" "$scope" "${ustate:-absent}" "$b" "$gstate"
  done < <(rows)
}

# ── main ────────────────────────────────────────────────────────────────────
[ "$(id -u)" = 0 ] || die "run as root"
cmd=${1:-plan}; shift || true
restart=''
case "$cmd" in plan|apply) for arg in "$@"; do case "$arg" in --restart-idle) restart=$arg ;; --parked) ENABLE_PARKED=1 ;; esac; done ;; esac
case "$cmd" in
  plan)      reconcile plan ;;
  apply)     reconcile apply "$restart" ;;
  apply-cpu) reconcile_cpu ;;
  bootstrap) bootstrap ;;
  upgrade)   upgrade "${1:-}" ;;
  layout)    layout_pool ;;
  register)  register "${1:?register <name>}" ;;
  status)    status ;;
  *) die "usage: $0 {plan [--parked]|apply [--restart-idle] [--parked]|apply-cpu|bootstrap|upgrade [--restart-idle]|layout|register <name>|status}" ;;
esac
