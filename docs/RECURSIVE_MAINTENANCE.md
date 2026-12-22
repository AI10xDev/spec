# Recursive Performance — local batches, not live activation

Performance opens a compact separate window. Its default target is a trusted public
GitHub repository, such as `https://github.com/ai10xdev/spec`. No saved spec or
open editor tab is needed. Click **Performance** again to focus it. If popups are blocked,
use the same controls inline; **Show Performance here** or closing the browser window
also returns the controls to the workspace without losing the current review. Keep the
workspace open: it owns the connection and closes the popup on exit.

**Cycle output** is directly below batch progress, above the setup and feedback
forms. It follows the newest cycle by default and puts the latest stage first.
Use **Output cycle** to revisit a settled or stopped cycle’s Builder, Integrator,
and commit logs and report. Each log is a bounded tail; older batches created
before cycle history was indexed may only show their last retained run.
Closing or reopening the popup has no effect on the batch.

If an approved batch is waiting behind active or unresolved runs, the output
area shows why no new cycle has started. Check those runs in **Active runs**.
For a mismatched SSH configuration, restore the original host and workspace
to check completion. A missing connection is not proof that a run stopped.

For a pinned GitHub batch, detached ordinary builds from a different SSH
configuration do not block the backend's repository conflict check. Their
records and unresolved status stay in **Active runs** and still count toward
the backend's overall 16-run limit. Attached work, builds matching the
configured or pinned location, and isolated, save or optimization runs are
not skipped. A different key or host alias can still resolve to the same
checkout: the execution host must acquire the canonical source lease and
pass its own registry checks before a stage starts. Saved-spec and legacy
workflows retain their existing conflict checks.

To use the previous saved-spec workflow, explicitly choose **Captured saved spec**.
Performance captures the focused document once, when opening. Changing tabs does
not retarget it or the GitHub target. Dirty/empty/missing saved text blocks a
saved-spec draft; save, close and reopen to capture the new revision.

Opening/closing only reads state; neither launches nor approves work. Existing legacy
maintenance remains separately available. Its review switches cannot authorize or
renew recursive batches. An unresolved legacy mutation blocks new recursive writes;
an unresolved recursive mutation blocks legacy updates. Exact-ID recursive
cancellation is the recovery action for a pending recursive write, not a legacy Stop
or approval. Ordinary general chat remains read-only and unchanged.

## Approve one exact batch

1. Open **Performance** and paste the root HTTPS GitHub repository URL.
   Branch, file and issue links, embedded credentials and other hosts are not
   accepted. Private repositories are not supported by this flow.
2. Review up to eight coverage areas. Supply an explicit commit author name/email;
   these become command-local Git metadata, not global Git configuration. No author
   identity is guessed from GitHub, credentials or the host user.
3. **Review recursive batch** reads the default branch's HEAD from GitHub on the
   configured execution host. It does not fetch a checkout or launch a model.
   The durable draft binds the repository URL and exact commit (or the configured
   source and saved revision), scope, author, task checkout and a client-generated UUID.
4. **Approve & run** consumes that exact draft/version. It authorizes at most **ten
   reserved cycles or sixty elapsed minutes**, whichever first. A cycle includes its
   Builder, any eligible Integrator, validation and commit settlement. Verification
   sweeps consume cycles. Duplicate/stale approvals do not renew authority.

A backend worker drives only explicitly approved recursive batches every two seconds,
through the existing serialized maintenance tick gate. Building the application does
not activate a batch, install a system scheduler or approve legacy review switches.
For GitHub targets, the host fetches only the reviewed commit into a private source
cache under `SPEC_SSH_WORKSPACE/.spec-isolated/github/` after approval, then runs in
an isolated task checkout. It never retargets to a later default-branch commit. The
fetch uses HTTPS without Git credentials or submodule recursion; no editor file is
created or associated with the run. Only attach repositories you trust the execution
host and its agent to inspect and run checks in; this is not a sandbox.
The existing conservative Builder-to-Integrator assessment gate remains unchanged.
The coordinator uses Astra for Builder and Sol for Integrator, with no delegation
and the normal one-time tool reviews.
Missing inputs and scope/risk expansion are not answered automatically.

Deadlines revoke new admission and request cancellation/reconciliation. They are not
hard provider-token/dollar limits or guarantees of instantaneous remote termination.
Usage remains unknown, not zero. Restart does not reset elapsed time or reservations;
clock regression relative to the last checkpoint pauses the batch.

## Evidence and feedback

Each cycle receives the approved target (including the unchanged saved spec when
applicable), the evidence ledger, and persisted feedback. It performs one bounded
increment, not the whole batch: an honestly partial report can settle a cycle
without counting toward scoped exhaustion. Prior run IDs, logs and commit plans
are not replayed into each prompt.
Critical, moderate and improvement hypotheses use stable IDs, claims, dispositions
(open/resolved/rejected) and evidence references. Old unresolved hypotheses cannot be
removed by omitting them in a later report. Scope coverage is checked against the
exact approved area list. Failed validation, unanswered questions, missing/malformed
reports, unexpected artifacts and unavailable tools block admission, not exhaustion.

Both stage prompts request a strict unfenced `SPEC_RECURSIVE_REPORT_V1` JSON record.
It binds the cycle ID, ledger revision and task HEAD. The Builder reports checks
and findings, not planned changes in `files`. A proposed fix that requires review
pauses with its report instead of launching another Builder. The eligible
Integrator must report the exact artifact file set, in any order and without
duplicates, and resolve an evidence-backed hypothesis. The backend independently
inspects the patch, but test observations and hypothesis dispositions remain
**unverified agent claims**, not machine-attested correctness or performance evidence.
No benchmark improvement is inferred from a process exit or a summary.

The feedback form acknowledges only persisted messages, with IDs and boundary-use
status. Messages do not grant approval or reset the budget. **Changes scope** cancels
admission so a new draft can be reviewed. Feedback arriving mid-cycle resets the clean
streak and is included in a subsequent cycle. The queue is bounded at 32 messages;
full queues fail visibly without discarding existing messages.

Scoped exhaustion requires complete evidence-backed coverage, no open hypotheses,
and **two consecutive complete clean verification sweeps** at the current task HEAD.
New findings, feedback and committed changes reset the streak. This is exhaustion
within the reviewed scope, not proof that no bugs exist.

If two consecutive cycles produce neither a clean verification sweep nor new
progress (completed coverage, a new finding, or a changed disposition), the
batch stops as **stalled**. Rewording evidence alone does not count as progress.
Partial reports keep previously completed coverage at the same HEAD; a committed
change clears it for verification at the new HEAD. A stall retains the reports
and is not exhaustion or a completed fix.

`Session rollover depth limit reached` is an execution-host stop **inside a stage**,
not the ten-cycle limit. A failed stage without a valid report blocks the batch
instead of starting another cycle or inferring missing evidence. If the limit is
premature for the workload, ask the execution-host owner to raise the trusted
policy's `sessionRollover.maxDepth` to 10; this leaves its cumulative-token and
run-time caps unchanged. New invocations load that policy; an active run retains
its original limit. If another cap is reached, inspect the popup output and retained
work, then review a narrower batch if appropriate. No browser action changes or
bypasses the [trusted runner policy](SUPERVISED_BUILDS.md#bounded-session-rollover).

## Cumulative local commits only

Validated Integrator patches cause a **distinct supervised commit-only invocation**.
Its server-generated envelope is not a low-risk Builder assessment. The exact plan
binds batch/session/generation, source/spec identities, evidence hash, expected task
HEAD, intended files, author and deadline. Normal per-command review still applies.

The fixed `maintenance-task.py` helper uses only local Git plumbing and a temporary
index. It refuses changed artifacts, unsupported modes, unsafe paths, known secret-like
content, symlinks, excessive files/content, changed config/base/ref and empty commits.
Those checks are defense in depth, not a complete secret detector. Only explicit
manifest file contents enter the tree. There are no credential helpers, GitHub calls,
pushes, hooks, filters, global Git configuration changes or source-branch updates.

Commits accumulate on `refs/heads/spec-maintenance/<session-id>` inside the isolated
repository. Source base stays immutable and separate from evolving task HEAD. An
fsynced intent records deterministic commit inputs/OID before creating the commit
object and performing an expected-old-OID ref update. Duplicate invocations are not
replayed. Post-ref crashes can be reconciled from the journal/ref/tree and settled
on a subsequent owned setup without generating a duplicate commit. An unresolved
pre-ref intent deliberately blocks; it is not automatically retried or deleted.

## Cancellation, retention and renewal

**Cancel recursive batch** persists an exact-ID tombstone before cancellation I/O.
It remains available while a draft response is hung, even before a server session
exists. A late draft with that ID cannot create a batch. Admission and restart recovery
also check the tombstone if a crash happened before the session revocation checkpoint.
Scope-changing feedback and session revocation are persisted in one checkpoint. Responses have 30-second UI
deadlines; expiry is not server cancellation. The browser tab settles the response
even if the Performance panel is closed. Late responses cannot overwrite Cancel.
An unclassified HTTP 502 also leaves the draft outcome unknown: cancel the exact
pending ID instead of submitting a new draft. A 502 with the app's
`recursive_draft_source_unavailable` code means source lookup failed before
admission; in that case a new explicit draft is safe.
The same-tab pending ID is retained across reload when browser storage is available;
if storage is unavailable, pending-ID recovery across reload is not guaranteed.

Cancellation preserves task work and distinguishes requested from confirmed stopping.
An already admitted commit may win a Stop race; reconcile and retain it, never claim
rollback. Ambiguous launch/commit outcomes remain blocked and are not replaced with
fresh IDs. Existing legacy unknown initial binding remains conservative; the new
batch tombstone protocol does not retrofit operation IDs to legacy PUT requests.

Recursive launch setup writes a source-side retention marker and a private task
manifest under the existing exclusive source lock. All owned run IDs are pinned
(up to 128). Recursive launch skips age-based pruning for the retained checkout;
whole-checkout clean retirement refuses the retention marker, even if malformed.
Thus old evidence cannot disappear while only committed source survives. Lease
release does not remove pins. Legacy original-base audit and cleanup semantics stay
unchanged. Partial/corrupt task setup fails closed instead of falling back to legacy
launch or cleanup. This is cooperative same-user ownership, **not a security sandbox**.

A new explicit draft/approval can renew a reconciled retained task with unchanged
scope/target/source/base, keeping cumulative HEAD and ledger. A changed scope or binding
creates a new isolated task while preserving/archive-recording the prior one. Historical
batch UUIDs cannot be reused. Stop/reconcile before renewal; it is not automatic.

Records are bounded (32 hypotheses, eight coverage areas, 32 KiB structured reports,
64 KiB task manifest, 128 retained run IDs, 256 KiB session record). Context overflow
blocks rather than truncates evidence. Existing free-space floors remain 256 MiB on
the backend and 1 GiB on the execution source. Capacity pauses never delete pinned
work. No automatic unpin/archive deletion is implemented: operators must preserve
these records or use a separately reviewed archival/retention-release procedure.

## API and offline validation

Authenticated endpoints:
- `POST /api/maintenance/recursive/draft`: draft UUID/version/scope/author and
  either `repository_url` or the saved `name` and `revision`.
- `POST /api/maintenance/recursive/approve`: draft UUID/version.
- `POST /api/maintenance/recursive/feedback`: batch UUID/version/message UUID/text,
  optional `scope_change`.
- `POST /api/maintenance/recursive/cancel`: exact batch/draft UUID, including unknown
  pending drafts. No stale version is required to revoke that specific batch.
- Existing `GET /api/maintenance/sessions` exposes additive `session.batch` state
  with cycle history, `cycle_output` for the current or latest cycle and
  `cycle_wait` when older work or the run limit blocks admission. The
  `skipped_unresolved_runs` count is disclosure, not a terminal status.
- `GET /api/maintenance/recursive/{batch}/cycles/{cycle}` reads a closed cycle's
  retained output in the current batch. It neither contacts SSH nor starts work.

Local fixture commands (no real providers or GitHub):

```sh
cd frontend
bun run typecheck
bun run test:unit
bun run build
cd ../backend
cargo build --locked --offline
cargo test --locked --offline recursive_ -- --test-threads=1
cd ../frontend
bunx --no-install playwright test e2e/recursive-performance.spec.ts e2e/repository-performance.spec.ts
cd ..
python3 -B scripts/test-recursive-task.py
python3 -B scripts/test-maintenance.py
python3 -B scripts/check-performance-archive.py
```

Runtime use requires the configured execution host, its staged runner, normal
coordinator review and operator approval of a specific batch. Set
`SPEC_TEST_PUBLIC_GITHUB=1` to run the opt-in Playwright smoke test against the
actual public `AI10xDev/spec` source; the test still uses fixture model stages,
does not execute repository code, and never publishes upstream.
