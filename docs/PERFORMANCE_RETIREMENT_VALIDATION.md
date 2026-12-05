# Performance retirement validation

## Scope and provenance

The former Gemma Performance launcher and Explore project search are retired.
The header button remains a local typed click/open/close placeholder, with keyboard
activation, Escape inside the panel, focus return and Settings disablement. No
replacement business workflow, global event listener, timer or API request was
added. React owns the event lifecycle.

`archive/performance/manifest.json` records 43 original files from commit
`2258f924386ceee2afa3596ef8efa6d1d68a9382`: dedicated retired source/tests plus
pre-edit shared integration and documentation snapshots. All SHA-256 hashes and
bytes were checked against that commit. The original archive remains intact.
The separately validated chat compatibility fix is commit `2258f92`.

The legacy `/api/optimize` payload contracts, `performance.py` / `optimize.py`,
shared authentication, SSH validation, provider redaction, staged/adaptive builds,
and historical unresolved Performance job conflict guards remain active.
No runtime records were migrated, deleted or relabeled.

## Checks actually completed

| Check | Result |
| --- | --- |
| Frontend `bun run typecheck` | Passed |
| Frontend `bun run test:unit` | 16 files, 287 tests passed |
| Frontend `bun run build` | Passed |
| Full frontend `bun run test:e2e` | 319 Chromium tests passed |
| Backend locked/offline `cargo test -- --test-threads=2` | 320 unit tests and 21 integration tests passed |
| Fresh locked/offline backend build | Passed |
| `python3 -B -m unittest performance_test optimize_test -v` in `backend/src` | 78 tests passed |
| Bash syntax checks, separately for remote-build, remote-alias, remote-supervisor, remote-provider | Passed |
| `python3 scripts/check-performance-archive.py` | 43 files match hashes and source revision; active entry points disconnected |
| `git diff --check` | Passed |

Rust validation used `CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0` to fit the
available disk, and unset inherited `SPEC_WORKFLOW_RUNNER` for isolated fixtures.
Cargo was invoked by its installed absolute path because it was absent from PATH.
Only reproducible ignored build artifacts in this checkout's `backend/target`
were cleaned; no runtime data or unrelated workspace was cleaned.

Before the separate chat commit: typecheck, all 287 frontend unit tests, production
build and 27 editor/chat browser tests passed, including saved/unsaved no-build
chat with `crypto.randomUUID` unavailable.

### Retirement assertions

- Browser tests cover 320/390/1440 px, execution enabled/disabled, idle periods past
  the former polling intervals, repeated mouse/Enter/Space activation,
  Close/Escape focus return, Settings unmount, file changes, reload and detached
  output. Request observers reject retired API traffic instead of satisfying it
  through legacy mocks.
- Unit route tests and a real server integration test verify GET/POST 404s for
  every retired route, with and without execution configuration. A fake SSH marker
  remains absent; retired paths cannot create run records. Existing API auth still
  returns 401 without the token, and static UI delivery still works.
- Old `performance` launch mode exits 125 before run storage creation.
- Existing optimizer, cancellation, recovery, shared locks, legacy namespaces,
  provider redaction and staged/adaptive workflow tests pass. Archived dedicated
  launch tests are outside normal discovery, not counted as passing active tests.

## Failures encountered and repaired

Initial compile/test passes exposed references to removed fields/modules and old
route expectations; these were removed or adapted, not bypassed. Browser fixtures
still expected the old form/output selector. Mixed tests retain active-run,
feedback, PDF export and modal assertions with the new placeholder. Two older
review fixtures were aligned with the existing Shift+Tab completion binding and
explicit manual handoff selection. The Python lock fixture needed current staged
launch arguments; its lock-exclusion assertions now execute and pass.

A real static fallback test demonstrated that unknown POST APIs returned 405;
the fallback now returns 404 for unknown `/api/` paths while retaining normal
static delivery and authentication for registered APIs.

Combined browser validation also exposed handoff-only terminal cache polling
replacing newer explicitly read disk output after a failed log read. The merge
now preserves the newer output and unavailable warning until a successful
explicit read. Both the real-server recovery test and a deterministic mocked
regression in `performance-retirement.spec.ts` pass.

Final full suites passed after these repairs; earlier failed runs are not counted
as validation successes.

## Boundaries

Tests use loopback servers, fake SSH, fixture providers and stubbed model/container
operations. No real SSH host, paid model, GPU/RL job, infrastructure change or
live deployment was used for validation. Existing detached Performance sessions
are neither discovered nor stopped. Operators must separately resolve historical
jobs before deployment; retiring their UI is not proof those jobs completed.
The unrelated local `frontend/planning/` directory is excluded from publication.
Raw local logs and test artifacts are not part of the published report.
