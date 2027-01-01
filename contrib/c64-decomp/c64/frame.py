"""
Name:        frame.py
Description: what a frame is, and how to draw one. The VIC-II renders a frame from the video matrix,
               the charset, the color RAM and the eight sprites; this module is that rendering, so the
               reference can hash a frame's pixels and the renderer can show what the machine would
               show. The raster boundary (decision D7) — the game's frame counter, its IRQ hook, the
               KERNAL dispatch — is the reference harness's concern (Phase 3); here a frame is the
               picture the VIC-II produces from one memory snapshot and one register state.
Phase:       2.
"""
from __future__ import annotations

from . import devices, memory_map

# The VIC-II's coordinate space: the visible 320x200 screen sits at X=24..343, Y=50..249 (PAL). One
# X unit is one pixel, one Y unit is one raster line. A sprite's top-left is at (X, Y) in these units.
SCREEN_X = 24
SCREEN_Y = 50
SCREEN_W = 320
SCREEN_H = 200

# Multicolor sprite bit pairs (from the VIC-II reference): 00 transparent, 01 shared mc0 ($D025),
# 10 the sprite's own color, 11 shared mc1 ($D026).
_MC_SPRITE = (None, "mc0", "own", "mc1")


def render_frame(memory: bytes, vic: devices.VicII, color_ram: bytes,
                 width: int = SCREEN_W, height: int = SCREEN_H) -> list[list[tuple[int, int, int]]]:
    """Draw one frame: a `width`x`height` grid of RGB tuples. `memory` is the 64KB snapshot, `vic` the
    register state, `color_ram` the 1000 bytes at $D800. The visible screen is drawn; sprites landing
    in the border are clipped, as the display would clip them."""
    border = devices.color(vic.border_color)
    frame = [[border] * width for _ in range(height)]
    if not vic.display_on:
        return frame

    bg0, bg1, bg2, bg3 = vic.background_colors
    screen_base = vic.screen_base
    charset_base = vic.charset_base

    # The background: text or bitmap mode fills the screen; the border stays the border color.
    if vic.bitmap_mode:
        _draw_bitmap(frame, memory, vic, color_ram, bg0, bg1, bg2, bg3, screen_base, charset_base)
    else:
        _draw_text(frame, memory, vic, color_ram, bg0, bg1, bg2, bg3, bg0,
                   screen_base, charset_base)

    # Sprites, lowest number on top (the VIC draws sprite 0 first, over the others).
    _draw_sprites(frame, memory, vic, color_ram, bg0, bg1, bg2, bg3)
    return frame


# --- the character / bitmap background --------------------------------------

def _draw_text(frame, memory, vic, color_ram, bg0, bg1, bg2, bg3, bg_for_fg,
               screen_base, charset_base):
    """Character mode: a 40x25 (or 38x25) grid of 8x8 cells. Hi-res (one bit per pixel, foreground
    from color RAM, background $D021) or multicolor (two bits per pixel, four colors per cell)."""
    cols = 40 if vic.cols_40 else 38
    rows = 25 if vic.rows_25 else 24
    yscroll = vic.y_scroll
    xscroll = vic.x_scroll
    mc = vic.multicolor

    for dy in range(SCREEN_H):
        sy = (dy + yscroll) % SCREEN_H          # smooth vertical scroll
        row = sy // 8
        if row >= rows:
            continue
        gy = sy % 8
        for dx in range(SCREEN_W):
            sx = (dx + xscroll) % SCREEN_W      # smooth horizontal scroll
            col = sx // 8
            if col >= cols:
                continue
            gx = sx % 8
            cell = row * cols + col
            char_code = memory[screen_base + cell] & 0xFF
            nibble = color_ram[cell] & 0x0F if cell < len(color_ram) else 0

            if mc:
                color = _mc_text_pixel(char_code, gx, gy, nibble, memory, charset_base,
                                       bg0, bg1, bg2, bg3)
            else:
                color = _hires_text_pixel(char_code, gx, gy, nibble, memory, charset_base, bg0)
            frame[dy][dx] = devices.color(color)


def _hires_text_pixel(char_code, gx, gy, nibble, memory, charset_base, bg0):
    """Hi-res: the glyph's bit at (gx, gy); set = the cell's color-RAM foreground, clear = $D021."""
    glyph = memory[charset_base + char_code * 8 + gy] & 0xFF
    bit = (glyph >> (7 - gx)) & 1
    return nibble if bit else bg0


def _mc_text_pixel(char_code, gx, gy, nibble, memory, charset_base, bg0, bg1, bg2, bg3):
    """Multicolor text: four pixels per cell row, two bits each. 00 = $D021, 01 = the cell's color-RAM
    color, 10 = $D022, 11 = $D023. (The exact pairing is the VIC's; verified against a real MC screen
    when one is captured.)"""
    # In MC mode the glyph byte is read two bits at a time across the 4-pixel-wide cell.
    pair_x = gx // 2                 # which of the 4 pixel-pairs (0-3)
    bit = (memory[charset_base + char_code * 8 + gy] >> (6 - 2 * pair_x)) & 0x03
    if bit == 0:
        return bg0
    if bit == 1:
        return nibble & 0x07
    if bit == 2:
        return bg1
    return bg2


def _draw_bitmap(frame, memory, vic, color_ram, bg0, bg1, bg2, bg3, screen_base, charset_base):
    """Bitmap mode (BMM): the screen RAM holds pixel data, not character codes. Hi-res bitmap is
    320x200 one bit per pixel (8000 bytes, 40 bytes per row); multicolor bitmap is 160x200 two bits
    per pixel (also 40 bytes per row). Color comes from the video matrix nibbles as in text mode. The
    bitmap base is $D018 bit 3: the low or high 8K half of the bank."""
    mc = vic.multicolor
    bitmap_base = vic.bank_base + (0x2000 if (vic.registers[0x18] & 0x08) else 0x0000)
    for dy in range(SCREEN_H):
        row_base = bitmap_base + dy * 40
        for dx in range(SCREEN_W):
            cell = (dy // 8) * 40 + (dx // 8)
            nibble = color_ram[cell] & 0x0F if cell < len(color_ram) else 0
            byte_addr = row_base + dx // 8
            byte = memory[byte_addr] & 0xFF if byte_addr < len(memory) else 0
            if mc:
                # two bits per pixel: 00 = $D021, 01 = matrix-nibble color, 10 = $D022, 11 = $D023
                pair = (byte >> (6 - 2 * ((dx // 2) % 4))) & 0x03
                color = (bg0, nibble & 0x07, bg1, bg2)[pair]
            else:
                bit = (byte >> (7 - dx % 8)) & 1
                color = nibble if bit else bg0
            frame[dy][dx] = devices.color(color)


# --- the sprites -------------------------------------------------------------

def _draw_sprites(frame, memory, vic, color_ram, bg0, bg1, bg2, bg3):
    """The eight sprites over the background. Hi-res: one bit per pixel in the sprite's color.
    Multicolor: two bits per pixel (12 wide) from transparent / $D025 / own / $D026. Expansion doubles
    each pixel. A sprite behind the background ($D01B) only shows where the background is $D021."""
    sprites = vic.sprites(memory)
    # Draw highest number first so lower numbers (higher priority) end up on top.
    for sprite in reversed(sprites):
        if not sprite.enabled:
            continue
        _draw_sprite(frame, memory, vic, sprite, bg0)


def _draw_sprite(frame, memory, vic, sprite, bg0):
    data = memory[sprite.data_address:sprite.data_address + 63]
    if len(data) < 63:
        return
    w = 48 if sprite.expand_x else 24
    h = 42 if sprite.expand_y else 21
    own = devices.color(sprite.color)
    mc0 = devices.color(vic.registers[0x25] & 0x0F)
    mc1 = devices.color(vic.registers[0x26] & 0x0F)

    for sy in range(h):
        fy = sprite.y - SCREEN_Y + sy
        if not (0 <= fy < SCREEN_H):
            continue
        src_row = (sy // 2) if sprite.expand_y else sy
        if src_row >= 21:
            continue
        for sx in range(w):
            fx = sprite.x - SCREEN_X + sx
            if not (0 <= fx < SCREEN_W):
                continue
            src_col = (sx // 2) if sprite.expand_x else sx
            color = _sprite_pixel(data, src_row, src_col, sprite.multicolor, own, mc0, mc1)
            if color is None:
                continue                      # transparent
            if sprite.behind_background and frame[fy][fx] != devices.color(bg0):
                continue                      # foreground graphics hide a behind-sprite
            frame[fy][fx] = color


def _sprite_pixel(data, row, col, multicolor, own, mc0, mc1):
    """One sprite pixel's color, or None for transparent. The row is three bytes = 24 bits, MSB
    (byte 0 bit 7) the leftmost. Hi-res: one bit per pixel, set = own color. Multicolor: two bits per
    pixel-pair (12 pairs), selecting transparent / mc0 ($D025) / own / mc1 ($D026)."""
    if col < 0 or col >= 24:
        return None
    row_bytes = data[row * 3:row * 3 + 3]
    if multicolor:
        pair = col // 2                      # 0-11; each pair covers two screen pixels
        hi_pos = 2 * pair                    # bit positions within the 24-bit row, 0 = MSB
        lo_pos = hi_pos + 1
        hi = (row_bytes[hi_pos // 8] >> (7 - hi_pos % 8)) & 1
        lo = (row_bytes[lo_pos // 8] >> (7 - lo_pos % 8)) & 1
        value = (hi << 1) | lo
        if value == 0:
            return None
        return {1: mc0, 2: own, 3: mc1}[value]
    # hi-res: pixel col is bit (7 - col%8) of byte col//8.
    if (row_bytes[col // 8] >> (7 - col % 8)) & 1:
        return own
    return None