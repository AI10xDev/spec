# Staged Supervised Builds

This describes the current staged implementation, not proof that an execution
host or an older tagged Spec release has been upgraded. Repository-save, Optimize
and Performance retain their separate behavior.

Executing-session continuation does not resume the advisory supervisor. The
coordinator keeps the same supervisor during an executing-session rollover,
but starts a fresh supervisor when the coordinator restarts. The runner does
not persist opaque provider reasoning for that restart path.

## Isolated source-bound runs

The opt-in authenticated `POST /api/isolated-runs` API uses these same staged
safeguards in a private checkout, with an exclusive lease on the original source
and durable checkout-bound recovery/Stop. See [Isolated execution](ISOLATED_EXECUTION.md)
for its contract, validation and limits. It does not enable recurring maintenance
or authorize milestone publication.

## Adaptive Handoff

The editor visibly defaults new launch intents to **Auto when safe**. **Save & run**
(or Ctrl/Cmd+Enter) saves and explicitly authorizes assessment plus one eligible
Builder-to-Integrator transition without a second confirmation. **Review plan
first** keeps the manual confirmation flow below. API requests omitting
`handoff_mode` and legacy records default to `manual`; no stored preference,
`SPEC_BUILD_AUTO`, prose or GET request creates automatic intent. Queued editor
launches capture their own `manual | adaptive` mode with the submitted revision.

The backend, not a browser effect, consumes the intent. Eligibility requires the
existing durable successful Builder admission checks plus a strict assessment in
the final validated report. The version-1 outer runner envelope is unchanged.
The application adapter asks the Builder for exactly one standalone
`SPEC_HANDOFF_ASSESSMENT_V1` / single-line JSON /
`END_SPEC_HANDOFF_ASSESSMENT_V1` section outside code fences. Only that private
validated final report is parsed, never a log tail, spec, memory report or supervisor
advice. The parser rejects extra/duplicate fields, duplicate or quoted/fenced
markers, partial sections, unknown enums/versions, NUL, oversized evidence and
run/snapshot mismatches. JSON is capped at 16 KiB; evidence lists at 32 strings
of 2048 bytes. Assessment version and policy are both 1. Workspace must match
the execution directory. The full report digest is pinned on decision.

A clear abstract behavior-level spec can qualify: repository inspection may
resolve routine implementation choices. Required evidence covers workspace,
bounded scope, observable acceptance, planned checks, observed inspection/checks,
defaults with reasons, reversibility and validation availability. Unknown or
contradictory dimensions fall back to review. An assessment explicitly marked
`needs_input` blocks both manual and automatic approval; revise the Builder with
the answer. A `ready` assessment with unresolved notes requires manual review
instead. Pending validation and the need for approval are not user questions.
Plan-only/read-only/ask-first instructions require review.
Publication, deployment, infrastructure, destructive data operations, migrations,
credentials/auth/permission changes, private data transfer, substantial toolchain
changes and additional paid workloads are excluded from low-risk eligibility.
This includes changes to the approval system itself. There is no automatic
release/push or recursive follow-up loop.

**The semantic risk assessment is an unverified Astra judgment, not enforceable
containment.** Deterministic code checks schema, binding, admission and claims;
it cannot prove that model statements are true or that implementation is safe.
Tools retain host-user authority. Normal model inference costs are disclosed on
the explicit run action. Real-model classification quality and live installed
runner behavior have not been established by mocked acceptance tests.

### Pause, revocation and crash recovery

Private `.spec-output/handoff-<builder-id>` records hold immutable requested mode,
snapshot/report digests, decision/reason, revocation, authorization source and one
reserved child ID. Records use the existing owned 0700 directory, 0600 regular
files, no-link checks and atomic fsynced writes. Manual and automatic admission
share the admission/files/jobs serialization; the durable claim and child record
precede launch. No network I/O occurs under files/jobs locks.

**Pause automatic handoff** calls authenticated
`POST /api/runs/{id}/handoff/pause` with `{}`. Pause and Stop durably revoke pending
intent before remote cancellation I/O. If the claim already won, the response
identifies the child; it does not pretend to prevent that launch. Load and stop
that Integrator. Saved content changes and replacement queues revoke pending
intent even if old text is later restored or the replacement is dismissed.
Unsent drafts/feedback cannot revoke server work, particularly offline. Sending
Builder feedback pauses first; the revised Builder defaults to manual review.

The independently running worker recovers existing intent across restart. GETs
never authorize or dispatch work. At-most-once dispatch can mean **no launch**
after a crash: a reserved child absent from storage is `unknown`, with no blind
retry. Inspect/recover the same child ID and remote artifacts before explicitly
starting a new workflow. A registered child's failed/unknown status must also be
inspected; `started` means registered, not implemented or tested. A proven local
SSH spawn failure permits an explicit *manual* retry; adaptive claims never retry.
Storage errors fail closed. Tool grants and runtime question handling are unchanged.

## Builder, Manual Approval, Integrator

1. **Save & run** uploads an immutable saved spec and starts a **Builder** sweep.
   It explores and plans, may edit preliminary unit/smoke tests and run
   experiments, and produces a concrete handoff. It is **not read-only**, but
   must not implement the feature end-to-end.
2. Review the **Builder report**, actual edits, checks, plan and blockers. Use
   **Send & revise builder** or **Use recommended & revise builder** for another
   sweep in the latest session of that Builder. Neither is approval to implement.
3. **Approve & implement** explicitly submits authenticated
   `POST /api/runs/{id}/approve` with `{}`. Only the latest successful Builder
   with a durable validated report and matching remote configuration is eligible.
   The server also requires saved spec content to match the original snapshot
   and no pending saved-build queue entry for that Builder.
   The backend starts a **fresh Integrator session** with the original saved
   snapshot and that approved Builder handoff, not current editor text or drafts.
4. The Integrator further explores and implements the approved work end-to-end,
   including integration and verification. **Send & continue** resumes that same
   Integrator session (or its latest rollover session). Every follow-up retains
   the original saved spec and approved handoff; feedback is separate from that
   snapshot and cannot authorize unrelated scope.

Saving, editing, feedback and recommended-choice continuations **never create
integration authorization**. An explicitly adaptive saved-editor queue entry
may authorize its own assessed handoff; it never inherits its parent's approval. Browser-memory queued feedback resumes the same stage
after confirmed success and needs the page open. Persisted queued editor snapshots
start fresh Builders after confirmed success and survive browser/server restarts.
The backend rejects changed/missing saved specs and pending (waiting) saved-build
queue entries at approval admission. The UI additionally requires resolving editor
changes, feedback drafts and queued revisions before approval; edited requirements
need a new Builder report. Approval never includes unsaved drafts.

## Durable Reports

Private local `.spec-output/` run records persist the stage, original snapshot,
validated result and, for Integrators, the approved Builder handoff. Each successful
stage writes a separate private remote `result.json` with this envelope:

```json
{"version":1,"stage":"builder","report":"Concrete handoff or stage report"}
```

Results use `builder` or `integrator`; handoffs must use `builder`. The report
comes from the executing actor's final settled step, never the supervisor's advice. The
nonempty report is limited to 120 KiB UTF-8. The backend checks the envelope, stage,
provenance, private storage and successful remote status before exposing it.
The UI displays the report separately from the capped/truncated runtime log, so
approval does not depend on finding a report in the visible log tail. Validation
checks the report's structure and origin, **not implementation correctness**.
Missing/invalid results cannot authorize approval or continuation; result transport
failures remain unresolved for recovery. Legacy runs without staged metadata need
a new Builder, not an inferred approval from old logs.

If the approval button says the Builder is still running after its output stops,
use **Refresh approval status** to check the remote log, completion status and
validated report without rerunning the spec. The editor also performs this check
after 30 seconds of unchanged running Builder output: a stalled SSH attachment
can otherwise keep serving a cached running status after remote completion. This
check never approves or relaunches work, and a genuinely running Builder or an
unavailable/invalid result remains blocked.

For a completed report that remains unapprovable after refresh, the server returns
an `approval_blocker` explanation from the same checks used at approval admission.
The editor displays the specific blocker instead of a generic eligibility message:
changed or unreadable saved spec, changed SSH configuration, queued revision,
stopped/superseded/already-claimed run, checkpoint/finalization problem, or unanswered
Builder input. Manual Builders can also need input, even without an adaptive
handoff status. Answer those questions using **Send & revise builder**; refreshing
does not answer them or authorize implementation. Rebuild/restart the backend and
reload the updated UI to receive these explanations; older servers still return
the generic fallback. No eligibility requirement is relaxed.

## Models, Tools And Questions

**Builder uses `azure/gpt-6.2-astra`; Integrator uses `azure/gpt-6.2-sol`.**
There is no execution-model fallback. Configure both models on the execution host
and clear any selected execution profile in Settings. Staged builds reject those profiles.

The optional read-only supervisor uses `azure/gpt-6.2-astra`. Its absence,
setup/provider errors, timeouts, malformed advice and block/fix verdicts do
not gate execution startup, tools or successful completion. The supervisor has only `read`
and its own session's `todowrite`; its interactive requests are rejected. It
maintains a separate advisory checklist, excluded from execution progress. There
is no model-mediated approval gate or forced review/fix loop. The detached Bash
supervisor still owns process lifecycle and logs; it is not the advisory model.

The executing actor may read and edit workspace files. Other permitted tool
requests are automatically approved **once per request by the runner**, after
correlation with the owned session and active tool invocation. There are no global
`always` grants. The runner explicitly denies `task`, `external_directory`,
`glob` and `grep`; current V2 glob/grep lack canonical workspace confinement.
Use `read` for directory listings or scoped commands for search. These tool rules
do not confine the effects of an approved shell command.

Permission `resources` are action-specific match subjects; `save` patterns only
apply to an `always` reply and are not persisted by `once`. A `todowrite` request
updates bookkeeping, not authorization for actions in its text. Saved project
grants block runner startup. Global permission/question auto flags remain off.

**Questions are not autoanswered, including recommended options.** The runner
rejects them with guidance to report the question, options and blocker for user
feedback. Rejection is not user approval and need not fail the entire sweep.
There is no live browser runtime-answer channel; supply answers through a later
same-stage feedback sweep. A user-clicked recommended-choice follow-up is distinct
from automatically answering a tool's runtime question.

## Execution-Host Setup

The host owner must explicitly install OpenCode from
[`AI10x/opencode-fork`](https://github.com/AI10x/opencode-fork), `main` commit
`e60a017d878486eb6b143e55cb9b9f320091d46d` with the
[stage-specific models](INSTALLATION.md#configure-models-and-policy), or an equivalent
staged implementation with the same role assignments.
Rebuild the V2-capable engine on the execution host. For the runner, use the
[maintained session and workflow source included with Spec](../session/README.md),
which includes source provenance and tests, and Bun, or install a
compatible staged runner from the engine checkout. Copying only `run-spec.sh` is
insufficient. Set `SPEC_OPENCODE` to the absolute compiled engine path.
The [installation walkthrough](INSTALLATION.md#install-the-external-runner) covers
cloning that external checkout, building the engine, configuring models/policy,
exporting trusted paths and checking the contract without provider work.

In the **trusted remote `~/.bash_aliases`**, outside any interactive-shell guard,
configure the absolute executable runner path, for example:

```sh
export SPEC_WORKFLOW_RUNNER=/absolute/path/to/script/run-spec.sh
```

On that host, verify the installation without starting provider work:

```sh
test -x "$SPEC_WORKFLOW_RUNNER"
"$SPEC_WORKFLOW_RUNNER" --workflow-version
```

The probe must exit 0 and print **exactly `spec-workflow-v1` plus a newline**.
The adapter sources `~/.bash_aliases`, probes that executable, then invokes the
same path directly with the snapshot. Builds, approval and continuation have
**no fallback to `spec build` or another legacy wrapper**. Interactive `.bashrc`
and login profiles are not loaded. Export custom engine PATH settings in the same
trusted alias file if needed. The adapter sets `SPEC_BUILD_SUPERVISED=1`, keeps
`SPEC_BUILD_FOREGROUND=1 SPEC_BUILD_AUTO=1`, and overrides
`OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS=0 OPENCODE_QUESTION_AUTO_RECOMMEND=0`.

Rebuild/restart the Spec backend that launches SSH runs to embed its current
adapter; already-running supervisors are not upgraded. **Spec does not deploy the
host engine, runner, provider configuration or policy. No live host deployment or
live-provider validation was performed for this documentation update.**

## Runtime Policy

The runner loads the execution user's trusted `~/projects/Agent.md` (for the
`opencode` user, `/home/opencode/projects/Agent.md`), or an absolute
`SPEC_AGENT_POLICY` override. Missing/invalid policy blocks startup. The file must
be owned, regular, nonsymlink and not writable by group/others, with one validated
`spec-build-policy` JSON block. Each new invocation, including continuation,
reloads it; an active runner keeps its loaded policy.

The repository's `Agent.md` is a **versioned snapshot**, not that runtime
policy. Its existing external targets and task-specific constraints are unchanged.
Its older descriptions of Sol permission review and allowlists do not describe
the current runner: `rules`, `cli`, `githubAccounts`, `regions` and `infrastructure`
are advisory prompt constraints, not enforced shell allowlists, IAM or a sandbox.
Editing or reloading the repository/editor copy does not deploy a host policy.
Host-policy changes are a separate, explicit host-owner action.

`reviewTimeoutMs` bounds optional advisory work, not an execution approval gate.
`maxFixes` remains parsed for existing host policies but does not trigger a forced
repair loop. `runTimeoutMs` limits the entire sweep even though the outer Bash
supervisor has no overall runtime limit. Numeric `maxTokens` limits the executing
actor's reported tokens, excluding advisory usage. With rollover off, it is a
per-sweep stop; `null` disables that cap. A user-submitted continuation gets a
fresh sweep budget. These thresholds are not Azure TPM or hard billing caps.

### Bounded session rollover

To try context-driven rollover on one scoped build, update the existing JSON
block in a **trusted execution-host policy**. With `maxTokens: null`, the runner
does not replace a session merely because its total usage has reached a token
threshold. This example keeps ten successors, a 600,000 reported-token cap
across the executing chain, and a one-hour deadline:

```json
{
  "maxTokens": null,
  "sessionRollover": { "maxDepth": 10, "maxTotalTokens": 600000 },
  "runTimeoutMs": 3600000
}
```

This is a policy fragment, not a replacement policy. Keep the existing depth
and time limits if they are tighter and choose a finite cumulative budget for
the trial. `maxDepth` is the number of successors allowed per sweep (1–10);
`maxTotalTokens` counts usage across the executing sessions, excluding the
advisory supervisor. The budget or deadline can stop the stage before it reaches
the model's context limit. Set a numeric `maxTokens` (for example, `200000`) for a
per-session usage threshold as well. Omitting `sessionRollover` preserves the
behavior without successors.

### Continuing within the same sweep

An ordinary rollover-enabled Builder or Integrator keeps working in the same
session while useful authorized work remains. If it needs to end a turn at a
checkpoint, it can return this exact three-line reply, without a code fence or
surrounding prose:

```text
SPEC_SWEEP_CONTINUE_V1
{"progress":"What changed and what was checked","next":"One concrete authorized next action"}
END_SPEC_SWEEP_CONTINUE_V1
```

Both fields must be nonempty, single-line strings of at most 1,024 UTF-8 bytes
(the entire reply is capped at 3,072 bytes). Only an explicit checkpoint from
the executing actor's settled `stop` turn can request a continuation. After the
runner confirms that the session is inactive and there are no unpromoted prompts
or unsettled tools, it sends a short prompt to the **same** session. It does not
replay the snapshot, start the advisory supervisor again, add a lineage edge,
or reset accounting or the deadline. Ordinary tool steps need no checkpoint.
The normal final report wins immediately when work is complete or only material
blockers remain. Missing reports, unchecked todos and idle tool-call turns do
not trigger retries. A repeated next action stops the sweep, as does a fourth
checkpoint in a row without observed progress (more completed items on a
comparable checklist or successful tool work beyond reads, questions and
checklist updates). These are liveness checks, not proof of correctness.

### Replacing an exhausted session

The host owner can use a private copy of the existing policy selected by
`SPEC_AGENT_POLICY` for the trial, then restore the usual selection. This
repository's `Agent.md` is not the runtime policy. New invocations load the
selected policy; active runs retain the policy they started with. The backend
supplies the original saved spec separately from continuation feedback.

On the per-session token threshold (if there is still work) or a recognized
context overflow/automatic compaction, the runner interrupts the executing
session and confirms it is inactive before starting its successor. The successor
uses the same workspace, stage, model and permissions. It gets the immutable
spec, current feedback, any approved handoff, and a bounded checkpoint (recent
text, checklist, last explicit checkpoint and runtime blocker records), not the
full transcript. The checkpoint does not grant approval or prove completed
work. The advisory supervisor does
not spawn successors, and rollover cannot approve or start an Integrator.
The replacement resumes the remaining work rather than repeating the initial
plan or scanning retained logs. A follow-up starts from the latest requested
change, not a new implementation of the saved snapshot. **Output & logs** shows
the replacement number and the advisory's own status; the executing checklist
isn't cleared just because the runner changed sessions.
Retained task workflows, including one-shot commit/publication runs, do not
automatically roll over or use the same-session checkpoint protocol.

Both continuation paths carry up to eight distinct whole runtime question
records within a 4 KiB JSON-array budget. Records include the question, header,
and all options and descriptions; invalid or over-budget records are omitted
and flagged, not clipped. These records are evidence, not automatically known
to be unresolved. Use answers already in the saved snapshot or latest feedback,
apply repository conventions to routine reversible choices, and continue work
that does not depend on material decisions. Report each remaining material
decision once with its options and affected work. Never select a suggested
answer on the user's behalf, repeat a live question or take a carried decision
as authorization.

The private `session-lineage.jsonl` in the run directory records each parent and
successor; `session-id` points to the last executing session for later feedback.
These are Spec links, not OpenCode subagent attachments that would wake retired
sessions. Reaching the depth, cumulative-token or time limit stops the sweep.
A `Session rollover depth limit reached` summary refers to the executing stage,
not the advisory supervisor or the Performance batch's iteration count. Narrow
the sweep before a new attempt; a hard stop is not a completed report or an
automatic retry.
A fresh session hitting the context limit again without a settled step also
stops; reduce the required input in that case. Neither manual compaction nor
unrelated provider errors trigger rollover.

If two successive token-budget replacements report no additional checklist
completions on comparable lists, and perform no successful tool work beyond
reading and checklist updates, the runner stops before another replacement.
This is a heuristic for repeated review, not a correctness or completion check.
Missing or changed-size checklists and other tool work still use the existing
host limits. A stalled run preserves its logs and any partial changes; inspect
those and narrow the remaining request rather than raising the depth again.

Usage is counted after model steps, so in-flight work and hidden retries may
exceed the threshold. If compaction, an overflow or interruption leaves usage
unaccounted for, the reported total is only a lower bound. Use provider-side
limits for rate or cost controls.

In **Output & logs**, check the executing stage's `context policy` line for
`rollover=context-only` and the active bounds. At the end of the stage, the
`context usage` line reports the largest input of any observed model step,
including cache reads and writes, across the initial and replacement sessions.
It records the peak's session ID and its percentage of the OpenCode catalog's
input window (the smaller positive value of `limit.input` and `limit.context`,
or the one available). It does not add up inputs across requests or include
output, reasoning, or advisory usage. A missing limit or input is `unknown`;
`coverage=partial` means interruptions, compaction, or missing usage could have
hidden a higher peak. Only numeric metrics and session/model IDs are logged,
not prompt or tool contents. This is a comparison to the catalog, not a
provider guarantee: automatic compaction reserves headroom, and Sol pacing
can keep requests below the catalog window even in context-only mode.

### Azure capacity retries

If Azure rejects a Builder or Integrator step with `no_capacity`, the runner
waits for the session to become idle and sends a short continuation in the
same session, using the same model. It allows three retries across the run
(1, 2, then 4 seconds), subject to the original deadline and token limits.
Only an owned failed step with no text or tool calls and no outstanding work
qualifies. The runner counts reported failure tokens and marks usage unresolved.
If capacity stays unavailable, the run fails and retains its claims for manual
recovery. A retry does not relaunch the job or repeat the original prompt.

### Checking an Azure token rate limit

The [paced execution-host engine](../session/README.md#sol-request-pacing) spaces supervised Sol HTTP attempts, including native retries. Its defaults are **187,500 estimated TPM and 187 RPM per engine process**, based on the Australia East deployment's 250,000 TPM and 250 RPM. Set `SPEC_SOL_TPM` and `SPEC_SOL_RPM` to positive integer client targets in the execution user's environment. Divide the budget among simultaneous builds and leave headroom for other clients; the limiter does not coordinate processes or change Azure quota. Builder and supervisor requests to Astra are unaffected.

The token window reserves an estimate for the full serialized request (one token per three UTF-8 bytes) plus requested output, or the model output allowance if omitted. If a single request exceeds the local minute budget, the engine first tries lowering the output limit while keeping at least 1,024 output tokens (or the original allowance if smaller). If necessary it replaces older plain-text tool results, oldest first, with explicit omission notices in the outgoing request only. The latest tool batch, user instructions and approved handoff remain intact. If the request still cannot fit, it fails before sending: reduce context rather than waiting. Azure's own estimate can differ, so a provider rate limit is still possible.

If the Integrator stream reports `rate_limit_exceeded`, check the deployment
used by its configured `api.id` (normally `gpt-6.2-sol`), not the Builder’s
deployment. An Azure deployment can be healthy but have too little assigned
capacity even when the subscription has unused regional quota. These read-only
checks show the deployment’s effective limits and the region’s quota by SKU:

```sh
az cognitiveservices account deployment show --subscription "$SUBSCRIPTION" \
  -g "$RESOURCE_GROUP" -n "$ACCOUNT" --deployment-name "$DEPLOYMENT" \
  --query '{state:properties.provisioningState,sku:sku,limits:properties.rateLimits}'
az cognitiveservices usage list --subscription "$SUBSCRIPTION" -l "$REGION" \
  --query "[?contains(name.value, 'gpt-6.2-sol')].{quota:name.value,used:currentValue,limit:limit}" -o table
```

If the deployment owner increases capacity, allow time for the data plane to
pick up the change. Verify with a small, tool-free streaming request to the same
deployment: look for output text and `response.completed`, not just HTTP 200 or
provisioning state `Succeeded`. This check does not require replaying the build.

### Diagnosing a runner deadline abort

A final runner summary such as
`Integrator outcome=aborted reportedTokens=174922 usage=unresolved error=Run deadline exceeded`
reports an **execution deadline**, not an SSH broken pipe or a token-budget error.
The runner's timer is controlled by the policy loaded at invocation start. A
`runTimeoutMs` of `3600000` is one hour; it is independent of browser focus and
SSH attachment keepalives. `usage=unresolved` means reported token usage is
incomplete, not a final provider/billing total.

Use **Load nohup output** to confirm the existing run's final status. Reconnecting
does not resume an aborted runner. Inspect partial edits and any retained session
claims before an explicitly authorized new attempt. If the deadline is too short
for the task, the execution-host owner must review the trusted runtime policy;
editing this repository's policy snapshot or reloading the editor does not change
an active runner. Do not delete retained claims or retry failed work automatically.

The UI can explain a recognized runner deadline summary in the available log but
does not derive authoritative run status, approval, or continuation eligibility
from that text. Quoted examples and advisory-actor messages are not execution
deadline evidence. Ordinary log truncation may omit the summary entirely.

Use restricted OS identities, containers and IAM for hard boundaries. Tools and
trusted plugins retain the execution user's authority and can access credentials,
the network and paid services. Failed runs can leave edits and retained session
claims requiring manual recovery. A report, model verdict or successful process
exit is not proof of correctness; inspect the actual diff and validation evidence.
The installed OpenCode checkout's `script/spec-supervisor.md` documents its full
runner contract and recovery rules.
