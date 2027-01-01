# license:BSD-3-Clause
# copyright-holders:Sebastian Toyos (arcade-decomp), c64-recomp
"""
Name:        disassembler.py
Description: the 6510's decoder and disassembler: all 256 opcodes including the illegal ones, with the
             operands and the control flow. Bootstrapped from c64-re-tools' SLEIGH instruction JSON
             (`analyze --out-instructions`), checked against VICE's disassembler at every offset of a
             program and an image of every opcode (compare_with_vice.py), the way m68000/ is checked
             against MAME's (compare_m68k_with_mame.py).

The opcode table is c64-re-tools' src/opcodes.ts (the ACME spelling of each 6510 opcode: the mnemonic
and the addressing mode, undocumented opcodes included). On top of the table, every instruction
carries its decoded operands and control flow, which is what the analyzer and the lift work with.

Control flow:
- JMP, JSR carry a fixed target (JSR is a call: execution comes back to the next instruction).
  JMP ($xxxx) is a jump with no static target (target_pointer: the memory address it reads).
- The eight branches (BPL BMI BVC BVS BCC BCS BNE BEQ) are branches with a condition code in
  Instruction.condition; their target is PC-relative (PC + 2 + the signed offset).
- RTS and RTI are FLOW_RETURN. BRK and the twelve JAM opcodes are FLOW_INVALID (execution stops).
- Everything else is FLOW_NORMAL.

Operand modes (the addressing modes of the table):
  imp     no operand                       acc     the accumulator A (ASL/LSR/ROL/ROR implied)
  imm     #byte                            zp      $bb        zpx  $bb,x        zpy  $bb,y
  abs     $wwww        abx  $wwww,x        aby  $wwww,y       ind  ($wwww)
  izx     ($bb,x)      izy  ($bb),y        rel    the branch target (PC + 2 + signed offset)
"""
from dataclasses import dataclass, field

# How execution continues after an instruction (the same values as tools/v60/disassembler.py)
FLOW_NORMAL = "normal"
FLOW_JUMP = "jump"            # unconditional, never falls through
FLOW_BRANCH = "branch"        # falls through or goes to the target
FLOW_CALL = "call"            # goes to the target and comes back to the next instruction
FLOW_RETURN = "return"
FLOW_INVALID = "invalid"

MASK16 = 0xFFFF

# The accumulator opcodes: the implied forms that work on A (the table spells them "imp")
ACCUMULATOR = {0x0A, 0x2A, 0x4A, 0x6A}

# The opcode table: (opcode, mnemonic, mode), all 256 including the illegal ones.
# Generated from c64-re-tools src/opcodes.ts (the ACME spelling); regenerate with tools/gen_opcodes.py.
OPCODES = [
    (0, "brk", "imp"), (1, "ora", "izx"), (2, "jam", "imp"), (3, "slo", "izx"),
    (4, "nop", "zp"), (5, "ora", "zp"), (6, "asl", "zp"), (7, "slo", "zp"),
    (8, "php", "imp"), (9, "ora", "imm"), (10, "asl", "imp"), (11, "anc", "imm"),
    (12, "nop", "abs"), (13, "ora", "abs"), (14, "asl", "abs"), (15, "slo", "abs"),
    (16, "bpl", "rel"), (17, "ora", "izy"), (18, "jam", "imp"), (19, "slo", "izy"),
    (20, "nop", "zpx"), (21, "ora", "zpx"), (22, "asl", "zpx"), (23, "slo", "zpx"),
    (24, "clc", "imp"), (25, "ora", "aby"), (26, "nop", "imp"), (27, "slo", "aby"),
    (28, "nop", "abx"), (29, "ora", "abx"), (30, "asl", "abx"), (31, "slo", "abx"),
    (32, "jsr", "abs"), (33, "and", "izx"), (34, "jam", "imp"), (35, "rla", "izx"),
    (36, "bit", "zp"), (37, "and", "zp"), (38, "rol", "zp"), (39, "rla", "zp"),
    (40, "plp", "imp"), (41, "and", "imm"), (42, "rol", "imp"), (43, "anc", "imm"),
    (44, "bit", "abs"), (45, "and", "abs"), (46, "rol", "abs"), (47, "rla", "abs"),
    (48, "bmi", "rel"), (49, "and", "izy"), (50, "jam", "imp"), (51, "rla", "izy"),
    (52, "nop", "zpx"), (53, "and", "zpx"), (54, "rol", "zpx"), (55, "rla", "zpx"),
    (56, "sec", "imp"), (57, "and", "aby"), (58, "nop", "imp"), (59, "rla", "aby"),
    (60, "nop", "abx"), (61, "and", "abx"), (62, "rol", "abx"), (63, "rla", "abx"),
    (64, "rti", "imp"), (65, "eor", "izx"), (66, "jam", "imp"), (67, "sre", "izx"),
    (68, "nop", "zp"), (69, "eor", "zp"), (70, "lsr", "zp"), (71, "sre", "zp"),
    (72, "pha", "imp"), (73, "eor", "imm"), (74, "lsr", "imp"), (75, "asr", "imm"),
    (76, "jmp", "abs"), (77, "eor", "abs"), (78, "lsr", "abs"), (79, "sre", "abs"),
    (80, "bvc", "rel"), (81, "eor", "izy"), (82, "jam", "imp"), (83, "sre", "izy"),
    (84, "nop", "zpx"), (85, "eor", "zpx"), (86, "lsr", "zpx"), (87, "sre", "zpx"),
    (88, "cli", "imp"), (89, "eor", "aby"), (90, "nop", "imp"), (91, "sre", "aby"),
    (92, "nop", "abx"), (93, "eor", "abx"), (94, "lsr", "abx"), (95, "sre", "abx"),
    (96, "rts", "imp"), (97, "adc", "izx"), (98, "jam", "imp"), (99, "rra", "izx"),
    (100, "nop", "zp"), (101, "adc", "zp"), (102, "ror", "zp"), (103, "rra", "zp"),
    (104, "pla", "imp"), (105, "adc", "imm"), (106, "ror", "imp"), (107, "arr", "imm"),
    (108, "jmp", "ind"), (109, "adc", "abs"), (110, "ror", "abs"), (111, "rra", "abs"),
    (112, "bvs", "rel"), (113, "adc", "izy"), (114, "jam", "imp"), (115, "rra", "izy"),
    (116, "nop", "zpx"), (117, "adc", "zpx"), (118, "ror", "zpx"), (119, "rra", "zpx"),
    (120, "sei", "imp"), (121, "adc", "aby"), (122, "nop", "imp"), (123, "rra", "aby"),
    (124, "nop", "abx"), (125, "adc", "abx"), (126, "ror", "abx"), (127, "rra", "abx"),
    (128, "nop", "imm"), (129, "sta", "izx"), (130, "nop", "imm"), (131, "sax", "izx"),
    (132, "sty", "zp"), (133, "sta", "zp"), (134, "stx", "zp"), (135, "sax", "zp"),
    (136, "dey", "imp"), (137, "nop", "imm"), (138, "txa", "imp"), (139, "ane", "imm"),
    (140, "sty", "abs"), (141, "sta", "abs"), (142, "stx", "abs"), (143, "sax", "abs"),
    (144, "bcc", "rel"), (145, "sta", "izy"), (146, "jam", "imp"), (147, "sha", "izy"),
    (148, "sty", "zpx"), (149, "sta", "zpx"), (150, "stx", "zpy"), (151, "sax", "zpy"),
    (152, "tya", "imp"), (153, "sta", "aby"), (154, "txs", "imp"), (155, "tas", "aby"),
    (156, "shy", "abx"), (157, "sta", "abx"), (158, "shx", "aby"), (159, "sha", "aby"),
    (160, "ldy", "imm"), (161, "lda", "izx"), (162, "ldx", "imm"), (163, "lax", "izx"),
    (164, "ldy", "zp"), (165, "lda", "zp"), (166, "ldx", "zp"), (167, "lax", "zp"),
    (168, "tay", "imp"), (169, "lda", "imm"), (170, "tax", "imp"), (171, "lxa", "imm"),
    (172, "ldy", "abs"), (173, "lda", "abs"), (174, "ldx", "abs"), (175, "lax", "abs"),
    (176, "bcs", "rel"), (177, "lda", "izy"), (178, "jam", "imp"), (179, "lax", "izy"),
    (180, "ldy", "zpx"), (181, "lda", "zpx"), (182, "ldx", "zpy"), (183, "lax", "zpy"),
    (184, "clv", "imp"), (185, "lda", "aby"), (186, "tsx", "imp"), (187, "las", "aby"),
    (188, "ldy", "abx"), (189, "lda", "abx"), (190, "ldx", "aby"), (191, "lax", "aby"),
    (192, "cpy", "imm"), (193, "cmp", "izx"), (194, "nop", "imm"), (195, "dcp", "izx"),
    (196, "cpy", "zp"), (197, "cmp", "zp"), (198, "dec", "zp"), (199, "dcp", "zp"),
    (200, "iny", "imp"), (201, "cmp", "imm"), (202, "dex", "imp"), (203, "sbx", "imm"),
    (204, "cpy", "abs"), (205, "cmp", "abs"), (206, "dec", "abs"), (207, "dcp", "abs"),
    (208, "bne", "rel"), (209, "cmp", "izy"), (210, "jam", "imp"), (211, "dcp", "izy"),
    (212, "nop", "zpx"), (213, "cmp", "zpx"), (214, "dec", "zpx"), (215, "dcp", "zpx"),
    (216, "cld", "imp"), (217, "cmp", "aby"), (218, "nop", "imp"), (219, "dcp", "aby"),
    (220, "nop", "abx"), (221, "cmp", "abx"), (222, "dec", "abx"), (223, "dcp", "abx"),
    (224, "cpx", "imm"), (225, "sbc", "izx"), (226, "nop", "imm"), (227, "isc", "izx"),
    (228, "cpx", "zp"), (229, "sbc", "zp"), (230, "inc", "zp"), (231, "isc", "zp"),
    (232, "inx", "imp"), (233, "sbc", "imm"), (234, "nop", "imp"), (235, "sbc", "imm"),
    (236, "cpx", "abs"), (237, "sbc", "abs"), (238, "inc", "abs"), (239, "isc", "abs"),
    (240, "beq", "rel"), (241, "sbc", "izy"), (242, "jam", "imp"), (243, "isc", "izy"),
    (244, "nop", "zpx"), (245, "sbc", "zpx"), (246, "inc", "zpx"), (247, "isc", "zpx"),
    (248, "sed", "imp"), (249, "sbc", "aby"), (250, "nop", "imp"), (251, "isc", "aby"),
    (252, "nop", "abx"), (253, "sbc", "abx"), (254, "inc", "abx"), (255, "isc", "abx"),
]

# mnemonic -> flow. The branches carry a condition; JMP/JSR carry a target.
FLOWS = {
    "jmp": FLOW_JUMP, "jsr": FLOW_CALL,
    "bpl": FLOW_BRANCH, "bmi": FLOW_BRANCH, "bvc": FLOW_BRANCH, "bvs": FLOW_BRANCH,
    "bcc": FLOW_BRANCH, "bcs": FLOW_BRANCH, "bne": FLOW_BRANCH, "beq": FLOW_BRANCH,
    "rts": FLOW_RETURN, "rti": FLOW_RETURN,
}

# The branch condition codes, as the lift's flags read them (the 6510's N V - B D I Z C)
CONDITIONS = ("bpl", "bmi", "bvc", "bvs", "bcc", "bcs", "bne", "beq")

# mode -> operand bytes after the opcode (the instruction is opcode + this many bytes)
MODE_LENGTH = {"imp": 1, "acc": 1, "imm": 2, "zp": 2, "zpx": 2, "zpy": 2, "izx": 2, "izy": 2,
               "rel": 2, "abs": 3, "abx": 3, "aby": 3, "ind": 3}


@dataclass(slots=True)
class Operand:
    """A decoded operand. 'value' holds the immediate for imm, the absolute/zero-page address for the
    direct modes, the pointer address for izx/izy/ind, and the signed offset's resolved target for rel.
    'index' is the index register ('x' or 'y') for the indexed modes, else ''."""
    mode: str
    text: str
    value: int = 0
    index: str = ""


@dataclass(slots=True)
class Instruction:
    address: int
    length: int
    mnemonic: str
    text: str
    flow: str
    operands: list = field(default_factory=list)
    target: int | None = None           # fixed target of a jump, branch or call
    target_pointer: int | None = None   # memory address the target is read from (JMP ($xxxx))
    condition: str | None = None        # condition code of a branch (bpl bmi bvc bvs bcc bcs bne beq)


class FlatMemory:
    """Little-endian reads from a byte block; addresses are wrapped with a mask (0xFFFF: the 6510 view)."""

    def __init__(self, data, mask):
        self.data = data
        self.mask = mask

    def r8(self, address):
        return self.data[address & self.mask]

    def r16(self, address):
        return self.r8(address) | (self.r8(address + 1) << 8)


def _s8(value):
    return value - 0x100 if value & 0x80 else value


def _mode_of(opcode, mode):
    """The addressing mode of an opcode: the accumulator forms (ASL/LSR/ROL/ROR implied) read as 'acc'."""
    if opcode in ACCUMULATOR:
        return "acc"
    return mode


def _operand_text(mode, value, index):
    """The operand in 6502 syntax, the way the monitor and ACME write it."""
    byte = f"${value & 0xFF:02X}"
    word = f"${value & 0xFFFF:04X}"
    if mode == "acc":
        return "A"
    if mode == "imm":
        return f"#{byte}"
    if mode == "zp":
        return byte
    if mode == "zpx":
        return f"{byte},X"
    if mode == "zpy":
        return f"{byte},Y"
    if mode == "abs":
        return word
    if mode == "abx":
        return f"{word},X"
    if mode == "aby":
        return f"{word},Y"
    if mode == "ind":
        return f"({word})"
    if mode == "izx":
        return f"({byte},X)"
    if mode == "izy":
        return f"({byte}),Y"
    if mode == "rel":
        return word
    return ""


def encode(opcode, value, address=0):
    """The bytes of an instruction: the inverse of decode's operand parsing (the recompile scaffold's
    check that what the decoder read is what the bytes said). 'value' is the operand's value as decoded
    — for a branch, the resolved target, which becomes the signed offset again. JAM is its opcode alone;
    BRK is $00 (the real instruction consumes a dummy byte after it, which the decoder does not read)."""
    mnemonic, mode = OPCODES[opcode][1], _mode_of(opcode, OPCODES[opcode][2])
    if mnemonic == "jam":
        return bytes([opcode])
    if mnemonic == "brk":
        return bytes([0x00])
    if mode in ("imp", "acc"):
        return bytes([opcode])
    if mode == "rel":
        return bytes([opcode, (value - address - 2) & 0xFF])
    if MODE_LENGTH[mode] == 2:
        return bytes([opcode, value & 0xFF])
    return bytes([opcode, value & 0xFF, (value >> 8) & 0xFF])


def decode(mem, address):
    """Decode the instruction at 'address'. Never raises: JAM and BRK come back as FLOW_INVALID.

    The bytes are read from mem at address, address + 1 and so on, unmasked: the memory object maps
    them (FlatMemory with mask 0xFFFF wraps them as the 6510 does). Targets are 16-bit addresses.
    """
    opcode = mem.r8(address)
    mnemonic, mode = OPCODES[opcode][1], _mode_of(opcode, OPCODES[opcode][2])
    length = MODE_LENGTH[mode]
    pos = address + 1

    instruction = Instruction(address, length, mnemonic, mnemonic, FLOWS.get(mnemonic, FLOW_NORMAL))

    if mnemonic == "jam":
        instruction.flow = FLOW_INVALID
        instruction.text = f".byte ${opcode:02X}"
        return instruction
    if mnemonic == "brk":
        instruction.flow = FLOW_INVALID
        instruction.text = "BRK"
        return instruction

    if mode == "imp" or mode == "acc":
        value = 0
        index = ""
        if mode == "acc":
            instruction.operands.append(Operand("acc", "A"))
    else:
        low = mem.r8(pos)
        if length == 2:
            value = low
            pos += 1
        else:
            value = mem.r16(pos)
            pos += 2
        index = "x" if mode in ("zpx", "abx", "izx") else "y" if mode in ("zpy", "aby", "izy") else ""
        if mode == "rel":
            value = (address + 2 + _s8(low)) & MASK16
            instruction.target = value
        instruction.operands.append(Operand(mode, _operand_text(mode, value, index), value, index))

    instruction.length = pos - address
    instruction.text = mnemonic.upper() + (" " + instruction.operands[0].text if instruction.operands else "")

    if instruction.flow == FLOW_BRANCH:
        instruction.condition = mnemonic
    if instruction.flow == FLOW_JUMP and mode == "ind":
        instruction.target_pointer = value
    elif instruction.target is None and instruction.flow in (FLOW_JUMP, FLOW_CALL):
        instruction.target = value
    return instruction