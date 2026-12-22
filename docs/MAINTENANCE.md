# Continuous maintenance — reviewed publication, not activated

This page covers the saved-spec review switches. To attach a GitHub repository
without a spec and run a bounded batch, see [Recursive Performance](RECURSIVE_MAINTENANCE.md).

Performance provides persistent bug/performance reviews and **separate, exact
milestone publication review**. Building the application does not install a service,
start a model workload, approve a publication or select a repository. Both switches
start Off. The recommended scheduler location is the **owning backend host/user**;
actual host/user/endpoint and initial source/spec must still be selected explicitly.

## Review cycles and Stop

Bind a saved spec to the backend's configured `SPEC_SSH_TARGET` / `SPEC_SSH_WORKSPACE`.
The Performance selector starts at **Select a saved spec…** and requires an explicit
saved workspace file choice. It never falls back to the focused editor tab. Choose
a saved file without navigating away from the editor. **Bind selected saved spec**
captures its saved revision and keeps both reviews Off; only then do the switches
enable that bound session.

The authenticated legacy `PUT /api/maintenance/sessions` API also supports
creating and enabling in one call: with no existing session, version `0` and
the exact saved name/revision are required. That compatibility path is not
used by the popup. `rebind: true` always requires both reviews Off and no owned
cycle; it cannot enable or retarget a running review.

Unsaved editor changes block binding that file. Failed/stale file lookups never
fall back silently to another selection. Lookups time out after 30 seconds; use
**Refresh saved selection** or choose another file. Refresh the saved selection after a
revision conflict. Changing tabs or the dropdown does not retarget an existing
session; Stop and reconcile it before explicitly rebinding while Off. Reopening the
panel resets the dropdown, not the bound session. Existing review switches and Stop
remain available without selecting a new spec.

Only committed source is copied into server-generated isolated checkouts; unrelated
source edits, source remotes/hooks and credentials are not copied. Unsaved editor
text is not uploaded implicitly. This is filesystem separation and cooperative
source ownership, **not a security sandbox against malicious same-user processes**.

An authenticated tick reserves a cycle UUID before submission, then acquires a
canonical-source lease before the isolated Builder starts. The existing conservative
adaptive assessment alone permits one fresh local Integrator. The bug prompt requires
reproduction/correctness evidence; the performance prompt requires comparable
before/after workload measurements and declared noise limits. Agent reports remain
unverified claims, not machine-attested correctness or benchmark results.

No-change cycles need a standalone `SPEC_MAINTENANCE_NO_CHANGE_V1` report claim plus
an independent Git audit of the checkout/base. They alternate enabled modes and wait
the configured gap (900 seconds by default; API range 60–86400). Errors back off to
at most one hour without allocating a replacement ID. There is no cumulative
session token/time budget or total-cycle cap. Usage remains unknown, not zero.

Stop and source/spec-invalidated cycles bypass that scheduling delay on the next
tick, including after backend restart. They request cancellation/reconciliation
without waiting for a previous one-hour retry backoff. Each tick remains bounded;
no new run is admitted by this exception, and ordinary enabled-work backoff and
new-cycle cooldown remain in force. An unavailable remote still means unconfirmed
cancellation, not a fabricated successful Stop.

The panel keeps status, Stop and Close ahead of source/binding guidance, including
on narrow screens; the remaining details scroll without covering the workspace.
Regular state polls are serialized: the next GET starts five seconds after the
previous read settles, not every five seconds regardless of latency. A read that exceeds
30 seconds is aborted, reports a stale-state warning and retries after the same
gap, even if the original request does not settle on abort. A failed read keeps
the old state visible but locks legacy controls until a fresh read succeeds.
Closing the panel with **Close Performance** or Escape aborts its read and clears
polling. Closing only the detached browser window moves the panel back to the
editor without resetting it. Writes invalidate older reads;
polling never retries a mutation or dispatches maintenance work.

Mutation responses also have a **30-second deadline**, including clients that fail
to settle on abort. Expiry releases the UI wait, not the server operation. Readback
resumes and **Operation outcome unknown** remains visible even if GET returns the
old state. Non-Stop mutations are disabled until a confirmed response resolves the
operation or a successful version-checked Stop revokes prior admission. Stop becomes
available after fresh readback; it is not automatically submitted. A conflict or lost
Stop response remains uncertain and requires another fresh read. The original
mutation is never automatically retried. A definitive pre-admission update rejection
(for example, HTTP 409 on enable or bind) triggers readback before the controls unlock;
it doesn't require a Stop or clear uncertainty from an earlier operation.

If the **first bind** lost its response and fresh readback finds no session,
**Recover pending binding** resets the selector without sending any mutation.
Choose a saved spec again to bind it explicitly. This does not cancel the original
request: a late first bind can only bind with both reviews Off, and only one
version-zero write can win. Check the displayed binding before enabling; if
readback already finds a session while the operation is still uncertain, use the
version-checked Stop instead. Other unknown operations do not get this reset.
If another client created a recursive batch in the meantime, the recovery Stop
also revokes that batch’s admission; the panel warns before you choose it.

An uncertainty marker survives panel closure and same-tab reload via session
storage (in-memory fallback when storage is blocked); it stores the recovery type,
not a spec, token or report. Closing the panel does not interrupt a pending
response: the browser tab still settles it, and reopening mid-write waits for
settlement before reading back. Reloading the browser tab while a write is pending
retains the recovery marker, not the in-flight response.
A confirmed Stop does not establish that an external publication failed or rolled
back: the separately persisted milestone still requires effect reconciliation.

A finding or patch pauses the source for review. Closing the panel only stops UI
polling. Turning Off persists generation revocation before cancellation I/O and
prevents new implementation/publication admission. Turning on the other mode does
not cancel the active mode. `stopping` is not proof of cancellation; an external
issue or push already in flight cannot be undone by Stop.

Private state uses existing owned, no-follow, bounded, 0600-file/0700-directory,
fsynced atomic storage. The session record has additive optional last-milestone
metadata; publication records have their own version and content fingerprint.

## Exact milestone review

After a durable completed cycle, the panel lets the operator prepare either:

- **Commit and non-force push:** requires a completed Integrator and a nonempty
  bounded source patch. No empty commits.
- **Sanitized GitHub issue:** uses the exact operator-supplied title/body, not an
  automatic dump of a private model report.

Repository (`AI10x/...` or `AI10xDev/...`), branch and expected GitHub login are explicit;
none is guessed from prose or the application's origin. The branch must already
exist at the reviewed source base. Private-data disclosure is **not** implied by
turning on a switch.

The proposal displays destination/action, source base, exact patch, file modes,
publication title/body, evidence and review fingerprint. Approval binds the session,
stop generation, configured-source identity, saved-spec revision, artifact contents,
evidence hash, target and action. The server checks the current artifact and evidence
again before consuming the approval. Stale or duplicate/concurrent approval cannot
create another publication invocation. Off, changed source/spec or a changed patch
invalidates admission. Rejection and Request changes authorize no external action.
Destination drafts are hidden while a proposal awaits review; request changes first.

Approval requires explicit confirmation that correctness/measurement evidence and
all displayed content/disclosure were reviewed. This is human validation, not an
assertion that the backend ran the benchmark itself. Security-sensitive or private
findings should remain local unless explicitly authorized for the exact destination.
Known secret-like content, sensitive paths, binary/large files, symlinks, submodules
and changed local Git configuration are refused by the bounded publication helper.
These checks are defense in depth, not a comprehensive secret detector.

### Supervision and one-shot effects

Approval starts one **fresh supervised Integrator**, with a server-generated exact
manifest in an immutable snapshot. Its handoff envelope explicitly identifies itself
as a reviewed publication manifest, **not a model-produced Builder assessment**.
It must invoke the fixed, hash-identified Python helper under normal coordinator
command review. No delegation, model switching, persistent grants, unsupervised
repository-save, rebase, source reset, deployment or force-push is authorized.

The backend's generic publication RPC supports only inspection/reconciliation. It
cannot execute the helper's publish operation. The helper's publication entry point
requires the explicit reviewed-publication invocation inside that supervised run.
The model's instruction following and the host coordinator remain part of the trust
boundary; this is not a sandbox against an agent or user with arbitrary same-user
filesystem/process authority.

`maintenance-publication.py` verifies live GitHub login/type, repository identity,
write access and remote branch base before external effects. GitHub CLI credentials
stay in the existing CLI/process environment; a command-local gh credential helper
supports Git HTTPS without global Git changes or token output.

A private, exclusive, fsynced intent precedes any Git or GitHub mutation. Commit
contents come from the reviewed manifest via a temporary index and Git plumbing,
not a broad worktree stage; later worktree edits cannot silently enter the commit.
The source worktree, deployed checkpoints and isolated checkout HEAD are not reset.
The commit SHA is durable before non-force push. Issue creation carries an exact
manifest marker; backend issue intent deduplication prevents re-approving the same
repository/login/branch/title/body in this backend. These records must be retained.

Publication invocations are terminal: the API/UI disallow continuation or reuse of
that approval, even after the source reservation is released. Neither runner success
nor its report establishes publication. Read-only reconciliation verifies the remote branch SHA or exact issue marker/title. Lost
responses remain uncertain, with no blind re-post or push retry. Missing/corrupt
journals, inaccessible GitHub or an issue outside the bounded recent-100 search
remain unresolved; do not delete intent or fabricate success to unblock them.

For a pushed commit, the next cycle waits until the configured source HEAD is the
verified published commit. **Source refresh is operator-owned**: advance it safely
through a separately reviewed operation; never reset dirty or running deployment
files. Once publication and source revision are confirmed, the lease is released
and the next tick uses a fresh checkout after the normal gap. An issue can resume
without advancing HEAD. Off sessions stay Off after reconciliation.

## Whole-session ownership, recovery and storage

A durable owner manifest and `run-*` pointer live in the source's canonical Git
`spec-harness` registry. Management acquires its exclusive flock. The pointer stays
unresolved across stage gaps and publication review, so old launchers also fail
closed instead of overlapping. New launchers admit only the owner's checkout.
Other backends, ordinary builds, save and optimizer stages cannot steal this lease.
There is no timeout-based lease stealing; partial/corrupt ownership is a blocker.

**Reconcile stopped reservation** requires both switches Off, session version checks,
the tick/admission gates, and source-side proof. An initial reservation with no durable
job can be released only if its checkout does not exist and no source child is
unresolved. Known completed non-publication runs can release ownership without
deleting retained patches. Partial child claims, active/unresolved children and
publication intents are not cleared by this recovery button. They need their actual
run/external-effect evidence. A missing record alone is never used to retry a run.

After a verified no-change cycle, pending adaptive admission is revoked before the
clean checkout is audited again and retired under the exclusive source lease.
Only that live owner's complete task checkout is deleted, using fd-based symlink-safe
removal. Remote run files inside it are retired too; bounded backend output/report
records remain available. Dirty, interrupted and published task checkouts are retained
for inspection, never automatically erased as though empty. There is no broad source
cleanup or unrelated artifact deletion.

Admission checks require at least **256 MiB free on backend storage** and **1 GiB on
the execution source**. These operational safety floors are not a session budget.
Historical backend records and retained nonempty checkouts still consume space;
capacity exhaustion pauses admission rather than pruning uncertain work. An operator
must review/archive those records and patches when needed. Cleanup interrupted
between remote deletion and the backend checkpoint may require stopped-reservation
reconciliation; it never just launches a replacement cycle.

## Separate recursive batches

The focused-editor [recursive workflow](RECURSIVE_MAINTENANCE.md) adds its own exact
batch draft/approval, evidence ledger, feedback and supervised local commit-only path.
It is separate from these legacy switches and exact external-publication controls.
Legacy settings and stored sessions gain no new authority. Recursive task checkout
retention protects its run history from seven-day pruning and whole-checkout retirement;
legacy original-base clean audits remain unchanged. Read the separate document for
batch limits, cancellation uncertainty, retention capacity and runtime prerequisites.

## Authenticated API

- `GET /api/maintenance/sessions`: state, source, usage-unknown, current/last milestone.
- `PUT /api/maintenance/sessions`: versioned modes, saved name/revision, interval, resume.
  An explicit `rebind: true` validates the saved document even while Off and requires
  both existing modes Off with no reserved cycle. It cannot combine Stop and retarget
  into one request. Ordinary Stop omits this flag and remains available after source
  or document removal. Initial bindings are always validated; a changed binding
  clears displayed report/run/milestone pointers but preserves historical records.
- `POST /api/maintenance/tick` with `{}`: only recurring cycle-submission path.
- `POST /api/maintenance/proposal`: session version, explicit repository/branch/login,
  action (`issue` or `commit_push`), title/body. Preparing does not publish.
- `POST /api/maintenance/review`: session version, exact review hash, decision
  (`approve`, `reject`, `request_changes`), validation and disclosure confirmations.
- `POST /api/maintenance/reconcile` with `{}`: read-only external-result verification.
- `POST /api/maintenance/recover-reservation`: session version; both modes must be Off.

GET/panel opening never dispatches. Backend restarts reconcile saved IDs; they do not
resubmit a claimed publication or replace an unknown cycle.

## Cron + systemd activation (not performed)

The supplied `scripts/maintenance-dispatch.py`, `spec-maintenance-dispatch.service.in`
and `spec-maintenance.cron.in` are inert. Cron checks once per minute by starting only
the oneshot **user** service; it never runs a competing agent loop or systemd timer.
Duplicate starts coalesce. Backend/user-bus failure has no unsupervised fallback.

On the explicitly selected owning backend host/user, after separate command review:

1. Keep switches Off. Confirm backend endpoint and source/spec. Install the dispatcher
   at a reviewed absolute path and replace `@DISPATCHER@` in the unit.
2. Provision an owned, unlinked regular 0600 JSON config outside repository/static
   roots, with exactly `backend_url` and `token`. Use the existing backend bearer
   token privately, never in argv, cron, unit contents, shell history, Git or reports.
3. Install only this user's unit, reload the user manager, and test an Off tick.
   Append only this task's line to the existing crontab; never replace other jobs.
4. Verify user-bus access from cron, backend availability, Stop, restart and then
   logout/reboot persistence. Lingering is not enabled automatically. A powered-off
   machine cannot run the scheduler.
5. Select the initial saved spec/source and explicit publication destination in the
   panel, then enable only the desired review modes. Approve each milestone separately.

A Unix username such as `root` is not a hostname or backend URL. Root is a privileged
account, not a reason to guess a VM, grant blanket permissions or install a system-wide
service instead. If root is the selected VM user, verify that host's root user-manager,
user bus, credentials and backend endpoint through separately reviewed operations.
Do not enable lingering, replace a root crontab or escalate the current local process
merely because that remote username was supplied. The current build does not change
the configured execution account; the UI displays the backend's configured source.

The dispatcher uses HTTPS or loopback HTTP, disables redirects/environment proxies,
keeps credentials in process memory and does not log backend bodies/private findings.
For removal, persist Off and confirm owned work stopped, remove only the matching
cron line and this user unit, then reload the user manager. Removing scheduler files
alone does not revoke work. Never delete unresolved records as an uninstall shortcut.

## Verification limits

Rust workflow tests exercise the real embedded transport with fake SSH/staged runners.
Python publication tests use temporary local Git repositories and fake GitHub APIs,
including exact/scoped commits, identity mismatch, branch advancement, duplicate and
uncertain issue/push outcomes and source refresh. Ownership tests cover a second
backend, unknown children, Off recovery and clean-only retirement. Browser fixtures
exercise exact review confirmations, rejection/revision, persisted modes, failure,
keyboard/focus and mobile layouts. These are not live model/GitHub publication or
systemd/cron/logout/reboot evidence. Actual activation remains blocked on selecting
the concrete host/user/endpoint and initial maintained source/spec/destination.
