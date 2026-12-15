#!/usr/bin/env python3
"""Package a reviewed local build as a deterministic, unsigned MCP bundle."""
import hashlib
import io
import json
import sys
from pathlib import Path
import stat
import zipfile


def main():
    directory = Path(__file__).absolute().parent / "dist"
    paths = ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "manifest.json", "server/preview.mjs"]
    if directory.resolve() != directory or not directory.is_dir():
        raise ValueError("Build the extension first in a real directory")
    items = list(directory.rglob("*"))
    if any(p.is_symlink() or p.resolve() != p for p in items):
        raise ValueError("Links in the build are unsupported")
    if set(items) != {directory / p for p in paths + ["server"]}:
        raise ValueError("Unexpected build contents")
    payloads = {}
    for key in paths:
        f = directory / key
        if not f.is_file() or f.stat().st_nlink != 1 or not 1 <= f.stat().st_size <= 2_000_000:
            raise ValueError("Expected ordinary, bounded files from the build")
        payloads[key] = f.read_bytes()
    meta = json.loads(payloads["manifest.json"])
    if payloads["manifest.json"] != (directory.parent / "manifest.json").read_bytes():
        raise ValueError("Manifest drift")
    if meta["name"] != "openpouch-preview-check" or meta["version"] != "0.1.0":
        raise ValueError("Unexpected version")
    out = directory.parent / ("build/" + meta["name"] + "-" + meta["version"] + ".mcpb")
    if out.parent.resolve() != out.parent:
        raise ValueError("Use the designated output directory")
    if sys.argv[1:] not in ([], ["--check"]):
        raise SystemExit("Use pack.py [--check]")
    # Store bytes as-is so the archive hash is independent of the platform zlib.
    memory = io.BytesIO()
    with zipfile.ZipFile(memory, "w", compression=zipfile.ZIP_STORED) as target:
        for name, body in payloads.items():
            item = zipfile.ZipInfo(name, (2026, 12, 15, 0, 0, 0))
            item.create_system = 3
            item.external_attr = (stat.S_IFREG | 0o644) << 16
            target.writestr(item, body)
    with zipfile.ZipFile(memory) as check:
        if check.testzip() or check.namelist() != paths or any(check.read(k) != v for k, v in payloads.items()):
            raise ValueError("Unexpected archive")
    data = memory.getvalue()
    digest = hashlib.sha256(data).hexdigest()
    pin = (directory.parent / "SHA256SUMS").read_text(encoding="utf-8").strip()
    if digest + "  " + out.name != pin:
        raise ValueError("Bundle differs from the published checksum. Review the build before use.")
    if "--check" not in sys.argv:
        out.parent.mkdir(exist_ok=True)
        with out.open("xb") as target:
            target.write(data)
        if out.read_bytes() != data:
            raise OSError("Output verification failed")
    print(json.dumps({"bytes": len(data), "file": out.name, "sha256": digest}))


if __name__ == "__main__":
    main()
