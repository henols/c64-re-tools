"""
Name:        asset_emit.py
Description: C asset emitter driver: read extracted assets (or extract them from a game's captures)
             and generate assets/assets.h, assets/assets.c and assets/manifest.json through
             formats/emit_c.py, with PNG/WAV/text evidence and SHA-256 provenance.
Phase:       5 (asset C emission).
Usage:
    python tools/asset_emit.py <game-root> [--out assets/]
    python tools/asset_emit.py <game-root>/assets/extraction.json
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from formats import emit_c, links  # noqa: E402
from tools import extract_assets  # noqa: E402


def assets_from_bundle(bundle_path: Path) -> tuple[list[emit_c.Asset], links.LinkSet]:
    """Rebuild Asset objects (hex bytes + provenance) from an extraction.json bundle."""
    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    base = bundle_path.parent
    out, link_set = [], links.LinkSet()
    for entry in bundle.get("assets", []):
        evidence = {k: str(base / Path(v)) for k, v in entry.get("evidence", {}).items()}
        meta = dict(entry.get("metadata", {}))
        dims = entry.get("dimensions")
        asset = emit_c.Asset(
            name=entry["name"], kind=entry["kind"], data=bytes.fromhex(entry.get("data", "")),
            address=entry.get("address"), metadata=meta, source=entry.get("source"),
            dimensions=tuple(dims) if dims else None, evidence=evidence,
        )
        out.append(asset)
        link_set.add(asset.name, asset.kind, asset.data, asset.address, meta)
    return out, link_set


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    ap.add_argument("target", help="game root or extraction.json path")
    ap.add_argument("--out", help="asset output directory (default: <root>/assets)")
    args = ap.parse_args(argv)
    target = Path(args.target)
    if target.name == "extraction.json" and target.is_file():
        assets, link_set = assets_from_bundle(target)
        out = Path(args.out) or target.parent
        result = emit_c.emit(assets, out, link_set)
        print(f"emitted {result['count']} assets -> {result['manifest']}")
    else:
        out = Path(args.out) if args.out else target / "assets"
        result = extract_assets.extract(target, out)
        print(f"emitted {result['count']} assets -> {result['manifest']}")


if __name__ == "__main__":
    main()
