# Spec for Chrome

The Manifest V3 extension opens a Spec workspace in a Chrome tab. It requires
Chrome 116 or later and a separately operated, trusted gateway implementing
[`spec.gateway.v1`](WEBSOCKET_GATEWAY.md). This repository does not provide a
production gateway. The extension does not speak SSH or forward TCP: the Spec
backend owns SSH credentials, host verification, workspace access, and run
approvals. The ordinary web application still uses its own HTTP API and does
not need a gateway.

## Build and load locally

From the Chrome extension checkout, with Bun and Python 3 installed:

```sh
cd frontend
bun install --frozen-lockfile
bun run build:extension
```

The build generates the four PNG icons and writes the standalone extension to
`frontend/dist-extension/`. In `chrome://extensions`, turn on **Developer
mode**, click **Load unpacked**, and select that directory (not the ZIP). Pin
**Spec Workspace** from Chrome’s extensions menu and click it to open the
workspace. Clicking it again focuses the existing workspace tab. After
rebuilding, reload the extension in `chrome://extensions` and reopen its tab.

## Connect

1. Get the exact WSS endpoint and a gateway-issued access token from your
   gateway administrator. The server must negotiate `spec.gateway.v1`, accept
   this installation’s extension origin, and bind the token to an authorized
   Spec workspace. For development, find the extension ID in
   `chrome://extensions`; for distribution, configure the gateway for the
   published extension’s ID. Do not wildcard the allowed extension origin.
2. In the initial gateway screen, or under **Settings → WebSocket Gateway**
   from an open workspace, enter an address such as
   `wss://gateway.example.com/spec`. Do not include URL credentials, queries,
   or fragments. Select **Save gateway address**.
3. Enter the token and select **Test connection**. When the status is
   **Connected**, select **Open workspace**.
4. Use **Disconnect** to close the session, or **Clear address** to remove the
   saved endpoint. Switching addresses or disconnecting prompts before
   discarding unsaved workspace edits. Disconnecting does not cancel remote jobs.

If the connection fails, check the exact route, Chrome’s trust in the TLS
certificate, network or proxy WebSocket support, and the gateway’s allowed
extension origin and subprotocol. For an authentication rejection or expiry,
use a valid token for that endpoint; do not substitute the local Spec server
token. Do not bypass TLS validation. If the connection drops during a save or
run, check the saved revision, queue, or run output before retrying. An
interrupted mutation may have succeeded even though its response was lost.
The extension does not replay it on reconnect.

## Privacy and permissions

The extension saves the gateway address in Chrome’s local storage for the
extension. The gateway token is not saved: it stays in memory for the session
and is cleared on disconnect, address change, terminal failure, or unload.
The extension sends the token and workspace requests (which can include file
contents, prompts, settings, or other input) to the configured gateway, and
receives workspace data and output from it. Trust both the gateway operator
and the backend operator with that data; review their storage, logging and
model-provider policies before connecting. No SSH keys are copied into Chrome.
The manifest requests no host permissions or content scripts. Executable code
is bundled with the extension; the extension page’s network policy permits
WSS, and its gateway client dials only the configured endpoint.

## Test and prepare the ZIP

```sh
bun run test:extension
bun run package:extension
```

For the smoke test, also install Playwright’s Chromium with
`bunx playwright install chromium` and make `cryptography` available to
`python3` (for example, in an activated development virtual environment). The
test uses an isolated Chromium profile, a synthetic loopback server, and a
certificate exception pinned to a fresh test-only key. It uses no real
credentials and does not validate interoperability with a production gateway
or SSH host. Manual toolbar verification is part of the unpacked-load steps;
the automated test invokes the action handler in the MV3 worker.

`frontend/spec-chrome-extension.zip` contains `manifest.json` at the root, the
workspace and output pages, the background worker, icons, and bundled assets.
The packager rejects files outside the expected layout, including source maps,
fixtures, and certificates. Before a Chrome Web Store submission, review the
manifest version for the intended release, validate the ZIP and unpacked
extension, and complete the listing’s privacy and data-use disclosures. The
local build and package commands do not upload or publish anything.
