"""
Name:        extract_assets.py
Description: extraction driver for Phase 5: pull every original asset from c64-re-tools `loads` /
             `capture` snapshots (image.bin + entry_state.json), verify byte-exact format round-trips,
             write PNG/WAV/text evidence, and emit assets/assets.{h,c} plus a provenance manifest.
             Sprite slot/color/multicolor metadata comes only from the captured VIC-II registers.
Phase:       5 (asset extraction and C emission).
Usage:
    python tools/extract_assets.py <game-root> --out assets/ [--captures dir ...]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from c64 import frame  # noqa: E402
from formats import charset, common, emit_c, links, sid, sprites, screen  # noqa: E402
from tools import render_state  # noqa: E402


def discover_captures(root: Path) -> list[Path]:
    """All c64-re-tools capture directories (entry_state.json + image.bin) under a game root."""
    caps = set()
    for pattern in (".c64-re-tools/local/**/entry_state.json", "**/entry_state.json"):
        for state in root.glob(pattern):
            cap = state.parent
            if (cap / "image.bin").is_file():
                caps.add(cap.resolve())
    return sorted(caps)


def extract_capture(cap_dir: Path, out: Path) -> tuple[list[emit_c.Asset], dict]:
    """One capture -> byte-verified assets and evidence files under 'out'."""
    cap_dir = Path(cap_dir)
    out = Path(out)
    state = json.loads((cap_dir / "entry_state.json").read_text(encoding="utf-8"))
    io = state["io"]
    vic, memory, colour = sprites.load_capture(cap_dir)
    source = cap_dir.name
    recs, meta = sprites.extract_capture(cap_dir)
    unique = sprites.dedupe(recs, meta)
    assets: list[emit_c.Asset] = []
    link_set = links.LinkSet()
    problems = []

    # -- Sprites: 63 data bytes per unique block, with captured register metadata -----------------
    png_dir = out / "png"
    png_dir.mkdir(parents=True, exist_ok=True)
    text_dir = out / "text"
    text_dir.mkdir(parents=True, exist_ok=True)
    for index, rec in enumerate(unique):
        data = bytes.fromhex(rec["data"])
        mc = bool(rec["mc"])
        own = rec["color"] & 0x0F
        mc0, mc1 = meta["mc0"], meta["mc1"]
        sprites.roundtrip_sprite(data, mc, own, mc0, mc1)
        name = f"spr_{rec['hash'][:12]}"
        path = png_dir / f"{name}.png"
        grid = sprites.decode_sprite(data, mc, own, mc0, mc1)
        sprites.grid_to_png(grid, own, mc0, mc1, path, scale=1)
        # Verify the PNG back to the original sprite bytes when colors are unambiguous: no palette
        # slot may be black (black = transparent in the PNG export) or share an RGB with another slot.
        palette_ids = [own, mc0, mc1] if mc else [own]
        id_set = set(palette_ids)
        unambiguous = (0 not in id_set and
                       len({devices_rgb(c) for c in id_set}) == len(id_set))
        if unambiguous:
            rec_grid = sprites.png_to_grid(path, own=own, mc0=mc0, mc1=mc1)
            common.assert_roundtrip(data, sprites.encode_sprite(rec_grid, mc), f"{name} png")
        asset = emit_c.Asset(
            name=name, kind="sprite", data=data, address=rec["address"],
            metadata={"slot": rec["slot"], "pointer": rec["ptr"], "multicolor": mc,
                      "x": rec["x"], "y": rec["y"], "color": own, "mc0": mc0, "mc1": mc1,
                      "expand_x": rec["expand_x"], "expand_y": rec["expand_y"],
                      "behind_background": rec["behind_background"],
                      "bank": meta["bank"], "capture": source, "seen_in": rec.get("seen_in", [])},
            source=source, dimensions=(sprites.SPRITE_W, sprites.SPRITE_H),
            evidence={"png": str(path.relative_to(out))},
        )
        assets.append(asset)
        link_set.add(name, "sprite", data, rec["address"], asset.metadata)

    # -- Charset: 256 tiles * 8 bytes from the active $D018 charset base -------------------------
    tiles, info = charset.extract_from_capture(cap_dir, count=256)
    charset.roundtrip_charset(tiles, mc=False)
    charset_name = f"charset_{emit_c.identifier(source)}"
    charset_path = png_dir / f"{charset_name}.png"
    charset.export_sheet(charset.decode_tiles(tiles, mc=False), charset_path,
                         own=info["caption_color"], mc0=info["mc0"], mc1=info["mc1"])
    charset_asset = emit_c.Asset(
        name=charset_name, kind="charset", data=tiles, address=info["address"],
        metadata={k: v for k, v in info.items() if k != "color_ram"},
        source=source, dimensions=(256, charset.TILE_H, charset.TILE_W),
        evidence={"png": str(charset_path.relative_to(out))},
    )
    assets.append(charset_asset)
    link_set.add(charset_name, "charset", tiles, info["address"], charset_asset.metadata)

    # -- Screen buffer, color RAM, and RGB frame evidence ---------------------------------------
    color = bytes.fromhex(io["colour"]["bytes"]) if "colour" in io else colour
    scr = screen.decode_screen(memory, vic, color)
    screen.roundtrip_screen(scr.cells_bytes(), scr.colors_bytes())
    screen_name = f"screen_{emit_c.identifier(source)}"
    screen_path = png_dir / f"{screen_name}.png"
    screen.export_png(scr, screen_path, charset=tiles, scale=1)
    screen_asset = emit_c.Asset(
        name=screen_name, kind="screen", data=scr.cells_bytes(), address=scr.screen_base,
        metadata={"colors": color.hex(), "border": scr.border, "background": list(scr.background),
                  "mc0": scr.mc0, "mc1": scr.mc1, "multicolor_screen": scr.multicolor_screen,
                  "bitmap_mode": scr.bitmap_mode, "charset_base": scr.charset_base,
                  "capture": source},
        source=source, dimensions=(scr.width, scr.height),
        evidence={"png": str(screen_path.relative_to(out))},
    )
    assets.append(screen_asset)
    link_set.add(screen_name, "screen", scr.cells_bytes(), scr.screen_base, screen_asset.metadata)

    color_name = f"color_{emit_c.identifier(source)}"
    color_asset = emit_c.Asset(
        name=color_name, kind="color_ram", data=color, address=None,
        metadata={"capture": source, "bank": vic.bank_base, "screen_base": scr.screen_base},
        source=source, dimensions=(scr.width, scr.height),
    )
    assets.append(color_asset)

    # -- SID register snapshot / event stream --------------------------------------------------
    sid_data = bytes.fromhex(io["sid"]["bytes"])
    stream = sid.from_register_dump(sid_data, tick=0, base=sid.SID_BASE)
    stream.roundtrip()
    sid_name = f"sid_{emit_c.identifier(source)}"
    sid_text_path = text_dir / f"{sid_name}.txt"
    sid.export_text(stream, sid_text_path)
    sid_asset = emit_c.Asset(
        name=sid_name, kind="sid_stream", data=stream.encode(), address=sid.SID_BASE,
        metadata={"capture": source, "register_bytes": sid_data.hex()},
        source=source, evidence={"text": str(sid_text_path.relative_to(out))},
    )
    assets.append(sid_asset)

    # -- VIC frame render as visual evidence (compare with VICE c64_screen when available) ------
    pixels = frame.render_frame(memory, vic, color)
    render_state.render_to_png(pixels, str(png_dir / f"frame_{emit_c.identifier(source)}.png"), scale=1)
    return assets, {"capture": source, "sprites": len(unique), "sprite_records": len(recs),
                    "problems": problems, "link_problems": link_set.verify(memory),
                    "screen_base": scr.screen_base, "charset_base": info["charset_base"],
                    "bank": vic.bank_base, "mc0": meta["mc0"], "mc1": meta["mc1"]}


def devices_rgb(index: int) -> tuple[int, int, int]:
    from c64 import devices
    return devices.color(index)


def extract(game_root: Path, out: Path, capture_dirs: list[Path] | None = None) -> dict:
    """Extract all captures of a game into 'out', verifying every format round-trip."""
    caps = capture_dirs if capture_dirs else discover_captures(game_root)
    out = Path(out)
    all_assets: dict[str, emit_c.Asset] = {}
    reports = []
    for cap in caps:
        assets, report = extract_capture(cap, out)
        for asset in assets:
            if asset.name in all_assets:
                if all_assets[asset.name].sha256 != asset.sha256:
                    raise common.RoundtripError(f"{asset.name}: conflicting asset across captures")
                continue
            all_assets[asset.name] = asset
        reports.append(report)
    result = emit_c.emit(list(all_assets.values()), out)
    bundle = {"source_root": str(game_root), "captures": [r["capture"] for r in reports],
              "reports": reports, "assets": [a.manifest_entry() for a in all_assets.values()]}
    (out / "extraction.json").write_text(json.dumps(bundle, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return {"count": result["count"], "captures": len(caps), "reports": reports,
            "header": result["header"], "source": result["source"], "manifest": result["manifest"]}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    ap.add_argument("game_root", help="game repository root")
    ap.add_argument("--out", default="assets", help="asset output directory")
    ap.add_argument("--captures", nargs="*", help="explicit capture directories")
    args = ap.parse_args(argv)
    r = extract(Path(args.game_root), Path(args.out),
                [Path(c) for c in args.captures] if args.captures else None)
    print(f"extracted {r['count']} assets from {r['captures']} captures -> {r['manifest']}")


if __name__ == "__main__":
    main()
