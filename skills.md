# Spec installation and integration skills

This guide installs the [Spec web workspace](https://github.com/AI10xDev/spec)
and connects its existing optional natural-speech interface. It is a Markdown
reference, not an executable installer, authentication token, or payment
entitlement. Basic editing needs no model account, API key, GPU, or SSH host.

Spec runs a local Rust server that serves the browser UI and stores your specs.
Use the [installation guide](docs/INSTALLATION.md) for full configuration and
[Realtime voice guide](docs/realtime.md) for provider details.
To build a compatible gateway for the Chrome extension, see the
[WebSocket gateway skills specification](docs/WSG_SKILLS.md).

## 1. Choose the host and prepare tools

| Component | Installation target |
| --- | --- |
| Rust backend, frontend build tools, private configuration and spec files | Linux; for Windows users, inside a WSL2 Linux distribution |
| Browser | Current browser; for the Windows workflow below, Windows Chrome |
| Microphone and speakers | The computer running the browser, not an SSH build host |
| Optional staged coding engine | Separately installed trusted execution host; not included with this app |

The canonical installation guide validates Linux. Native Windows is unsupported;
macOS is not a validated target. **The WSL2/Windows Chrome instructions below are
a compatibility workflow, not a tested Windows or audio certification.**

Install Bash, Git, a native C/linker toolchain, Rust/Cargo, and either Bun or
Node.js with npm in the Linux environment. The documented tested baseline is
Rust 1.98 and Bun 1.3.14; the wizard checks Rust/Cargo 1.98+, Bun 1.3.14+, or
Node.js 22.12+ with npm. Python 3.9+ is also needed for the setup wizard.
Bun is preferred: it uses the committed `frontend/bun.lock`; npm does not.
These are source-documented baselines, not new platform test results.

Official tool instructions: [Rust](https://rustup.rs/),
[Bun](https://bun.sh/docs/installation), and [Node.js](https://nodejs.org/en/download).
On Debian/Ubuntu, install the native prerequisites in **Linux/WSL Bash**:

```bash
sudo apt-get update
sudo apt-get install build-essential git python3
```

Install the remaining tools using their official instructions; review downloads
and privilege requests first. Ensure `cargo` and either `bun` or both `node` and
`npm` are on the Linux shell's `PATH`. Windows installations of these tools are
not substitutes for the Linux tools used by the backend build.

## 2. Install and start locally

Use a new checkout directory. Do not overwrite an existing installation or its
private configuration. In **Linux/WSL Bash**:

```bash
cd "$HOME"
git clone https://github.com/AI10xDev/spec.git spec-app
cd spec-app
./setup.sh --check
```

This selects the current default branch. For a pinned release instead, follow
[Install a release](docs/INSTALLATION.md#install-a-release). Never embed access
tokens in clone URLs. `--check` performs local prerequisite checks; exit code 1
means requirements are incomplete, not that setup has installed them.

Choose **one** start path after resolving missing prerequisites:

- **Guided:** run `./setup.sh`. Describe your needs in plain text without secrets,
  confirm your spec directory and loopback port, and choose local-only operation
  unless you intentionally configured remote builds. Review all settings. Saving
  and downloading/building/starting require separate confirmations. Use
  `./setup.sh --dry-run` for the interview without saving or launching.
- **Direct local editor:** run the following in **Linux/WSL Bash**. The absolute
  workspace path keeps your specs separate from the application checkout.

```bash
SPEC_WORKSPACE="$HOME/specs" ./run.sh --local
```

Launching downloads frontend/Rust dependencies, builds the app and starts it.
`--local` disables remote builds; it is **not** offline mode or a network sandbox.
No system service is installed. Open the **full printed loopback URL**, including
its `#token=...` fragment (normally `http://127.0.0.1:4780`). The token changes on
restart; do not share it. Do not expose this single-user app through a public
proxy or tunnel.

Create a harmless `first-task.md`, save it, then reopen it from **Saved files**.
Confirm the text survived before using important data. Stop the server with
Ctrl+C in its terminal. A saved default wizard setup can be restarted from
**Linux/WSL Bash** without repeating the interview:

```bash
bash "$HOME/.spec-setup/start.sh"
```

That command applies only after the wizard saved that directory. For a custom
setup directory, use its generated `start.sh`. Reusing the saved launcher also
preserves its selected private settings; starting `run.sh` directly is not an
automatic import of an earlier wizard profile.

### Private state and existing installations

Back up specs and configuration before changing them. Existing workspace files
are edited in place. Keep specs and setup files outside `frontend/`, frontend
assets, and `backend/target/`: builds can publish or remove those locations.
The workspace must not be group/other-writable. Prefer a new private directory
to weakening checks or recursively changing unrelated files' permissions.

The default wizard directory `~/.spec-setup/` is private (`0700`); optional
profile/voice files are `0600`. Keys are **permission-protected plaintext, not
encrypted**. Keep them out of source control, screenshots, shell history, spec
text and general setup notes. Existing setup directories are not overwritten;
use a new private output directory for a different setup. See
[Private files and reruns](docs/INSTALLATION.md#private-files-and-reruns).

## 3. Windows: WSL2 backend, Windows Chrome

1. Follow Microsoft's [WSL installation instructions](https://learn.microsoft.com/en-us/windows/wsl/install).
   On a supported Windows installation, a new Ubuntu installation can be started
   from **Windows PowerShell as Administrator** (restart if requested):

   ```powershell
   wsl --install -d Ubuntu
   ```

2. For an existing installation, inspect it first; do not reinstall or delete a
   distribution. In **Windows PowerShell**, confirm Ubuntu is running as WSL2:

   ```powershell
   wsl --list --verbose
   ```

   If it is version 1, back up the distribution and follow Microsoft's conversion
   guidance before proceeding. Finish Ubuntu's first-run user setup.
3. Open the Ubuntu terminal. Run sections 1 and 2 in **WSL Bash**, not PowerShell.
   Keep the checkout, specs and private settings in the Linux home filesystem,
   rather than `/mnt/c`, to retain Linux permission behavior.
4. Leave the WSL server running and paste its full printed loopback URL into
   **Windows Chrome**. WSL normally forwards Linux services to Windows localhost;
   see [WSL networking](https://learn.microsoft.com/en-us/windows/wsl/networking).
   If it fails, check that the process is still running, the port is correct and
   localhost forwarding is enabled under your WSL/VPN policy. Do not solve this
   by binding publicly, opening broad firewall rules or disabling authentication.
5. For voice, allow Windows microphone access for desktop applications and grant
   Chrome's permission for this local site. Select the intended input/output
   device in Windows and Chrome. Chrome owns audio capture/playback; this workflow
   does not require piping microphone audio into WSL or installing WSL audio services.

## 4. Optional natural speech (STT/TTS compatibility)

The app already supports OpenAI and Azure OpenAI Realtime voice via browser
WebRTC: speak naturally, pause, and hear a spoken answer. This is **native
speech conversation**, not a standalone speech-to-text/text-to-speech API or an
offline dictation engine. Input transcription is disabled by default; do not
expect verbatim speech to appear in or edit the spec. The assistant is instructed
to be read-only and has no tools to execute commands or builds.

### Configure only the selected provider

Configure the **Rust server process**, inside WSL for the Windows workflow:

| Provider | Server-side settings |
| --- | --- |
| OpenAI | `OPENAI_API_KEY`; optional `OPENAI_REALTIME_MODEL` (default `gpt-realtime`). Requires Realtime model access and funding. |
| Azure OpenAI | `AZURE_OPENAI_REALTIME_ENDPOINT`, `AZURE_OPENAI_REALTIME_API_KEY`, and `AZURE_OPENAI_REALTIME_DEPLOYMENT`. Requires an existing accessible Realtime deployment, not merely a text-chat deployment. |

Use trusted private configuration; do not paste keys into command history,
browser storage, frontend environment variables or source files. The wizard can
save Azure voice settings independently. For an **existing** private Azure
voice-only dotenv file, the documented launch selector is, in **Linux/WSL Bash**:

```bash
SPEC_AZURE_REALTIME_ENV_FILE="$HOME/.config/spec/azure-voice.env" ./run.sh --local
```

The file must already exist with your valid settings; this command neither
creates it nor provisions a service. Keep text-chat settings unchanged. Existing
process exports take precedence over file values. See the
[Azure setup and precedence rules](docs/realtime.md#azure-setup) and
[OpenAI setup](docs/realtime.md#setup), then restart the actual server and reload
Chrome. Browser or remote-build-host settings are not automatically transferred
to the local server. A voice capability flag verifies configuration, not network
connectivity, quota or model access.

### Consent, conversation and stopping

1. Use a harmless spec/output sample first. Before starting, understand that the
   selected provider receives a snapshot of the filename, current possibly
   unsaved spec and available displayed output, plus microphone audio while
   connected. Audio travels from the browser to the provider; it is not proxied
   through the Rust server. Review the provider's data policy and costs.
2. Open session chat and select **OpenAI voice conversation** or **Azure OpenAI
   mic**. Opening the panel alone does not request microphone access. Select
   **Start voice conversation** or **Start Azure voice conversation**, then grant
   permission deliberately. Cloud usage incurs provider charges.
3. Wait for the connected status, speak, and pause for a spoken response. If
   playback is blocked, select **Resume audio**. The microphone stays live while
   connected, including during replies and when playback is blocked.
4. Select **Stop voice conversation** (or the Azure equivalent), or close the
   panel, to release the microphone. Confirm Chrome's capture indicator clears.
   Starting one provider stops the other voice session in that chat window.
5. Stop and start a new session after changing the spec/output if you want fresh
   context. Context is captured at connection time, not continuously refreshed;
   text-chat history is separate. Transcripts, when supplied, may be imperfect.

The backend sends English-only conversation guidance; this is **not a guaranteed
language filter**. Use natural English, with any accent. Test language/noise
behavior before relying on it. A successful install does not certify speech
recognition, accessibility coverage, or audio hardware compatibility.

### Local verification and troubleshooting

- **Missing prerequisites:** rerun `./setup.sh --check` inside Linux/WSL after
  installing the required tools. Do not bypass version or private-directory checks.
- **Editor unavailable or unauthorized:** confirm the server is running and use
  its latest full token URL. Keep the loopback origin; never publish the token.
- **Voice unavailable:** review the selected provider's server configuration,
  restart the server and reload the page. Text chat and voice are independent.
- **Microphone denied/missing:** check Windows device/privacy settings, Chrome
  site permission and device selection. Use localhost or HTTPS; do not disable
  browser secure-context checks. Another app may be holding the microphone.
- **No sound:** check output device/volume and **Resume audio**, or stop voice if
  you do not intend to keep transmitting. Headphones can reduce feedback.
- **Connection/provider failure:** check outbound HTTPS from the server, WebRTC
  connectivity from Chrome, provider model access and billing/quota. A VPN or
  firewall can block media. Do not disable network protections; seek an approved
  network configuration. Sanitize logs before sharing them.

Manual acceptance on each actual Windows/WSL/audio setup: verify save/reopen,
explicit microphone consent, a spoken reply after a pause, blocked-playback
recovery if encountered, and microphone release on Stop/close. These are checks
to perform, **not claimed completed tests**. Basic editing remains available
without configuring a voice provider.

## 5. Optional coding-engine integration

Installing Spec does not install or configure its external staged coding engine.
Do not treat wizard provider settings as execution-host configuration. Follow
[Enable remote builds](docs/INSTALLATION.md#enable-remote-builds) and
[Install the external runner](docs/INSTALLATION.md#install-the-external-runner)
only when you intentionally want that integration. The app uploads the saved
spec; it does not synchronize your local project checkout or fetch generated code
back automatically. Keep the engine checkout separate from the project it edits,
and retain the host's approval and authentication controls.

This artifact documents existing installation and voice paths only. It adds no
payment endpoint, database schema, new speech service, or native-Windows backend.
