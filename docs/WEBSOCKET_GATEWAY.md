# Spec WebSocket gateway (v1)

For implementation stages and acceptance tests, see the [WebSocket gateway skills specification](WSG_SKILLS.md).

The Chrome client uses authenticated application messages, **not SSH over the browser socket**. The ordinary Rust-served UI continues to use local HTTP and its existing CSP. The trusted backend owns the workspace, SSH target, keys, host verification, approval checks and job lifecycle. Configure only a gateway you trust with all data you open or enter in that workspace.

## Wire contract

Connect to the configured `wss://` endpoint using WebSocket subprotocol `spec.gateway.v1`. No URLs with credentials, queries or fragments. No local Spec token is copied into the gateway client. All messages are UTF-8 JSON text frames, at most 16 MiB in either direction. The client allows up to 16 pending requests and caps outgoing buffering. A real server must independently enforce payload, buffering, concurrency, session and request limits, and validate the allowed extension Origin before accepting upgrades.

| Direction | Message | Meaning |
| --- | --- | --- |
| Client | `{"type":"authenticate","token":"…"}` | First frame; gateway-issued token for this endpoint. Disclosure to the selected gateway is intentional. |
| Server | `{"type":"ready","workspace":"opaque-workspace-id"}` | Authenticated and associated with a specific trusted backend workspace. ID is stable across reconnects, unique per workspace binding, and 1–128 ASCII letters, digits, underscores or hyphens. |
| Server | `{"type":"denied"}` / `{"type":"expired"}` | Authentication failed or the current session expired. No workspace operations may continue. |
| Client | `{"type":"request","id":1,"method":"GET","path":"/files"}` | HTTP-equivalent Spec route relative to `/api`; write requests additionally carry a JSON `body`. No URL, host, headers, alternate backend or network destination can be supplied. |
| Server | `{"type":"response","id":1,"status":200,"body":[]}` | HTTP-equivalent status and JSON body. Non-2xx errors normally carry `{"error":"…"}` and must not echo secrets. Responses may arrive out of order. |
| Client | `{"type":"cancel-read","id":1}` | Advisory stop-waiting signal for that read only. Late responses may be ignored. Never cancels a job or requests a write rollback. |
| Client / server | `{"type":"ping","id":2}` / `{"type":"pong","id":2}` | Liveness check; echo the ID. |

The method/route allowlist lives in `frontend/src/gateway-protocol.ts`. Example calls are `GET /config`, `GET /files`, `PUT /files/{name}`, `POST /chat`, `POST /runs`, and `GET /runs/{id}`. Optional workspace features use existing `GET /config` capability flags and route-specific status responses. A production gateway must implement its own method and route allowlist after canonical parsing, validate request schemas, authorize every call, bind a session to exactly one trusted backend, and preserve the backend's normal authentication and policy checks. Client validation is not a security boundary. Do not forward arbitrary routes, expose the Rust loopback service publicly, accept client-selected upstreams, or log request frames, credentials or private workspace contents.

## Interruption and storage

The tab owns the socket. Only the address is saved; the gateway token is held in memory for the current association and cleared on explicit disconnect, address change, terminal failure or page unload. Automatic recovery is bounded to three attempts per outage after successful authentication, and stops if the workspace ID changes. In-flight calls are never sent again by the transport. Reads can be refreshed after recovery; an interrupted mutation may already have run. Check the file revision, queue, or current run output before deliberately retrying. Closing the socket does not cancel remote jobs. There is no raw SSH, TCP forwarding, or browser access to SSH keys.

## Local validation and deployment boundary

`frontend/fixtures/mock-gateway.mjs` is a loopback-only Bun fixture with a synthetic token and synthetic documents and runs. It never contacts the Rust server or runs SSH. The extension package does not contain the fixture. This repository change specifies and tests the client contract; it does not provision or publish a production gateway. Live interoperability requires a separately operated gateway implementing this contract and an authorized trusted backend association.
