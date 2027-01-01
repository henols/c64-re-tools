"""
Name:        extract_sprites.py
Description: pull the original sprite graphics out of VICE gameplay captures. Each c64-re-tools
             `loads` capture holds image.bin (64KB RAM) plus entry_state.json (VIC/CIA2/colour).
             Delegates decoding, dedupe and PNG export to formats/sprites.py and asserts a byte-exact
             decode/encode round-trip for every sprite block. Slot/color/multicolor metadata comes
             strictly from the captured VIC-II registers ($D015/$D01C/$D027+slot/$D025/$D026).
Phase:       2 / 5 (asset extraction and formats).
Usage:
    python tools/extract_sprites.py <capture-dir> [<capture-dir> ...] --out bundle.json [--sheet sheet.png]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from c64 import devices  # noqa: E402
from formats import common, sprites  # noqa: E402

SPRITE_W, SPRITE_H = sprites.SPRITE_W, sprites.SPRITE_H
bank_of = None  # bank decoding lives in c64/memory_map.vic_bank_base via formats/sprites.py


def extract_capture(cap_dir: Path):
    """One capture -> list of sprite records (slot, ptr, mc, x, y, own color, 63 data bytes)."""
    recs, meta = sprites.extract_capture(Path(cap_dir))
    out = []
    for r in recs:
        data = bytes.fromhex(r["data"])
        sprites.roundtrip_sprite(data, r["mc"], r["color"], meta["mc0"], meta["mc1"])
        out.append({
            "capture": r["capture"], "slot": r["slot"], "ptr": r["ptr"], "mc": r["mc"],
            "x": r["x"], "y": r["y"], "color": r["color"], "data": r["data"],
            "address": r["address"], "hash": r["hash"],
            "expand_x": r["expand_x"], "expand_y": r["expand_y"],
            "behind_background": r["behind_background"],
        })
    return out, {"mc0": meta["mc0"], "mc1": meta["mc1"],
                 "bank": meta["bank"], "screen": meta["screen"],
                 "capture": meta["capture"]}


def sprite_pixels(data_hex: str, mc: bool, own: int, mc0: int, mc1: int):
    """Decode a 63-byte sprite block into a 21x24 grid of palette indices (or None)."""
    grid = sprites.decode_sprite(bytes.fromhex(data_hex), mc, own & 0x0F, mc0 & 0x0F, mc1 & 0x0F)
    names = {None: None, "own": own & 0x0F, "mc0": mc0 & 0x0F, "mc1": mc1 & 0x0F}
    return [[names[cell] for cell in row] for row in grid]


def render_sheet(sprites_list, path: str, scale: int = 8, per_row: int = 5):
    """Labelled contact sheet: every distinct sprite drawn in its own colors on a dark background."""
    from PIL import Image, ImageDraw

    cell_w, cell_h = SPRITE_W * scale + 8, SPRITE_H * scale + 22
    rows = max(1, (len(sprites_list) + per_row - 1) // per_row)
    img = Image.new("RGB", (per_row * cell_w, rows * cell_h), (24, 24, 28))
    draw = ImageDraw.Draw(img)
    for idx, s in enumerate(sprites_list):
        cx, cy = (idx % per_row) * cell_w, (idx // per_row) * cell_h
        grid = sprites.decode_sprite(bytes.fromhex(s["data"]), s["mc"],
                                     s["color"], s["_mc0"], s["_mc1"])
        colors = {"own": devices.color(s["color"]),
                  "mc0": devices.color(s["_mc0"]), "mc1": devices.color(s["_mc1"])}
        for y, line in enumerate(grid):
            for x, ci in enumerate(line):
                if ci is None:
                    continue
                rgb = colors[ci]
                draw.rectangle([cx + 4 + x * scale, cy + 4 + y * scale,
                                cx + 4 + (x + 1) * scale - 1, cy + 4 + (y + 1) * scale - 1],
                               fill=rgb)
        draw.text((cx + 4, cy + SPRITE_H * scale + 6), s["label"], fill=(230, 230, 230))
    img.save(path)
    return img.size


def main(argv=None):
    ap = argparse.ArgumentParser(description="extract sprite graphics from gameplay captures")
    ap.add_argument("captures", nargs="+", help="capture directories (each with image.bin + entry_state.json)")
    ap.add_argument("--out", required=True, help="JSON bundle path")
    ap.add_argument("--sheet", help="contact-sheet PNG path")
    ap.add_argument("--scale", type=int, default=8)
    args = ap.parse_args(argv)

    records, meta = [], None
    for cap in args.captures:
        cap_dir = Path(cap)
        if not (cap_dir / "image.bin").exists():
            print(f"skip {cap_dir} (no image.bin)")
            continue
        recs, m = extract_capture(cap_dir)
        records.extend(recs)
        meta = m
    if meta is None:
        raise common.RoundtripError("no usable captures with image.bin")

    by_hash: dict[str, dict] = {}
    order = []
    for r in records:
        h = r["hash"]
        if h not in by_hash:
            by_hash[h] = {
                "hash": h,
                "label": f"{h} mc={int(r['mc'])} col={r['color']:02x}",
                "mc": r["mc"], "color": r["color"], "ptr": r["ptr"],
                "address": r["address"], "data": r["data"], "seen": [],
            }
            order.append(h)
        by_hash[h]["seen"].append({"capture": r["capture"], "slot": r["slot"],
                                   "x": r["x"], "y": r["y"]})

    bundle_sprites = []
    for h in order:
        s = dict(by_hash[h])
        s["_mc0"] = meta["mc0"]
        s["_mc1"] = meta["mc1"]
        bundle_sprites.append(s)

    bundle = {
        "meta": {"mc0": meta["mc0"], "mc1": meta["mc1"], "bank": meta["bank"],
                 "screen": meta["screen"], "captures": len(args.captures),
                 "sprite_records": len(records), "distinct": len(bundle_sprites)},
        "sprites": [{k: v for k, v in s.items() if not k.startswith("_")} for s in bundle_sprites],
    }
    Path(args.out).write_text(json.dumps(bundle, indent=1))
    print(f"wrote {args.out}: {len(records)} sprite records -> {len(bundle_sprites)} distinct blocks")

    if args.sheet:
        size = render_sheet(bundle_sprites, args.sheet, args.scale)
        print(f"wrote {args.sheet} {size[0]}x{size[1]}")


if __name__ == "__main__":
    main()
