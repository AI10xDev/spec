# Detached owner of the snapshot, build group, log, and final status.
set -eu
umask 077
directory=$1
mode=${4:-build}
registry_record=${6:-}
pid=
logger=
result=125
cleanup() {
    trap - EXIT INT TERM
    if [[ -n "$pid" ]]; then
        if [[ $mode == optimize ]] && kill -0 "$pid" 2>/dev/null; then
            # Let the optimizer flush its interrupted report before reaping the group.
            kill -TERM -- "-$pid" 2>/dev/null || true
            for ((attempt=0; attempt<50; attempt++)); do
                kill -0 "$pid" 2>/dev/null || break
                sleep 0.1
            done
        fi
        kill -KILL -- "-$pid" 2>/dev/null || true
        kill -KILL "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    fi
    if [[ -n "$logger" ]]; then
        # A child that escaped the build group must not hold status publication
        # hostage by retaining the output pipe. Ordinary buffered output drains first.
        for ((attempt=0; attempt<100; attempt++)); do
            kill -0 "$logger" 2>/dev/null || break
            sleep 0.01
        done
        kill -KILL -- "-$logger" 2>/dev/null || true
        kill -KILL "$logger" 2>/dev/null || true
        wait "$logger" 2>/dev/null || true
    fi
    rm -f -- "$directory/snapshot.md" "$directory/original-snapshot.md" "$directory/pipe" "$directory/ready" "$directory/cancel"
    rm -f -- "$directory/execution-profile.json" "$directory/provider-setup.bash"
    printf '%s\n' "$result" > "$directory/status.tmp" &&
        mv -T -- "$directory/status.tmp" "$directory/status" || return
    [[ -z $registry_record ]] || rm -f -- "$registry_record"
}
trap cleanup EXIT
trap '' HUP
trap 'exit 125' INT TERM
mkfifo "$directory/pipe"
# Builds keep the first 8 MiB of agent output, then drain without breaking the pipe.
# Optimization output must keep streaming through final metrics.
# Only the supervisor retains the repository lock, never escaped build descendants.
log_command='stdbuf -o0 head -c 8388608; cat >/dev/null'
[[ $mode != optimize ]] || log_command='cat'
if [[ -n ${SPEC_EXECUTION_PROFILE:-} ]]; then
    # Keep secrets out of retained/live logs even if an engine prints its config.
    log_command='exec bash --noprofile --norc "${SPEC_EXECUTION_PROFILE%/*}/provider-setup.bash" redact "$1"'
fi
# Both writers append so agent output cannot overwrite supervisor keep-alives.
setsid bash --noprofile --norc -c "$log_command" -- "$mode" 9<&- < "$directory/pipe" >> "$directory/$3" &
logger=$!
setsid bash --noprofile --norc -c "$2" -- "$directory/snapshot.md" "$directory/ready" "${4:-build}" "${5:-}" "${7:-}" 9<&- </dev/null > "$directory/pipe" 2>&1 &
pid=$!
SECONDS=0
# setsid must establish the group before cancellation can kill it.
while [[ ! -f "$directory/ready" ]] && kill -0 "$pid" 2>/dev/null; do
    if (( SECONDS >= 10 )); then
        kill -KILL "$pid" 2>/dev/null || true
        exit 125
    fi
    sleep 0.01
done
keep_alive_interval=60
next_keep_alive=$((SECONDS + keep_alive_interval))
while kill -0 "$pid" 2>/dev/null; do
    if [[ -f "$directory/cancel" ]]; then
        result=130
        exit "$result"
    fi
    if (( SECONDS >= next_keep_alive )); then
        # Bypass the capped agent pipe without blocking cancellation on its readers.
        printf '\n[remote] keep-alive: %s still running (%ss elapsed); no supervisor deadline; runner/tool limits still apply.\n' "$mode" "$SECONDS" >> "$directory/$3"
        next_keep_alive=$((SECONDS + keep_alive_interval))
    fi
    sleep 0.1
done
set +e
wait "$pid"
result=$?
exit "$result"
