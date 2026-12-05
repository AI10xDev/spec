# Retired Performance source (inert reference)

This collection preserves the former Gemma RL Performance button and Explore
project search, plus exact pre-edit shared integration snapshots. See
`manifest.json` for repository, base revision, original relative paths, roles and
SHA-256 hashes. The base includes the separately validated chat compatibility fix.
Every archived byte was copied before its source was edited for retirement.

- **Dedicated:** Gemma session runner, its Python/Rust tests, project search
  frontend/backend/helpers/tests, and the old browser launch suite.
- **Shared context:** frontend application/styles/browser fixtures, backend
  routing/recovery/transport/locking/provider/memory integrations and related
  tests/documentation. Shared snapshots are NOT a request to retire their other
  functionality. Legacy `performance.py` / `optimize.py` remain active outside
  this collection for `/api/optimize`.
- **Not included:** runtime records/logs, settings, credentials, private datasets,
  model weights, dependencies, generated binaries or build caches.

These files are historical source, not a runnable package. Some references point
to active files or external dependencies not collected here. Nothing in runtime,
build scripts or normal tests imports this directory. Normal frontend tests are
scoped to `frontend/src` and `frontend/e2e`; Python fixtures run in `backend/src`;
Rust tests are module-based. Do not recursively execute archived tests or scripts.
Archived permission behavior is historical, not current policy or authorization.

Original MIT licensing and notices are preserved in `source/LICENSE` and
`source/NOTICE`. This archive does not change third-party licensing.

Run `python3 scripts/check-performance-archive.py` from the repository root to
verify manifest integrity and that active launch source cannot embed the retired
runner. Historical conflict guards and private-artifact exclusions intentionally
retain old namespace names; removal must not bypass unresolved-job safety.

No deployed processes are stopped and no historical data is migrated or deleted.
See [operational limits](../../PERFORMANCE.md) before deploying retirement.
