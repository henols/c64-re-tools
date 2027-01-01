"""
Name:        screen.py
Description: C64 40x25 screen buffers, color RAM, VIC bank from CIA2 port A, $D018 screen and
             charset bases, FLI/multicolor mode metadata, raster lists, PNG export and byte-exact
             import. Reference: c64/devices.py, c64/frame.py, c64/memory_map.py.
Phase:       5 (asset formats).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from c64 import devices, memory_map
from formats import common

SCREEN_W, SCREEN_H = 40, 25
SCREEN_CELLS = SCREEN_W * SCREEN_H
COLOR_RAM_SIZE = 1000


@dataclass
class Screen:
    """A decoded 40x25 screen: character codes, color RAM nibbles and VIC mode/colors."""
    cells: list[int]
    colors: list[int]
    width: int = SCREEN_W
    height: int = SCREEN_H
    border: int = 0
    background: tuple[int, int, int, int] = (0, 0, 0, 0)
    mc0: int = 0
    mc1: int = 0
    multicolor_screen: bool = False
    bitmap_mode: bool = False
    screen_base: int | None = None
    charset_base: int | None = None
    raster_list: list[dict] = field(default_factory=list)

    def cells_bytes(self) -> bytes:
        return bytes(self.cells)

    def colors_bytes(self) -> bytes:
        return bytes(self.colors)


def decode_screen(memory: bytes, vic: devices.VicII, color_ram: bytes | None = None,
                  columns: int = SCREEN_W, rows: int = SCREEN_H,
                  offset: int | None = None) -> Screen:
    """One screen buffer at vic.screen_base plus the 1000 color RAM bytes."""
    base = vic.screen_base if offset is None else offset
    cells = list(memory[base:base + columns * rows])
    colors = list(color_ram[:columns * rows]) if color_ram is not None else [0] * (columns * rows)
    if len(cells) != columns * rows or len(colors) != columns * rows:
        raise ValueError("screen or color RAM is shorter than the requested grid")
    return Screen(
        cells=cells, colors=colors, width=columns, height=rows,
        border=vic.border_color, background=vic.background_colors,
        mc0=vic[0x25] & 0x0F, mc1=vic[0x26] & 0x0F,
        multicolor_screen=vic.multicolor, bitmap_mode=vic.bitmap_mode,
        screen_base=base, charset_base=vic.charset_base,
    )


def encode_screen(screen: Screen) -> tuple[bytes, bytes]:
    """Back to exact screen and color-RAM bytes."""
    return screen.cells_bytes(), screen.colors_bytes()


def roundtrip_screen(cells: bytes, colors: bytes) -> tuple[bytes, bytes]:
    screen = Screen(cells=list(cells), colors=list(colors))
    result = encode_screen(screen)
    common.assert_roundtrip(cells, result[0], "screen cells")
    common.assert_roundtrip(colors, result[1], "color RAM")
    return result


def decode_raster_list(registers: list[dict]) -> list[dict]:
    """Normalize a captured list of raster register states (FLI/per-line $D012/$D018/$D021/$D022/$D023)."""
    return [{"raster": row["raster"], "d018": row["d018"],
             "bg": (row.get("d021"), row.get("d022"), row.get("d023")),
             "bank": row.get("bank", memory_map.vic_bank_base(row.get("cia2", 0)))}
            for row in registers]


def render_grid(screen: Screen, charset: bytes | None = None, scale: int = 1) -> list[list[tuple[int, int, int]]]:
    """Render the screen to an RGB pixel grid, or to one RGB cell per character when no charset."""
    bg0 = devices.color(screen.background[0])
    if charset is None:
        # One RGB cell per character: the color RAM is the visible evidence without a charset.
        return [[devices.color(screen.colors[y * screen.width + x] & 0x0F) for x in range(screen.width)]
                for y in range(screen.height)]
    grid = [[bg0] * (screen.width * 8) for _ in range(screen.height * 8)]
    for y in range(screen.height):
        for x in range(screen.width):
            code = screen.cells[y * screen.width + x]
            color_idx = screen.colors[y * screen.width + x] & 0x0F
            fg = devices.color(color_idx)
            tile = charset[code * 8:(code + 1) * 8]
            for py in range(8):
                for px in range(8):
                    bit = (tile[py] >> (7 - px)) & 1
                    fill = fg if bit else bg0
                    for dy in range(scale):
                        for dx in range(scale):
                            grid[y * 8 * scale + py * scale + dy][x * 8 * scale + px * scale + dx] = fill
    return grid


def export_png(screen: Screen, path: Path, charset: bytes | None = None, scale: int = 1) -> None:
    """Export the screen as an RGB PNG (visible pixels with a charset, or one cell per character)."""
    common.png_encode(render_grid(screen, charset, scale), path)


def import_png(path: Path, width: int = SCREEN_W, height: int = SCREEN_H) -> list[list[tuple[int, int, int]]]:
    """Read back an RGB PNG exported by export_png without a charset."""
    rows = common.png_decode(path)
    if len(rows) != height or any(len(row) != width for row in rows):
        raise ValueError(f"{path}: expected {width}x{height} RGB PNG")
    return rows
