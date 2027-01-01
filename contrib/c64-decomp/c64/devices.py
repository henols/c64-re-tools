"""
Name:        devices.py
Description: the board's chips as devices: the VIC-II's 47 registers (position, mode, sprite, color),
               the color RAM and the charset as the VIC's data, the CIA's timers and ports, the SID's
               registers, and the KERNAL's jump table and interrupt vectors as the device calls the
               program makes. The decompiler's device_* passes are generic, so these plug into the
               same machinery the arcade boards' video and sound chips use. The VIC-II is the one that
               matters for graphics: this module decodes its registers, its character cells and its
               sprites, which is what frame.py draws and what the reference hashes.
Phase:       2.
"""
from __future__ import annotations

from . import memory_map

# --- the C64's sixteen colors (the vivid palette the C64 wiki and most tools use) -------------
PALETTE = (
    (0, 0, 0),        # 0  black
    (255, 255, 255),  # 1  white
    (136, 0, 0),      # 2  red
    (170, 255, 238),  # 3  cyan
    (204, 68, 204),   # 4  purple
    (0, 204, 85),     # 5  green
    (0, 0, 170),      # 6  blue
    (238, 238, 119),  # 7  yellow
    (221, 136, 85),   # 8  orange
    (102, 68, 0),     # 9  brown
    (255, 119, 119),  # 10 light red
    (51, 51, 51),     # 11 dark grey
    (119, 119, 119),  # 12 grey
    (170, 255, 102),  # 13 light green
    (0, 136, 255),    # 14 light blue
    (187, 187, 187),  # 15 light grey
)


def color(index: int) -> tuple[int, int, int]:
    return PALETTE[index & 0x0F]


# --- the VIC-II ---------------------------------------------------------------------------
# Register names by offset from $D000. The sprite position registers come first (X then Y, eight
# sprites), then the control, raster, sprite-control and color registers.
VIC_REG_NAMES = {
    0x00: "sp0x", 0x01: "sp0y", 0x02: "sp1x", 0x03: "sp1y",
    0x04: "sp2x", 0x05: "sp2y", 0x06: "sp3x", 0x07: "sp3y",
    0x08: "sp4x", 0x09: "sp4y", 0x0A: "sp5x", 0x0B: "sp5y",
    0x0C: "sp6x", 0x0D: "sp6y", 0x0E: "sp7x", 0x0F: "sp7y",
    0x10: "xmsb", 0x11: "ctrl1", 0x12: "raster", 0x13: "lp_y", 0x14: "sp_sp_col",
    0x15: "sp_enable", 0x16: "ctrl2", 0x17: "y_expand", 0x18: "mem_setup",
    0x19: "irq_st", 0x1A: "irq_en", 0x1B: "sp_prio", 0x1C: "sp_mc", 0x1D: "x_expand",
    0x1E: "sp_sprite_col", 0x1F: "sp_bg_col", 0x20: "border", 0x21: "bg0", 0x22: "bg1",
    0x23: "bg2", 0x24: "bg3", 0x25: "mc0", 0x26: "mc1",
    0x27: "sp0c", 0x28: "sp1c", 0x29: "sp2c", 0x2A: "sp3c",
    0x2B: "sp4c", 0x2C: "sp5c", 0x2D: "sp6c", 0x2E: "sp7c",
}


class Sprite:
    """One of the VIC-II's eight sprites: where it is, its shape block, its color and its modes."""
    __slots__ = ("index", "x", "y", "pointer", "data_address", "color",
                 "enabled", "expand_x", "expand_y", "multicolor", "behind_background")

    def __init__(self, index, x, y, pointer, data_address, color,
                 enabled, expand_x, expand_y, multicolor, behind_background):
        self.index = index
        self.x = x            # 9-bit X (the ninth bit from $D010)
        self.y = y
        self.pointer = pointer
        self.data_address = data_address
        self.color = color
        self.enabled = enabled
        self.expand_x = expand_x
        self.expand_y = expand_y
        self.multicolor = multicolor
        self.behind_background = behind_background


class VicII:
    """The VIC-II's register state and what it means. Built from the 47 bytes at $D000 plus the CIA2
    port byte that picks the bank. Everything frame.py needs to draw a frame is here or derived here."""

    def __init__(self, registers: bytes, cia2_port_a: int = 0x00):
        self.registers = bytes(registers[:47])
        self.cia2_port_a = cia2_port_a & 0xFF
        self.bank_base = memory_map.vic_bank_base(cia2_port_a)

    def __getitem__(self, offset: int) -> int:
        return self.registers[offset]

    def get(self, name: str) -> int:
        for off, nm in VIC_REG_NAMES.items():
            if nm == name:
                return self.registers[off]
        raise KeyError(name)

    # --- control / mode ---
    @property
    def display_on(self) -> bool:
        return bool(self.registers[0x11] & 0x10)        # DEN

    @property
    def bitmap_mode(self) -> bool:
        return bool(self.registers[0x11] & 0x20)        # BMM

    @property
    def extended_color(self) -> bool:
        return bool(self.registers[0x11] & 0x40)        # ECM

    @property
    def multicolor(self) -> bool:
        return bool(self.registers[0x16] & 0x10)        # MCM

    @property
    def rows_25(self) -> bool:
        return bool(self.registers[0x11] & 0x08)        # RSEL

    @property
    def y_scroll(self) -> int:
        return self.registers[0x11] & 0x07

    @property
    def x_scroll(self) -> int:
        return self.registers[0x16] & 0x07

    @property
    def cols_40(self) -> bool:
        return bool(self.registers[0x16] & 0x08)        # CSEL

    @property
    def raster(self) -> int:
        """The 9-bit raster counter: $D012's byte plus the ninth bit from $D011 bit 7."""
        return (self.registers[0x12] | ((self.registers[0x11] & 0x80) << 1)) & 0x1FF

    @property
    def border_color(self) -> int:
        return self.registers[0x20] & 0x0F

    @property
    def background_colors(self) -> tuple[int, int, int, int]:
        return (self.registers[0x21] & 0xF, self.registers[0x22] & 0xF,
                self.registers[0x23] & 0xF, self.registers[0x24] & 0xF)

    @property
    def screen_base(self) -> int:
        return self.bank_base + ((self.registers[0x18] >> 4) & 0x0F) * 0x400

    @property
    def charset_base(self) -> int:
        return self.bank_base + ((self.registers[0x18] >> 1) & 0x07) * 0x800

    def sprites(self, memory: bytes) -> list[Sprite]:
        """The eight sprites, decoded: position (X's ninth bit from $D010), shape block (the pointer
        byte from the video matrix, resolved against the bank), color and the four mode bits
        ($D015 enable, $D017/$D01D expand, $D01C multicolor, $D01B behind)."""
        table = memory_map.sprite_pointer_table(self.screen_base)
        out = []
        for i in range(8):
            x = self.registers[i * 2] | (((self.registers[0x10] >> i) & 1) << 8)
            y = self.registers[i * 2 + 1]
            pointer = memory[table + i] & 0xFF
            out.append(Sprite(
                index=i, x=x, y=y, pointer=pointer,
                data_address=memory_map.sprite_data_address(pointer, self.bank_base),
                color=self.registers[0x27 + i] & 0x0F,
                enabled=bool(self.registers[0x15] & (1 << i)),
                expand_x=bool(self.registers[0x1D] & (1 << i)),
                expand_y=bool(self.registers[0x17] & (1 << i)),
                multicolor=bool(self.registers[0x1C] & (1 << i)),
                behind_background=bool(self.registers[0x1B] & (1 << i)),
            ))
        return out


# --- the CIAs ---------------------------------------------------------------------------
CIA1_NAMES = ("pra", "ddrb", "ddra", "ta_lo", "ta_hi", "tb_lo", "tb_hi", "tod_tenths",
              "tod_seconds", "tod_minutes", "tod_hours", "pac", "pc", "sr", "ifr", "nmi_en")
CIA2_NAMES = ("pra", "ddrb", "ddra", "ta_lo", "ta_hi", "tb_lo", "tb_hi", "tod_tenths",
              "tod_seconds", "tod_minutes", "tod_hours", "pac", "pc", "sr", "ifr", "nmi_en")


class Cia:
    """A CIA's 16 registers. The timers and the time-of-day clock are modeled for the reference's
    state hash (decision D5); the joystick bits live in CIA1 port A ($DC01) and port B ($DC00)."""

    def __init__(self, registers: bytes, base: int):
        self.registers = bytes(registers[:16])
        self.base = base

    def __getitem__(self, offset: int) -> int:
        return self.registers[offset]

    @property
    def port_a(self) -> int:
        return self.registers[0]

    @property
    def port_b(self) -> int:
        return self.registers[1]


# --- the SID --------------------------------------------------------------------------
SID_REGISTER_COUNT = 29 * 3 + 2   # 29 registers per voice x 3 voices, plus the filter's two


class Sid:
    """The SID's 35 registers (29 per voice x 3, plus filter cutoff/residue/mode/volume). The audio
    reference hashes the register writes per frame (decision D5); modeling the synthesis itself is
    out of scope — WAV capture is deferred. This holds the register snapshot."""

    def __init__(self, registers: bytes):
        self.registers = bytes(registers[:SID_REGISTER_COUNT])

    def __getitem__(self, offset: int) -> int:
        return self.registers[offset]


# --- the KERNAL's device calls -------------------------------------------------------
# The JIM (jump table) the KERNAL offers, and the interrupt vectors. The decompiler models these as
# device calls — the arcade equivalent of a board register call — so a JSR to $FFD2 is "print a char"
# rather than an opaque jump.
KERNAL_VECTORS = {
    memory_map.NMI_VECTOR: "nmi",
    memory_map.RESET_VECTOR: "reset",
    memory_map.IRQ_VECTOR: "irq",
}

# A few of the JIM's entry points, by address (the ones a game reaches most). The full table is the
# KERNAL's; these names are the conventional ones.
KERNAL_JIM = {
    0xFFD2: "chrout", 0xFFD7: "chrin", 0xFFDD: "basic", 0xFFE1: "load", 0xFFE7: "setmsg",
    0xFFEF: "open", 0xFFF3: "close", 0xFFF7: "chkin", 0xFFFA: "nmi_vector", 0xFFFC: "reset_vector",
    0xFFFE: "irq_vector",
}


def read_vectors(memory: bytes) -> dict[str, int]:
    """The NMI/RESET/IRQ vectors from a 64KB snapshot, as addresses."""
    out = {}
    for addr, name in KERNAL_VECTORS.items():
        out[name] = memory[addr] | (memory[addr + 1] << 8)
    return out