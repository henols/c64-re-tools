"""
Name:        charset.py
Description: C64 character generator ROM/RAM (8x8 tiles, hi-res and multicolor), color RAM, and
             $D018 / CIA2 bank decoding. Exports PNG sheets and byte-exact tile data; import of the
             PNG reproduces the original tile bytes. Uses c64/devices.py and c64/memory_map.py as
             the register/bank reference.
Phase:       5 (asset formats).
"""
from __future__ import annotations

from pathlib import Path

from c64 import devices, memory_map
from formats import common

TILE_W, TILE_H = 8, 8
TILE_BYTES = 8
_MC = (None, "mc0", "own", "mc1")


def decode_tiles(data: bytes, count: int | None = None, mc: bool = False):
    """8-byte-per-tile data -> [][][] grids of palette names."""
    count = len(data) // TILE_BYTES if count is None else count
    if len(data) < count * TILE_BYTES:
        raise ValueError(f"{count} tiles need {count * TILE_BYTES} bytes, got {len(data)}")
    tiles = []
    for tile in range(count):
        rows = []
        for y in range(TILE_H):
            byte = data[tile * TILE_BYTES + y]
            row = []
            for x in range(TILE_W):
                if mc:
                    pair = x // 2
                    value = (byte >> (6 - 2 * pair)) & 3
                    row.append(_MC[value])
                else:
                    row.append("own" if (byte >> (7 - x)) & 1 else None)
            rows.append(row)
        tiles.append(rows)
    return tiles


def encode_tiles(tiles, mc: bool = False) -> bytes:
    """Grids -> exactly len(tiles) * 8 bytes; refuses names that cannot be encoded."""
    allowed = {None, 0, "own", "mc0", "mc1", 1, 2, 3} if mc else {None, 0, "own"}
    out = bytearray()
    for grid in tiles:
        if len(grid) != TILE_H or any(len(row) != TILE_W for row in grid):
            raise ValueError("tile grid must be 8x8")
        for y in range(TILE_H):
            byte = 0
            for x in range(TILE_W):
                cell = grid[y][x]
                if cell not in allowed:
                    raise ValueError(f"invalid charset cell {cell!r} at ({x}, {y})")
                if mc:
                    value = {None: 0, 0: 0, "mc0": 1, 1: 1, "own": 2, 2: 2, "mc1": 3, 3: 3}[cell]
                    byte |= value << (6 - 2 * (x // 2))
                elif cell in ("own", 1, 2):
                    byte |= 1 << (7 - x)
            out.append(byte)
    return bytes(out)


def roundtrip_charset(data: bytes, mc: bool = False) -> bytes:
    return common.assert_roundtrip(data, encode_tiles(decode_tiles(data, mc=mc), mc=mc), "charset")


def tile_png(grid, own: int, mc0: int, mc1: int, path: Path) -> None:
    colors = {"own": devices.color(own), "mc0": devices.color(mc0), "mc1": devices.color(mc1)}
    common.png_encode([[colors.get(cell, (0, 0, 0)) for cell in row] for row in grid], path)


def png_tile(path: Path, own: int, mc0: int, mc1: int) -> list[list[str | None]]:
    lookup = {devices.PALETTE[own & 0x0F]: "own",
              devices.PALETTE[mc0 & 0x0F]: "mc0",
              devices.PALETTE[mc1 & 0x0F]: "mc1"}
    rows = common.png_decode(path)
    if len(rows) != TILE_H or any(len(row) != TILE_W for row in rows):
        raise ValueError(f"{path}: expected {TILE_W}x{TILE_H} RGB PNG")
    grid = []
    for row in rows:
        line = []
        for rgb in row:
            if rgb == (0, 0, 0):
                line.append(None)
            elif rgb in lookup:
                line.append(lookup[rgb])
            else:
                raise ValueError(f"{path}: color {rgb} is not in the charset palette")
        grid.append(line)
    return grid


def export_sheet(tiles, path: Path, columns: int = 16, scale: int = 1,
                 own: int = 1, mc0: int = 0, mc1: int = 0) -> None:
    """A contact sheet PNG of all tiles in row-major order, columns wide."""
    rows = (len(tiles) + columns - 1) // columns
    canvas = [[(0, 0, 0)] * (columns * TILE_W * scale) for _ in range(rows * TILE_H * scale)]
    colors = {"own": devices.color(own), "mc0": devices.color(mc0), "mc1": devices.color(mc1)}
    for index, tile in enumerate(tiles):
        ox = (index % columns) * TILE_W * scale
        oy = (index // columns) * TILE_H * scale
        for y in range(TILE_H):
            for x in range(TILE_W):
                rgb = colors.get(tile[y][x], (0, 0, 0))
                for dy in range(scale):
                    for dx in range(scale):
                        canvas[oy + y * scale + dy][ox + x * scale + dx] = rgb
    common.png_encode(canvas, path)


def decode_d018(vic: devices.VicII) -> dict:
    """The VIC bank from CIA2 port A, screen base and charset base from $D018 (bits 4-7 and 1-3)."""
    return {
        "bank": memory_map.vic_bank_base(vic.cia2_port_a),
        "screen_base": vic.screen_base,
        "charset_base": vic.charset_base,
        "d018": vic[0x18],
        "multicolor_screen": bool(vic.multicolor),
    }


def extract_from_capture(cap_dir: Path, count: int = 256) -> tuple[bytes, dict]:
    """The active charset's tile bytes and metadata from one c64-re-tools capture."""
    from formats import sprites
    vic, memory, color = sprites.load_capture(cap_dir)
    info = decode_d018(vic)
    address = info["charset_base"]
    data = memory[address:address + count * TILE_BYTES]
    info.update({"address": address, "length": len(data),
                 "color_ram": color.hex(), "mc0": vic[0x25] & 0x0F, "mc1": vic[0x26] & 0x0F,
                 "caption_color": color[0] & 0x0F if color else 0,
                 "capture": cap_dir.name})
    return data, info
