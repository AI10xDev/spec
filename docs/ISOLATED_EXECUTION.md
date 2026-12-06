# Source-bound isolated execution

## Current integration status

The later [maintenance integration](MAINTENANCE.md) adds persistent Performance
switches, exact per-milestone supervised publication review, canonical-source
whole-session reservations, stopped-reservation recovery and inert scheduler templates.
Activation and real-host lifecycle/publication validation have not occurred.
The original sweep report below is historical; its statements about an unchanged
Performance panel and pending session/publication work describe that earlier sweep.

## Original isolation sweep

This is the execution-protocol repair for the continuous-maintenance handoff, **not the continuous-agent feature or a deployment**. No cron entry or service is installed. The Performance panel remains unchanged. Recurring sessions, independent bug/performance switches, durable scheduler claims and exact milestone-publication review still need their own integration.

## Opt-in API

`POST /api/isolated-runs` uses the existing authenticated API and saved-document contract:

```json
{"name":"review.md","revision":"<saved-document-sha256>","handoff_mode":"manual"}
```

It returns the usual `{ "id": "<run-uuid>" }`. It starts a supervised **Builder**, not an unsupervised optimizer or repository-save operation. `adaptive` is also supported, with the unchanged low-risk assessment gates. Enabling adaptive handoff does not grant publication approval.

The source is explicitly the server's configured `SPEC_SSH_TARGET` / `SPEC_SSH_WORKSPACE`. The source must be a Git worktree with a committed HEAD. No repository, account or remote ref is inferred from the spec text, and setup does not fetch from GitHub. The local source commit is copied into a new private checkout at:

```text
<SPEC_SSH_WORKSPACE>/.spec-isolated/<server-generated-checkout-uuid>
```

Only committed source objects are fetched from the local source worktree. Dirty files, untracked files, source Git configuration, remotes and hooks are not copied. Checkout initialization disables Git templates and global/system Git configuration. The clone has no configured remote and is detached at the captured source HEAD. Normal supervised execution still uses the execution host's trusted runner/credentials; **this is file separation and harness coordination, not a sandbox or credential isolation**.

Do not launch this endpoint merely to test connectivity: it submits a real model workload on the configured host. Use fake-runner tests for local validation.

## Durable identity and recovery

Jobs have an optional, versioned `isolated` record containing the source configuration digest and checkout UUID. They retain `remote_identity` for the effective checkout. This record contains no tokens, key material, arbitrary checkout path or replacement SSH destination. Existing job records without it retain their old behavior.

A single resolver derives the effective Remote from the currently configured source and the stored binding. A changed host, key path, SSH binary path or source workspace fails closed. The application never silently sends an old child's Stop to a new source or restores credentials from persisted job data.

The binding is used for:

- active-run recovery and explicit cancellation after backend restart;
- terminal log and stage-result lookup;
- continuation session lookup and launch;
- explicit and eligible adaptive Builder-to-Integrator handoffs;
- retained report selection and analytics for a known run ID.

Continuations and Integrators inherit the same checkout. The launcher revalidates its source manifest, the source base and checkout HEAD before reuse. Source advancement, incomplete initialization, missing metadata or unsafe paths reject execution rather than reconstructing or rebasing a reviewed checkout. Lookup and cancellation also reject replaced checkout/parent symlinks. A missing child remains unresolved, not successful.

Retained browsing lists the latest associated checkout only; explicit known historical IDs resolve their own persisted checkout. It is not a cross-checkout discovery index. The ordinary replacement-build queue rejects isolated parents rather than dropping their binding. A future maintenance queue must define its own cycle/revision semantics.

## Admission and crash behavior

Ordinary builds keep their existing shared worktree lock and can still overlap one another. Isolated work acquires an **exclusive lock on the original source's canonical worktree registry**, not merely the new clone's Git directory. This coordinates with ordinary builds, repository save and optimization, including callers using a sibling directory or source symlink.

The source registry records the isolated child's exact run path with kind `isolated`. This durable pointer precedes setup and workload execution. The supervisor inherits the source lock; workload descendants do not. SSH detachment does not release the supervisor's lock or imply cancellation. Terminal status must publish before the pointer is removed. A lost lock with a missing/unknown child remains a blocker, so a crash cannot be treated as proof of completion. Existing launchers that do not recognize `isolated` also reject the unknown record rather than overlap it.

The backend additionally rejects conflicting admission while any isolated job is active or unresolved. Stop first uses the existing durable revocation path, then sends cancellation to the saved checkout. Cancellation failure remains visible and does not clear the blocker.

The lease covers **one active stage**, not an entire multi-stage maintenance session or milestone review. Between stages, the base is revalidated on the next launch. Future session-level admission must reserve a source while a milestone awaits review and prevent duplicate scheduler submissions. This endpoint is not a durable cron tick or an idempotent session API.

## Artifacts and limits

`.spec-isolated/` is private task storage. It is excluded from the repository-status probe and repository-save instructions, and ignored by this repository. Other source repositories must likewise keep task artifacts out of manual commits. There is no automatic checkout deletion; retain unresolved work until reconciled, and remove only explicitly identified finished task checkouts during operator cleanup. Existing per-run log retention still applies.

No push, issue creation, commit automation, new global tool grants, cumulative session budgets or changes to the retired Performance routes were added. Before continuous-agent activation, implement and validate the separate session/publication state machines and configure the exact host/user, source, repository and ref.

## Validation

`backend/src/isolated_workflow_tests.rs` uses temporary Git repositories and the real embedded transport scripts with a fake SSH executable and fake staged runner. It does not use a real SSH server or model provider. Tests cover:

- legacy records, version/UUID/digest validation and changed configuration;
- private committed-only checkout creation without modifying source dirty files;
- restart/log/continuation/approval identity and historical analytics;
- adaptive checkout-bound assessment and ordinary queue rejection;
- explicit Stop after detachment/restart and conflicting backend admission;
- source-lock exclusion in both directions through sibling directories;
- durable orphan registry blocking after lock loss;
- unsafe setup, source advancement, symlink aliases/replacement and incomplete initialization;
- excluding private checkouts from repository-status dirty detection.

Sweep validation: 330 backend unit tests and 21 integration tests passed with `cargo test --locked --offline -- --test-threads=2` (10 new isolated-execution tests). See the execution workspace's `isolated-execution-rust-verified.log`. Earlier attempts exposed a disk-constrained linker failure, three compatibility regressions in HTTP status/error behavior, and a test fixture that discovered a host-installed runner; these were corrected before the passing run. The missing-runner fixture now selects an explicitly absent executable rather than searching the host PATH.

Additional checks passed: production `cargo check --locked --offline`, formatting of the affected Rust entry points/modules, frontend TypeScript checking, all 287 frontend unit tests, shell syntax checks, `git diff --check`, and the archive verifier (43 archived files unchanged). Frontend unit evidence is in `isolated-execution-frontend.log` in the execution workspace. An initial full-suite command hit its 120-second tool timeout; the final full suite completed with a 300-second tool deadline. Only reproducible backend package/incremental build artifacts were removed to recover disk space.

No browser suite or frontend production build ran in this sweep (there are no UI changes). Real remote lifecycle, provider behavior and cron/systemd persistence have not been validated by these fixtures.
