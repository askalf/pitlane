#!/usr/bin/env bash
# The job-started hook of the root rows (ACTIONS_RUNNER_HOOK_JOB_STARTED, exported by
# gha-ephemeral-run.sh only on a row that runs as root).
# Their jobs run as root on the host, so a job runs there only when runners.build-allow lists its
# repository, branch and workflow file (docs/ops-tier.md, Build guard).
#
# The runner starts this hook with its own environment and the job's GITHUB_* values from GitHub; the
# workflow's env: never reaches it, so a job cannot name another branch or workflow here.
# The runner runs the hook as a step with condition always(): a failed hook fails the job, and the
# job's `if: always()` steps still run. So a refused job is stopped here, by SIGKILL to the job's
# Runner.Worker once the reason is on the run page. SIGTERM would let the worker cancel the job, and a
# cancel runs always() steps too.
# The bootstrap deploy runs without the list: PITLANE_BUILD_BOOTSTRAP, `<owner/repo> <branch> <file>`
# from the build rows' environment file, names the host deploy that installs this list, so it can run
# before the list exists or when it is wrong. Unset, or of any other shape, it names no job, and every
# job needs its line on the list.
set +e
LC_ALL=C

allow="${PITLANE_BUILD_ALLOW:-/etc/askalf/runners.build-allow}"
bootstrap="${PITLANE_BUILD_BOOTSTRAP:-}"
shape='^[A-Za-z0-9-]+/[A-Za-z0-9._-]+ [A-Za-z0-9._/-]+ [A-Za-z0-9._-]+\.ya?ml$'
[[ "$bootstrap" =~ $shape ]] || bootstrap=''
# A job account's row that reads a key file (a build-lane row, docs/run-accounts.md, or a fix row or a
# Redline row listed with dispatch=, docs/isolation.md) has the one job
# it runs in a file of its own, `<owner/repo> <branch> <file>` on one line, named by its drop-in: set,
# it alone decides, and neither the list nor a bootstrap deploy is read. A file that is missing, a
# symlink or unreadable, or a line of another shape, names no job, and every job stops.
# A fix row's line has `-` for its branch: the fix lane dispatches its workflow at the pull request's
# own branch, so that job is held to its repository and file, on whatever branch it was dispatched at.
# A probe row's file (an account in gha-probe, docs/isolation.md) has a line for each of its
# repository's workflows on the host's list: any of them runs there, each on its line's branch, for a
# push, a schedule or a workflow_dispatch, as on a root row.
# The file is read only once the job's event has been checked (below).
row_mode='' row_line='' row_lines=()
if [ -n "${PITLANE_ROW_ALLOW_FILE+x}" ]; then row_mode=1; bootstrap=''; fi
worker="${PITLANE_RUNNER_WORKER:-Runner.Worker}"
row="${RUNNER_NAME:-}"
[[ "$row" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || row='?'

# A value is printed only once it has matched its shape, so no line of this output is a workflow
# command a job wrote. dario's run pages are public, so the output names no file, path or account of
# the host.
stop() {
  printf '::error title=pitlane build guard::%s\n' "$1"
  echo "This runner runs only the workflows on its list, each on the branch the list names for it, if it names one: any other job stops here, before its first step."
  logger -t pitlane-build-guard -- "$row: refused: $1" 2>/dev/null
  # The worker sends the step's log and annotations to GitHub about every half second.
  sleep 5
  local pid=$PPID n=0 k v name ppid line unit=
  while (( n++ < 8 )) && [[ "$pid" =~ ^[0-9]+$ ]] && (( pid > 1 )) && [ -r "/proc/$pid/status" ]; do
    name='' ppid=''
    while IFS=$'\t' read -r k v; do
      case "$k" in Name:) name="$v" ;; PPid:) ppid="$v" ;; esac
    done <"/proc/$pid/status"
    if [ "$name" = "$worker" ]; then kill -KILL "$pid" 2>/dev/null && exit 1; break; fi
    pid="$ppid"
  done
  # No worker among this hook's parents: kill the row's unit, listener and all. GitHub then fails the
  # job as a lost runner, and Restart=always brings the row's next cycle up.
  local cg=''
  { while IFS= read -r line; do
      case "$line" in 0::/*) cg="${line#0::}"; unit="${line##*/}" ;; esac
    done <"${PITLANE_CGROUP:-/proc/self/cgroup}"; } 2>/dev/null
  [[ "$unit" =~ ^gha-ephemeral-build@[A-Za-z0-9._-]+\.service$ ]] && systemctl kill --signal=SIGKILL -- "$unit" 2>/dev/null
  # A row's own job account cannot ask systemd to kill its unit, but it may kill every process of
  # its own unit's control group: the worker and the listener included, so no step of the job runs.
  if [ -n "$row_mode" ] && [[ "$cg" =~ ^/[A-Za-z0-9._@/-]+\.service$ ]]; then
    local procs="${PITLANE_CGROUP_ROOT:-/sys/fs/cgroup}$cg/cgroup.procs" p
    if [ -r "$procs" ]; then
      while IFS= read -r p; do
        [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" != "$$" ] && kill -KILL "$p" 2>/dev/null
      done <"$procs"
    fi
  fi
  exit 1
}

event="${GITHUB_EVENT_NAME:-}"
repo="${GITHUB_REPOSITORY:-}"
ref="${GITHUB_REF:-}"
wref="${GITHUB_WORKFLOW_REF:-}"

[[ "$event" =~ ^[a-z_]+$ ]] || stop "GITHUB_EVENT_NAME is not an event name"
# A row with a rule of its own runs the build lane's one job, which the lane dispatches: that event,
# and no other, runs there. Only then is its rule read.
if [ -n "$row_mode" ]; then
  # A Redline row (its listener says so, or this account is in the review keys' group) admits a job
  # only by a redline.yml rule: the one read below is the one that admits it, whatever rule its
  # listener saw when it started. Groups that cannot be read admit no job of any class.
  redline_row='' probe_row='' groups_read=''
  [ "${PITLANE_REDLINE_ROW:-}" != 1 ] || redline_row=1
  if my_groups=$(id -Gn 2>/dev/null); then
    groups_read=1
    case " $my_groups " in *" gha-redline "*) redline_row=1 ;; esac
    # A probe row: an account in the probe lane's key group, as the system gives it its groups, and
    # never a Redline row. Its jobs are its repository's scheduled watches, so a push and a schedule
    # run there too, each held to a line of its file like a dispatch.
    if [ -z "$redline_row" ]; then case " $my_groups " in *" gha-probe "*) probe_row=1 ;; esac; fi
  fi
  if [ -n "$probe_row" ]; then
    case "$event" in
      push | schedule | workflow_dispatch) ;;
      *) stop "a $event job never runs on this runner: only push, schedule and workflow_dispatch jobs do" ;;
    esac
  else
    [ "$event" = workflow_dispatch ] || stop "a $event job never runs on this runner: only its one workflow_dispatch job does"
  fi
  row_file="$PITLANE_ROW_ALLOW_FILE"
  if [ -n "$row_file" ] && [ -f "$row_file" ] && [ ! -L "$row_file" ]; then
    if [ -n "$probe_row" ]; then
      # Every line of the right shape; a redline.yml line is never a probe row's. A file that cannot
      # be read gives no line.
      while IFS= read -r row_line || [ -n "$row_line" ]; do
        if [[ "$row_line" =~ $shape ]] && [[ "$row_line" != *" redline.yml" ]]; then row_lines+=("$row_line"); fi
      done 2>/dev/null <"$row_file" || row_lines=()
      row_line=''
    else
      { IFS= read -r row_line || true; } 2>/dev/null <"$row_file" || row_line=''
    fi
  fi
  [[ "$row_line" =~ $shape ]] || row_line=''
  [ -n "$groups_read" ] || row_line=''
  if [ -n "$redline_row" ] && [[ "$row_line" != *" redline.yml" ]]; then row_line=''; fi
  # And the other way: a row that is not a Redline row (a build-lane listener, which may hold the build
  # lane's key group) admits no redline.yml rule put in place of its own while it waited.
  if [ -z "$redline_row" ] && [[ "$row_line" == *" redline.yml" ]]; then row_line=''; fi
  # A Redline row admits only the very rule its listener verified when it started (PITLANE_REDLINE_RULE,
  # set by gha-ephemeral-run.sh), not one put in its place while it waited.
  if [ -n "$redline_row" ] && [ "$row_line" != "${PITLANE_REDLINE_RULE:-}" ]; then row_line=''; fi
  # A line whose branch is `-` names no branch, so the job's own branch is not compared. Only for an
  # account in the fix lane's key group, as the system gives it its groups, and never on a Redline row,
  # whose review runs on the default branch alone: anywhere else such a line names a branch called `-`.
  any_branch=''
  if [ -z "$redline_row" ] && [ -z "$probe_row" ] && [[ "$row_line" == *" - "* ]]; then
    case " ${my_groups:-} " in *" gha-fix "*) any_branch=1 ;; esac
  fi
else
  case "$event" in
    push | schedule | workflow_dispatch) ;;
    *) stop "a $event job never runs on this runner: only push, schedule and workflow_dispatch jobs do" ;;
  esac
fi
[[ "$repo" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || stop "GITHUB_REPOSITORY is not a repository name"
if [[ "$ref" =~ ^refs/heads/([A-Za-z0-9._/-]+)$ ]]; then branch="${BASH_REMATCH[1]}"
# A pull request's branch may have a character outside that shape (git takes `+`, `#` and more). A
# line that names no branch takes such a job too, held to the refs/heads/ prefix; its name has matched
# no shape, so it is never printed.
elif [ -n "${any_branch:-}" ] && [[ "$ref" == refs/heads/?* ]]; then branch='a branch whose name is not shown'
else stop "GITHUB_REF is not a branch"; fi
# GITHUB_WORKFLOW_REF is <owner/repo>/.github/workflows/<file>@<ref>, the file the job came from.
[[ "$wref" == "$repo/.github/workflows/"*"@$ref" ]] || stop "GITHUB_WORKFLOW_REF is not a workflow of $repo on $branch"
file="${wref#"$repo/.github/workflows/"}"
file="${file%"@$ref"}"
[[ "$file" =~ ^[A-Za-z0-9._-]+\.ya?ml$ ]] || stop "GITHUB_WORKFLOW_REF does not name a workflow file of $repo"
job="$repo $file on $branch ($event)"
# A Redline row's job runs only on its repository's default branch, at its tip, as GitHub answers now: the job's
# branch (GITHUB_REF, which the verified rule names too) must be the default branch GitHub gives at this
# moment, and its workflow commit that branch's tip, so a dispatch or rerun whose ref or commit is not
# the current default and its tip is refused. (The job's event
# file is not read: the runner writes it as the first action starts, after this hook.) The lookup uses
# a read-only token (Metadata and Contents: read) in a root-owned file the row's group reads (PITLANE_REDLINE_META_ENV), passed
# to curl on stdin, never in a process's arguments. No token, no answer, no jq: no job. Asked only when
# the rule would admit the job (a job no rule admits is refused below without a call).
if [ -n "$row_mode" ] && [ -n "${redline_row:-}" ] && [ -n "$row_line" ] && [ "$row_line" = "$repo $branch $file" ]; then
  meta_token=$(sed -n 's/^REDLINE_METADATA_TOKEN=//p' -- "${PITLANE_REDLINE_META_ENV:-/etc/askalf/redline-meta.env}" 2>/dev/null | head -n 1) || meta_token=''
  [[ "$meta_token" =~ ^[A-Za-z0-9_]+$ ]] || stop "a Redline job needs its repository's default branch from GitHub, and this runner has no token to ask with"
  # The default branch's name and its tip in one answer (GraphQL defaultBranchRef), so the two are the
  # same ref at the same moment; curl's own status first, and an incomplete answer is no answer.
  gql_body=$(printf '{"query":"query($o:String!,$n:String!){repository(owner:$o,name:$n){defaultBranchRef{name target{oid}}}}","variables":{"o":"%s","n":"%s"}}' "${repo%%/*}" "${repo#*/}")
  live_body=$(printf 'header = "Authorization: Bearer %s"\n' "$meta_token" \
    | curl -fsS --max-time 15 -K - -H 'Content-Type: application/json' --data "$gql_body" "${PITLANE_GITHUB_API:-https://api.github.com}/graphql" 2>/dev/null) || live_body=''
  unset meta_token
  live_default='' live_tip=''
  if [ -n "$live_body" ]; then
    live_default=$(printf '%s' "$live_body" | jq -r '.data.repository.defaultBranchRef.name // empty' 2>/dev/null) || live_default=''
    live_tip=$(printf '%s' "$live_body" | jq -r '.data.repository.defaultBranchRef.target.oid // empty' 2>/dev/null) || live_tip=''
  fi
  unset live_body gql_body
  [ -n "$live_default" ] && [ "$live_default" = "$branch" ] || stop "a Redline job runs only on its repository's default branch as GitHub gives it now"
  # The workflow's own commit (GITHUB_WORKFLOW_SHA) must be that ref's tip: a dispatch or rerun whose
  # ref or commit is not the current default and its tip runs nothing (one at that same ref and commit
  # is the same code and runs). A review whose branch moves under it is refused, and a rerun keeps its
  # old commit: that review needs a fresh dispatch at the new tip.
  wsha="${GITHUB_WORKFLOW_SHA:-}"
  [[ "$wsha" =~ ^[0-9a-f]{40}$ ]] && [ -n "$live_tip" ] && [ "$live_tip" = "$wsha" ] || stop "a Redline job runs only its repository's default branch at the tip GitHub gives now"
fi

if [ -n "$bootstrap" ] && [ "$repo $branch $file" = "$bootstrap" ]; then
  echo "pitlane build guard: $job runs without the list: it is the deploy that installs it"
  logger -t pitlane-build-guard -- "$row: ran: $job" 2>/dev/null
  exit 0
fi

# A line is `<owner/repo> <branch> <file>`; # starts a comment. A line with a CR or a fourth field
# matches no job, so a damaged list refuses jobs, never lets one through.
listed='' missing=''
if [ -n "$row_mode" ] && [ -n "$probe_row" ]; then
  # A probe row: any line of its file, byte for byte.
  for line in "${row_lines[@]}"; do
    if [ "$line" = "$repo $branch $file" ]; then listed=1; break; fi
  done
elif [ -n "$row_mode" ]; then
  # A fix row's line names no branch (any_branch, above): its repository and file alone are compared.
  want="$repo $branch $file"
  if [ -n "$any_branch" ]; then want="$repo - $file"; fi
  [ -n "$row_line" ] && [ "$row_line" = "$want" ] && listed=1
elif [ -f "$allow" ] && [ ! -L "$allow" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    [[ "$line" =~ ^[[:blank:]]*([^[:space:]]+)[[:blank:]]+([^[:space:]]+)[[:blank:]]+([^[:space:]]+)[[:blank:]]*$ ]] || continue
    if [ "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}" = "$repo $branch $file" ]; then listed=1; break; fi
  done <"$allow"
else
  missing=" (the list is missing or not a plain file, so no job runs)"
  [ -z "$bootstrap" ] || missing=" (the list is missing or not a plain file, so only the bootstrap deploy runs)"
fi
[ -n "$listed" ] || stop "$repo $file on $branch is not on this runner's list$missing"
echo "pitlane build guard: $job is on this runner's list"
logger -t pitlane-build-guard -- "$row: ran: $job" 2>/dev/null
exit 0
