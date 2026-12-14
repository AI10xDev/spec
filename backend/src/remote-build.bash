# SSH attachment: workspace, bytes, alias, supervisor, UUID, name, mode, repository probe,
# session ID, config bytes, profile bytes, provider setup script, stage, handoff bytes,
# optional server-generated isolated checkout UUID, retained task and helper,
# original snapshot bytes (only for continuations).
# Only an explicit C byte after all uploads cancels; EOF/signals detach after launch.
set -eu
umask 077
cd -- "$1"
[[ $5 =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || exit 125
# The original spec name is a basename, never a path or shell expression.
name=$6
[[ -n $name && $name != .* && $name != *[/\\:]* && ! $name =~ [[:cntrl:]] && ${#name} -le 180 ]] || exit 125
log="$name.out"
mode=${7:-build}
[[ $mode == build || $mode == repository-save || $mode == continue || $mode == optimize ]] || exit 125
run_kind=$mode
repository_probe=${8:-}
session_id=${9:-}
config_bytes=${10:-0}
profile_bytes=${11:-0}
stage=${13:-}
handoff_bytes=${14:-0}
original_snapshot_bytes=${18:-0}
unset SPEC_BUILD_STAGE SPEC_BUILD_HANDOFF_FILE SPEC_BUILD_RESULT_FILE SPEC_BUILD_ORIGINAL_SNAPSHOT_FILE
unset SPEC_BUILD_RECURSIVE
[[ $handoff_bytes =~ ^(0|[1-9][0-9]{0,5})$ ]] && (( handoff_bytes <= 738304 )) || exit 125
[[ $original_snapshot_bytes =~ ^(0|[1-9][0-9]{0,5})$ ]] && (( original_snapshot_bytes <= 122880 )) || exit 125
[[ $original_snapshot_bytes == 0 || $mode == continue ]] || exit 125
if [[ $mode == build || $mode == continue ]]; then
    [[ $stage == builder || $stage == integrator ]] || exit 125
    [[ $stage == integrator && $handoff_bytes != 0 || $stage == builder && $handoff_bytes == 0 ]] || exit 125
else
    [[ -z $stage && $handoff_bytes == 0 ]] || exit 125
fi
[[ $profile_bytes =~ ^(0|[1-9][0-9]{0,5})$ ]] && (( profile_bytes <= 65536 )) || exit 125
[[ $config_bytes =~ ^(0|[1-9][0-9]{0,6})$ ]] || exit 125
if [[ $mode == optimize ]]; then
    (( config_bytes > 0 && config_bytes <= 1048576 )) || exit 125
else
    [[ $config_bytes == 0 ]] || exit 125
fi
if [[ $mode == continue ]]; then
    [[ $session_id =~ ^ses_[A-Za-z0-9]+$ && ${#session_id} -le 127 ]] || {
        printf '%s\n' '[remote] Invalid or missing continuation session ID.' >&2
        exit 125
    }
    # Continuations are builds for repository locking and supervisor lifecycle.
    mode=build
else
    [[ -z $session_id ]] || exit 125
fi
admission_mode=$mode
source_project=$(pwd -P)
checkout_id=${15:-}
task_binding=${16:-}
task_helper=${17:-}
isolated_new=
[[ ! -e .spec-isolated-source && ! -L .spec-isolated-source ]] || {
    printf '%s\n' '[remote] Isolated checkouts require their original source-bound launch protocol.' >&2
    exit 125
}
if [[ -n $checkout_id ]]; then
    [[ $mode == build && $checkout_id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || exit 125
    admission_mode=isolated
    # Do not follow an operator/source-provided symlink or adopt a public folder.
    mkdir -p -- .spec-isolated
    [[ -d .spec-isolated && ! -L .spec-isolated && -O .spec-isolated && $(stat -c %a .spec-isolated) == 700 ]] || exit 125
    if mkdir -- ".spec-isolated/$checkout_id" 2>/dev/null; then isolated_new=1; fi
    [[ -d .spec-isolated/$checkout_id && ! -L .spec-isolated/$checkout_id && -O .spec-isolated/$checkout_id && $(stat -c %a ".spec-isolated/$checkout_id") == 700 ]] || exit 125
    cd -- ".spec-isolated/$checkout_id"
fi
runs=.spec-runs
mkdir -p -- "$runs"
[[ ! -L $runs && -O $runs && $(stat -c %a -- "$runs") == 700 ]] || {
    printf '[remote] %s must be an owned, private (0700) directory\n' "$runs" >&2
    exit 125
}
destination="$PWD/$runs/run-$5"
run_path="$(pwd -P)/$runs/run-$5"
directory="$PWD/$runs/.pending-$5"
# Reserve the ID exclusively, but do not expose an unadmitted run to legacy
# scanners. No workload can start before registry and final-directory publication.
[[ ! -e $destination && ! -L $destination ]] || exit 125
mkdir -- "$directory" || exit 125
[[ ! -e $destination && ! -L $destination ]] || { rmdir -- "$directory"; exit 125; }
launched=
reader=
registry_record=
config_file=
publish() {
    [[ $directory != "$destination" ]] || return 0
    mv -T --no-clobber -- "$directory" "$destination" || return 1
    [[ ! -e $directory ]] || return 1
    [[ $config_file != "$directory/"* ]] || config_file="$destination/${config_file##*/}"
    directory=$destination
}
cleanup() {
    # EOF may race normal exit; do not let the reader's TERM interrupt cleanup.
    trap '' HUP INT TERM
    trap - EXIT
    if [[ -n "$reader" ]]; then
        kill -KILL "$reader" 2>/dev/null || true
        wait "$reader" 2>/dev/null || true
    fi
    if [[ -z "$launched" ]]; then
        # Only this pre-launch owner can prove rejection. SSH failure or a missing
        # session alone never proves that a supervisor did not start.
        printf '%s\n' '[remote] Launch rejected before supervisor start.' >> "$directory/$log"
        rm -f -- "$directory/snapshot.md" "$directory/original-snapshot.md"
        rm -f -- "$directory/execution-profile.json" "$directory/provider-setup.bash"
        rm -f -- "$directory/handoff.json"
        rm -f -- "$directory/legacy.tmp"
        [[ -z $config_file ]] || rm -f -- "$config_file"
        printf '125\n' > "$directory/status.tmp"
        mv -T -- "$directory/status.tmp" "$directory/status"
        publish || return
        [[ -z $registry_record ]] || rm -f -- "$registry_record"
    fi
}
trap cleanup EXIT
trap 'exit 125' HUP INT TERM
: > "$directory/$log"
# Separate report identity from initial-build invocation evidence used by discovery.
printf '%s\0%s\0%s\0%s\0' "$PWD" "$run_kind" "$name" "$destination/$log" > "$directory/provenance.tmp"
mv -T -- "$directory/provenance.tmp" "$directory/provenance"
[[ -z $stage ]] || printf '%s\n' "$stage" > "$directory/stage"
[[ -z $session_id ]] || printf '%s\n' "$session_id" > "$directory/session-id"
reject() {
    printf '[remote] %s\n' "$1" >> "$directory/$log"
    printf '[remote] %s\n' "$1" >&2
    exit 125
}
for dependency in setsid stdbuf flock; do
    command -v "$dependency" >/dev/null || reject "Missing required dependency: $dependency"
done
completed() {
    local status
    [[ -d $1 && ! -L $1 && -O $1 && $(stat -c %a -- "$1") == 700 &&
        -f $1/status && ! -L $1/status && -O $1/status &&
        $(stat -c %a -- "$1/status") == 600 && $(stat -c %h -- "$1/status") == 1 &&
        $(stat -c %s -- "$1/status") -le 4 ]] &&
        status=$(head -c 4 -- "$1/status") &&
        [[ $status =~ ^(0|[1-9][0-9]{0,2})$ && $(stat -c %s -- "$1/status") -eq $((${#status}+1)) ]] &&
        (( 10#$status <= 255 ))
}
# Match the probe's worktree scope, ignoring inherited Git overrides. A linked
# worktree has its own Git directory/index; subdirectories and symlinks share it.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
unset SPEC_OPTIM_WORKSPACE_LOCK SPEC_OPTIM_CONFIG
unset SPEC_EXECUTION_PROFILE SPEC_EXECUTION_API_KEY
project=$source_project
command -v git >/dev/null || reject 'Missing required dependency: git'
resolve_scope() {
    local project ancestor
    project=$(cd -P -- "$1" && pwd -P) || reject 'Cannot resolve project directory.'
    scope=$project
    git_directory=
    if [[ $(git -C "$project" rev-parse --is-inside-work-tree 2>/dev/null) == true ]]; then
        git_directory=$(git -C "$project" rev-parse --absolute-git-dir) || reject 'Cannot resolve worktree lock.'
        git_directory=$(cd -- "$git_directory" && pwd -P) || reject 'Cannot resolve worktree lock.'
        scope=$(git -C "$project" rev-parse --show-toplevel) || reject 'Cannot resolve worktree root.'
        registry="$git_directory/spec-harness"
        lock=$registry
    else
        # A broken/inaccessible Git worktree must not fall back to an unrelated lock.
        ancestor=$project
        while :; do
            [[ ! -e $ancestor/.git && ! -L $ancestor/.git ]] || reject 'Cannot resolve worktree lock.'
            [[ $ancestor != / ]] || break
            ancestor=${ancestor%/*}
            [[ -n $ancestor ]] || ancestor=/
        done
        [[ $(git -C "$project" rev-parse --is-bare-repository 2>/dev/null) != true ]] || reject 'Bare repositories are not supported.'
        lock="$project/.spec-runs"
        registry="$lock/spec-harness"
    fi
}
resolve_scope "$project"
mkdir -p -- "$lock"
[[ -d $lock && ! -L $lock && -O $lock && $(stat -c %a -- "$lock") == 700 ]] ||
    reject 'Unsafe project lock directory; refusing to launch.'
mkdir -p -- "$registry"
[[ -d $registry && ! -L $registry && -O $registry && $(stat -c %a -- "$registry") == 700 ]] ||
    reject 'Unsafe worktree harness registry; refusing to launch.'
# The supervisor inherits this lock. Nonrepository builds retain workspace-local
# locking, while all workspaces in a Git worktree use the same private registry.
exec 9< "$lock"
lock_mode=--shared
[[ $admission_mode == build ]] || lock_mode=--exclusive
flock "$lock_mode" --nonblock 9 || reject 'Another harness is active for this repository; refusing to launch.'
maintenance_record=
if [[ -e $registry/maintenance-owner.json || -L $registry/maintenance-owner.json ]]; then
    maintenance_owner=$(python3 -I -B -c '
import json, os, stat, sys, uuid
p, source, checkout = sys.argv[1:]
s = os.lstat(p)
assert stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid() and stat.S_IMODE(s.st_mode) == 0o600 and s.st_nlink == 1 and s.st_size <= 4096
fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
with os.fdopen(fd) as f: value = json.load(f)
assert set(value) == {"session", "checkout", "source"}
assert str(uuid.UUID(value["session"])) == value["session"]
assert value["source"] == source and value["checkout"] == checkout and checkout
print(value["session"])
' "$registry/maintenance-owner.json" "$source_project" "$checkout_id") || reject 'Source is reserved by maintenance; no matching checkout owner.'
    maintenance_record="$registry/run-$maintenance_owner"
    [[ -f $maintenance_record && ! -L $maintenance_record && -O $maintenance_record && $(stat -c %a -- "$maintenance_record") == 600 && $(stat -c %h -- "$maintenance_record") == 1 ]] || reject 'Maintenance reservation is incomplete.'
fi
if [[ $mode == optimize ]]; then
    # Children do not inherit fd 9; identify the supervisor's lock without reopening it.
    SPEC_OPTIM_WORKSPACE_LOCK=$(stat -Lc '%d:%i' /proc/self/fd/9)
    export SPEC_OPTIM_WORKSPACE_LOCK
fi
read_record() {
    [[ -e $1 || -L $1 ]] || return 1
    [[ -f $1 && ! -L $1 && -O $1 && $(stat -c %a -- "$1") == 600 &&
        $(stat -c %h -- "$1") == 1 && $(stat -c %s -- "$1") -le 16384 ]] && {
        IFS= read -r -d '' prior && [[ $prior == /* ]] && {
            if IFS= read -r -d '' prior_mode; then
                [[ $prior_mode == build || $prior_mode == isolated || $prior_mode == repository-save || $prior_mode == optimize || $prior_mode == performance ]] &&
                    ! IFS= read -r -d '' trailing && [[ -z $trailing ]]
            else
                [[ -z $prior_mode ]] && prior_mode=legacy
            fi
        }
    } < "$1"
}
for registry_scan in "$registry" ${git_directory:+"$git_directory/performance-harness"}; do
    [[ ! -e $registry_scan && ! -L $registry_scan ]] && continue
    [[ -d $registry_scan && ! -L $registry_scan && -O $registry_scan && $(stat -c %a -- "$registry_scan") == 700 ]] ||
        reject 'Unsafe worktree harness registry; refusing to launch.'
    for record in "$registry_scan"/run-*; do
        [[ -e $record || -L $record ]] || continue
        if [[ -n $maintenance_record && $record == "$maintenance_record" ]]; then
            read_record "$record" && [[ $prior == "$source_project/.spec-isolated/.leases/$maintenance_owner" && $prior_mode == isolated ]] || reject 'Maintenance lease pointer changed.'
            continue
        fi
        if read_record "$record"; then
            [[ $admission_mode != build || $prior_mode != build ]] || continue
            if completed "$prior"; then
                # Shared readers leave retirement to the owner or an exclusive save.
                [[ $admission_mode == build ]] || rm -f -- "$record"
                continue
            fi
        fi
        # A completing supervisor may retire its record during this scan.
        [[ -e $record || -L $record ]] || continue
        reject 'Prior harness completion is unresolved; refusing to launch.'
    done
done
# Old sessions may have no registry pointer. Inspect both namespaces, including
# sibling workspaces in this worktree, but not a different nested Git repository.
if [[ -n $git_directory ]]; then
    find "$scope" -mindepth 1 \( -name .git -o \( -type d -exec test -e '{}/.git' -o -L '{}/.git' \; \) \) -prune \
        -o \( -name .spec-runs -o -name .performance-runs \) -print0 -prune > "$directory/legacy.tmp" ||
        reject 'Cannot inspect legacy harness sessions.'
else
    printf '%s\0' "$project/.spec-runs" "$project/.performance-runs" > "$directory/legacy.tmp"
fi
while IFS= read -r -d '' legacy; do
    [[ -e $legacy || -L $legacy ]] || continue
    if [[ -n $git_directory ]]; then
        legacy_git=$(git -C "${legacy%/*}" rev-parse --absolute-git-dir) || reject 'Cannot resolve legacy worktree.'
        legacy_git=$(cd -- "$legacy_git" && pwd -P) || reject 'Cannot resolve legacy worktree.'
        [[ $legacy_git == "$git_directory" ]] || continue
    fi
    [[ -d $legacy && ! -L $legacy && -O $legacy && $(stat -c %a -- "$legacy") == 700 ]] ||
        reject 'Unsafe legacy harness directory; refusing to launch.'
    for session in "$legacy"/run-*; do
        [[ -e $session || -L $session ]] || continue
        completed "$session" && continue
        [[ -d $session && ! -L $session && -O $session && $(stat -c %a -- "$session") == 700 ]] ||
            reject 'Unsafe legacy harness session; refusing to launch.'
        # Only positively identified builds can overlap; an unregistered legacy
        # spec session may have been an exclusive save or Performance run.
        if [[ $admission_mode == build ]] && read_record "$registry/${session##*/}" &&
            [[ $prior -ef $session && $prior_mode == build ]]; then
            continue
        fi
        # A relocated Performance session is unrelated only with a private,
        # matching registry pointer. Missing/stale evidence never permits a skip.
        if read_record "$session/lock-registry" && [[ $prior != "$registry" && $prior_mode == performance ]]; then
            foreign=$prior
            if read_record "$session/lock-project" && [[ $prior_mode == performance ]] &&
                expected=$(resolve_scope "$prior"; printf '%s' "$registry") && [[ $expected == "$foreign" ]] &&
                [[ -d $foreign && ! -L $foreign && -O $foreign && $(stat -c %a -- "$foreign") == 700 ]] &&
                read_record "$foreign/${session##*/}" && [[ $prior -ef $session && $prior_mode == performance ]]; then
                continue
            fi
        fi
        # Completion publishes status before retiring its registry pointer.
        completed "$session" && continue
        reject 'Prior harness completion is unresolved; refusing to launch.'
    done
done < "$directory/legacy.tmp"
rm -f -- "$directory/legacy.tmp"
if [[ -n $registry ]]; then
    # The pointer outlives a killed supervisor, so losing a lock is not mistaken
    # for completion. Only a validated terminal session can retire this record.
    # Publish complete records atomically: normal builds scan under shared locks.
    record_tmp=$(mktemp "$registry/.pending-XXXXXXXX")
    printf '%s\0%s\0' "$run_path" "$admission_mode" > "$record_tmp"
    mv -T --no-clobber -- "$record_tmp" "$registry/run-$5"
    [[ ! -e $record_tmp ]] ||
        reject 'Duplicate worktree run ID; refusing to launch.'
    registry_record="$registry/run-$5"
fi
if [[ $admission_mode == isolated ]]; then
    [[ -n $git_directory ]] || reject 'Isolated execution requires a source Git worktree.'
    # The source lease is held before reading HEAD or creating any checkout.
    # Copy only committed objects, not dirty files, hooks, credentials or remotes.
    base=$(git -C "$source_project" rev-parse --verify 'HEAD^{commit}') || reject 'Source has no base commit.'
    if [[ -n $isolated_new ]]; then
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c init.templateDir= init -q . || reject 'Cannot initialize isolated checkout.'
        # A GitHub attachment uses a shallow immutable source; propagate its
        # shallow boundary while copying only Git objects, not its config.
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null -c protocol.file.allow=always fetch -q --no-tags --update-shallow "$source_project" "$base" || reject 'Cannot copy source commit.'
        # Never let source-controlled content overwrite harness metadata.
        reserved=$(git ls-tree --name-only "$base" -- .spec-runs .spec-isolated .spec-isolated-source .spec-isolated-source.tmp) || reject 'Cannot inspect source tree.'
        [[ -z $reserved ]] || reject 'Source tracks reserved execution paths.'
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null checkout -q --detach "$base" || reject 'Cannot check out source commit.'
        printf '%s\0%s\0%s\0' "$source_project" "$git_directory" "$base" > .spec-isolated-source.tmp
        mv -T -- .spec-isolated-source.tmp .spec-isolated-source
    else
        [[ -f .spec-isolated-source && ! -L .spec-isolated-source && -O .spec-isolated-source && $(stat -c %a .spec-isolated-source) == 600 && $(stat -c %h .spec-isolated-source) == 1 && $(stat -c %s .spec-isolated-source) -le 16384 ]] || reject 'Checkout setup is incomplete or unsafe; no automatic repair.'
        {
            IFS= read -r -d '' bound_source && IFS= read -r -d '' bound_git && IFS= read -r -d '' bound_base &&
            ! IFS= read -r -d '' trailing && [[ -z $trailing && $bound_source == "$source_project" && $bound_git == "$git_directory" && $bound_base == "$base" ]]
        } < .spec-isolated-source || reject 'Source binding or base changed; start a new reviewed cycle.'
        [[ -d .git && ! -L .git && -O .git && $(git rev-parse --show-toplevel) == "$(pwd -P)" ]] || reject 'Isolated checkout identity changed.'
        [[ -n $task_binding || $(git rev-parse --verify HEAD) == "$base" ]] || reject 'Isolated checkout HEAD changed.'
    fi
    if [[ -n $task_binding ]]; then
        [[ -n $task_helper && -n $maintenance_record ]] || reject 'Recursive task requires retained protocol and source owner.'
        python3 -I -B -c 'import json,sys; ns={"__name__":"task_protocol"}; exec(sys.argv[1],ns); ns["setup"](sys.argv[2],json.loads(sys.argv[3]),sys.argv[4])' "$task_helper" "$PWD" "$task_binding" "$5" || reject 'Retained task setup/reconciliation failed.'
        # These workflows include one-shot commits and publication. Never
        # automatically transfer an interrupted action to a new session.
        export SPEC_BUILD_NO_ROLLOVER=1 SPEC_BUILD_RECURSIVE=1
    else
        [[ ! -e $registry/retained-$checkout_id && ! -L $registry/retained-$checkout_id && ! -e .spec-runs/task-v1.json && ! -L .spec-runs/task-v1.json ]] || reject 'Retained checkout requires recursive launch protocol.'
    fi
fi
# Retain ordinary completed runs for seven days; keep full optimization reports.
# Never prune a running supervisor.
if [[ -z $task_binding ]]; then
find "$runs" -mindepth 2 -maxdepth 2 -name status -type f -mmin +10080 -printf '%h\0' |
    while IFS= read -r -d '' expired; do
        [[ ! -e "$expired/report.jsonl" ]] || continue
        [[ -z $registry || ( ! -e "$registry/${expired##*/}" && ! -L "$registry/${expired##*/}" ) ]] || continue
        rm -rf -- "$expired"
    done
fi
head -c "$2" > "$directory/snapshot.md"
[[ $(wc -c < "$directory/snapshot.md") -eq "$2" ]] || { echo '[remote] incomplete snapshot' >&2; exit 125; }
if [[ $mode == optimize ]]; then
    mkdir -p -- "$HOME/projects"
    config_parent=$(cd -- "$HOME/projects" && pwd -P)
    config_file=$(mktemp -- "$config_parent/spec-optimization.XXXXXXXX.optim")
    head -c "$config_bytes" > "$config_file"
    [[ $(wc -c < "$config_file") -eq "$config_bytes" ]] || reject 'incomplete optimization config'
    # Retain the unique upload after launch so reports reference the actual input.
    export SPEC_OPTIM_CONFIG="$config_file"
fi
if [[ $mode == repository-save ]]; then
    [[ -n $repository_probe ]] || exit 125
    timeout --kill-after=1s 10s bash --noprofile --norc -c "$repository_probe" -- "$PWD" require-dirty 9<&- >> "$directory/$log" 2>&1 || exit 125
fi
if (( profile_bytes > 0 )); then
    [[ -n ${12:-} ]] || reject 'Missing execution provider setup.'
    head -c "$profile_bytes" > "$directory/execution-profile.json"
    [[ $(wc -c < "$directory/execution-profile.json") -eq "$profile_bytes" ]] || reject 'Incomplete execution profile.'
    printf '%s' "${12}" > "$directory/provider-setup.bash"
    export SPEC_EXECUTION_PROFILE="$destination/execution-profile.json"
fi
if (( handoff_bytes > 0 )); then
    head -c "$handoff_bytes" > "$directory/handoff.json"
    [[ $(wc -c < "$directory/handoff.json") -eq "$handoff_bytes" ]] || reject 'Incomplete builder handoff.'
    python3 -I -c '
import json, sys
def unique(items):
    value = {}
    for key, item in items:
        if key in value:
            raise ValueError()
        value[key] = item
    return value
try:
    with open(sys.argv[1], "rb") as source:
        value = json.loads(source.read().decode("utf-8"), object_pairs_hook=unique)
    if (not isinstance(value, dict) or set(value) != {"version", "stage", "report"}
            or type(value["version"]) is not int or value["version"] != 1 or value["stage"] != "builder"
            or not isinstance(value["report"], str) or not value["report"].strip()
            or len(value["report"].encode("utf-8")) > 120 * 1024):
        raise ValueError()
except (OSError, ValueError, TypeError, RecursionError):
    sys.exit(125)
' "$directory/handoff.json" || reject 'Invalid original builder handoff.'
fi
if (( original_snapshot_bytes > 0 )); then
    head -c "$original_snapshot_bytes" > "$directory/original-snapshot.md"
    [[ $(wc -c < "$directory/original-snapshot.md") -eq "$original_snapshot_bytes" ]] || reject 'Incomplete original snapshot.'
fi
publish || reject 'Cannot publish admitted run directory.'
# Ignore HUP before fork, and redirect every SSH descriptor before detaching.
# Ownership transfers before launch so an attachment signal cannot delete live input.
if [[ $mode == build && $stage == builder && -z $session_id ]]; then
    # Record the actual launch identity, not a growing log's modification time.
    printf '%s\0%s\0%s\0%s\0' "$PWD" build "$name" "$directory/$log" > "$directory/invocation"
fi
trap '' HUP
launched=1
setsid flock --exclusive --nonblock --close "$directory/lease" bash --noprofile --norc -c "$4" -- "$directory" "$3" "$log" "$mode" "$repository_probe" "$registry_record" "$stage" </dev/null >/dev/null 2>&1 &
# The detached supervisor owns the lock now; attachment backpressure must not retain it.
exec 9<&-
trap 'exit 125' HUP
# Control must not wait for log writes (or the session notice) to reach SSH.
attachment=$$
(
    trap - EXIT HUP INT TERM
    # Timed reads also retire this reader if the attachment is killed outright.
    while kill -0 "$attachment" 2>/dev/null && [[ ! -f "$directory/status" ]]; do
        if IFS= read -r -t 0.2 -n 1 control; then
            [[ "$control" == C ]] || break
            : > "$directory/cancel"
        else
            result=$?
            (( result > 128 )) || break
        fi
    done
    [[ -f "$directory/status" ]] || kill -TERM "$attachment" 2>/dev/null || true
) <&0 >/dev/null 2>&1 &
reader=$!
printf '[remote] session: %s (%s, status; no hangup, EOF detaches)\n' "$directory" "$log" >&2
offset=0
while :; do
    finished=
    [[ ! -f "$directory/status" ]] || finished=1
    size=$(stat -c %s "$directory/$log")
    if (( size > offset )); then
        dd if="$directory/$log" iflag=skip_bytes,count_bytes skip="$offset" count="$((size-offset))" status=none
        offset=$size
    fi
    if [[ -n "$finished" ]]; then
        exit "$(cat "$directory/status")"
    fi
    sleep 0.2
done
