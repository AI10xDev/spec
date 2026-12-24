# Skill specification: Build a Spec WebSocket gateway (WSG)

## Goal and scope

Build a separately operated gateway that lets the Spec Chrome extension use an
authorized workspace over `spec.gateway.v1`. Implement the existing contract,
not a new protocol, a generic HTTP proxy, or a browser SSH tunnel. The ordinary
Rust-served Spec UI continues using local HTTP unchanged.

**Already in this checkout:** the [gateway client](../frontend/src/gateway-client.ts),
[protocol and operation allowlist](../frontend/src/gateway-protocol.ts),
[connection settings](../frontend/src/gateway-settings.tsx), and a
[synthetic gateway fixture](../frontend/fixtures/mock-gateway.mjs).
**To build separately:** the production gateway, its session authorization and
workspace bindings, a private backend adapter, and interoperability tests. This
guide does not implement or deploy those components. Use the
[v1 wire contract](WEBSOCKET_GATEWAY.md) and client source to resolve details.

## Architecture and prerequisites

```mermaid
flowchart LR
    A[Spec Chrome extension] <-->|WSS: spec.gateway.v1| B[WebSocket gateway]
    B <-->|Private authenticated JSON API| C[Trusted Spec Rust backend]
    C <--> D[Bound workspace]
    C <--> E[Authorized execution environment]
```

- Choose a supported server runtime and WebSocket library that can enforce TLS,
  upgrade checks, message limits, timeouts, and backpressure. Bun runs the
  repository fixture; production does not have to use Bun.
- Use a supported Spec checkout and the Chrome extension from that revision.
  See the [installation guide](INSTALLATION.md) for Spec prerequisites. Start
  with a synthetic adapter; for an authorized integration environment, use a
  non-production Spec workspace and a private backend connection.
- Define operator-owned settings: WSS endpoint and TLS trust, allowed extension
  Origin, gateway token validation and expiry, workspace-to-backend bindings,
  and per-connection/per-workspace budgets. Supply secrets through the operator's
  secret mechanism, never in URLs, source, docs, or test fixtures.

## Wire protocol and API mapping

Negotiate `spec.gateway.v1` on the configured `wss://` upgrade. The client URL
cannot have credentials, a query, or a fragment. Exchange UTF-8 JSON text
messages only, at most 16 MiB in either direction (count bytes, not characters;
apply the limit to the full reassembled message). The client caps pending
requests at 16 and limits its outgoing buffer; enforce independent server-side
limits as well.

The first client frame must authenticate with a gateway-issued token. The
client rejects blank tokens and tokens longer than 4096 characters (as counted
by JavaScript string length). After validation and workspace binding, send
`ready`. The opaque workspace ID must
match `[A-Za-z0-9_-]{1,128}`, be unique per binding and remain stable across
reconnections. These examples show one JSON message per line; the token is a
placeholder, not a real credential:

```jsonl
{"type":"authenticate","token":"<gateway-issued-token>"}
{"type":"ready","workspace":"workspace_demo"}
{"type":"request","id":1,"method":"GET","path":"/files"}
{"type":"response","id":1,"status":200,"body":[]}
{"type":"ping","id":2}
{"type":"pong","id":2}
```

| Message or operation | Gateway behavior |
| --- | --- |
| `authenticate`, `ready`, `denied` | Reject all workspace requests before authentication. On failure send `{"type":"denied"}` and end the association. |
| `request`, `response` | Validate the safe-integer ID, method, API-relative path and route-specific JSON body. Return the same ID, HTTP-equivalent integer status (200–599), and a JSON `body` field even when the result is `null`. Responses may arrive out of order. |
| `cancel-read` | Treat `{"type":"cancel-read","id":1}` as advisory for an in-flight read on this socket only. A late response is acceptable. Never roll back a write or stop a job. |
| `ping`, `pong` | Reply with `pong` carrying the exact application-level ping ID; WebSocket control frames are not a substitute. |
| `expired` | Send `{"type":"expired"}` when an authenticated session expires; stop accepting operations and close the association. |

Translate allowed paths relative to the backend's `/api` (for example,
`GET /config` → `GET /api/config`). Keep an explicit server-side method/route
allowlist based on the client source. Parse and validate path segments and any
route-specific query parameters before dispatch, and ensure the adapter uses the
same interpretation. The client cannot choose a host, headers, or upstream.
Check the [Rust API handlers](../backend/src/main.rs) for request and response
schemas. Representative operations:

- `GET /config` and `GET /files`: preserve backend capabilities and file-list
  response shapes. Do not advertise disabled features as available.
- `PUT /files/{name}`: pass validated `content` and preserve the supplied
  `revision` for conflict checking. The backend accepts an optional `revision`;
  do not discard it or turn a conflict into an unconditional write.
- `POST /chat`, `POST /runs`, and `GET /runs/{id}`: preserve existing JSON schemas,
  job IDs and statuses. Work must still go through backend authorization and
  approval checks. No socket message confers separate approval.

For non-2xx responses retain meaningful statuses and a redacted JSON error
(e.g. `{"error":"Backend unavailable"}`). Do not forward raw exceptions, HTML,
secrets or private infrastructure details. Bound backend request time as well as
queue size; a timed-out write might already have reached the backend.

## Connection lifecycle and security

1. Accept upgrades only on the configured endpoint, with the intended
   subprotocol and an explicitly allowed extension Origin. Origin is not
   authentication. Require valid TLS; authenticate before returning workspace
   data and enforce a short pre-authentication deadline.
2. Bind each session to exactly one authorized backend workspace. Authorize each
   operation and apply per-session, per-workspace and global limits. Keep the
   Rust service private and preserve its authentication, authorization, and
   execution policies. SSH keys, host verification, and job control stay with
   the trusted backend; do not expose raw SSH or TCP forwarding.
3. Respond promptly: the current client gives the connection/authentication
   phase 10 seconds, normally sends a heartbeat after 20 seconds, and waits up
   to 10 seconds for its response. Limit idle and session lifetimes and queued
   bytes. Stop accepting traffic on malformed or oversized messages and on
   expiry. Log redacted operational events, not message bodies or credentials.
4. On interruption, the client attempts recovery only after a workspace has been
   established, using up to three retries (0.5 s, 1.5 s, 4 s). A changed workspace
   ID stops recovery. Frames in flight are not automatically replayed. Refresh
   reads; check the file revision, queue or run status before deliberately
   retrying a mutation whose outcome is unknown. Socket closure is not job
   cancellation. The browser persists the address, not the gateway token.

## Implementation checklist and deliverables

- [ ] Implement upgrade checks, the authentication/ready state machine, session
      expiry, and an operator-managed workspace binding.
- [ ] Define message schemas, method/route policy, authorization and error rules;
      implement against a synthetic adapter before connecting a private backend.
- [ ] Add bounded dispatch, heartbeat, read cancellation and redacted telemetry.
      Document how to diagnose an interruption without retrying a write blindly.
- [ ] Deliver gateway source and tests, an operator configuration reference with
      placeholders only, a supported-route/capability list, and a validation
      record. Keep any live integration or rollout separate and explicitly
      authorized.

## Validation and acceptance

The [Bun fixture](../frontend/fixtures/mock-gateway.mjs) binds to loopback, uses
synthetic documents, tokens and runs, and never calls Rust or SSH. Refer to the
[extension smoke harness](../frontend/extension-tools/smoke.mjs) for how the
fixture is exercised over WSS with a test certificate. Do not ship the fixture,
copy its token into real settings, or weaken real TLS checks. From `frontend`,
with lockfile dependencies installed and Playwright Chromium available:

```sh
bun --no-env-file run vitest run src/gateway-client.test.ts
bun --no-env-file run test:extension
```

Those checks cover the existing client and fixture, not a new server. Run the
same client workflows against the new implementation with synthetic bindings,
then against an authorized test backend if in scope. Acceptance requires evidence
that:

- Valid clients can authenticate, list/read files, save with revision checks,
  start a permitted synthetic run, and read its status using existing schemas.
- Wrong Origin or subprotocol, denied/expired authentication, unauthorized
  routes or workspace access, malformed frames, and frame/queue overflows are
  rejected without unintended backend dispatch or secret leakage.
- Correlated responses and heartbeats work with concurrent requests. Canceling
  a read does not stop jobs or change writes. Reconnect retains the same binding
  and never replays a mutation; a changed binding is rejected by the client.
- Connection loss after a write leaves an unknown outcome until a state check;
  revision conflicts are preserved, and dropping the socket does not cancel an
  authorized job.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| Socket does not open | WSS address, network, certificate trust, exact extension Origin and negotiated subprotocol. |
| Authentication times out or is rejected | First frame, gateway token scope/expiry, backend binding, and timely `ready` or `denied`. |
| Reconnect stops | Stable workspace ID for the same binding, token validity, and bounded retry budget. |
| A command is missing or rejected | `GET /config`, the client allowlist, gateway authorization, and backend status; do not broaden access to suppress errors. |
| A save or build seems lost after interruption | Inspect the revision, queue or run before deciding whether to retry. |
