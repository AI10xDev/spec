# Development Workflows

Use Spec as a short feedback loop: describe a bounded change, run it in a prepared
checkout, inspect evidence, and decide what happens next. It is not an autonomous
release gate. A green CLI exit, full progress bar, or confident agent summary
does not establish correctness.

Ordinary builds use two stages: Builder exploration/planning, then a fresh
Integrator after either an eligible **Auto when safe** assessment or explicit
**Approve & implement** in **Review plan first** mode. The mode is visible before
Save & run; automatic mode avoids a redundant confirmation, not the assessment
or fresh-session boundary. Builder is not read-only: preliminary unit/smoke-test
edits and experiments are allowed, but it never implements end-to-end itself.
Risk classification is a model judgment, not a sandbox or correctness guarantee. See [staged builds](SUPERVISED_BUILDS.md)
for the execution-host setup, model requirements and policy boundaries.

## Write An Executable Spec

Use one file per coherent change. Include the target repository, current behavior,
desired behavior, constraints, acceptance criteria, and exact validation commands.
Give the agent observable outcomes rather than instructions such as "make it
production ready." Use `##` headings: a single leading `# ` has a special
completion meaning in this app.

For example, adapt this template to a real checkout and its actual test commands:

```text
## Target and problem
Work in /home/user/project/storefront on branch fix/cart-quantity.
Entering zero as a cart quantity currently removes the line without confirmation.

## Requirements
Reject quantities below one and show an inline error beside the quantity field.
Preserve the previous quantity and cart total after invalid input.
Cover keyboard submission and the narrow-screen layout.

## Constraints
Follow the existing form components and validation patterns.
Do not change pricing rules, dependencies, or unrelated files.
Do not commit, push, deploy, or call production services.

## Validation
Find the repository's documented test commands before editing.
Builder: explore, plan, and add/run preliminary unit or smoke tests and experiments.
Report evidence and blockers; do not implement the feature end-to-end yet.
After explicit approval, Integrator: implement the fix and make the regression pass.
Run the relevant suite and typecheck; report exact commands and results for each stage.
If a check cannot run, state the blocker rather than claiming it passed.

## Handoff
Summarize changed files, validation evidence, remaining risks, and next steps.
```

For an established repository, replace discovery with its exact commands, such as
`npm run test -- cart` only if that repository actually supports that invocation.
For a migration, specify compatibility and rollback requirements. For a refactor,
state which observable behavior must remain unchanged.

## Mark Only Verified Work Complete

Press `/` on a requirement line to add/remove its `# ` completion marker; Alt+/
inserts a literal slash. A completed line stays as context but is not a pending
implementation request. Removing the marker explicitly reopens it.

```text
## Cart validation
# Reject quantities below one and show an inline error.
Add a regression test for keyboard submission.
```

Only the first requirement above is complete. The heading does not complete the
section. Hashes in fenced/indented code and inline text remain code/text. Do not
mark a requirement complete just because the run exited successfully: check the
diff and tests first. Initial builds and follow-ups instruct the agent to review
relevant prior `.out` outputs and reconcile them against current source/tests;
logs are evidence, not authoritative implementation state.

## Choose The Right Action

| Goal | Action and effect |
| --- | --- |
| Preserve the current spec | **Save** or Ctrl/Cmd+S; active edited sheets also autosave. No build starts. |
| Explore newly written requirements | Choose **Auto when safe** or **Review plan first**, then **Save & run** or Ctrl/Cmd+Enter; saves/uploads an immutable Builder snapshot. Auto may implement eligible work without another dialog; manual confirms first. |
| Ask a read-only question | **Session chat**; separate AI conversation with spec/output context, no tools, not the build engine session. |
| Revise a successful Builder's plan | **Send & revise builder** or **Use recommended & revise builder**; resumes that Builder session, never approves integration. |
| Authorize end-to-end implementation | **Approve & implement**; submits `POST /api/runs/{id}/approve` with `{}` for the latest successful Builder's validated report and starts a fresh Integrator. |
| Give a successful Integrator a next action | **Send & continue** or **Use recommended & continue**; resumes that Integrator within approved scope, not editor changes. |
| Schedule same-stage feedback while a build runs | **Queue follow-up**; waits for confirmed success, never approves integration. Keep the browser page open for delivery. |
| Queue revised editor requirements | **Save & run** during an eligible active build; persists a fixed snapshot and explicitly selected handoff mode for a fresh Builder after confirmed success. Legacy queue entries remain manual. |
| Inspect a disconnected run | **Load nohup output** or **Active runs**; reads status/output, does not relaunch. |
| Create focused commits | **Save repo changes**, when available; explicitly confirms an agent-driven commit workflow, not a push or deployment. |

Feedback uses Enter to submit and Shift+Enter for a newline. One queued message
per run lives only in browser memory; it is not live stdin and cannot immediately
steer a running agent. Failure, cancellation, replacement, or ambiguous delivery
can pause it. Review the run before resubmitting to avoid duplicate work.
The saved-editor queue is separate: it survives browser/server restarts and later
autosaves do not change its snapshot. Only a queue entry explicitly submitted as
adaptive can authorize its own later eligible handoff. Sending Builder feedback
pauses adaptive handoff before delivery; a revised Builder requires manual review.

Continuation requires the latest confirmed successful staged build, a durable
validated report, captured engine session metadata, and the same remote
configuration. It stays in the same stage/session. Editor edits are **never
included automatically** in continuation. Use a new Save & run after resolving
the previous run if the edited spec itself must become the new input.

The original snapshot, stage, validated report and approved handoff are persisted
in private run records. The **Builder report** or **Integrator report** is displayed
separately from the truncated runtime log. Report validation does not verify its
claims. Approval uses the original snapshot and the selected Builder handoff, not
unsent feedback or autosaved editor changes; Integrator follow-ups keep that same
approved handoff. The server rejects approval when saved spec content differs
from the original snapshot or that Builder has a pending saved-build queue entry.
These are backend checks, not just UI restrictions. Resolve drafts/queued revisions
before approval and obtain a new Builder report for changed requirements. Legacy
runs without staged metadata need a new Builder.

Builder uses Astra 6.2 and Integrator uses Sol 6.2. The optional read-only
Astra 6.2 supervisor gives nonblocking advice. The
runner automatically approves permitted tool requests once, not globally always.
Read/edit are allowed; `task`, `external_directory`, `glob` and `grep` are denied.
Runtime questions, even recommended options, are not autoanswered: the agent must
report questions/options/blockers for a later user feedback sweep. Host policy
lists guide the models, not enforce a sandbox or a model-mediated approval gate.

## Daily Feature Or Bug-Fix Loop

1. Prepare a branch and dependencies in the **remote** project checkout. Confirm
   its starting `git status`; do not let an agent overwrite someone else's work.
2. Write a small spec with the failing case, acceptance criteria, and tests. Save
   it, then use Save & run after reading the execution warning.
3. Inspect the Builder report and preliminary remote diff/checks. Revise its plan
   or answer reported questions with same-stage feedback as needed. The task bar
   counts the executing actor's todos, not verified requirements; optional supervisor
   advice does not affect that percentage. Keep-alives mean process liveness.
4. In Auto when safe, an eligible report starts one fresh Integrator automatically.
   Higher-risk/unsupported cases offer **Review & implement**; missing input needs
   an answer and revised Builder. In Review plan first, explicitly **Approve &
   implement**. Pause pending automation or stop the linked Integrator once started.
   Drafts alone cannot stop server work; saved changes revoke pending handoff.
5. Inspect the Integrator report and actual remote diff, and run the project's
   tests. For UI changes, check desktop/mobile layouts and key failure states.
6. Ask a focused Integrator follow-up for a missing test or repair. Once verified,
   mark only the satisfied requirements complete and retain unresolved work as pending.
7. Commit/review using your normal Git workflow. Save repo changes can make focused
   commits with the spec as context; it is not authorized to push, amend, reset,
   or bypass hooks. Review the resulting commit before opening a PR or deploying.

For unfamiliar code, start with a **read-only investigation spec**: explicitly
request no edits, the relevant source paths, a reproduction, and a proposed fix.
If implementation is later wanted, write those requirements and obtain a new
Builder report before **Approve & implement**. A no-edits request is a workflow
instruction, not a read-only sandbox; the Builder normally permits
preliminary test edits and experiments. The backend's explicit stage transition
does not sandbox the tools within either stage.

## Teams And Parallel Work

The server and saved AI profile are single-user resources, not a team permission
system. Collaborate through reviewed specs, branches, commits, and CI rather than
sharing the server token. Keep versioned spec text separate from private logs,
credentials, and `.spec-output/` records.

Up to 16 active/unresolved spec runs are admitted, with one per filename, but
different filenames do **not** isolate code changes. Use separate checkouts and
appropriately configured server instances when work must not share a worktree.
Coordinate expensive GPU jobs and shared databases explicitly. Repository saving,
legacy Optimization, and remote locks add further concurrency restrictions.
Performance has separate lifecycle controls, not permission to race another job
against the same project files.

Keep specs and logs concise enough to inspect. Builds accept up to 120 KiB of
input; the browser retains only a bounded output tail. A full specification of
your whole product is usually less useful than a narrow, verifiable increment.
Do not include credentials, customer data, or production access in task text.

## Recover Before Retrying

Closing the browser or stopping the local server normally leaves an uploaded
remote build running. Reconnect with the new token, open the saved spec, and load
its output. Use **Active runs** to inspect a blocking run even if its spec tab is
not open. **Stop run** requests cancellation; a broken connection may prevent
confirmation.

An SSH attachment exit 255, missing directory, or absent status is not a verified
failure or success. Restore access to the original host/workspace and inspect it.
**Browse retained runs** can show another historical log but does not relink the
active run, clear its guard, or enable continuation. Never fabricate a `status`
file or delete recovery records merely to bypass an unresolved-run guard.

## Measure Performance Honestly

The **Performance** button runs the already-built Gemma RL workflow in an
explicitly selected remote project through a fresh builder session. It is not a
generic benchmark button or the standalone distillation pipeline. Supply an
existing implementation and its real prerequisites; missing data/models/builds
must be reported rather than replaced with synthetic results. Project search is
explicit and model-assisted; it sends bounded directory names/paths, not contents.
See [Performance](../PERFORMANCE.md).

For general iterative optimization, use the separate
[Optimization CLI/API](../OPTIMIZE.md) with real objectives and fixed measurements.
For example, optimizing API latency should use the same representative workload,
hardware, warm-up policy, and a read-only measurement command on every iteration.
Include a correctness/regression gate so a faster wrong answer is not success.
Keep evaluator code and held-out data outside the agent's permitted edit scope;
instructions alone do not enforce isolation.

The optimizer stops on measured stability, not a model's assertion. A plateau is
not an upper bound, global optimum, or proof of positive improvement. Noisy or
continually improving objectives can run indefinitely: there is no overall runtime
or iteration cap. Monitor cost, storage, and real progress, and cancel explicitly
when appropriate. Provider/tool timeouts do not constitute a total job budget.

Use [Analytics](ANALYTICS.md) to inspect supported `.out` metrics and optional
validated `.eval` checks. Preserve the measurement command, environment, commit,
dataset identity, and raw evidence needed to reproduce a claim. A chart does not
verify run completion, correctness, generalization, or production readiness.
