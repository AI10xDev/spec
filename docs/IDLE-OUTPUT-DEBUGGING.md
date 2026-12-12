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
- The maximized output window also forwards its resume events to the workspace.
  Its own visibility and timer are used, so a hidden opener does not suppress
  recovery. Opening the popup triggers a read refresh too. These listeners are
  removed when the popup is closed or restored.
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
# Run separately under Bun so every test file reports a completed result.
for file in src/*.test.ts src/*.test.tsx; do
  bun x --bun vitest run "$file" || exit
done
bun x --bun playwright test e2e/continuation.spec.ts e2e/execution.spec.ts
```

Initial validation: 20 selected backend tests, 270 reported frontend unit tests,
and 110 browser tests. Five browser cases cover each resume event and the read deadline,
including cached-log preservation, progress recovery, stale-response protection,
and absence of mutation requests. Four unit tests cover deadline cancellation,
owner cancellation, and cleanup.

## Follow-up diagnostics (2026-12-07)

The user identified the **main browser workspace**, not the output popup, as the
affected view. Follow-up checks distinguish those paths:

- The inspected running server on loopback port 4780 served the earlier read
  deadline/resume fix. This verifies the served assets, not the JavaScript
  already loaded in an existing browser tab.
- Its configured backend SSH hop was `opencode@127.0.0.1`. A read-only probe with
  the backend's SSH keepalive/host-key options printed markers before and after
  40 seconds without output, exited 0, and produced no stderr. This is not a
  long-duration or client-to-server/tunnel test.
- That server's configured editor workspace had no `.spec-output` run records,
  so the specific reported live run could not be inspected. No active build was
  cancelled and the running server was not restarted.
- A new main-workspace browser test uses a real isolated Rust server and remote
  supervisor. It hides/offlines the browser, terminates only the fixture's SSH
  attachment, and injects `Broken pipe` with exit 255. It verifies the remote log
  advances while disconnected, then verifies progress/log recovery, completion,
  an unchanged editor and unsent feedback, and exactly one build launch. It
  passed; the reported main-workspace freeze was not reproduced with current code.
- A separate popup-only gap **was** reproduced before the follow-up fix: popup
  focus/visibility events did not restart a stalled read owned by the hidden
  workspace. Three new browser tests now cover popup focus, visibility return,
  and online recovery. Seven unit tests cover wake-event handling and cleanup.

Follow-up validation passed: 114 browser tests, 298 frontend unit tests across
18 individually run files, frontend typecheck/build, and the two targeted backend
tests for SSH exit-255 recovery and detached-supervisor keepalives. Running all
Vitest files together under the installed Bun runtime returned before every file
reported, so the per-file loop above was used to verify the complete unit suite.

## Reserved Integrator handoff recovery

The additional report included **“Implementation launch reserved durably. Check
the linked Integrator for actual results.”** This is handoff metadata, not an
SSH error or a progress report. Targeted tests exposed two further issues:

1. The Integrator's handoff view inherited its Builder's `durable_launch_claim`
   reason, despite having status `implementation` and no further child link. It
   told users already viewing the Integrator to look for another link. The API
   now reports `implementation_run`, and the frontend also translates older
   backend responses into “This is the linked Integrator.”
2. A completed Builder with a reserved child and `unknown` launch status fell
   out of the polling set. Even focus/resume did not restart recovery. This state
   can occur between durable claim and child registration, or remain unresolved
   after an interrupted launch. A browser regression reproduced stale Builder
   logs after resume even when the reserved Integrator had become readable.

The UI now continues **read-only** recovery of reserved child IDs regardless of
whether the parent currently calls the launch `started` or `unknown`. Missing
children and transient errors preserve cached Builder logs and retry status
reads, never approval or execution. A successful child response must match both
the reserved ID and spec name; mismatched responses report an error and do not
replace the displayed run. Only the corresponding recovery warning is cleared
after a successful read. A permanently missing child remains unresolved: polling
does not invent completion, recreate a run, or bypass the durable claim.

Validation: 118 browser tests, 301 frontend unit tests (per-file runs), and all
10 backend adaptive-workflow tests passed, including the no-relaunch test for an
interrupted claim. Frontend typecheck/build and the debug backend build passed.
Changed Rust files pass `rustfmt --check`; repository-wide `cargo fmt --check`
still reports pre-existing formatting differences in unrelated files. The live
backend was not restarted; the rebuilt UI is compatible with its old reason.

## Runner deadline evidence

The next report supplied this runner summary (session identifier omitted):

```text
Integrator outcome=aborted reportedTokens=174922 usage=unresolved error=Run deadline exceeded
```

Read-only inspection of the installed runner found its overall execution timer:
`setTimeout(() => fail(new Error("Run deadline exceeded")), policy.runTimeoutMs)`.
At inspection time, both the repository policy snapshot and the execution user's
trusted `~/projects/Agent.md` contained `runTimeoutMs: 3600000` (one hour) and
`maxTokens: null`. This explains the reported failure class; it does not establish
what policy a particular earlier invocation loaded. The supplied message does
not report an SSH disconnect, and `reportedTokens=174922` does not mean a token
limit was hit. Unresolved usage is incomplete and can undercount provider usage.

Two feedback improvements follow from this evidence:

- Supervisor keepalives now say **“no supervisor deadline; runner/tool limits
  still apply”** instead of the misleading “no execution timeout.” Process
  liveness still is not model progress. The embedded script change requires a
  rebuilt/restarted SSH-launching backend for future supervisors; existing
  supervisors keep their original wording.
- The output panel explains recognized Builder/Integrator deadline-abort
  summaries, preserves concurrent SSH diagnostics, and distinguishes runner
  failure from still-unconfirmed remote harness completion. It does not alter
  run state from log text or infer a particular configured timeout. It ignores
  incomplete summaries, prose/code examples, the wrong stage, and advisory-actor
  output; confirmed success is not overturned by a log hint.

No runtime policy was changed, no retained session claim was removed, and the
aborted run was not relaunched. The next action is to inspect partial work and
the final remote status; a host-owner decision is required to change the trusted
deadline before an explicitly authorized new attempt. Recovery reads alone are
safe to retry. See [runner deadline guidance](SUPERVISED_BUILDS.md#diagnosing-a-runner-deadline-abort).

A local SSH-stand-in test emits the supplied failure shape and exits 1 without a
validated Integrator result. It verifies failed status, the deadline diagnostic,
disabled continuation, and reload/log-read recovery without another launch. It
does not invoke a provider, wait an actual hour, or change production limits.
Unit tests cover deadline recognition and its false-positive/status guards;
existing accelerated supervisor tests verify liveness beyond two hours while
checking the corrected wording.

Deadline-diagnostic validation passed: 119 browser tests, 313 frontend unit tests
run per file, frontend typecheck/build, shell syntax validation, debug backend
build, and the two accelerated long-running supervisor tests. The live backend
and trusted host policy were not restarted or modified.

For a live incident, use **Load nohup output** on the same spec rather than
**Save & run**. If it succeeds while the display was frozen, the remote log is
available and the browser/attachment path needs investigation. If it reports SSH
exit 255, inspect its connection/authentication/host-key diagnostic and restore
access before retrying. Neither a frozen display nor exit 255 proves that remote
execution stopped. Load the rebuilt frontend by reloading the browser; preserve
unsaved edits first.

If the main workspace still freezes after loading the rebuilt frontend, record
the status badge, whether the browser can load `/api/config`, and the result of
**Load nohup output** for the same run. In browser developer tools, note whether
`/api/runs/:id` requests are absent, pending, failing, or succeeding with unchanged
output. Those distinguish browser scheduling, client/server connectivity, and
backend/SSH log delivery. Do not share authorization headers, token-bearing URLs,
or unredacted HAR files.
