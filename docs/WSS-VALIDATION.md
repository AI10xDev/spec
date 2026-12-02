# Local WSS validation — 2026-12-02

Implementation worktree: `research-sources/spec-wss`, branch `feat/wss-execution`,
based on `a7a544f`. No commit, push or deployment was performed by this sweep.
The saved spec snapshot and prior handoffs were not rewritten.

## Checks actually run

| Check | Result |
| --- | --- |
| `cargo test --locked --quiet` | 328 unit tests + 20 integration tests passed (348 total). |
| `cargo clippy --locked --all-targets -- -D warnings` | Passed. |
| `cargo build --locked` | Debug backend built; subsequent locked test builds include the latest Rust changes. |
| `rustfmt --edition 2024 --config skip_children=true --check src/events.rs src/transport.rs src/remote.rs` | Passed; scoped, not a whole-repository formatting claim. |
| `bun run build` | TypeScript check and production Vite bundle passed. |
| `bun run test:unit` | 259 tests passed, including stream authentication/replay/stale-event tests. |
| Playwright execution, continuation, active-runs, settings, workspace and WSS suites | 186 tests passed. The older execution suite explicitly tests its HTTP polling contract; the WSS suite uses real sockets and TLS, not mocked output. |
| `python -B -m unittest discover -s backend/src -p wss_test.py -v` | 10 tests passed, including real TLS bridge/Rust API fixtures with an explicitly fake staged runner. |
| Final focused Playwright WSS rerun | Both tests passed after the early-cancel bridge repair. |
| `bash -n run.sh`, Git tracked-diff whitespace checks | Passed. |

The local toolchain was Rust 1.96.0, Bun 1.3.14 and Python 3.12.3. Rust was absent
from PATH initially; a workspace-local toolchain and isolated Python environment
were installed. Runtime/test Python dependencies are pinned separately.

## Evidence covered

- Trusted TLS succeeds; unknown CA and wrong hostname fail; redirect is rejected.
- VM auth failure and browser Origin/Host rejection; no browser data before first
  frame authentication; invalid/oversized frames; one-use, expired and origin-bound
  tickets; bounded socket/ticket admission.
- WSS default and explicit preference persistence. Unconfigured WSS never invokes
  SSH; editor-only mode disables both adapters. Existing transport identities stay
  available across a preference switch/restart.
- Actual VM helper output reaches the real browser through the Rust socket relay,
  including stdout, stderr and UTF-8. Drafts and narrow layout remain usable.
- Same-stage feedback; explicit fresh Integrator dispatch; duplicate approval
  rejected; durable results remain distinct from logs. Existing workflow regression
  tests cover unchanged-spec, missing-report, queue, identity and profile guards.
- Duplicate/conflicting launch IDs do not execute twice, including a reservation
  reopened after restart. No automatic relaunch after missing retained state.
- Killing bridge and backend leaves the detached fake job recoverable; Stop reaches
  the owned job after restart. Retained reads and missing-state cache labeling work.
- Early cancellation bytes are not swallowed by upload buffering, and control is
  kept open long enough to receive authoritative terminal status.
- Repository and no-match project-search reads use fixed helpers; arbitrary RPC,
  helper-source/executable uploads, mismatched workspace and disabled computeruse
  requests fail closed. Both configured SSH and PATH SSH are fail/count sentinels;
  WSS acceptance fixtures assert zero calls.

## Failures found and repaired

Initial compiler checks caught a JSON-macro syntax error and an incorrect socket
close call. Clippy caught an unused test response. The first full Rust runs exposed
changed capability-response expectations, identity-mismatch status regressions,
and a test unintentionally discovering the host's real installed workflow runner;
these were repaired without weakening workflow admission assertions.

The first 186-test browser sweep had 30 failures: legacy polling fixtures were
receiving new socket tickets and Settings mocks omitted the independent execution
endpoint. Fixtures now explicitly declare their contract; all 186 passed on rerun.
The real-WSS browser tests passed throughout. The final additional early-cancel
fixture found premature attachment EOF (125 before terminal cancellation); keeping
control open after the cancellation byte fixed it. All 10 bridge tests and both
real-WSS browser tests passed after that repair.

Two file-edit helper invocations initially used the wrong working-directory prefix
and made no changes; they were rerun with corrected workspace-relative paths.
One patch-format attempt was rejected before modification and was resubmitted.
These failed tool operations are not counted as implementation or test successes.

## Not established

No live Azure VM, production DNS/TLS proxy, deployed coordinator, live model,
GPU inference, paid project-search, Optimize/Performance run or desktop callback
was exercised. No production soak/load test or exhaustive fragmented-frame,
slow-reader/flood and every possible reservation/spawn crash-window matrix was run.
Bounds and lifecycle safeguards are implemented, but the tests above must not be
represented as those broader deployment proofs. Existing missing remote logs
cannot be recreated by this transport. See [deployment and limits](WSS.md).
