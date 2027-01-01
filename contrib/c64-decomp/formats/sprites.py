"""
Name:        sprites.py
Description: C64 VIC-II sprite format: 24x21 sprite blocks (63 data bytes in a 64-byte slot),
             hi-res and multicolor (00 transparent, 01 $D025, 10 own color $D027+slot, 11 $D026),
             pointer -> block in the active VIC bank, expansion/priority/multicolor flags from the
             capture registers (never guessed), dedupe by content hash, PNG export and byte-exact
             import. Reference: c64/devices.py, c64/frame.py, tools/extract_sprites.py.
Phase:       5 (asset formats).
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from c64 import devices
from formats import common

SPRITE_W = 24
SPRITE_H = 21
SPRITE_DATA_BYTES = SPRITE_H * 3       # 63
SPRITE_BLOCK = 64
_MC_PALETTE = (None, "mc0", "own", "mc1")


def decode_sprite(data: bytes, mc: bool, own: int, mc0: int, mc1: int):
    """63 bytes -> 21 rows x 24 palette names (None = transparent)."""
    if len(data) != SPRITE_DATA_BYTES:
        raise ValueError(f"sprite data must be {SPRITE_DATA_BYTES} bytes, got {len(data)}")
    names = {None: None, 0: None, 1: "mc0", 2: "own", 3: "mc1"}
    grid = []
    for row in range(SPRITE_H):
        rb = data[row * 3:row * 3 + 3]
        line = []
        for col in range(SPRITE_W):
            if mc:
                pair = col // 2
                hi_pos, lo_pos = 2 * pair, 2 * pair + 1
                hi = (rb[hi_pos // 8] >> (7 - hi_pos % 8)) & 1
                lo = (rb[lo_pos // 8] >> (7 - lo_pos % 8)) & 1
                line.append(names[(hi << 1) | lo])
            else:
                bit = (rb[col // 8] >> (7 - col % 8)) & 1
                line.append("own" if bit else None)
        grid.append(line)
    return grid


def encode_sprite(grid, mc: bool) -> bytes:
    """21x24 palette names -> exactly 63 bytes; unrecognised names are refused."""
    if len(grid) != SPRITE_H or any(len(row) != SPRITE_W for row in grid):
        raise ValueError(f"sprite grid must be {SPRITE_H}x{SPRITE_W}")
    rows = [bytearray(3) for _ in range(SPRITE_H)]
    allowed = {None, 0, "own", "mc0", "mc1", 1, 2, 3} if mc else {None, 0, "own"}
    for row in range(SPRITE_H):
        for col in range(SPRITE_W):
            cell = grid[row][col]
            if cell not in allowed:
                raise ValueError(f"invalid sprite cell {cell!r} at ({row}, {col})")
            if mc:
                value = {None: 0, 0: 0, "mc0": 1, 1: 1, "own": 2, 2: 2, "mc1": 3, 3: 3}[cell]
                pair = col // 2
                hi_pos, lo_pos = 2 * pair, 2 * pair + 1
                for pos, bit in ((hi_pos, (value >> 1) & 1), (lo_pos, value & 1)):
                    if bit:
                        rows[row][pos // 8] |= 1 << (7 - pos % 8)
            elif cell in ("own", 1, 2):
                rows[row][col // 8] |= 1 << (7 - col % 8)
    return b"".join(bytes(row) for row in rows)


def roundtrip_sprite(data: bytes, mc: bool, own: int = 0, mc0: int = 0, mc1: int = 0) -> bytes:
    """decode -> encode and assert byte-exact equality with the original 63 bytes."""
    grid = decode_sprite(data, mc, own, mc0, mc1)
    return common.assert_roundtrip(data, encode_sprite(grid, mc), "sprite")


def grid_to_png(grid, own: int, mc0: int, mc1: int, path: Path, scale: int = 1) -> None:
    """Export a sprite grid to an RGB PNG (None = black transparent background)."""
    colors = {"own": devices.color(own), "mc0": devices.color(mc0), "mc1": devices.color(mc1)}
    rows = []
    for y in range(SPRITE_H):
        line = []
        for x in range(SPRITE_W):
            cell = grid[y][x]
            line.extend([colors.get(cell, (0, 0, 0))] * scale)
        for _ in range(scale):
            rows.append(line)
    common.png_encode(rows, path)


def png_to_grid(path: Path, scale: int = 1, own: int = 0, mc0: int = 0, mc1: int = 0) -> list[list[str | None]]:
    """Import an RGB PNG exported by grid_to_png back to a sprite grid of palette names.

    The three palette registers give the only legal non-black colors; black (0, 0, 0) is transparent,
    so a sprite using black as its own/shared color needs separate color-register evidence.
    """
    pixels = common.png_decode(path)
    if len(pixels) != SPRITE_H * scale or any(len(row) != SPRITE_W * scale for row in pixels):
        raise ValueError(f"{path}: expected {SPRITE_W * scale}x{SPRITE_H * scale} RGB PNG")
    lookup = {devices.PALETTE[own & 0x0F]: "own",
              devices.PALETTE[mc0 & 0x0F]: "mc0",
              devices.PALETTE[mc1 & 0x0F]: "mc1"}
    grid = []
    for y in range(SPRITE_H):
        row = []
        for x in range(SPRITE_W):
            rgb = pixels[y * scale][x * scale]
            if rgb == (0, 0, 0):
                row.append(None)
            elif rgb in lookup:
                row.append(lookup[rgb])
            else:
                raise ValueError(f"{path}: unknown color {rgb} at ({x}, {y}); palette is ambiguous")
        grid.append(row)
    return grid


def load_capture(cap_dir: Path):
    """Read a c64-re-tools capture (image.bin + entry_state.json) -> (VicII, memory, color_ram)."""
    state = json.loads((cap_dir / "entry_state.json").read_text(encoding="utf-8"))
    io = state["io"]
    vic = devices.VicII(bytes.fromhex(io["vic"]["bytes"]), bytes.fromhex(io["cia2"]["bytes"])[0])
    memory = (cap_dir / "image.bin").read_bytes()
    key = "colour" if "colour" in io else "color"
    return vic, memory, bytes.fromhex(io[key]["bytes"])


def extract_capture(cap_dir: Path) -> tuple[list[dict], dict]:
    """Every enabled sprite in one capture, with metadata strictly from VIC-II registers."""
    cap_dir = Path(cap_dir)
    vic, memory, _color = load_capture(cap_dir)
    meta = {"bank": vic.bank_base, "screen": vic.screen_base,
            "mc0": vic[0x25] & 0x0F, "mc1": vic[0x26] & 0x0F,
            "capture": cap_dir.name}
    sprites = vic.sprites(memory)
    out = []
    for sprite in sprites:
        if not sprite.enabled:
            continue
        data = memory[sprite.data_address:sprite.data_address + SPRITE_DATA_BYTES]
        if len(data) != SPRITE_DATA_BYTES:
            continue
        out.append({
            "hash": hashlib.sha256(data).hexdigest()[:12],
            "slot": sprite.index,
            "ptr": sprite.pointer,
            "address": sprite.data_address,
            "mc": sprite.multicolor,
            "x": sprite.x,
            "y": sprite.y,
            "color": sprite.color,
            "expand_x": sprite.expand_x,
            "expand_y": sprite.expand_y,
            "behind_background": sprite.behind_background,
            "data": data.hex(),
            "capture": cap_dir.name,
        })
    return out, meta


def dedupe(records: list[dict], meta: dict) -> list[dict]:
    """Dedupe sprite blocks by content hash, retaining slot/color metadata from the first sighting."""
    seen, unique = {}, []
    for record in records:
        if record["hash"] not in seen:
            seen[record["hash"]] = True
            item = dict(record)
            item["mc0"] = meta["mc0"]
            item["mc1"] = meta["mc1"]
            unique.append(item)
        else:
            for other in unique:
                if other["hash"] == record["hash"]:
                    other.setdefault("seen_in", []).append(record["capture"])
                    break
    return unique
