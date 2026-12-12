# Spec execution-host session runner

`script/run-spec.sh` is the executable Spec invokes through `SPEC_WORKFLOW_RUNNER`.
For saved web builds it starts `spec-supervisor.ts`, which runs the Builder or
Integrator stage and handles same-session continuation. `spec-session.ts` is the
separate persistent inbox runner for the Specific editor; a supervised build
rejects an inbox rather than silently switching modes.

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
