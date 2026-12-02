# WSS execution

New installations default to **WSS**. Settings → **Execution connection** saves
WSS or SSH independently of AI provider settings. Saving the preference does not
submit work. There is **no automatic SSH fallback**, including after an uncertain
launch. An unconfigured default disables new builds and shows setup guidance.
Configured older connections remain available to recover existing runs.

## Architecture

```
VM staged runner → existing detached supervisor → private output/status/result
                       ↑ fixed local helpers
                  authenticated TLS WebSocket bridge
                       ⇅ typed operations, byte streams
Spec Rust backend → existing admission, queue and approval authority
                       ⇅ single-use ticket + same-origin browser WebSocket
Spec UI ← bounded output snapshots, report, connection state
       → existing authenticated HTTP feedback / approve / cancel routes
```

The VM never accepts shell text, uploaded helper source, arbitrary destinations,
or a client-selected workspace. The transport adapter retains the backend's local
stdin/stdout process interface: its child is a fixed Python WebSocket client,
**not an SSH command or SSH tunnel**. The service maps typed operations to helpers
installed with this exact source revision. Optimize/Performance executable uploads
are checked against installed sources; project-search provider helper source is
replaced by the installed copy. Computeruse is disabled on the service unless its
exact shared-file path is configured.

Approval semantics are unchanged: only the latest successful Builder, a durable
validated result, unchanged saved spec, matching execution identity, no pending
queue, and explicit **Approve & implement** can admit a fresh Integrator. Feedback
stays in its stage and session. Output, socket close, or process exit alone cannot
approve integration. Astra remains required; Sol remains optional advisory.

## Installation (operator, not performed by this implementation)

On the VM, install this repository revision and Python 3.11+ with the pinned runtime:

```sh
python3 -m venv /opt/spec-wss/venv
/opt/spec-wss/venv/bin/pip install -r backend/wss-requirements.txt
```

Run as the existing unprivileged execution user, with its trusted staged runner,
Bun/Node and `~/.bash_aliases`, Git, Python, Bash, util-linux (`setsid`, `flock`)
and coreutils available. Preserve the existing deployed workspace/checkpoints.
The bridge is intentionally not installed or provisioned by the web launcher.

Create a randomly generated service token (at least 32 printable ASCII characters)
in an **owned, single-link, regular 0600 file**. Transfer it privately to the backend
host; do not put the token in a URL, argv, spec, source repository or browser storage.
Use a certificate whose SAN matches the WSS URL and a trusted CA. Example service
command (adapt the operator-owned absolute paths and public authority):

```sh
/opt/spec-wss/venv/bin/python /opt/spec/backend/src/wss-bridge.py \
  --workspace /home/opencode/project \
  --token-file /home/opencode/.config/spec/bridge-token \
  --cert /home/opencode/.config/spec/fullchain.pem \
  --key /home/opencode/.config/spec/privkey.pem \
  --host 127.0.0.1 --port 4790 --authority vm.example:443
```

Use a supervised service manager with an appropriate shutdown policy: stopping
this bridge must **not kill the detached build process groups**. `KillMode=process`
is appropriate for a systemd service when intentional build cancellation remains
on the API. Running it under a container that kills all descendants on exit does
not preserve this guarantee. Keep source/helpers read-only to network clients and
protect the execution user account. The credential grants execution-user authority,
not a sandbox. Do not expose the bridge on an unauthenticated network route.

The example listens on loopback with TLS. A proxy must pass TLS through, or use a
verified TLS upstream, preserve the configured Host authority and `/bridge`, and
forward WebSocket upgrades. It must not rewrite credential-bearing connections to
another destination. Alternatively bind an explicitly chosen interface with TLS
and a restricted firewall rule. Both direct and proxied deployments require a
separately identified VM, DNS/route and certificate owner; none is inferred here.

Configure the Spec backend (not the browser):

```sh
export SPEC_WSS_URL=wss://vm.example/bridge
export SPEC_WSS_WORKSPACE=/home/opencode/project
export SPEC_WSS_PYTHON=/absolute/backend-venv/bin/python
export SPEC_WSS_TOKEN_FILE=/absolute/private/bridge-token
# Optional private CA bundle; certificate and hostname verification stay enabled:
export SPEC_WSS_CA_FILE=/absolute/private/ca.pem
./run.sh
```

The backend interpreter also needs `backend/wss-requirements.txt`. The workspace
must exactly match the canonical VM workspace; mismatch is rejected before helper
execution. No credentials, query or fragment may appear in the WSS URL. Python
WebSocket redirects and environment proxies are disabled. Certificate rejection
fails closed. Restart the backend after changing configured endpoints, credentials
or interpreter paths. The saved preference is stored beside private AI settings,
not in the served workspace, and survives restart.

SSH can be configured concurrently using `SPEC_SSH_TARGET`, `SPEC_SSH_WORKSPACE`,
`SPEC_SSH_BINARY` and optionally `SPEC_SSH_KEY`. For explicit compatibility startup,
`SPEC_EXECUTION_TRANSPORT=ssh ./run.sh` configures SSH defaults but does not probe
or prepare a remote VM. A previously saved UI selection takes precedence over this
environment default. `./run.sh --local` disables **both** remote adapters regardless
of a saved preference. Existing CLI-only `remote-build.sh` remains explicitly SSH;
it is not used by WSS web execution. `setup.sh`/`ops.sh` retain their SSH deployment
utilities; use the instructions above for WSS rather than invoking those utilities
as WSS provisioning.

## Browser relay / reverse proxy

The Rust listener stays on loopback. Vite forwards `/api` HTTP and WebSocket
upgrades while preserving Host. Direct local development permits exactly matching
`http://127.0.0.1:port` or `http://localhost:port` Origin/Host pairs. For a hosted UI,
set `SPEC_PUBLIC_ORIGIN=https://spec.example` on the backend and preserve that Host
through the HTTPS reverse proxy. Do not expose plain HTTP beyond loopback. Configure
idle timeouts above 60 seconds and disable response buffering on upgraded routes.

The authenticated HTTP ticket endpoint mints a 20-second, single-use ticket bound
to one run, namespace and origin. The browser sends it in the **first frame**, never
the URL. No output is sent before validation. Sockets reject control messages;
feedback and approval continue to use existing bearer-authenticated routes. There
are bounded ticket/socket counts, first-frame timeout, message limits, ping/pong
liveness checks and a slow-sender deadline. Disconnecting a browser never cancels
a run. HTTP-only legacy clients still work; the new UI uses sockets when advertised.

## Durability, recovery, limits and rollback

- Existing SSH identity hashes and durable job schemas are unchanged. WSS hashes
  include endpoint, workspace, interpreter and token-file identity. Existing jobs,
  queues, feedback and approvals resolve their saved identity from the configured
  adapter registry, **not the current preference**. Removing/changing an adapter
  can make its records unavailable; it does not redirect them to another host.
- The VM `.spec-wss` directory is owned 0700; immutable reservation files are owned,
  single-link 0600 and fsynced **before spawn**. They hold request hashes, not
  snapshots or credentials. Identical retries do not launch again, conflicting
  reuse is rejected, and interrupted reservations remain unknown. Query the saved
  run's status/result; never delete a reservation to retry an uncertain launch.
- The existing supervisor captures output independently of socket/backend lifetime,
  caps regular build output at 8 MiB, keeps status/result separate, and enforces
  shared physical repository locks for both transports. Existing retention rules
  still apply. Keep the reservation ledger when pruning output; its small records
  prevent old operation IDs from being reused. Automatic ledger garbage collection
  is intentionally not implemented.
- The backend keeps a 256 KiB output tail. Reconnect replays a **full bounded
  snapshot**, not an append stream; per-connection monotonic sequence and run IDs
  reject stale events. A new socket resets sequence and replaces the snapshot,
  avoiding duplicated text. An unfinished UTF-8 suffix is withheld until complete.
  Truncation is explicit, and result delivery is independent of the output cap.
- Missing/unsafe retained state leaves labelled unavailable output and cached text,
  never synthetic success or automatic rerun. Cancellation remains unconfirmed until
  authoritative remote status. Browser/bridge/backend disconnect is not Stop.
- Upload frames are bounded at 3 MiB; JSON expansion may reduce the effective
  Computeruse content size. Non-launch helper operations time out. Slow clients
  disconnect without blocking durable capture or another cancellation connection.
- The bridge removes its credential configuration from helper environments. Existing
  selected-profile redaction occurs before live/durable output; arbitrary agent
  secrets are **not universally detectable**. Treat logs as private and review before
  publication. The browser gets no service token or provider credential.

Rollback: explicitly select configured SSH for new work. Keep the WSS service and
adapter configuration until WSS-owned runs finish or are explicitly stopped; do not
change run identity records or silently migrate approvals. Code rollback alone does
not teach an older backend to recover WSS records.

## Local validation

No Azure access, live models, deployment, or provider credentials are needed:

```sh
python3 -m venv .venv
.venv/bin/pip install -r backend/wss-test-requirements.txt
(cd backend && cargo build --locked && cargo test --locked)
.venv/bin/python -B -m unittest discover -s backend/src -p wss_test.py -v
(cd frontend && bun install --frozen-lockfile && bun run build && bun run test:unit)
(cd frontend && bunx playwright test e2e/wss.spec.ts)
```

Fixtures use real TLS (trusted and rejected certificates), real sockets, actual
Rust API and fixed helpers, and an explicitly fake staged runner. They exercise
feedback/approval, immutable launch IDs, process restart/cancel/replay, retained
reads, unsafe inputs, selector and browser behavior. Both configured SSH and PATH
SSH are fail/count sentinels. They are implementation evidence, **not** a production
VM/proxy soak test or evidence of genuine model execution. Auxiliary model-backed
Optimize/Performance/search and desktop-control costs are not exercised live.
