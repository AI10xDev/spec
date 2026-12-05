#!/usr/bin/env python3
"""Validate the inert source collection, not execute its historical code."""
import hashlib
import json
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
archive = root / "archive/performance"
manifest = json.loads((archive / "manifest.json").read_text())
seen = set()
for item in manifest["files"]:
    name = item["path"]
    assert name not in seen and not Path(name).is_absolute() and ".." not in Path(name).parts, name
    seen.add(name)
    data = (archive / "source" / name).read_bytes()
    assert hashlib.sha256(data).hexdigest() == item["sha256"], name
    original = subprocess.check_output(["git", "show", f'{manifest["base_revision"]}:{name}'], cwd=root)
    assert data == original, f"Archive differs from provenance commit: {name}"
    if item["kind"] == "dedicated":
        assert not (root / name).exists(), f"Retired source still active: {name}"

# Explicit runtime entry points only; archive and legacy optimization are excluded.
for name in ["backend/src/main.rs", "backend/src/remote.rs", "frontend/src/main.tsx"]:
    source = (root / name).read_text()
    for retired in ["/api/performance", '"/performance', "/projects/search", "performance-session.py", "project-picker", "project_search", "performance_app", "performance_state", "archive/performance"]:
        assert retired not in source, f"Retired runtime linkage {retired}: {name}"
print(f'Verified {len(seen)} archived files against {manifest["base_revision"]}; runtime entry points are disconnected.')
