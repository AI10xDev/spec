# Run the local Spec WebSocket gateway

The Bun gateway is an opt-in companion to the Spec Rust server. It is not an SSH
or TCP tunnel and does not launch its own builds. Operations use the existing
authenticated `/api` routes and are still subject to the backend's workspace,
revision, approval and execution policies. The ordinary HTTP UI needs no gateway.
This checkout includes the gateway and its frontend components, not an installable
Chrome extension. Browser setup below assumes a compatible extension is installed.

## Startup

1. Start the normal Rust backend for the intended workspace, following the main
   [installation guide](../docs/INSTALLATION.md). The backend listens on
   `127.0.0.1` (port `4780` by default) and generates a new API token on each start.
   When testing, use a disposable workspace and leave SSH/model providers off.
2. Provide the variables in [`.env.example`](.env.example) using a private
   launch environment. Do not put a populated file in the checkout or pass the
   tokens as command arguments. The browser uses only `WSG_TOKEN`. Generate it
   independently with at least 32 random bytes, e.g. with
   `bun --no-env-file -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))'`
   **in a private terminal**. Set `WSG_BACKEND_TOKEN` to the token issued by the
   selected Rust process. A startup probe checks the API token and port without
   logging workspace data.
3. Set `WSG_ORIGIN` to exactly `chrome-extension://<id>` (no slash), using the
   ID displayed in `chrome://extensions`. There is no wildcard, no insecure
   WebSocket mode and no support for requests without an Origin. Origin checking
   is an extra browser protection; the gateway token is the authentication.
4. Supply a matching PEM certificate chain and private key readable by Bun. The
   certificate must cover the address entered into Spec (an IP SAN for
   `127.0.0.1`) and chain to a root trusted by that Chrome installation. Use an
   already trusted local certificate or a separately authorized development CA;
   do not disable certificate verification or commit keys. The service does not
   install certificates or change trust settings.
5. With Bun 1.3.14 or later, from the repository root run:

   ```sh
   bun --no-env-file gateway/src/server.ts
   ```

   Enter `wss://127.0.0.1:4790/spec` (or your matching port and path) in Spec's
   gateway settings. Enter the **gateway** token, connect, and open the workspace.

`WSG_WORKSPACE_ID` identifies this one trusted workspace; choose a random opaque
identifier independent of the tokens, without including a directory or hostname.
Keep it stable when restarting or rotating tokens for the same workspace. Set a
new ID before repointing the service, including after rebuilding a workspace from
different data. The backend token binds requests to the configured Rust process;
the operator, not the address or browser, chooses the workspace association.
Treat the gateway token as a **privileged workspace credential**. There are no
per-user identities or roles. Everyone holding it has the same access to the
allowed operations, including editing files and submitting and approving runs.

## Supported operations and limits

- Files: configuration, list/open/save (including revision conflicts), current
  and retained output. Build runs: list, start, status, explicit stop, continue,
  approval and pause handoff; list, add and dismiss queued builds. Text chat and
  completions use the backend's existing provider configuration, if enabled.
- Repository status is read-only. Repository saves, publication, provider and
  storage settings, research, feature review, voice, computer-use, and
  maintenance are not forwarded. Some optional UI surfaces may still appear;
  their requests are rejected by this gateway. The backend's local UI is unchanged.
- Exact endpoint, subprotocol `spec.gateway.v1`, JSON text only, 16 MiB per
  message, 16 in-flight calls per session. One instance allows up to 16 sockets,
  32 upstream calls and 64 MiB of combined upstream body reservations; some large
  requests therefore hit the byte budget before the count limit. A slow peer can
  be disconnected instead of accumulating outgoing responses. Request and
  response limits are route-specific. Reads/saves normally have a 15-second
  upstream deadline; selected lifecycle and chat calls have up to 90 seconds.
- Unauthenticated sockets have five seconds to authenticate. A session expires
  after 30 minutes by default (`WSG_SESSION_SECONDS`, 1–28800). Expiry closes the
  socket and requires sign-in; it does not rotate or revoke the configured token.
  Restart the gateway with a different token to revoke it. The client holds the
  token only in memory and checks the workspace ID on reconnect.

## Shutdown and troubleshooting

Use Ctrl-C or send SIGTERM to the foreground process. The gateway rejects new
upgrades, closes sessions, aborts outstanding reads and lets dispatched writes
finish within their existing deadlines. Neither disconnect nor shutdown calls
the backend's job cancellation endpoint. If a write response is lost, inspect
the file revision, queue or run state before retrying; the gateway never retries
mutations. Restart the gateway with a fresh backend token after restarting Rust.

- **Startup readiness failure:** check that the selected Rust process is running
  on the configured loopback port and issued the configured backend token.
- **Connection or upgrade failure:** check the exact address and path, Chrome
  trust and certificate SAN, the installed extension ID, and whether Chrome can
  reach the same loopback interface as the gateway.
- **Denied / expired:** check the gateway token, or disconnect and sign in again.
- **409 / 429 / 502 / 504:** reload before overwriting conflicting edits; let
  pending requests settle if busy; check backend availability and workspace state
  before deliberately retrying a mutation whose response was lost.

## Validation and deployment boundary

From the repository root, `bun --no-env-file test gateway/tests` uses Python 3
with the open-source `cryptography` package to generate a disposable loopback
certificate in memory. The tests connect the committed `GatewayClient` to the
real Bun listener and an isolated authenticated HTTP fixture; they neither start
Rust nor invoke models, SSH, or live builds. For a further smoke check with Rust,
start it against a disposable workspace, then use the extension to open and edit
a test file. Save from two tabs with the same initial revision to verify the
second save reports a conflict. Check file state and the run/queue views again
after disconnecting and signing back in.

Both listeners are **loopback-only**. Chrome on another computer cannot access
the VM's loopback merely by entering this URL. Remote access, networking, service
installation, public TLS and deployment are separate operational work and are
not set up by this gateway.
