# Spec execution-host session runner

`script/run-spec.sh` is the executable Spec invokes through `SPEC_WORKFLOW_RUNNER`.
For saved web builds it starts `spec-supervisor.ts`, which runs the Builder or
Integrator stage and handles same-session continuation. `spec-session.ts` is the
separate persistent inbox runner for the Specific editor; a supervised build
rejects an inbox rather than silently switching modes.

## Included source and provenance

This directory is the maintained workflow source included with Spec: it contains
the runner, staged supervisor, inbox implementation, pacing patch, tests and
MIT license. The source establishes the workflow contract and is safe to review,
but it is not a bundled executable coding engine. Spec does not deploy or build
the engine from this repository.

The runner source is derived from the AI10x/opencode-fork integration and records
its upstream fork and base-revision provenance in the [source-and-tests
section](#source-and-tests). Historical captured files are kept separately under
[`archive/opencode/`](../archive/opencode/); they are inert reference material,
not active runtime source.

## Use on an execution host

Install Bun and a V2-compatible OpenCode engine, and configure the execution
user's models and trusted policy as described in the
[installation guide](../docs/INSTALLATION.md#install-the-external-runner).
Copy this whole `session/` directory to a trusted location on that host (not a
project directory the build agent can edit), or use it in a trusted Spec checkout.
In the execution user's `~/.bash_aliases`, set the actual absolute paths:

```sh
export SPEC_WORKFLOW_RUNNER=/absolute/path/to/session/script/run-spec.sh
export SPEC_OPENCODE=/absolute/path/to/the/compatible/opencode
```

Verify `"$SPEC_WORKFLOW_RUNNER" --workflow-version` prints `spec-workflow-v1`.
This checks the launcher without contacting a provider; it does not validate the
engine or model deployments. Spec does not upload or install this code during a
build. No engine binary, policy, provider configuration or credentials are included.

The [runtime policy can enable bounded session rollover](../docs/SUPERVISED_BUILDS.md#bounded-session-rollover).
Each successor continues the same stage with a fresh context and budget. Keep the
Spec backend and runner up to date so continuation feedback carries the original
saved spec separately and later feedback can use the latest session.
The advisory supervisor remains separate when the executing session rolls over
within a coordinator invocation. A new coordinator invocation starts a fresh
supervisor session; this runner does not persist or restore Responses API
reasoning across invocations.

## Sol request pacing

Pacing must run in the engine, not in the launcher: one prompt can make several provider calls and the native HTTP executor owns retries. To install on another host, run these commands from the compatible OpenCode **source checkout**, before building the engine. Set `SPEC_SESSION` to the absolute path of this `session` directory:

```sh
git apply --check "$SPEC_SESSION/engine/sol-pacing.patch"
git apply "$SPEC_SESSION/engine/sol-pacing.patch"
install -m 644 "$SPEC_SESSION/engine/sol-pacing.ts" packages/llm/src/route/sol-pacing.ts
bun run packages/opencode/script/build.ts --single --skip-embed-web-ui
```

The patch targets the runner engine based on `90de51bf35`. Select the rebuilt binary with `SPEC_OPENCODE` or the launcher's bundled binary path. Updating the Spec web app or exporting limits alone does not patch an existing binary. Only new engine processes load the change. See [limits and tuning](../docs/SUPERVISED_BUILDS.md#checking-an-azure-token-rate-limit).

## Source and tests

The three files under `script/` are from the execution host's OpenCode working
tree (fork: [AI10x/opencode-fork](https://github.com/AI10x/opencode-fork), base
`90de51bf35c098884b68310b0aa8bdff11e316ba`, including local supervisor changes).
They are distributed under the accompanying MIT [license](LICENSE). The inbox
runner's OpenCode protocol import is type-only; Bun does not load it at runtime.
The older `archive/opencode/` snapshot is retained unchanged for historical review.

From the Spec repository root, run `bun test ./session/test` on Linux. The tests
exercise launcher routing, inbox delivery and staged coordination with fixtures;
the live engine smoke test is opt-in. Tests specific to the full upstream CLI
checkout and its TypeScript AST tooling are not included.
