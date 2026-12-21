#!/usr/bin/env bash
# gha-ephemeral-run.sh <name> — the USER half of an ephemeral org-pool runner cycle.
#
# Started by gha-ephemeral@<name>.service as the exec-tier user, after
# gha-ephemeral-mint.sh (root, ExecStartPre=+) has laid out the instance directory
# and left a single-use JIT config and a row file (.row: the instance directory and the
# labels, owned by this account) in it. This half only:
#   1. wipes the previous job's work dir and registration files (a new registration
#      must start clean);
#   2. reads the JIT config and unlinks it, so nothing usable is left for the job;
#   3. execs the runner with it. It takes exactly ONE job, then exits, and systemd's
#      Restart=always brings the next cycle up.
#
# The org token never reaches this account. The JIT config is single-use and expires
# quickly. The runner only accepts it as an argument (`run.sh --jitconfig`), so for
# the seconds until the listener has consumed it, it is visible in that process's
# argv. That is the runner's interface, not ours; it is documented here so the
# host's argv audits are not extended to this process by mistake.
# It never reads /etc/askalf/gha-runners.manifest: that file is root-only, so no job account can
# list the fleet's rows. The row file comes from the mint step, and a missing one stops the cycle.
set -euo pipefail

NAME="${1:?runner name}"
POOL_ROOT="${GHA_POOL_ROOT:-/srv/gha}"

log() { printf 'gha-ephemeral[%s]: %s\n' "$NAME" "$*"; }
fail() { log "$*"; sleep 30; exit 1; }

# The path is fixed by name, not taken from the file: the unit's WorkingDirectory is the same path.
ROWFILE="$POOL_ROOT/$NAME/.row"
[ -f "$ROWFILE" ] && [ ! -L "$ROWFILE" ] && [ -r "$ROWFILE" ] || fail "no row file $ROWFILE (mint step did not run?)"
read -r dir labels row_scope row_target row_default _ <"$ROWFILE" || true
[ "$dir" = "$POOL_ROOT/$NAME" ] && [ -n "$labels" ] || fail "row file $ROWFILE is malformed"
cd "$dir" 2>/dev/null || fail "cannot enter $dir (mint step did not run?)"
[ -x bin/Runner.Listener ] && [ ! -L bin ] || fail "no runner laid out in $dir (mint step did not run?)"

# Only files this account owns are removed here; the runner copy is root's.
rm -rf _work .runner .credentials .credentials_rsaparams 2>/dev/null || true
rm -f .row

[ -r .jitconfig ] || fail "no .jitconfig in $dir (mint step did not run?)"
jit=$(cat .jitconfig)
rm -f .jitconfig
[ -n "$jit" ] || fail "empty .jitconfig"

# The runner runs its job-completed hook as the job's last step and fails the job if the hook fails;
# pitlane-job-summary.sh always exits 0. An absent or non-executable hook leaves the variable unset.
# A row whose labels include one in PITLANE_SUMMARY_SKIP_LABELS (comma-separated, default
# fleet-status) runs no hook: the hook is a step of its own, and its log and the summary line are two
# more files the runner uploads before it reports the job done, one after another, each a round trip
# to GitHub (docs/run-time.md). A fleet status job uploads five, so that is two of them, on the
# fleet's most frequent job, whose run page nobody reads. Set the variable empty to give every row the hook.
hook="${PITLANE_JOB_SUMMARY:-/opt/askalf/pitlane-job-summary.sh}"
skip=",${PITLANE_SUMMARY_SKIP_LABELS-fleet-status},"
IFS=, read -r -a row_labels <<<"$labels"
for l in "${row_labels[@]}"; do
  case "$skip" in *",$l,"*) [ -z "$l" ] || hook="" ;; esac
done
if [ -n "$hook" ] && [ -x "$hook" ] && [ ! -L "$hook" ]; then export ACTIONS_RUNNER_HOOK_JOB_COMPLETED="$hook"; else unset ACTIONS_RUNNER_HOOK_JOB_COMPLETED; fi

# A root row's job runs as root on the host, so its runner first runs pitlane-build-guard.sh as the
# job-started hook, which stops the job unless runners.build-allow lists its workflow on that branch.
# With no guard on the host a root row's job runs unchecked, so the host-scripts deploy that installs
# the guard can always run. A job account's row gets the guard only when its drop-in carries the one
# job it may run (PITLANE_ROW_ALLOW_FILE: a build-lane row, a fix row or a probe row, whose job account reads a key
# file, so a job that asked only for `self-hosted` must not run its steps there). With no guard on the host such
# a row starts no listener: its registration, minted already, stays offline, and Restart=always tries
# again at its next cycle.
guard="${PITLANE_BUILD_GUARD:-/opt/askalf/pitlane-build-guard.sh}"
# Whether this account reads the key file is its own groups', as the system gives them to this
# process, not the drop-in's: an account in the key file's group whose row names no rule starts no
# listener, and neither does one whose groups cannot be read.
key_group="${PITLANE_KEY_GROUP:-gha-buildlane}"
# The fix lane's key file group, held the same way. Its name is fixed, the one apply's lists give
# (gha-runners-apply.sh FIX_GROUP).
fix_group=gha-fix
# The probe lane's key file group, held the same way and as fixed (gha-runners-apply.sh PROBE_GROUP).
probe_group=gha-probe
# A Redline row (its labels include redline, any case, or this account is in the review keys' group,
# as the system gives it its groups) runs only its review's dispatch. It is decided first, for every
# account: such a row never runs as root, and it starts no listener (its registration, minted already,
# stays offline) unless its rule is its repository's redline.yml, whatever apply did or did not
# write. The one exception is an org registration (the mint step's scope and target, .row's third
# and fourth fields) for the org its drop-in names as a known one (PITLANE_REDLINE_UNGUARDED=<org>,
# gha-runners-apply.sh).
# The two group names are fixed, the same ones apply gives (gha-runners-apply.sh REDLINE_GROUP and
# REDLINE_META_GROUP).
redline_group=gha-redline
redline_meta_group=gha-redline-meta
# A lookup that fails can still print the groups it found: its status decides, root's too.
my_groups=$(id -Gn) || fail "this account's groups could not be read, so whether it reads the build lane's key file or the review's keys is not known: it starts no listener"
redline_row="" meta_member=""
case " $my_groups " in *" $redline_group "*) redline_row="this account is in $redline_group, which reads the review's keys" ;; esac
# The metadata token's group (the job-start guard's lookup) makes a Redline row too, and one that never
# runs without its rule: the org exception is not for it.
case " $my_groups " in *" $redline_meta_group "*)
  meta_member=1; redline_row=${redline_row:-"this account is in $redline_meta_group, which reads the metadata token"} ;; esac
case ",$(printf '%s' "$labels" | tr '[:upper:]' '[:lower:]')," in *,redline,*) redline_row=${redline_row:-"this row is labelled redline"} ;; esac
# The job-start guard reads this too, so the rule that admits a job is held to redline.yml as well.
unset PITLANE_REDLINE_RULE
if [ -n "$redline_row" ]; then export PITLANE_REDLINE_ROW=1; else unset PITLANE_REDLINE_ROW; fi
if [ -n "$redline_row" ]; then
  [ "$(id -u)" != 0 ] || fail "$redline_row, and it runs as root, which a Redline row never does: it starts no listener"
  # An account that also reads the build lane's key file would give a review both sets of keys.
  case " $my_groups " in *" $key_group "*) fail "$redline_row, and this account is also in $key_group: it starts no listener" ;; esac
  if [ -n "${PITLANE_ROW_ALLOW_FILE+x}" ]; then
    # The rule admits one repository's review, so this registration must be that repository's: a row
    # whose scope changed since its rule was written (its next mint reads the new manifest) starts nothing.
    rule_repo="" rule_branch="" rule_wf=""
    { read -r rule_repo rule_branch rule_wf _ <"$PITLANE_ROW_ALLOW_FILE"; } 2>/dev/null || { rule_repo=""; rule_branch=""; rule_wf=""; }
    [ "$rule_wf" = redline.yml ] || fail "$redline_row, and its rule $PITLANE_ROW_ALLOW_FILE is not its repository's redline.yml: it starts no listener"
    [ "${row_scope:-}" = repo ] && [ -n "$rule_repo" ] && [ "${row_target:-}" = "$rule_repo" ]       || fail "$redline_row, and this registration (${row_scope:-?} ${row_target:-?}) is not the repository its rule names: it starts no listener"
    # And the branch its repository has as default now (the mint step asked GitHub this cycle).
    [ -n "$rule_branch" ] && [ "${row_default:--}" != - ] && [ "$rule_branch" = "$row_default" ] \
      || fail "$redline_row, and its rule's branch (${rule_branch:-?}) is not its repository's default branch (${row_default:--}): it starts no listener"
    # The job-start guard admits only this verified rule.
    export PITLANE_REDLINE_RULE="$rule_repo $rule_branch $rule_wf"
  elif [ -n "$meta_member" ] || ! { [ -n "${PITLANE_REDLINE_UNGUARDED:-}" ] && [ "${row_scope:-}" = org ] && [ "${row_target:-}" = "$PITLANE_REDLINE_UNGUARDED" ]; }; then
    fail "$redline_row, and its row names no workflow rule: it starts no listener"
  fi
fi
if [ "$(id -u)" != 0 ] && [ -z "${PITLANE_ROW_ALLOW_FILE+x}" ]; then
  case " $my_groups " in
    *" $key_group "*) fail "this account is in $key_group, which reads the build lane's key file, and its row names no workflow rule: it starts no listener" ;;
    *" $fix_group "*) fail "this account is in $fix_group, which reads the fix lane's key file, and its row names no workflow rule: it starts no listener" ;;
    *" $probe_group "*) fail "this account is in $probe_group, which reads the probe lane's key file, and its row names no workflow rule: it starts no listener" ;;
  esac
fi
if [ "$(id -u)" != 0 ] && [ -z "${PITLANE_ROW_ALLOW_FILE+x}" ]; then unset ACTIONS_RUNNER_HOOK_JOB_STARTED
elif [ -x "$guard" ] && [ ! -L "$guard" ]; then
  export ACTIONS_RUNNER_HOOK_JOB_STARTED="$guard"
  if [ "$(id -u)" != 0 ]; then unset PITLANE_BUILD_BOOTSTRAP; fi
elif [ "$(id -u)" != 0 ]; then fail "no build guard at $guard: this row runs only its one workflow, so it starts no listener without it"
else unset ACTIONS_RUNNER_HOOK_JOB_STARTED; log "no build guard at $guard: this root row runs its job unchecked"; fi

log "registered for one job (labels $labels)"
exec ./run.sh --jitconfig "$jit"
