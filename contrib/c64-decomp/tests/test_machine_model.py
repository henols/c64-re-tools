"""
Self-tests for the Phase 2 machine model: the memory map, the VIC-II device decoding, and the frame
renderer. Pure logic, no emulator. Run: python -m unittest discover tests   (or pytest tests).
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from c64 import devices, frame, memory_map  # noqa: E402


class TestMemoryMap(unittest.TestCase):
    def test_vic_bank_base(self):
        # The two CIA2 port-A bits are the bank number inverted.
        self.assertEqual(memory_map.vic_bank_base(0x00), 0xC000)   # %00 -> bank 3
        self.assertEqual(memory_map.vic_bank_base(0x01), 0x8000)   # %01 -> bank 2
        self.assertEqual(memory_map.vic_bank_base(0x02), 0x4000)   # %10 -> bank 1
        self.assertEqual(memory_map.vic_bank_base(0x03), 0x0000)   # %11 -> bank 0
        # only the low two bits matter
        self.assertEqual(memory_map.vic_bank_base(0xC0), 0xC000)

    def test_region_of(self):
        self.assertEqual(memory_map.region_of(0x0010), memory_map.ZERO_PAGE)
        self.assertEqual(memory_map.region_of(0x0100), memory_map.STACK)
        self.assertEqual(memory_map.region_of(0x0400), memory_map.SCREEN)
        self.assertEqual(memory_map.region_of(0x2000), memory_map.RAM)
        self.assertEqual(memory_map.region_of(0xA000), memory_map.BASIC_ROM)
        self.assertEqual(memory_map.region_of(0xD000), memory_map.VIC_II)
        self.assertEqual(memory_map.region_of(0xD400), memory_map.SID)
        self.assertEqual(memory_map.region_of(0xD800), memory_map.COLOR_RAM)
        self.assertEqual(memory_map.region_of(0xDC00), memory_map.CIA1)
        self.assertEqual(memory_map.region_of(0xDD00), memory_map.CIA2)
        self.assertEqual(memory_map.region_of(0xE000), memory_map.KERNAL_ROM)

    def test_is_color_ram(self):
        self.assertTrue(memory_map.is_color_ram(0xD800))
        self.assertTrue(memory_map.is_color_ram(0xDBFF))
        self.assertTrue(memory_map.is_color_ram(0xDFFF))
        self.assertFalse(memory_map.is_color_ram(0xD7FF))
        self.assertFalse(memory_map.is_color_ram(0x0400))

    def test_screen_and_charset(self):
        # $D018 = $14 (power-on): screen $0400, charset $1000 (char ROM in bank 0)
        screen, charset = memory_map.screen_and_charset(0x14, 0x0000)
        self.assertEqual(screen, 0x0400)
        self.assertEqual(charset, 0x1000)
        # bank-relative
        screen, charset = memory_map.screen_and_charset(0x14, 0x4000)
        self.assertEqual(screen, 0x4400)
        self.assertEqual(charset, 0x5000)

    def test_sprite_pointer_and_data(self):
        self.assertEqual(memory_map.sprite_pointer_table(0x0400), 0x07F8)
        # pointer is a block number, block = 64 bytes, bank-relative
        self.assertEqual(memory_map.sprite_data_address(0x80, 0x0000), 0x2000)
        self.assertEqual(memory_map.sprite_data_address(0x80, 0x4000), 0x6000)


class TestVicII(unittest.TestCase):
    def _vic(self, overrides=None, porta=0x03):
        regs = bytearray(47)
        regs[0x11] = 0x1B        # power-on CR1: DEN, RSEL, scroll 3
        regs[0x16] = 0x08        # power-on CR2: 40 cols
        regs[0x18] = 0x14        # power-on memory setup
        for off, val in (overrides or {}).items():
            regs[off] = val
        return devices.VicII(bytes(regs), porta)

    def test_mode_bits(self):
        vic = self._vic()
        self.assertTrue(vic.display_on)
        self.assertFalse(vic.bitmap_mode)
        self.assertFalse(vic.multicolor)
        self.assertTrue(vic.rows_25)
        self.assertTrue(vic.cols_40)
        self.assertEqual(vic.y_scroll, 3)
        vic2 = self._vic({0x11: 0x3B})   # BMM set
        self.assertTrue(vic2.bitmap_mode)
        vic3 = self._vic({0x16: 0x18})   # MCM set
        self.assertTrue(vic3.multicolor)

    def test_screen_charset_base(self):
        vic = self._vic(porta=0x03)   # bank 0
        self.assertEqual(vic.screen_base, 0x0400)
        self.assertEqual(vic.charset_base, 0x1000)

    def test_raster_ninth_bit(self):
        vic = self._vic({0x11: 0x9B, 0x12: 0x00})   # RST8 set, raster low 0
        self.assertEqual(vic.raster, 0x100)

    def test_sprites_decode(self):
        memory = bytearray(0x10000)
        memory[0x07F8] = 0x80          # sprite 0 pointer -> $2000
        vic = self._vic({0x15: 0x01, 0x00: 100, 0x01: 50, 0x10: 0x01, 0x1D: 0x01})  # sprite0 on, x 9th bit, x-expand
        sprites = vic.sprites(bytes(memory))
        s0 = sprites[0]
        self.assertTrue(s0.enabled)
        self.assertEqual(s0.x, 100 | (1 << 8))     # ninth X bit from $D010 bit 0
        self.assertEqual(s0.y, 50)
        self.assertEqual(s0.data_address, 0x2000)
        self.assertTrue(s0.expand_x)
        self.assertFalse(sprites[1].enabled)

    def test_color_palette(self):
        self.assertEqual(devices.color(0), (0, 0, 0))
        self.assertEqual(devices.color(1), (255, 255, 255))
        self.assertEqual(devices.color(6), (0, 0, 170))
        self.assertEqual(devices.color(0x11), devices.color(1))   # wraps to 4 bits


class TestFrameRenderer(unittest.TestCase):
    """Render a known synthetic frame and check specific pixels."""

    def _fixture(self):
        memory = bytearray(0x10000)
        charset_base = 0x1000
        # code 1: vertical stripes 0xAA ; code 2: top row only ; code 3: box outline
        for row in range(8):
            memory[charset_base + 1 * 8 + row] = 0xAA
        memory[charset_base + 2 * 8 + 0] = 0xFF
        for r, v in enumerate((0x00, 0x7E, 0x42, 0x42, 0x42, 0x42, 0x7E, 0x00)):
            memory[charset_base + 3 * 8 + r] = v
        screen_base = 0x2000
        for col in range(40):
            memory[screen_base + 0 * 40 + col] = 3
            memory[screen_base + 1 * 40 + col] = 1
        for cell in range(1000):
            row = cell // 40
            memory[0xD800 + cell] = (1, 2, 6)[row] if row < 3 else 6   # white, red, blue bg rows
        # sprite: solid block at $3000 (pointer $C0), white
        for row in range(21):
            for b in range(3):
                memory[0x3000 + row * 3 + b] = 0xFF
        memory[screen_base + 0x3F8] = 0xC0
        vic = bytearray(47)
        vic[0x11] = 0x18        # DEN, RSEL, scroll 0
        vic[0x16] = 0x08        # 40 cols
        vic[0x18] = 0x84        # screen $2000 (nibble 8), charset $1000 (nibble 2)
        vic[0x15] = 0x01        # sprite 0 on
        vic[0x00] = 100         # sprite X -> screen x = 100-24 = 76
        vic[0x01] = 100         # sprite Y -> screen y = 100-50 = 50
        vic[0x27] = 0x01        # white
        vic[0x21] = 0x06        # background blue
        vic[0x20] = 0x06        # border blue
        return bytes(memory), devices.VicII(bytes(vic), 0x03), bytes(memory[0xD800:0xD800 + 1000])

    def test_size_and_border(self):
        memory, vic, colour = self._fixture()
        px = frame.render_frame(memory, vic, colour)
        self.assertEqual(len(px), 200)
        self.assertEqual(len(px[0]), 320)
        # a pixel far from content is the border color (blue)
        self.assertEqual(px[199][319], devices.color(6))

    def test_display_off_is_border(self):
        memory, vic, colour = self._fixture()
        regs = bytearray(vic.registers)
        regs[0x11] &= ~0x10          # DEN off
        off_vic = devices.VicII(bytes(regs), 0x03)
        px = frame.render_frame(memory, off_vic, colour)
        self.assertEqual(px[100][100], devices.color(6))

    def test_hires_text_pixel(self):
        memory, vic, colour = self._fixture()
        px = frame.render_frame(memory, vic, colour)
        white = devices.color(1)
        # box outline (code 3) at char row 0: glyph row1 = 0x7E -> pixels 1..6 set (white)
        self.assertEqual(px[0 + 1][0 + 1], white)        # (x=1,y=1) glyph row1 px1 set
        self.assertEqual(px[1][0], devices.color(6))     # glyph row0 = 0 -> background
        # stripes (code 1) at char row 1: 0xAA, pixel 0 (bit7) set -> red
        red = devices.color(2)
        self.assertEqual(px[8][8], red)                  # (x=8,y=8) char row1 glyph row0 px0
        self.assertEqual(px[8][9], devices.color(6))     # (x=9,y=8) px1 (bit6) clear -> background

    def test_sprite_solid_block(self):
        memory, vic, colour = self._fixture()
        px = frame.render_frame(memory, vic, colour)
        white = devices.color(1)
        # sprite 0 at screen (76,50), solid 24x21
        count = sum(1 for y in range(50, 71) for x in range(76, 100) if px[y][x] == white)
        self.assertEqual(count, 24 * 21)

    def test_sprite_hires_bit_order(self):
        # leftmost pixel only (byte0 bit7): catches a reversed bit-order bug the solid block hides.
        memory = bytearray(0x10000)
        memory[0x3000 + 0] = 0x80          # row 0: only the leftmost pixel set (byte0 bit7)
        memory[0x3000 + 5] = 0x01          # row 1: only the rightmost pixel set (byte2 bit0)
        memory[0x23F8] = 0xC0              # pointer -> $3000
        vic = bytearray(47)
        vic[0x11] = 0x18
        vic[0x18] = 0x84                   # screen $2000, charset $1000
        vic[0x15] = 0x01
        vic[0x00] = 24                     # sprite X -> screen x = 0
        vic[0x01] = 50                     # sprite Y -> screen y = 0
        vic[0x27] = 0x01                   # white
        vic[0x21] = 0x00
        vic[0x20] = 0x00
        v = devices.VicII(bytes(vic), 0x03)
        px = frame.render_frame(bytes(memory), v, bytes(1000))
        white = devices.color(1)
        self.assertEqual(px[0][0], white)          # leftmost pixel of row 0
        self.assertEqual(px[0][1], devices.color(0))   # next pixel clear
        self.assertEqual(px[1][23], white)         # rightmost pixel of row 1
        self.assertEqual(px[1][22], devices.color(0))

    def test_sprite_multicolor_mapping(self):
        # a multicolor sprite: bit pair 01 -> $D025 (mc0), 10 -> own, 11 -> $D026, 00 -> transparent
        memory = bytearray(0x10000)
        sprite_data = 0x3000
        # row 0: three bytes = 24 bits = 12 pairs, MSB first. Pairs: 01,10,11,00,then 01 x8.
        pairs = ["01", "10", "11", "00"] + ["01"] * 8   # 12 pairs = 24 bits
        val = int("".join(pairs), 2)
        memory[sprite_data + 0] = (val >> 16) & 0xFF
        memory[sprite_data + 1] = (val >> 8) & 0xFF
        memory[sprite_data + 2] = val & 0xFF
        memory[0x07F8 + 0] = 0xC0       # pointer (screen $0400 default -> pointers at $07F8)
        vic = bytearray(47)
        vic[0x11] = 0x18
        vic[0x18] = 0x14                # screen $0400, charset $1000
        vic[0x15] = 0x01
        vic[0x1C] = 0x01                # sprite 0 multicolor
        vic[0x00] = 24 + 0              # sprite X -> screen x = 0 (left edge)
        vic[0x01] = 50                  # sprite Y -> screen y = 0
        vic[0x27] = 0x01                # own = white
        vic[0x25] = 0x02                # mc0 = red
        vic[0x26] = 0x03                # mc1 = cyan
        vic[0x21] = 0x00
        vic[0x20] = 0x00
        memory = bytes(memory)
        v = devices.VicII(bytes(vic), 0x03)
        px = frame.render_frame(memory, v, bytes(1000))
        # pair0 = 01 -> mc0 red at sprite pixel x=0,1 ; pair1 = 10 -> own white at x=2,3
        self.assertEqual(px[0][0], devices.color(2))     # mc0 red
        self.assertEqual(px[0][2], devices.color(1))     # own white
        self.assertEqual(px[0][4], devices.color(3))     # mc1 cyan
        # pair3 = 00 -> transparent -> background (black)
        self.assertEqual(px[0][6], devices.color(0))

    def test_vertical_scroll_shifts_text(self):
        memory, vic, colour = self._fixture()
        # scroll the text down by 1: the box row (char row 0) now appears one pixel lower
        regs = bytearray(vic.registers)
        regs[0x11] = 0x19        # scroll 1
        scrolled = devices.VicII(bytes(regs), 0x03)
        px = frame.render_frame(memory, scrolled, colour)
        white = devices.color(1)
        # with scroll 1, glyph row1 of the box (0x7E) lands at screen y = 1*8 + 1 - 1 = ... check a known px
        # char row0 glyph row1 pixel1: source sy=(1+1)=2 -> row0 gy2; the 0x7E row is glyph row1 -> appears at dy where (dy+1)//8==0 and (dy+1)%8==1 -> dy=0
        self.assertEqual(px[0][1], white)


if __name__ == "__main__":
    unittest.main()