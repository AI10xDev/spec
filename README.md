# Spec In Everyday Development

Spec gives you a place to describe a coding task in plain language, save it, and
view an AI coding run's output beside it. Think of a **spec** as a short work
request: what is wrong, what should change, and how you will check the result.
You do not need a formal requirements document.

Start with a small task such as fixing a form, adding a filter, or improving a
README. Spec helps organize that work; you still review and test the changes.

[Spec v0.1.16](docs/releases/v0.1.16.md) is a source-only release. It adds
staged builds, a separate Performance review window, and research reports.
See the release notes for upgrade guidance and validation status.

Choose **Auto when safe** (the visible default for new editor launches) or
**Review plan first**, then **Save & run**. A Builder explores and assesses the
saved snapshot. Auto when safe may start one fresh Integrator for a clear,
low-risk, reversible local change without another confirmation. Higher-risk or
unsupported assessments require **Review & implement**; unanswered questions
require feedback. Review plan first retains **Approve & implement**. Legacy runs
remain manual. Typing, autosave and chat never start work; queued launches capture
the mode you explicitly selected, not their parent's authorization.

Runs can edit files, execute tools and incur ordinary model costs. Model risk
assessment is **not a safety guarantee or sandbox**. Pause pending automatic
handoff or stop the linked Integrator once started. See
[staged builds](docs/SUPERVISED_BUILDS.md) for recovery and boundaries.

## Choose Your Starting Point

| I want to... | Start here |
| --- | --- |
| Try the editor and save task descriptions | [Install and open Spec](#install-and-open-spec). No AI account or remote server needed. |
| Have an AI work on my project | Try the editor first, then [enable coding runs](#optional-enable-coding-runs). This requires a separately prepared development server. |
| Run a bounded follow-up review | Open **Performance** and review a [recursive batch](docs/RECURSIVE_MAINTENANCE.md). The [saved-spec maintenance switches](docs/MAINTENANCE.md) are separate, and neither flow authorizes publication. |
| Share instructions with local computeruse | Configure the opt-in [shared-file bridge](docs/COMPUTERUSE.md), then use the editor's Computeruse toggle. |
| Write clearer tasks | Use the [everyday examples](#everyday-examples). |
| Understand every setting | Read [Installation](docs/INSTALLATION.md) and the [configuration reference](REFERENCE.md#configuration). |
| Compare repository features | Use **Feature review** in **Output & logs** for cited PDF and Markdown reports. See [scope and Azure image setup](docs/FEATURE_REVIEW.md). |
| Research a question on the web | Use **Deep research** beside the editor's **Saved/Unsaved** badge for a read-only Exa report and Markdown download. Configure the key and preferences in **Settings → Exa Deep Search** (or server-side `EXA_API_KEY`); see [privacy, limits and setup](docs/DEEP_RESEARCH.md). |

## Install And Open Spec

### Guided Setup

For the conversational setup flow, clone the release and run:

```sh
git clone --branch v0.1.16 https://github.com/AI10xDev/spec.git
cd spec
./setup.sh
```

The wizard needs Python 3.9+ and Linux. Describe your requirements in a free-text
area, then answer short prompts rather than navigating option menus. Enter keeps
the defaults: local editing, `~/specs/`, port `4780`, and no new AI credentials.
It checks build dependencies and can collect optional SSH, AI, and Azure voice
settings. No model account is needed to run the wizard.

You review everything before saving. Starting the build is a separate question;
OS packages are never installed automatically. Saved setup lives privately in
`~/.spec-setup/`, outside the checkout. For later launches, use
`bash "$HOME/.spec-setup/start.sh"`.

Use `./setup.sh --dry-run` to preview, `./setup.sh --check` for dependency checks,
or `./setup.sh --no-animation` for static output. See the
[wizard guide](docs/INSTALLATION.md#guided-setup) for secrets,
existing configuration, and rerunning setup. The manual instructions below
remain available and do not require Python for local editing.

### 1. Prepare Your Computer

Use a Linux computer. Windows is not supported by this version; macOS has not
been validated. You need an internet connection for the initial downloads.

Install these tools first if you do not already have them:

- **Git**, to download the project.
- **Rust and Cargo**, to build the app. Follow [rustup](https://rustup.rs/); this release was tested with Rust 1.98.
- **Bun**, to prepare the browser interface. Follow [Bun's installation guide](https://bun.sh/docs/installation); this release was tested with Bun 1.3.14. Node.js 22.12 or newer with npm is an alternative.
- **Linux build tools**. On Ubuntu or Debian, `sudo apt-get install build-essential git` installs the native build tools and Git.

Open a new terminal after installing the tools. These checks should print version
numbers rather than "command not found":

```sh
git --version
cargo --version
bun --version
```

If you chose Node.js instead of Bun, check `node --version` and `npm --version`.
There is no prebuilt app installer in v0.1.16, so the first launch builds the app
on your computer. You do not need a GPU.

### 2. Download And Start

In a terminal, from a folder where you keep projects, run:

```sh
git clone --branch v0.1.16 https://github.com/AI10xDev/spec.git
cd spec
unset SPEC_COMMAND
./run.sh --local
```

This downloads a known release and starts Spec without remote coding runs.
The staged workflow described here requires the current staged Spec implementation
and a separately upgraded execution host; the older tag is not a staged-workflow
installation guarantee.
`unset SPEC_COMMAND` clears an old setting that this version no longer accepts;
it is harmless if you have never set it. A Git "detached HEAD" notice is expected
when downloading a release tag; it is not an installation error.

Wait for the build to finish. Open the **full address printed in the terminal**,
including its `#token=...` part. It normally starts with
`http://127.0.0.1:4780`. The token is your private access link: do not share it or
make the server public.

Keep the terminal running while using the app. Press **Ctrl+C** there to stop
the local app. Next time, run `./run.sh --local` from the same `spec` folder and
open the newly printed link; the previous token will no longer work.

### 3. Save Your First Task

1. In the sidebar's **New filename** field, enter `fix-contact-form.md`.
2. Click the adjacent **+** button, labeled **Create file**.
3. Enter a short task, for example: "Show a helpful error when the contact form's email address is missing. Keep the rest of the form unchanged."
4. Click **Save**. Confirm that the unsaved indicator clears.
5. Open the file from **Saved files** to return to it later.

Edited active tabs also autosave, but an explicit Save is a useful habit before
leaving. Saving stores the task; **it does not change your application's code**.
In local mode, **Save & run** is disabled. That is expected, not a setup failure.

Your files normally live in the `workspace/` folder inside the Spec checkout.
To keep them separately, stop the app and use this command for future launches:

```sh
SPEC_WORKSPACE="$HOME/specs" ./run.sh --local
```

This selects a folder for your task files, not the application's source code.
Existing files there are edited in place, so back them up if needed. Use a flat
folder of ordinary text files, not nested folders or links to files elsewhere.

## Optional: Enable Coding Runs

Skip this section if you only want to write and organize specs.

**Spec includes the staged coding workflow:** Builder exploration/planning,
Integrator implementation, the optional read-only Supervisor, and their workflow
runner source. The maintained source under [`session/`](session/README.md)
includes tests and an MIT license, with its source provenance documented there.
The host still needs a compatible executable runtime and provider configuration;
Spec does not install or deploy these to your execution host.

Coding runs use SSH, a secure connection to another Linux machine where your
project and coding engine are already installed. You may need help from whoever
manages your team's development server.

Before continuing, you or that person must:

1. Put a checkout of your project on a trusted development server, with its dependencies and tests ready. Use a separate branch for the task.
2. Use Spec's [included staged coding workflow and runner source](session/README.md). The workflow already defines the Builder, Integrator and optional read-only Supervisor roles; configure compatible runtime and provider access on the trusted execution host.
3. Follow the [staged execution-host setup](docs/SUPERVISED_BUILDS.md#execution-host-setup). In trusted remote `~/.bash_aliases`, export `SPEC_WORKFLOW_RUNNER=/absolute/path/to/script/run-spec.sh` pointing to an executable. The adapter requires `--workflow-version` to print exactly `spec-workflow-v1` plus a newline, then invokes that runner directly. There is no legacy `spec build` fallback for builds or continuations. Install the trusted runtime `~/projects/Agent.md` separately; the repo's `Agent.md` is only a snapshot, not deployed policy.
4. Connect over SSH once, verify the server's identity through a trusted channel, and confirm you can sign in. The app cannot stop to ask for a password or key passphrase; use an SSH agent for an encrypted key.

Stop the local-only app. From the Spec folder on **your own computer**, start it
with your actual connection details:

```sh
unset SPEC_COMMAND
SPEC_WORKSPACE="$HOME/specs" \
SPEC_SSH_TARGET="user@build-host" \
SPEC_SSH_KEY="$HOME/.ssh/spec_ed25519" \
SPEC_SSH_WORKSPACE="/home/user/my-app" \
./run.sh
```

Replace the example values before running:

| Setting | What to put there |
| --- | --- |
| `SPEC_WORKSPACE` | The folder on your computer where you save task descriptions. Use the same folder as before to keep seeing those files. |
| `SPEC_SSH_TARGET` | Your server login and address, or a configured SSH host alias. |
| `SPEC_SSH_KEY` | An existing private-key file on your computer. Use `SPEC_SSH_KEY=""` instead if your SSH configuration/agent already supplies the identity. |
| `SPEC_SSH_WORKSPACE` | The full path to your project's checkout on the server. |

Do not simply drop `--local` without supplying your settings: the launcher's
defaults refer to the original developer's machine setup.

**Your local project files are not synced.** Spec uploads the saved task
description, not your project's source tree. It does not install your project's
dependencies or copy changed code back to your computer. Review the changes in
the server's checkout and bring them back through your normal Git workflow.
Spec also does not deploy or upgrade the host runner, engine or policy. No live
host deployment was performed for this documentation update.

Use a development environment, not production. A coding run can edit files,
execute commands, use available credentials, and incur AI charges. Automatic
per-request `once` tool approval is handled by the runner, not global `always`
grants. Runtime questions are **not autoanswered**, even recommended options;
the agent reports them as questions/blockers for later feedback. Read/edit are
allowed, while `task`, `external_directory`, `glob` and `grep` are denied. These
tool rules and advisory host policy do not sandbox shell effects. Do not
give it customer data, secrets, or access it does not need.

### What About AI Settings?

**Exa Deep Search** has a separate Settings section: a server-held key,
enable switch, 1–10 returned pages, and optional include/exclude domain filters.
A saved Exa key overrides `EXA_API_KEY`; blank retains it, Remove saved key
restores environment fallback, and Reset Exa settings restores defaults too.
Saves apply to future research immediately without paid queries or changes to
model profiles/build approvals. The restricted server file is not encrypted.
Only explicitly submitted questions and configured filters go to Exa; usage may
incur charges. See [Exa setup, privacy and reset semantics](docs/DEEP_RESEARCH.md).

**Settings** lets you configure a provider for optional chat and writing
suggestions, and select a profile for supported separate agent workflows. It does
not install the remote engine or download a local model. You can skip it for basic
editing.

Staged builds and continuations require **`azure/gpt-6.2-astra` for Builder and `azure/gpt-6.2-sol` for Integrator** on the remote host
and reject selected single-model execution profiles. Clear the selected profile
with **Reset to environment** before staged builds; this does not configure remote
stage models for you. Recursive Performance uses these staged models; repository
save and Optimize have separate execution requirements.

For remote runs, a saved AI profile, including its API key, is sent over SSH to a
private temporary file on the server. Trust that server and the account running
the agent with those credentials. Settings are stored privately, but are not
encrypted at rest.

`--local` disables remote builds, not previously configured AI features. Writing
suggestions can send unsaved text to the selected provider. Keep API keys in
Settings, not in your specs, and see [AI settings](REFERENCE.md#ai-settings) before
using sensitive material.

## Your First Bug-Fix Run

Once remote setup is working, expand `fix-contact-form.md` into a task like this.
Replace the project path with your real remote checkout path:

```text
## Where to work
Use /home/user/my-app on the branch fix/contact-form.

## Problem
Submitting the contact form with an empty email gives no useful feedback.

## Expected result
Show an error beside the email field when it is empty or invalid.
Keep the user's message so they do not have to type it again.
Keep valid submissions working as before.

## Boundaries
Use the existing form styling and validation approach.
Do not add dependencies or change unrelated pages.
Do not commit, push, deploy, or contact production services.

## Check the work
Builder: inspect the project's checks and plan the fix; preliminary tests and experiments are allowed.
Do not implement end-to-end before explicit approval in Spec.
Integrator, after approval: implement and add tests for empty and invalid email input.
Report the changed files, test commands and results, and anything not checked.
```

1. Confirm the remote checkout is on the intended branch and has no conflicting work. A branch name in the spec is not proof of the checkout's current state.
2. Click **Save & run**, read the warning, and confirm the Builder sweep. Output appears beside the spec.
3. Read its separate **Builder report** and inspect the preliminary remote edits/checks. `git status` and `git diff` there are useful starting points. Use **Send & revise builder** to resolve questions or revise the plan.
4. Click **Approve & implement** only when ready to authorize that report. This starts a fresh Integrator using the original saved snapshot and approved handoff, not current editor changes or drafts.
5. Read the **Integrator report** and inspect the actual implementation. Run the relevant tests and try empty, invalid and valid input, including on a narrow screen. Report validation and a successful status do not prove correctness.
6. If something is missing, use **Send & continue** for an Integrator follow-up, such as "The error disappears when I resize the page. Fix that and add a regression test."
7. Once verified, commit and open a pull request through your normal review process. Spec does not make review or deployment decisions for you.

### Save, Run, Or Continue?

Use **Download output PDF** in **Output & logs** to download the selected session's
available logs, including retained runs. It also works in
the maximized output window. The PDF captures a snapshot at click time with the
run ID, status, export time, and warnings for incomplete or truncated output; it
does not fetch missing history or include editor text or unsent follow-ups.
Logs are wrapped and paginated, terminal styling is removed, and unsupported
Unicode glyphs are represented explicitly as `[U+XXXX]`. Export runs locally in
the browser without starting a run or saving changes. The editor's **Download**
button still downloads the spec as text.

| What you want | What to use |
| --- | --- |
| Keep your writing without starting work | **Save**. |
| Explore the requirements currently in the editor | **Save & run** starts a Builder; during an eligible active build, confirm queueing a snapshot for a fresh Builder instead. |
| Revise a successful Builder report | **Send & revise builder** or **Use recommended & revise builder**; stays in that session, never approves implementation. |
| Authorize end-to-end implementation | **Approve & implement** for the latest successful Builder report; starts a fresh Integrator. |
| Ask a successful Integrator to do one more thing | **Send & continue** or **Use recommended & continue**; stays in that Integrator session and approved scope. |
| Ask about the task or output without changing code | **Session chat**, if an AI provider is configured. This is separate from the coding agent. |

**Continue does not send editor changes**, even if they autosaved. If you rewrote
the spec, use a new **Save & run** instead. Do not start another run against the
same project just because output is quiet; first check whether the current one
is still working.

Stage, original snapshot, validated report and approved handoff persist in private
run records. Reports are displayed separately from truncated runtime logs. Approval
sends `POST /api/runs/{id}/approve` with `{}` and never includes editor changes or
feedback drafts. Resolve those changes/drafts and queued revisions first; changed
requirements need a new Builder. Every Integrator follow-up retains the original
approved Builder handoff as context, not additional permissions.
The server rejects approval if saved spec content differs from the original
snapshot or that Builder has a pending saved-build queue entry, even if a client
tries to bypass the UI guards.

During an eligible active build, **Save & run** can queue a fixed saved-editor
snapshot for execution after confirmed successful completion. This queue survives
browser/server restarts; later editor changes do not alter it. Unlike browser-only
queued feedback, it does not need the chat page to stay open. See
[saved editor follow-ups](docs/FEATURES.md#queue-saved-editor-follow-ups).
Saved-editor queues always start Builders; browser-only feedback queues stay in
the same stage/session. Neither queue autoapproves integration.

### Track What You Have Checked

After you verify a requirement, place the cursor on its line and press **/** to
mark it complete. Press it again to reopen the requirement. Use **Alt+/** when
you want to type an ordinary slash outside code blocks.

The saved text uses `# ` for a completed line:

```text
## Contact form
# Show an error beside the email field when it is empty or invalid.
Keep the user's message so they do not have to type it again.
```

Here, only the error-message requirement is complete. Use `##` for headings in
your specs, not `# `, so a heading is not mistaken for completed work. Marked
lines remain context; the agent is instructed to work on the pending lines.

## Everyday Examples

Keep each example in its own file. Add the real project location and any known
test commands before running. Prefer one change you can review in a sitting to
"build the entire product."

### Add A Small Feature

Save as `filter-orders.md`:

```text
Add an "Open orders only" checkbox above the existing orders list.
Leave the current list unchanged when the checkbox is off.
When it is on, show only open orders and a clear message if there are none.
Follow the existing page styling. Do not change the database or add packages.
Test switching the filter on and off, including an empty result.
Run the relevant existing checks and report what you could not verify.
Do not commit, push, or deploy.
```

Before marking this done, try the empty state and verify that switching the
filter off restores all orders.

### Understand Unfamiliar Code

Save as `understand-login.md`:

```text
Explain how sign-in works in this project, from the form to the session.
Do not edit files or run commands that change data.
Identify the main source files and existing tests.
Explain where a "remember me" option would fit and any risks to discuss first.
Propose a small implementation plan, but do not implement it yet.
```

If you later want implementation, write those requirements and obtain a new
Builder report before **Approve & implement**. "Do not edit" is an instruction
to the agent, not an enforced read-only environment.

### Improve Project Documentation

Save as `improve-setup-guide.md`:

```text
Improve the README so a new teammate can run this project locally.
Check the current scripts before documenting commands.
Explain prerequisites, setup, starting the app, and running tests.
Include common setup problems and how to recognize a successful launch.
Do not change application code or include real credentials.
Check the links and report which commands you actually tested.
Do not commit or push.
```

Try the resulting steps from a clean development checkout before relying on
them for onboarding. An installation command written in a document is not
evidence that it worked.

## A Routine That Works

- **Before starting:** pick one outcome, use a dedicated branch, and note the starting state. Preserve unrelated work.
- **While writing:** describe an observable result, what must stay unchanged, and how to check it. Replace "make it better" with concrete examples.
- **During the run:** read warnings and watch costs. The outer supervisor has no overall time limit, but the staged runner enforces the host policy's execution deadline and any numeric executing-actor token budget. A keep-alive only means the process is alive.
- **Before merging:** review the diff, tests, and user-visible behavior. Keep unverified requirements pending.
- **With teammates:** share reviewed specs and pull requests, not the app's access token or private logs. Different spec filenames do not isolate changes to a shared checkout; use separate checkouts for parallel work.

## When Something Goes Wrong

| What you see | What to do |
| --- | --- |
| `cargo`, `bun`, or `npm` is missing | Finish installing the prerequisite, reopen the terminal, and retry. For a linker error on Ubuntu/Debian, check that `build-essential` is installed. |
| A complaint about `~/ip` or an SSH key when you only want the editor | Start with `./run.sh --local`. |
| The browser says unauthorized after restarting | Open the new full token URL printed by the server. |
| The port is already in use | Stop the previous local app, or launch with `SPEC_PORT=4781 ./run.sh --local` and follow its printed URL. |
| Save & run is disabled | It is expected in local mode. With remote execution, check unresolved runs, existing queues, and pending saves. Eligible active builds allow queueing a saved snapshot rather than starting a duplicate run. |
| A save conflict appears | **Download** your draft first. Close its editor tab and confirm discarding that editor copy, then refresh **Saved files**, reopen the file, and merge your changes. Selecting the already-open tab will not reload it. |
| The browser closed or the connection dropped during a build | Reopen the app and saved spec, then use **Load nohup output** or **Active runs** to inspect the existing run before retrying. |
| You need to stop a build | Use **Stop run** and check that cancellation is confirmed. Closing the browser or stopping the local app normally does not stop an uploaded remote build. |
| The agent cannot find your project or engine | Check the remote checkout path and [staged host setup](docs/SUPERVISED_BUILDS.md#execution-host-setup), including the executable runner and exact capability probe. Installing something locally does not install it on the server. |

For more detail, see [Development workflows](docs/WORKFLOWS.md), the
[workspace guide](docs/FEATURES.md), and
[installation troubleshooting](docs/INSTALLATION.md#troubleshooting).

## Direct Support

Need help installing or using Spec? Visit [00z.ai](https://00z.ai) for direct
support.

## Performance button

Open **Performance**, paste a trusted public GitHub link, and review the pinned
commit before choosing **Approve & run**. No saved spec is needed. With a
configured execution host, the popup shows iteration progress and output while
the approved batch runs. Changes stay on an isolated task branch; nothing is
pushed. See [Recursive Performance](docs/RECURSIVE_MAINTENANCE.md) for limits and
the saved-spec alternative.

The previous Gemma launcher and project search are retired; see
[retirement and legacy optimizer](PERFORMANCE.md) and the [source archive](archive/performance/README.md).
