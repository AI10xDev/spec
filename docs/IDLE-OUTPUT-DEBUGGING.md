# Progress/logs freeze after inactivity

## Findings

Progress and logs share the browser's `/api/runs/:id` polling response. Previously,
a request that stayed pending after sleep or a network interruption prevented the
next poll from being scheduled. Returning to the tab refreshed capabilities, but
did not restart output polling. A browser test holding one output response pending
reproduced the frozen logs on focus return before the fix.

The SSH client already uses `ServerAliveInterval=15` and
`ServerAliveCountMax=2`. Local fixture tests confirmed that the detached supervisor
survives EOF, SIGHUP, and loss of its attachment, continues emitting keepalives,
and retains output for recovery. An SSH exit 255 remains unresolved until a remote
status read confirms completion. No SSH settings were changed.

These are controlled browser and local SSH-stand-in tests, not a live network
trace. The long-running supervisor test advances its elapsed-time counter rather
than waiting two hours. The browser tests simulate a stalled response and resume
events; they do not suspend the operating system. A live SSH/network fault is
still possible independently of the reproduced polling bug.

## Recovery behavior

- Browser focus, visible-tab return, page restore, and online events restart
  output, saved-queue, repository, and local-callback status polling.
- Obsolete polls are aborted and their results ignored. Resume events are
  coalesced to avoid duplicate bursts.
- Workspace API reads, including response-body consumption, have a 60-second
  deadline. This allows sequential backend SSH recovery probes to finish while
  preventing an indefinite pending read.
- Failed output reads preserve cached logs, mark the connection unavailable, and
  retry. A successful poll updates both the log and progress display.
- Mutations are not automatically retried. Recovery does not itself launch,
  approve, or cancel runs; existing explicitly authorized queue behavior is
  unchanged. Editor contents and explicit disk-log reads remain protected.

## Validation

Run with Bun on `PATH`, from a shell without live provider/SSH configuration:

```sh
cd backend
cargo build --locked
cargo test recovery_tests
cargo test ssh_exit_255_remains_recoverable_until_nohup_confirms_completion
cargo test detached_builds_keep_alive_after_two_hours_and_disconnect_until_cancelled
cargo test disconnected_completion_retains_private_bounded_log_and_reaps_leftover_children
cargo test restart_recovers_running_and_disconnected_completed_runs_without_relaunch
cargo test output_log_distinguishes_transport_255_from_authoritative_remote_255
cd ../frontend
bun run build
bun x --bun vitest run src
bun x --bun playwright test e2e/continuation.spec.ts e2e/execution.spec.ts
```

Validated: 20 selected backend tests, 270 frontend unit tests, and 110 browser
tests. Five new browser cases cover each resume event and the read deadline,
including cached-log preservation, progress recovery, stale-response protection,
and absence of mutation requests. Four unit tests cover deadline cancellation,
owner cancellation, and cleanup.

For a live incident, use **Load nohup output** on the same spec rather than
**Save & run**. If it succeeds while the display was frozen, the remote log is
available and the browser/attachment path needs investigation. If it reports SSH
exit 255, inspect its connection/authentication/host-key diagnostic and restore
access before retrying. Neither a frozen display nor exit 255 proves that remote
execution stopped. Load the rebuilt frontend by reloading the browser; preserve
unsaved edits first.
