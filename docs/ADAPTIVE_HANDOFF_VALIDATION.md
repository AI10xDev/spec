# Adaptive handoff validation — 2026-12-03

## Implementation reviewed

- `backend/src/handoff.rs`: strict final-report assessment parser, conservative
  decisions, private immutable launch intent, report/snapshot binding, durable
  claim, revocation, recovery and backend worker dispatch.
- `backend/src/workflow.rs`, `main.rs`, `queued_builds.rs`: shared readiness and
  existing manual admission, explicit adaptive requests, captured queue mode,
  authenticated pause, Stop/save/feedback revocation and fresh Integrator launch.
- `backend/src/remote-alias.bash`: controlled assessment instructions without
  changing the external `spec-workflow-v1` envelope or permission/question flags.
- `frontend/src/handoff.tsx`, `handoff.css`, `main.tsx`, `tabs.ts`: visible launch
  mode/disclosure, manual fallback, needs-input and pause/child states, background
  child association and preservation of terminal disk-log snapshots.

No deployment, external engine changes, model switching or persistent grants.
Existing unrelated `frontend/planning/` files were not part of the feature.

## Actual checks

| Check | Result |
| --- | --- |
| `cargo build --locked` | Passed |
| `cargo test --locked -- --test-threads=1` | 356 passed: 336 main tests and 20 integration tests |
| `cargo clippy --locked --all-targets -- -D warnings` | Passed |
| Scoped `rustfmt --check` on changed Rust files | Passed |
| `bash -n` on alias/build/supervisor/session adapters | Passed |
| `bun run typecheck` | Passed |
| `bun run test:unit` | 287 passed, 16 files |
| `bun run build` | Passed |
| Playwright continuation, execution, active-runs, editor-chat, workspace, settings and computeruse suites | 239 passed |
| `git diff --check` | Passed |

Rust fixture invocations unset inherited `SPEC_WORKFLOW_RUNNER`. Browser execution
fixtures use a local fake SSH client and staged runner, not a live model provider.
The real Rust server worker/browser acceptance test verifies exactly one fresh
Integrator, distinct engine-session ID, identical saved snapshot and handoff,
explicit adaptive authorization, no `/approve` request and no browser dialog.
The fixture assessment is fabricated test data, **not evidence of real risk
classification quality or actual model implementation correctness**.

New cases cover invalid/duplicate/fenced/quoted/partial assessment sections,
wrong schemas/types/enums/versions, UTF-8/list/depth limits, run/snapshot/workspace
binding, manual/legacy/needs-input fallback, queued mode capture, manual-worker
races, double dispatch, restart, unknown claims, unsafe storage, changed reports,
save/pause/Stop/queue revocation, feedback defaulting to manual, background-tab
association, mobile widths (320/390px), pause failures and terminal-log preservation.
Existing workflow/recovery/queue/remote/memory and separate-workflow tests remain
in the full Rust suite.

## Failures encountered and resolved

- Initial claim handling blocked the established explicit manual retry after a
  proven local SSH spawn failure. That safe manual path was restored; adaptive
  claims never automatically retry.
- Initial API additions changed unrelated null serialization assertions. Absent
  handoff metadata is now omitted; legacy queued entries explicitly expose manual
  mode. Existing request fixtures now choose Review plan first where confirmation
  is the behavior under test.
- A new backend assertion expected the local startup banner to survive remote-log
  recovery. Recovery intentionally replaces that banner; the test now verifies
  the durable authorization source and exact transported artifacts instead.
- New adaptive post-completion polling could replace a newer explicit disk-log
  snapshot with the bounded backend cache. Fixed and covered by a deterministic
  browser regression; the complete selected 239-test run passed afterward.
- The isolated Rust toolchain initially lacked rustfmt/Clippy. Installed those
  components there, applied eight local collapsible-if suggestions, and reran
  strict Clippy and formatting successfully.

## Limits

No live installed-runner/provider smoke, real-model classifier evaluation,
production deployment, exhaustive power-loss/fsync fault injection or external
benchmark was performed. Browser suites outside the seven named files were not
rerun. At-most-once claims intentionally favor no automatic retry over liveness
when launch outcome is uncertain. Model assessment does not sandbox shell tools;
use OS/container/IAM isolation for hard boundaries. Read
[SUPERVISED_BUILDS.md](SUPERVISED_BUILDS.md) before enabling execution.
