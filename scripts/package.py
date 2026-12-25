#!/usr/bin/env python3
"""Package the extension as chrome-auto-translate-v<version>.zip.

  python3 scripts/package.py          build the zip for the version in manifest.json
  python3 scripts/package.py --check  verify the committed zips (used by GitHub Actions)

The current version sits in the repository root, every version in releases/.
"""
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RELEASES = ROOT / "releases"
NAME = "chrome-auto-translate-v{}.zip"
NOT_PACKAGED = re.compile(r"^(\.|scripts/|releases/|tests/)|\.(md|zip)$")


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)


def version():
    v = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
    if not re.fullmatch(r"\d+(\.\d+){1,3}", v):
        sys.exit(f"Invalid version in manifest.json: {v}")
    return v


def extension_files():
    listed = git("ls-files", "--cached", "--others", "--exclude-standard").stdout.splitlines()
    return sorted({f for f in listed if not NOT_PACKAGED.search(f) and (ROOT / f).is_file()})


def matches_source(path, files):
    if not path.is_file():
        return False
    with zipfile.ZipFile(path) as z:
        packed = {n for n in z.namelist() if not n.endswith("/") and not NOT_PACKAGED.search(n)}
        return packed == set(files) and all(z.read(f) == (ROOT / f).read_bytes() for f in files)


def changed_since_release(v, files):
    """True if v is already tagged and the extension differs from that tag."""
    if git("rev-parse", "-q", "--verify", f"refs/tags/v{v}").returncode:
        return False
    tagged = git("ls-tree", "-r", "--name-only", f"v{v}").stdout.splitlines()
    if {f for f in tagged if not NOT_PACKAGED.search(f)} != set(files):
        return True
    return git("diff", "--quiet", f"v{v}", "--", *files).returncode != 0


def build(v, files):
    archive, current = RELEASES / NAME.format(v), ROOT / NAME.format(v)
    if not matches_source(archive, files):
        RELEASES.mkdir(exist_ok=True)
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
            for f in files:
                info = zipfile.ZipInfo(f, (2020, 1, 1, 0, 0, 0))  # same input, same zip
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                z.writestr(info, (ROOT / f).read_bytes())
    current.write_bytes(archive.read_bytes())
    # Older versions leave the root only if releases/ holds the identical file.
    for old in ROOT.glob(NAME.format("*")):
        kept = RELEASES / old.name
        if old != current and kept.is_file() and kept.read_bytes() == old.read_bytes():
            old.unlink()
            print(f"Moved out of root: {old.name} (still in releases/)")
    print(f"Ready: {current.name} and releases/{archive.name}")


def check(v, files):
    archive, current = RELEASES / NAME.format(v), ROOT / NAME.format(v)
    errors = []
    if not matches_source(archive, files):
        errors.append(f"releases/{archive.name} is missing or doesn't match the source. Run: python3 scripts/package.py")
    elif not current.is_file() or current.read_bytes() != archive.read_bytes():
        errors.append(f"{current.name} in the root is missing or differs from releases/. Run: python3 scripts/package.py")
    others = [p.name for p in ROOT.glob("*.zip") if p != current]
    if others:
        errors.append(f"Only the current version belongs in the root, also found: {', '.join(others)}")
    if f"## {v}\n" not in (ROOT / "CHANGELOG.md").read_text(encoding="utf-8"):
        errors.append(f"CHANGELOG.md has no '## {v}' section")
    if errors:
        sys.exit("\n".join(errors))
    print(f"OK: {current.name} matches the source")


if __name__ == "__main__":
    v, files = version(), extension_files()
    if changed_since_release(v, files):
        sys.exit(f"v{v} is already released and the extension has changed. Raise the version in manifest.json.")
    check(v, files) if "--check" in sys.argv[1:] else build(v, files)
