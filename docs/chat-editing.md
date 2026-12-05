# Session Chat Editing

Session chat is bound to the selected named spec or unsaved draft, independently
of workspace tab changes. **Open session chat** opens or focuses its composer,
even with execution disabled, no run, or while viewing Performance/retained logs.
It uses the selected file's associated run, not an unrelated displayed log.
Opening chat does not save a file, start a build, ask the provider or enable a mic.
Without a selected file there is no launcher. Text answers require a configured
model provider and remain read-only: they cannot execute commands or edit files.

The latest file buffer is required; if the opener is unavailable, chat reads the
named saved file. A missing/unreadable file is an error, not an empty invented
spec. Reopen the file in the workspace or retry; the question is retained.

Text chat's editor-context handshake does not require `crypto.randomUUID` or a
running build. It uses a fresh request nonce with same-origin/opener/file checks,
including on browsers where `randomUUID` is unavailable. HTTPS is still
recommended for remote access; this compatibility fix does not secure HTTP or
remove the separate secure-context and permission requirements for voice.

Session output is optional. Before each question, chat refreshes it with a
three-second deadline and cancels abandoned requests. Failed or unavailable
output is omitted, never replaced by cached logs. The UI discloses **Session
output unavailable — answering from this file only**, including for the last
answer after previews recover. Authentication failures (401/403) still block
submission. An outage is not evidence that the run ended or changed.

Run-backed, known-no-run and unavailable-output conversations are separate:
crossing contexts clears earlier conversation after a successful answer, with a
visible notice. Prior run discussion is never sent as hidden evidence in a
file-only fallback. **Inspect last answer input** retains the exact input
snapshot independently of polling. Provider errors retain the draft/history for
retry. Voice retains its own configuration, consent and context-error behavior.

Press **Enter** to send a question or **Shift+Enter** to insert a new line.
IME composition does not submit. Questions remain available for retry on errors.

## Spec editor shortcuts (not the chat composer)

| Key | Behavior |
| --- | --- |
| Tab | Soft spaces to the next two-column stop; indent selected logical lines by two spaces. Never accepts ghost text. |
| Shift+Tab | Accept a visible, current ghost suggestion; otherwise navigate backward. |
| Shift+Enter | Replace selection with a newline and the line's leading spaces/tabs up to the insertion point. |
| Enter | Normal newline, without added indentation. |
| Escape then Tab | Dismiss ghost text and leave the editor forward (one-shot). |
| Accept part button | Accept the same suggestion with mouse/touch. |

Spacing and auto-indented newlines are single undo steps, using the existing
per-file undo history. Mixed indentation is preserved; headings, bullets and
completion markers are not copied. IME and Ctrl/Meta/Alt combinations are not
spacing shortcuts. Save/run and completion-marker shortcuts remain unchanged.
Chat, build feedback and Agent.md do not inherit these Spec-editor shortcuts.

## Explicit Agent.md editing

Select **Edit Agent.md** inside chat to create or edit the workspace's exact
`Agent.md` filename. **Save Agent.md** writes it using the existing authenticated,
revision-checked file API. The editor works even when AI chat is unconfigured.
Enter inserts normal newlines in this editor; it never sends a chat message.

Drafts stay in memory when the editor is hidden. Leaving the page warns about
unsaved edits; drafts are not persisted across reloads. A failed save retains
the draft. If another window changed the file, copy your draft before using
**Reload Agent.md**, which asks before discarding unsaved content. Saving never
overwrites a newer on-disk revision automatically.

This is an explicit user-controlled file editor, not model-side tool execution.
Saving does not automatically load `Agent.md` into AI instructions or synchronize
it into remote builds. Existing workspace tabs retain their own buffers and
revision checks, so edits in those tabs are not silently replaced.

The separate mic button opens an [OpenAI Realtime voice conversation](realtime.md).
Voice requires server-side `OPENAI_API_KEY`; Azure text chat remains independent.

## Repository Save Locking

Repository saves exclude both backend builds and `remote-build.sh` batch builds
in the same Git worktree, including sibling workspace directories and symlinks.
Normal builds can still run concurrently. Linked Git worktrees have separate
indexes and locks.

The private Git-directory `spec-harness` registry records the session directory
and operation type. A lost lock alone does not prove completion: unresolved saves
block all launches, and unresolved builds block saves. Legacy path-only records
are treated as potentially unresolved saves. Interrupted batch runs retain their
records; only a validated terminal status permits retirement. Do not delete an
unresolved record merely to retry: first establish that its work has stopped.
