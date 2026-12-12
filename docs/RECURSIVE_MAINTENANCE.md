# Recursive Performance — local batches, not live activation

Performance captures the focused editor document **once at click time** and opens a
compact separate window. Click **Performance** again to focus it. If popups are blocked,
use the same controls inline; **Show Performance here** or closing the browser window
also returns the controls to the workspace without losing the current review. Keep the
workspace open: it owns the connection and closes the popup on exit.

The Recursive performance dialog shows the saved name/revision, configured execution
source, scope, limits and commit-only disclosure. Changing tabs does not retarget it.
Dirty/empty/missing saved text blocks drafting; after saving, use **Close Performance**
and reopen to capture a new revision. Backend draft and approval checks reject stale
saved revisions.

Opening/closing only reads state; neither launches nor approves work. Existing legacy
maintenance remains separately available. Its review switches cannot authorize or
renew recursive batches. Ordinary general chat remains read-only and unchanged.

## Approve one exact batch

1. Focus and save the spec. Open Performance.
2. Review up to eight coverage areas. Supply an explicit commit author name/email;
   these become command-local Git metadata, not global Git configuration. No author
   identity is guessed from GitHub, credentials or the host user.
3. **Review recursive batch** creates a durable draft after a read-only source-base
   check. It does not launch a model. The draft binds source identity/base, saved spec,
   scope, author, task checkout and a client-generated UUID.
4. **Approve & run** consumes that exact draft/version. It authorizes at most **ten
   reserved cycles or sixty elapsed minutes**, whichever first. A cycle includes its
   Builder, any eligible Integrator, validation and commit settlement. Verification
   sweeps consume cycles. Duplicate/stale approvals do not renew authority.

A backend worker drives only explicitly approved recursive batches every two seconds,
through the existing serialized maintenance tick gate. Building the application does
not activate a batch, install a system scheduler or approve legacy review switches.
The existing conservative Builder-to-Integrator assessment gate remains unchanged.
Generated prompts require Astra, no delegation and the normal one-time tool reviews.
Missing inputs and scope/risk expansion are not answered automatically.

Deadlines revoke new admission and request cancellation/reconciliation. They are not
hard provider-token/dollar limits or guarantees of instantaneous remote termination.
Usage remains unknown, not zero. Restart does not reset elapsed time or reservations;
clock regression relative to the last checkpoint pauses the batch.

## Evidence and feedback

Each cycle receives the unchanged saved spec, bounded ledger and persisted feedback.
Critical, moderate and improvement hypotheses use stable IDs, claims, dispositions
(open/resolved/rejected) and evidence references. Old unresolved hypotheses cannot be
removed by omitting them in a later report. Scope coverage is checked against the
exact approved area list. Failed validation, unanswered questions, missing/malformed
reports, unexpected artifacts and unavailable tools block admission, not exhaustion.

Both stage prompts request a strict unfenced `SPEC_RECURSIVE_REPORT_V1` JSON record.
It binds the cycle ID, ledger revision and task HEAD. Changes must name the exact
artifact paths and resolve an evidence-backed hypothesis. The backend independently
inspects the artifact, but test observations and hypothesis dispositions remain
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
deadlines; expiry is not server cancellation. Late responses cannot overwrite Cancel.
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
scope/spec/source/base, keeping cumulative HEAD and ledger. A changed scope or binding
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
- `POST /api/maintenance/recursive/draft`: exact draft UUID/version/spec/scope/author.
- `POST /api/maintenance/recursive/approve`: draft UUID/version.
- `POST /api/maintenance/recursive/feedback`: batch UUID/version/message UUID/text,
  optional `scope_change`.
- `POST /api/maintenance/recursive/cancel`: exact batch/draft UUID, including unknown
  pending drafts. No stale version is required to revoke that specific batch.
- Existing `GET /api/maintenance/sessions` exposes additive `session.batch` state.

Local fixture commands (no real providers or GitHub):

```sh
cd frontend
bun run typecheck
bun run test:unit
bun run build
bunx --no-install playwright test e2e/recursive-performance.spec.ts
cd ../backend
cargo test --locked --offline recursive_ -- --test-threads=1
cd ..
python3 -B scripts/test-recursive-task.py
python3 -B scripts/test-maintenance.py
python3 -B scripts/check-performance-archive.py
```

Runtime use requires the configured execution host, its staged runner, normal
coordinator review and operator approval of a specific batch. No live-runtime,
provider-cost, deployment or publication validation is implied by fixture passes.
