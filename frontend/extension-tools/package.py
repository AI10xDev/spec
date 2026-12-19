"""Build a reviewable Chrome upload ZIP from known MV3 build outputs only."""
import json
from pathlib import Path
from re import fullmatch
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
build = root / "dist-extension"
icons = {str(size): f"icons/icon-{size}.png" for size in (16, 32, 48, 128)}
required = {"manifest.json", "index.html", "output-window.html", "background.js", *icons.values()}
entries = list(build.rglob("*"))
if build.is_symlink() or any(p.is_symlink() for p in entries):
    raise SystemExit("Extension build must not contain symlinks")
files = {p.relative_to(build).as_posix(): p for p in entries if p.is_file()}
missing = required - files.keys()
assets = {name for name in files if fullmatch(r"assets/[A-Za-z0-9][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(js|css)", name)}
extra = files.keys() - required - assets
missing_types = [suffix for suffix in (".js", ".css") if not any(name.endswith(suffix) for name in assets)]
if missing or extra or missing_types:
    raise SystemExit(f"Unexpected extension layout: missing={sorted(missing)}, unexpected={sorted(extra)}, missing asset types={missing_types}")
manifest = json.loads(files["manifest.json"].read_text(encoding="utf-8"))
if (manifest.get("manifest_version") != 3 or manifest.get("icons") != icons
        or manifest.get("background", {}).get("service_worker") != "background.js"
        or manifest.get("action", {}).get("default_icon") != {size: icons[size] for size in ("16", "32")}):
    raise SystemExit("Unexpected extension manifest references")

output = root / "spec-chrome-extension.zip"
with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
    for name, path in sorted(files.items()):
        archive.writestr(ZipInfo(name), path.read_bytes(), compress_type=ZIP_DEFLATED)
print(output.name)
