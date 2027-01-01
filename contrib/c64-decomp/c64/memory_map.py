"""
Name:        memory_map.py
Description: the C64's 64KB memory as the board's memories and the program's: the zero page, the
               stack page, the BASIC workspace, the character generator, the color RAM ($D800), the
               I/O area ($D000-$DFFF: VIC-II, SID, CIA), the ROM areas and the RAM regions; plus the
               VIC-II's view of the board (the 16KB bank CIA2 selects, the color RAM and the char ROM
               it can see). The equivalent of arcade-decomp's board memory census: it says what each
               address is, so the renderer, the analysis and the coverage all agree on the map.
Phase:       2.
"""
from __future__ import annotations

# --- region kinds -----------------------------------------------------------
RAM = "ram"            # ordinary work RAM
ZERO_PAGE = "zero_page"  # $0000-$00FF
STACK = "stack"        # $0100-$01FF (page 1; $01 is the CPU port, the rest the stack)
BASIC_WS = "basic_ws"  # the BASIC workspace the KERNAL keeps at the bottom of RAM
SCREEN = "screen"      # the video matrix (1000 cells + 8 sprite pointers) — its default home
COLOR_RAM = "color_ram"  # $D800-$DBFF (and the $DFFF mirror): 1000 four-bit cells
IO = "io"              # $D000-$DFFF
VIC_II = "vic_ii"      # $D000-$D3FF
SID = "sid"            # $D400-$D7FF
CIA1 = "cia1"          # $DC00-$DC0F
CIA2 = "cia2"          # $DD00-$DD0F
BASIC_ROM = "basic_rom"  # $A000-$BFFF (ROM unless the $01 port banks it out)
KERNAL_ROM = "kernal_rom"  # $E000-$FFFF
CHAR_ROM = "char_rom"  # the 2KB character generator, visible to the VIC-II in banks 0 and 2
FREE = "free"          # RAM the program may use for screen, charset, sprites, code

# --- the fixed addresses every C64 program shares ---------------------------
NMI_VECTOR = 0xFFFA
RESET_VECTOR = 0xFFFC
IRQ_VECTOR = 0xFFFE
KERNAL_JUMP_TABLE = 0xFF81   # the JIM: 64 jumps the KERNAL offers ($FF81-$FFBE area)
COLOR_RAM_BASE = 0xD800
VIC_II_BASE = 0xD000
SID_BASE = 0xD400
CIA1_BASE = 0xDC00
CIA2_BASE = 0xDD00
CPU_PORT = 0x01              # the 6510's port: RAM/ROM/I-O banking and the datasette bit
DEFAULT_SCREEN = 0x0400      # the screen matrix at power-on ($D018 = $14)
CHAR_ROM_BANK0 = 0x1000      # where the char ROM answers in VIC bank 0 / bank 2
CHAR_ROM_BANK2 = 0x1800

# The VIC-II bank each pair of CIA2 port-A bits (0-1, active low) selects. The two bits are the
# bank number inverted: %00 is the top bank, %11 the bottom one.
VIC_BANK_BASE = {0b00: 0xC000, 0b01: 0x8000, 0b10: 0x4000, 0b11: 0x0000}


def vic_bank_base(cia2_port_a: int) -> int:
    """The address the VIC-II's 16KB bank starts at, from CIA2 port A's low two bits."""
    return VIC_BANK_BASE[cia2_port_a & 0b11]


def region_of(address: int) -> str:
    """What an address is on the CPU's default map (BASIC and KERNAL in ROM, I-O in). The $01 port
    can swap the ROM areas for RAM; this describes the reset/default view, which is what the tools
    classify against. An I-O address is reported by its chip, not just 'io'."""
    a = address & 0xFFFF
    if a < 0x0100:
        return ZERO_PAGE
    if a < 0x0200:
        return STACK
    if a < 0x0340:
        return BASIC_WS
    if a < 0x0400:
        return FREE
    if a < 0x0800:
        return SCREEN          # the default video matrix home
    if a < 0xA000:
        return RAM
    if a < 0xC000:
        return BASIC_ROM
    if a < 0xD000:
        return RAM             # bank 3's lower half is RAM to the VIC, RAM to the CPU
    if a < 0xD400:
        return VIC_II
    if a < 0xD800:
        return SID
    if a < 0xDC00:
        return COLOR_RAM
    if a < 0xDC10:
        return CIA1            # $DC00-$DC0F
    if a < 0xDD00:
        return FREE            # $DC10-$DCFF unused / color-RAM mirror area
    if a < 0xDD10:
        return CIA2            # $DD00-$DD0F
    if a < 0xE000:
        return FREE            # $DD10-$DFFF unused
    return KERNAL_ROM


def is_io(address: int) -> bool:
    return 0xD000 <= (address & 0xFFFF) < 0xE000


def is_color_ram(address: int) -> bool:
    a = address & 0xFFFF
    return 0xD800 <= a < 0xDC00 or a == 0xDFFF


def screen_and_charset(d018: int, bank_base: int) -> tuple[int, int]:
    """The screen matrix and charset addresses $D018 selects, inside the given VIC bank. The screen
    base is the high nibble times $400; the charset base is bits 1-3 times $800. Bit 0 is unused."""
    screen = bank_base + ((d018 >> 4) & 0x0F) * 0x400
    charset = bank_base + ((d018 >> 1) & 0x07) * 0x800
    return screen, charset


def sprite_pointer_table(screen: int) -> int:
    """Where the eight sprite-data pointers live: the last eight bytes of the video matrix."""
    return screen + 0x3F8


def sprite_data_address(pointer: int, bank_base: int) -> int:
    """A sprite's data block: the pointer is a block number, the block is 64 bytes, both bank-relative."""
    return bank_base + (pointer & 0xFF) * 64