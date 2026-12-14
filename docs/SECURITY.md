# Security model

This is a **single-user local editor**, not a multi-tenant service or execution sandbox.

## HTTP and browser boundary

- Rust binds only to `127.0.0.1`.
- All API routes require a random bearer token generated for each server process.
- The printed URL carries the token in its fragment, which is not sent as an HTTP request target. The browser removes the fragment and keeps the token in tab session storage.
- API responses carry `Cache-Control: no-store`. No permissive CORS headers are configured.
- Production static responses include a self-only Content Security Policy, frame-ancestor protection, MIME sniffing protection, and no-referrer policy.
- React escapes displayed filenames/errors. Output is plain text in a `pre`, not HTML.
- Vite development mode is for local development; the Rust production headers do not control Vite's HTML responses.

Anyone with the token can edit files and, if enabled, invoke the trusted execution engine, optimization, repository saving, and configured text/voice providers. Do not publish the token, terminal output containing it, browser storage, or URLs containing the fragment. The token is not a replacement for OS account isolation. There is no TLS, multi-user authorization, token revocation API, or login session management.

## Filesystem boundary

The operator selects one trusted directory. The app rejects paths, hidden names, and control characters. Reads reject symlinks and nonregular files using Unix descriptor flags/type checks. Writes use atomic replacement and a content-revision comparison. A workspace lock prevents two cooperative server processes from serving the same directory simultaneously. Group/world-writable workspaces are refused.

This boundary assumes the directory and its ancestors are controlled by the server user and are not concurrently renamed or modified by hostile local processes. Same-user software can change files outside the editor's cooperative lock; revision checks detect ordinary changes, not every possible check/write race. The editor is not safe against a malicious local process with the user's filesystem authority.

Files are at most 2 MiB; listing is capped at 10,000 visible files. The JSON request limit allows UTF-8 escaping overhead. In-memory output retains at most the latest 256 KiB per run, with 32 runs retained in memory; this is not a total on-disk log limit. File operations are synchronous local filesystem operations; do not use an untrusted or potentially blocking network/FUSE filesystem.

Atomic replacement writes private `0600` files and does not preserve executable bits, custom ACLs, inode identity, or hard-link relationships. No deleted-file recovery or revision backup exists. Keep independent backups.

## Completion boundary

Optional Azure completions are separate from SSH builds. Configuring an endpoint and key on the local Rust server enables automatic requests while typing, including unsaved text. The editor toggle disables requests for the browser page. Recent text goes to the configured provider and may incur costs; do not enable this for text that must stay entirely local. Credentials remain server-side. Anyone with the app token can invoke the configured completion provider.

The authenticated completion endpoint accepts at most 16 KiB of prefix text. It uses HTTPS, rejects redirects, limits provider responses to 64 KiB, times out after 10 seconds, and permits at most four concurrent requests. The provider cannot invoke tools through this API. Returned text is displayed as escaped, untrusted ghost text and changes the buffer only on explicit acceptance. The Responses request sets `store: false`; provider-side retention remains subject to the provider's policy. Errors do not expose upstream response bodies or credentials. No persistent completion cache is kept.

## Execution boundary

Staged web builds are disabled unless the local server operator configures `SPEC_SSH_TARGET` and `SPEC_SSH_WORKSPACE`. Partial/invalid configuration fails startup; legacy `SPEC_COMMAND` is rejected. Build requests cannot select an executable, SSH target/key or remote workspace. Authenticated routes can request a saved-revision Builder, explicit approval, same-stage feedback continuation, repository-save workflow, or separate optimization. The web backend and editor filesystem remain local; snapshots and fixed execution helpers are sent over SSH, not the local project tree. Task text and feedback are untrusted model input, not shell command syntax, but can still instruct powerful tools.

The adapter invokes a trusted local SSH binary with batch mode, strict host-key checking, no TTY, no agent/X11/port forwarding, and connection keepalives. Operator SSH configuration, proxy commands, the selected binary, the remote account, `~/.bash_aliases`, the external runner/engine checkout, and the remote build directory are trusted. SSH private keys stay local; staged models use execution-host provider configuration. Saved profiles for other remote workflows may be transferred over SSH into private temporary files; staged builds reject selected profiles rather than using them. Optional editor-provider credentials are configured locally. The web app does not collect SSH private keys through its API. Establish and verify host trust separately; never disable host-key checks to resolve connection failures.

SSH executes a fixed Bash supervisor with shell-quoted operator arguments. Snapshot content is byte-counted stdin data, not command text. A complete upload is required before the build starts. Remote snapshots use `0600` files in `0700` run directories and are removed after process cleanup; the original staged snapshot persists in private local run records. Build input remains capped at 120 KiB. The staged runner receives a snapshot path, not task text interpolated into a command. Same-user tools can still read private snapshots, credentials and reports; file permissions are not isolation from those tools.

### Trusted Runner And Policy

The remote child prepends trusted `~/.local/bin` and `~/.bun/bin` to PATH and
sources **`~/.bash_aliases`** in noninteractive Bash. That file must export
`SPEC_WORKFLOW_RUNNER` as the absolute executable `script/run-spec.sh` from the
separately installed `AI10x/opencode-fork` checkout. The required implementation
is `main` commit `e60a017d878486eb6b143e55cb9b9f320091d46d` or equivalent, including
its dependencies and rebuilt compatible engine. See the
[host installation steps](INSTALLATION.md#install-the-external-runner).

The adapter probes that executable with `--workflow-version`, requiring exit 0
and exactly `spec-workflow-v1` plus a newline, then invokes the **same path directly**
for builds, approval and continuation. There is no generic `spec build` wrapper
fallback. The probe is a compatibility check, not authentication or a security
audit of a host-controlled executable. Interactive `.bashrc` and login profiles
are not loaded. Repository-save retains its existing `spec build` path; Optimize
and Performance remain separate and do not source the build alias file.

Builder uses `azure/gpt-6.2-astra` and Integrator uses `azure/gpt-6.2-sol`.
The optional Astra 6.2 supervisor has only read access and own-session todo bookkeeping.
Its absence, errors, timeout or block/fix verdict never gates execution. There is
no model-mediated approval gate or forced repair loop.

The runtime policy is trusted host `~/projects/Agent.md`, or an absolute
`SPEC_AGENT_POLICY` override. Missing/invalid policy blocks startup; each invocation
reloads it. The versioned [Agent.md](../Agent.md) is a snapshot, not the deployed
file, and its existing external targets remain unchanged. Editor saves do not
install policy. Policy rules and CLI/account/region/infrastructure lists are
advisory prompt constraints, not shell allowlists, IAM or a sandbox. The older
snapshot's Sol-review language does not override the current runner semantics.

The adapter supplies `SPEC_BUILD_SUPERVISED=1` and
`SPEC_BUILD_FOREGROUND=1 SPEC_BUILD_AUTO=1`, but explicitly sets
`OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS=0 OPENCODE_QUESTION_AUTO_RECOMMEND=0`.
The runner allows executing-actor read/edit and denies `task`,
`external_directory`, `glob` and `grep`. Glob/grep lack canonical workspace
confinement in the current V2 implementation. Other permitted tool requests get
automatic **once-per-request** replies only after owned-session/source correlation;
there are no global `always` grants. Todo contents authorize no future actions.
These tool rules do not confine shell effects: one approved command can modify
files, contact services, access credentials and incur costs with the OS user's
authority. Use OS/container/VM restrictions and IAM for hard boundaries.

Runtime questions are **not autoanswered**, including recommended options. They
are rejected with guidance to report the question, options and blocker for later
user feedback; rejection is not approval. There is no live browser runtime-answer
channel. Explicit recommended-choice feedback is a separate same-stage action.

### Stage Approval And Reports

Builder explores/plans and may edit preliminary unit/smoke tests and run experiments;
it is not read-only, but is instructed not to implement end-to-end. Explicit
authenticated `POST /api/runs/{id}/approve` with `{}` starts a fresh Integrator
using the original snapshot and approved Builder report. The server requires the
latest successful Builder, matching remote configuration, durable validated report,
unchanged saved spec content and no pending saved-build queue entry for that
Builder. These checks are enforced on the server, not just by disabling a button.
Unsaved drafts are additionally guarded in the UI and are never sent by approval.

Feedback resumes the same stage/session. Integrator follow-ups keep the original
approved handoff as context, not new permissions. Browser feedback queues stay in
the same stage; durable editor queues start fresh Builders. Saving, editing,
feedback and queues never autoapprove integration. Legacy runs without staged
metadata cannot acquire approval from a successful exit or an old log.

The stage transition is a backend workflow boundary, not an OS sandbox or proof
that a model obeyed its stage instructions. Anyone with the bearer token can
request approval if eligible. A trusted host user can invoke the runner separately
with stage/handoff variables; the runner does not cryptographically verify a human
approval. Protect the token, host identity and engine/configuration accordingly.

The separate private remote `result.json` must match the successful run's stage
and provenance and pass envelope/file validation. Its report is bounded to
120 KiB UTF-8 and comes from the executing actor, not the supervisor's advice. It is retrieved
separately from truncated logs and persisted with stage, original snapshot and
approved handoff in local `.spec-output/` records. Missing/invalid results block
staged success/approval; transport failure remains unresolved for recovery.
Validation checks structure/origin, not correctness or truth of the model's claims.

### Lifecycle And Retention

At most 16 unresolved runs are admitted by one backend, including detached and recovered sessions. Saved-file builds are limited to one per filename. Optimization and repository saving additionally exclude conflicting execution across the repository. **Stop run** sends an explicit cancellation request and waits briefly for remote process-group cleanup confirmation. EOF, SSH disconnect, and normal server shutdown detach instead of cancelling. A separate-session supervisor ignores HUP; builds (including continuations), repository saves, and optimization have no overall supervisor runtime limit or UI attachment deadline. Normal process exit and explicit cancellation still end runs. Disconnects never fall back to local execution, but remote work may continue incurring costs indefinitely. Immediate termination cannot be guaranteed through a network outage. Children that create another group, a killed supervisor, disk failure, or host failure can escape ordinary build cleanup or leave stale snapshots. Closing the browser does not cancel execution.

For an explicitly approved [pinned GitHub Performance batch](RECURSIVE_MAINTENANCE.md),
the backend excludes detached ordinary builds from mismatched SSH configurations
from its local repository conflict check. They still count toward the 16-run
limit; their status is unchanged. The execution host still checks canonical
source ownership and unresolved worktree records, including when SSH aliases
point to the same worktree.

The inner staged runner enforces host `runTimeoutMs` and the executing actor's
reported-token limits, excluding the supervisor. [Opt-in rollover](SUPERVISED_BUILDS.md#bounded-session-rollover)
adds a cumulative token cap and depth limit; it does not grant permissions or
change stages. `reviewTimeoutMs` bounds optional advice, never an execution veto.
Reported usage limits are not hard billing caps: in-flight work, hidden retries
or unreported usage can exceed them. Use provider quotas for hard spending limits.

Every 60 seconds while the child remains alive, the supervisor appends a message such as `[remote] keep-alive: build still running (60s elapsed); no supervisor deadline; runner/tool limits still apply.` The mode varies (`build`, `repository-save`, or `optimize`) and elapsed seconds increase. This is process liveness, not evidence of model progress. The 10-second startup-readiness check, cleanup safety timers, SSH network keepalives, and individual provider/tool timeouts remain unchanged. Exit code `124` can still indicate a child timeout or a watchdog timeout from an older supervisor.

The backend embeds the supervisor script: rebuild and restart the actual SSH-launching backend to deploy this behavior. Updating only the execution VM does not update another machine's backend, and already-running supervisors retain their original behavior.

Spec does not deploy the external runner, engine, provider configuration or host
policy. No live host deployment or provider validation was performed for this
documentation update.

Remote session directories under `SPEC_SSH_WORKSPACE/.spec-runs/` are owned/private (`0700`, no parent symlink); snapshots, merged output logs, and atomic exit status files use `0600`. Ordinary builds and repository saves retain the first 8 MiB of agent stdout/stderr and drain/discard excess agent output. Supervisor keep-alives bypass that cap, so total logs can exceed 8 MiB and slowly grow indefinitely; optimization output remains uncapped. Recovery reads only a bounded latest-256-KiB tail in all modes. Logs may contain sensitive data after disconnect. Finished ordinary build directories older than seven days are removed on subsequent launches; optimization reports are exempt. There is no background retention service or strict aggregate quota, and abnormal supervisor termination can leave artifacts requiring manual cleanup. Local run records and associations persist in owned/private `.spec-output/` storage (`0700` directory, `0600` files), with no automatic disk pruning. Reopening a spec retrieves its saved output and may contact the configured SSH host to refresh an unfinished run, but never launches another build. Changed remote identity prevents that refresh. Protect local records from version control and artifact uploads too. See the [technical reference](../REFERENCE.md#sessions-and-cancellation) for log/status recovery and explicit cancellation of detached sessions.

### Optimization and repository changes

Optimization discovers the latest initial build, which may target a project outside `SPEC_SSH_WORKSPACE`. It uploads the active `.optim` buffer, including unsaved changes, to a unique mode-0600 file under remote `~/projects/` and executes using that absolute config path, without a local save or project-root config lookup. Uploaded specs are retained for inspection and may contain sensitive data. JSON `.optim` objectives execute trusted argv directly without a model. Prose mode sends objectives, process instructions, bounded build/tool output, and measured state to Responses and OpenCode's configured provider. Model tools inherit execution-host credentials and filesystem/network authority. Instructions to preserve measurements, completed requirements, and unrelated edits are not enforcement or isolation. Reports may contain sensitive data. See [optimizer privacy and trust](../OPTIMIZE.md#model-privacy-and-trust).

Optimization has no overall iteration/runtime limit, no 8 MiB progress cap, and no automatic pruning of report-bearing directories. Per-command Linux subreapers clean up detached descendants before measurement or lock release on normal completion, failure, timeout, or handled cancellation. Forced process death, hostile/privileged tools, and work delegated to existing services are outside that guarantee. Locks are advisory. Inspect remote state after crashes or unconfirmed cancellation and budget storage/provider costs.

Repository saving retains its existing launcher/provider behavior (saved profile,
or `azure/gpt-6-sol` fallback) and instructions to validate and commit focused
changes, not push, amend, reset, or bypass hooks. It is a separately confirmed
operation, not staged approval. These are model instructions, not a Git permission
boundary. Check the resulting diff, commit, and logs. Build continuation can execute
tools immediately in the same stage/session; it is not read-only output recovery.

## Chat and voice boundary

Session chat sends bounded spec/output context and recent conversation to the saved workspace provider, otherwise remote Azure Astra when SSH builds are enabled, otherwise the locally resolved provider. This can include unsaved text; output is refreshed before each question. Answers are plain text with no tools. Context inspection previews current or frozen last-answer input, not a historical provider-configuration snapshot. Editing Agent.md writes a revision-checked workspace file; it does not automatically install remote agent instructions.

Remote-default chat uses a dedicated SSH helper, not a build runner or resumed agent session. It resolves supported nested V2 configuration and V1 migration, and reads only Azure credential columns from the selected engine's database with a read-only connection. A bounded `db path` command discovers channel-specific databases automatically and may initialize/migrate the engine's database; it does not start a model or session. JSONC is literal, matching the staged core loader, not arbitrary file substitution. Unsupported plugins, policies, OAuth and routing fail closed. Azure credentials remain on the execution host and are used there for direct HTTPS authentication; they are not returned to the local server/browser or copied into Settings. Spec/log context crosses SSH to that host and then goes to its provider. The availability probe makes no live provider call (cached 30 seconds when available, 5 seconds when unavailable); every answer resolves host configuration again. A remote failure never silently selects a local provider. Saved Settings explicitly override this route but block staged builds. Trust the execution host, its aliases, installed engine and configuration; tool-free chat is not isolation from other same-user host processes.

Remote requests use bounded length-framed JSON on SSH stdin, never command-line context. Stdin stays open as a lifetime signal; closing the channel interrupts the helper, including a blocked provider request. Independent process/provider deadlines bound work if disconnect detection fails. Cancelling the helper cannot guarantee that a provider has stopped processing or billing an already-submitted request.

OpenAI and Azure Realtime voice are independently configured. The backend mediates authenticated negotiation and keeps provider credentials server-side; microphone audio and a connection-time spec/output snapshot go to the selected provider. Voice requires microphone permission and HTTPS or localhost. Stopping or closing the panel releases the microphone; switching providers stops the prior session in that window. Browser transcript/context views are not a provider-retention guarantee. See [voice setup and privacy](realtime.md) for protocol, configuration isolation, and limits. Local chat/voice settings are not transferred to remote execution hosts.

Use a dedicated OS account/container/VM and a reviewed execution policy if stronger isolation is needed. Do not run untrusted downloaded specs or expose this service to shared networks/tunnels.

## Source archive

`archive/` is historical material, not installed configuration. Its scripts preserve original behaviors and absolute paths, including auto-approval-related integration. Do not run its installers or source its shell files without independent review. No runtime inboxes, saved user documents, provider credentials, shell startup files, or logs were intentionally copied.
