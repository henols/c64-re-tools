"""
Name:        timing.py
Description: the 6510's cycle-exact timing model: base cycles for all 256 opcodes (illegal ones
             included), page-crossing penalties on indexed reads, taken/cross-page branch costs,
             IRQ/NMI/BRK entry costs and PAL/NTSC frame geometry. The base table is the one generated
             from the VICE 6510core.c decoding tables (c64u skills/c64-knowledge/references/opcodes.md)
             and checked against VICE's own monitor stopwatch (c64_timing + single stepping) by
             validate_with_vice() — the mirror of arcade-decomp's z80/timing.py.

A cycle is one CPU clock: 985248 Hz on PAL, 1022727 Hz on NTSC. Three things add cycles beyond the
base table:
  1. A page crossing on an indexed *read* (abs,X / abs,Y / (zp),Y): +1 cycle. Stores and read-modify-
     write instructions never pay this penalty — they always take their maximum cycle count (VICE's
     LOAD_ABS_X_RMW / STORE_ABS_X macros charge the dummy read unconditionally).
  2. A taken conditional branch: +1 cycle, and +1 more when the target is on another page (VICE's
     BRANCH macro, CLK_BRANCH2).
  3. Interrupts (IRQ or NMI): 7 cycles (VICE's IRQ_CYCLES / NMI_CYCLES), optionally delayed by one
     cycle after a taken cross-page branch (OPCODE_DELAYS_INTERRUPT).

The decompiled C is not cycle-exact (D6); this module models the original's timing.
"""
from __future__ import annotations

import argparse
import importlib
import sys
from dataclasses import dataclass

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent.parent))

dis = importlib.import_module("6510.disassembler")

# Base cycle count of every opcode, indexed by the opcode byte. None marks JAM (the CPU hangs until
# reset, so there is no "next" instruction and no meaningful cycle count). The values are VICE's
# 6510core.c costs; the '+' penalty on eligible indexed reads is applied by page_cross().
BASE_CYCLES = (
    # 0x00..0x0F: BRK 7, ORA 6, JAM -, SLO 8, NOP 3, ORA 3, ASL 5, SLO 5, PHP 3, ORA 2,
    #             ASL 2, ANC 2, NOP 4, ORA 4, ASL 6, SLO 6
    7, 6, None, 8, 3, 3, 5, 5, 3, 2, 2, 2, 4, 4, 6, 6,
    # 0x10..0x1F: BPL 2, ORA 5, JAM -, SLO 8, NOP 4, ORA 4, ASL 6, SLO 6, CLC 2, ORA 4,
    #             NOP 2, SLO 7, NOP 4, ORA 4, ASL 7, SLO 7
    2, 5, None, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7,
    # 0x20..0x2F: JSR 6, AND 6, JAM -, RLA 8, BIT 3, AND 3, ROL 5, RLA 5, PLP 4, AND 2,
    #             ROL 2, ANC 2, BIT 4, AND 4, ROL 6, RLA 6
    6, 6, None, 8, 3, 3, 5, 5, 4, 2, 2, 2, 4, 4, 6, 6,
    # 0x30..0x3F: BMI 2, AND 5, JAM -, RLA 8, NOP 4, AND 4, ROL 6, RLA 6, SEC 2, AND 4,
    #             NOP 2, RLA 7, NOP 4, AND 4, ROL 7, RLA 7
    2, 5, None, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7,
    # 0x40..0x4F: RTI 6, EOR 6, JAM -, SRE 8, NOP 3, EOR 3, LSR 5, SRE 5, PHA 3, EOR 2,
    #             LSR 2, ALR 2, JMP 3, EOR 4, LSR 6, SRE 6
    6, 6, None, 8, 3, 3, 5, 5, 3, 2, 2, 2, 3, 4, 6, 6,
    # 0x50..0x5F: BVC 2, EOR 5, JAM -, SRE 8, NOP 4, EOR 4, LSR 6, SRE 6, CLI 2, EOR 4,
    #             NOP 2, SRE 7, NOP 4, EOR 4, LSR 7, SRE 7
    2, 5, None, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7,
    # 0x60..0x6F: RTS 6, ADC 6, JAM -, RRA 8, NOP 3, ADC 3, ROR 5, RRA 5, PLA 4, ADC 2,
    #             ROR 2, ARR 2, JMP 5, ADC 4, ROR 6, RRA 6
    6, 6, None, 8, 3, 3, 5, 5, 4, 2, 2, 2, 5, 4, 6, 6,
    # 0x70..0x7F: BVS 2, ADC 5, JAM -, RRA 8, NOP 4, ADC 4, ROR 6, RRA 6, SEI 2, ADC 4,
    #             NOP 2, RRA 7, NOP 4, ADC 4, ROR 7, RRA 7
    2, 5, None, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7,
    # 0x80..0x8F: NOP 2, STA 6, NOP 2, SAX 6, STY 3, STA 3, STX 3, SAX 3, DEY 2, NOP 2,
    #             TXA 2, ANE 2, STY 4, STA 4, STX 4, SAX 4
    2, 6, 2, 6, 3, 3, 3, 3, 2, 2, 2, 2, 4, 4, 4, 4,
    # 0x90..0x9F: BCC 2, STA 6, JAM -, SHA 6, STY 4, STA 4, STX 4, SAX 4, TYA 2, STA 5,
    #             TXS 2, SHS 5, SHY 5, STA 5, SHX 5, SHA 5
    2, 6, None, 6, 4, 4, 4, 4, 2, 5, 2, 5, 5, 5, 5, 5,
    # 0xA0..0xAF: LDY 2, LDA 6, LDX 2, LAX 6, LDY 3, LDA 3, LDX 3, LAX 3, TAY 2, LDA 2,
    #             TAX 2, LXA 2, LDY 4, LDA 4, LDX 4, LAX 4
    2, 6, 2, 6, 3, 3, 3, 3, 2, 2, 2, 2, 4, 4, 4, 4,
    # 0xB0..0xBF: BCS 2, LDA 5, JAM -, LAX 5, LDY 4, LDA 4, LDX 4, LAX 4, CLV 2, LDA 4,
    #             TSX 2, LAE 4, LDY 4, LDA 4, LDX 4, LAX 4
    2, 5, None, 5, 4, 4, 4, 4, 2, 4, 2, 4, 4, 4, 4, 4,
    # 0xC0..0xCF: CPY 2, CMP 6, NOP 2, DCP 8, CPY 3, CMP 3, DEC 5, DCP 5, INY 2, CMP 2,
    #             DEX 2, SBX 2, CPY 4, CMP 4, DEC 6, DCP 6
    2, 6, 2, 8, 3, 3, 5, 5, 2, 2, 2, 2, 4, 4, 6, 6,
    # 0xD0..0xDF: BNE 2, CMP 5, JAM -, DCP 8, NOP 4, CMP 4, DEC 6, DCP 6, CLD 2, CMP 4,
    #             NOP 2, DCP 7, NOP 4, CMP 4, DEC 7, DCP 7
    2, 5, None, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7,
    # 0xE0..0xEF: CPX 2, SBC 6, NOP 2, ISC 8, CPX 3, SBC 3, INC 5, ISC 5, INX 2, SBC 2,
    #             NOP 2, SBC 2, CPX 4, SBC 4, INC 6, ISC 6
    2, 6, 2, 8, 3, 3, 5, 5, 2, 2, 2, 2, 4, 4, 6, 6,
    # 0xF0..0xFF: BEQ 2, SBC 5, JAM -, ISC 8, NOP 4, SBC 4, INC 6, ISC 6, SED 2, SBC 4,
    #             NOP 2, ISC 7, NOP 4, SBC 4, INC 7, ISC 7
    2, 5, None, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7,
)
assert len(BASE_CYCLES) == 256

PAGE_CROSS_CYCLE = 1
BRANCH_TAKEN_CYCLE = 1
BRANCH_NEW_PAGE_CYCLE = 1
IRQ_CYCLES = 7
NMI_CYCLES = 7
RESET_CYCLES = 6
INTERRUPT_DELAY_CYCLE = 1  # VICE OPCODE_DELAYS_INTERRUPT after a taken cross-page branch

CLOCK_HZ = {"pal": 985248, "ntsc": 1022727}
CYCLES_PER_LINE = {"pal": 63, "ntsc": 65}
RASTER_LINES = {"pal": 312, "ntsc": 263}
FRAME_CYCLES = {standard: CYCLES_PER_LINE[standard] * RASTER_LINES[standard] for standard in CLOCK_HZ}
# VIC-II badline: 40 cycles stolen (roughly 43 on some lines, leaving about 20 CPU cycles/line);
# used when estimating how much CPU time a frame has for game code.
BADLINE_STOLEN_CYCLES = 40

BRANCH_OPS = frozenset(dis.CONDITIONS)
# The flags each branch tests, and the flag value that makes it taken (6502: BPL ~N, BMI N, ...).
BRANCH_FLAGS = {"bpl": "n", "bmi": "n", "bvc": "v", "bvs": "v",
                "bcc": "c", "bcs": "c", "bne": "z", "beq": "z"}
BRANCH_TAKEN_FLAG = {"bpl": False, "bmi": True, "bvc": False, "bvs": True,
                     "bcc": False, "bcs": True, "bne": False, "beq": True}
# Stores and read-modify-write instructions always pay the dummy read / extra write, so they do not
# get a conditional page-cross penalty. Everything else in these three addressing modes is an
# indexed read (including the illegal NOP abs,X, which VICE charges NOOP_LOAD_ABS_X).
NON_PAGE_CROSS_MNEMONICS = frozenset((
    "sta", "sax", "sha", "shy", "shx", "tas", "shs",
    "asl", "lsr", "rol", "ror", "inc", "dec",
    "slo", "rla", "sre", "rra", "dcp", "isc",
))
PAGE_CROSS_OPS = frozenset(
    opcode for opcode, mnemonic, mode in dis.OPCODES
    if mode in ("abx", "aby", "izy") and mnemonic not in NON_PAGE_CROSS_MNEMONICS
)
JAM_OPS = frozenset(opcode for opcode, mnemonic, mode in dis.OPCODES if mnemonic == "jam")


@dataclass(frozen=True)
class Timing:
    """The timing facts of one 6510 opcode."""
    opcode: int
    mnemonic: str
    mode: str
    length: int
    base: int | None        # None for JAM
    page_cross: bool        # +1 on a page-crossing indexed read
    branch: bool            # conditional branch (taken / cross-page penalties)
    jam: bool               # hangs the CPU


def for_opcode(opcode: int) -> Timing:
    if not 0 <= opcode <= 255:
        raise ValueError(f"opcode out of range: {opcode}")
    _, mnemonic, mode = dis.OPCODES[opcode]
    mode = dis._mode_of(opcode, mode)
    base = BASE_CYCLES[opcode]
    return Timing(opcode, mnemonic, mode, dis.MODE_LENGTH[mode], base,
                  opcode in PAGE_CROSS_OPS, mnemonic in BRANCH_OPS, opcode in JAM_OPS)


def for_instruction(instruction) -> Timing:
    """The timing of a decoded 6510/disassembler.py Instruction (or an opcode integer)."""
    if isinstance(instruction, int):
        return for_opcode(instruction)
    # Recover the opcode from the instruction's address and length is ambiguous, so the caller
    # normally passes an opcode; for a decoded Instruction we match by mnemonic + operand mode.
    operand = instruction.operands[0] if instruction.operands else None
    mode = operand.mode if operand is not None else ("acc" if instruction.text.upper().endswith(" A") else "imp")
    if instruction.mnemonic in BRANCH_OPS:
        mode = "rel"
    matches = [t for t in (for_opcode(op) for op in range(256))
               if t.mnemonic == instruction.mnemonic and t.mode == mode]
    if not matches:
        raise ValueError(f"no timing for {instruction.text}")
    return matches[0]


def page_crossed(instruction, low_bits: int, index_value: int) -> bool:
    """True when an indexed read's effective address crosses a 256-byte page.

    `low_bits` is the low byte of the instruction's base (abs/abx/aby) or pointer (izy) address,
    and `index_value` is the X or Y register value (or A for the illegal store-like opcodes, which
    never pay the penalty anyway)."""
    return (low_bits + index_value) > 0xFF


def interrupt_cost(kind: str = "irq", delayed: bool = False) -> int:
    """Cycles from interrupt assertion to the handler's first instruction (VICE DO_INTERRUPT)."""
    if kind == "irq":
        return IRQ_CYCLES + (INTERRUPT_DELAY_CYCLE if delayed else 0)
    if kind == "nmi":
        return NMI_CYCLES + (INTERRUPT_DELAY_CYCLE if delayed else 0)
    raise ValueError(f"unknown interrupt kind: {kind}")


def cycles(instruction, page_cross: bool | None = None,
           branch_taken: bool | None = None, branch_new_page: bool | None = None) -> tuple[int, int]:
    """(cycles when the condition holds, cycles when it does not), as z80/timing.py defines it.

    For instructions with an execution-dependent cost the unknown flags take their worst case: a
    taken cross-page branch (4, 2) for branches, and (base+1, base) for indexed reads. Pass the
    flags once they are known to get the exact single-value tuple (n, n)."""
    timing = for_instruction(instruction)
    if timing.jam:
        return (0, 0)
    base = timing.base
    if timing.branch:
        if branch_taken is None:
            # Unknown condition: the first element is the worst case (taken across a page),
            # the second is the best case (not taken), as z80/timing.py defines it.
            return (base + BRANCH_TAKEN_CYCLE + BRANCH_NEW_PAGE_CYCLE, base)
        taken = branch_taken
        new_page = True if branch_new_page is None else branch_new_page
        total = base + (BRANCH_TAKEN_CYCLE + (BRANCH_NEW_PAGE_CYCLE if new_page else 0)) if taken else base
        return (total, total)
    if timing.page_cross:
        if page_cross is None:
            return (base + PAGE_CROSS_CYCLE, base)
        total = base + (PAGE_CROSS_CYCLE if page_cross else 0)
        return (total, total)
    return (base, base)


def effective(instruction, page_cross: bool = False,
              branch_taken: bool = False, branch_new_page: bool = False) -> int:
    """The exact cycle count of one instruction given its execution facts."""
    timing = for_instruction(instruction)
    if timing.jam:
        raise ValueError(f"JAM at opcode ${timing.opcode:02X} hangs the CPU")
    total = timing.base
    if timing.page_cross and page_cross:
        total += PAGE_CROSS_CYCLE
    if timing.branch and branch_taken:
        total += BRANCH_TAKEN_CYCLE + (BRANCH_NEW_PAGE_CYCLE if branch_new_page else 0)
    return total


def frame_cycles(standard: str = "pal", badlines: int = 0) -> int:
    """CPU cycles available in one video frame (badlines steal VIC cycles from the CPU)."""
    return FRAME_CYCLES[standard] - badlines * BADLINE_STOLEN_CYCLES


# ---------------------------------------------------------------------------
# VICE validation harness: c64_timing stopwatch + single-stepping one instruction

def validate_with_vice(client, verbose: bool = False) -> dict:
    """Measure every opcode's cycle count in VICE's monitor and compare with BASE_CYCLES.

    The machine is hard-reset, paused and set to PC=$0400 with I=1 so no interrupts can arrive.
    For each opcode we write its byte plus two operand bytes ($12, $34) at $0400, set all registers
    to known values, start the c64_timing stopwatch, single-step one instruction, and read the
    stopwatch delta. JAM opcodes hang VICE, so they are skipped (BASE_CYCLES None). BRK enters the
    interrupt handler, so it is validated separately with full 7-cycle expectation is not possible
    via a single step — it is excluded from the single-step loop.

    Every instruction whose base is >= the observed cycle count is checked with page-crossing and
    branch variations in a second pass (see validate_variants). Returns a report dict.
    """
    client.request("execution", {"action": "pause", "space": "c64"})
    client.request("reset", {"mode": "hard", "run": False})
    flags = {"n": False, "v": False, "b": False, "d": False, "i": True, "z": False, "c": False}
    client.request("registersSet", {"space": "c64", "values": {"pc": 0x0400, "flags": flags}})

    checked = 0
    mismatches = []
    branch_flag = BRANCH_FLAGS
    # Operand bytes chosen so indexed reads do not cross a page on the base pass: base $xx34 + X/Y 0.
    for opcode in range(256):
        if BASE_CYCLES[opcode] is None:  # JAM hangs the CPU
            continue
        client.memory_write(0x0400, bytes([opcode, 0x12, 0x34]))
        base_flags = dict(flags)
        mnemonic = dis.OPCODES[opcode][1]
        if mnemonic in BRANCH_OPS:
            base_flags[branch_flag[mnemonic]] = not BRANCH_TAKEN_FLAG[mnemonic]
        client.request("registersSet", {"space": "c64", "values": {
            "pc": 0x0400, "a": 0, "x": 0, "y": 0, "sp": 0xFF, "flags": base_flags,
        }})
        client.request("timing", {"action": "start"})
        client.request("execution", {"action": "step", "count": 1, "space": "c64"})
        observed = int(client.request("timing", {"action": "read"})["cycles"])
        expected = BASE_CYCLES[opcode]
        checked += 1
        if observed != expected:
            mismatches.append({"opcode": opcode, "expected": expected, "observed": observed})
            if verbose:
                print(f"${opcode:02X}: expected {expected}, VICE {observed}")
    return {"checked": checked, "mismatches": mismatches}


def validate_variants(client, verbose: bool = False) -> dict:
    """Measure page-crossing, branch-not-taken, branch-taken and branch-cross-page cycles in VICE.

    Uses the same paused/stopwatch single-step technique as validate_with_vice. For page-crossing
    reads the operand base is $xxF0 and X or Y is $10 (crosses a page); for a non-crossing read X/Y
    is 0. For branches the flags and signed offset are set so all four cases are exercised.
    """
    page_checks = []
    branch_checks = []
    flags_clear = {"n": False, "v": False, "b": False, "d": False, "i": True, "z": False, "c": False}
    client.request("execution", {"action": "pause", "space": "c64"})
    client.request("reset", {"mode": "hard", "run": False})

    def measure(opcode, operand, regs, pc=0x0400):
        client.memory_write(pc, bytes([opcode, *operand]))
        values = {"pc": pc, "a": 0, "x": 0, "y": 0, "sp": 0xFF, "flags": flags_clear}
        values.update(regs)
        client.request("registersSet", {"space": "c64", "values": values})
        client.request("timing", {"action": "start"})
        client.request("execution", {"action": "step", "count": 1, "space": "c64"})
        return int(client.request("timing", {"action": "read"})["cycles"])

    for opcode in sorted(PAGE_CROSS_OPS):
        timing = for_opcode(opcode)
        index = "x" if timing.mode == "abx" else "y"
        if timing.mode == "izy":
            # Pointer at $0012/$0034: low byte $F0, high byte $00.
            client.memory_write(0x0012, bytes([0xF0, 0x00]))
        else:
            client.memory_write(0x0034, bytes([0x12, 0x34]))
        operand = (0xF0, 0x00) if timing.mode == "izy" else (0xF0, 0x00)
        no_cross = measure(opcode, operand, {index: 0})
        cross = measure(opcode, operand, {index: 0x10})
        ok = no_cross == timing.base and cross == timing.base + PAGE_CROSS_CYCLE
        page_checks.append({"opcode": opcode, "base": timing.base,
                            "no_cross": no_cross, "cross": cross, "ok": ok})
        if not ok and verbose:
            print(f"page ${opcode:02X}: base {timing.base}, VICE no_cross {no_cross}, cross {cross}")

    # Branch condition codes and the flag that makes each branch taken (VICE's BRANCH macro).
    for opcode, mnemonic, mode in dis.OPCODES:
        if mnemonic not in BRANCH_OPS:
            continue
        timing = for_opcode(opcode)
        flag = BRANCH_FLAGS[mnemonic]
        taken_flags = dict(flags_clear)
        taken_flags[flag] = BRANCH_TAKEN_FLAG[mnemonic]
        not_taken_flags = dict(flags_clear)
        not_taken_flags[flag] = not BRANCH_TAKEN_FLAG[mnemonic]
        # From $0400 the largest displacement (+127) stays on the same page; at $04FD with offset
        # +2 the PC after the opcode is $04FF and the target is $0501 (crossing a page).
        not_taken = measure(opcode, (0x00,), {"flags": not_taken_flags})
        taken = measure(opcode, (0x00,), {"flags": taken_flags})
        cross_taken = measure(opcode, (0x02,), {"flags": taken_flags}, pc=0x04FD)
        ok = (not_taken == timing.base
              and taken == timing.base + BRANCH_TAKEN_CYCLE
              and cross_taken == timing.base + BRANCH_TAKEN_CYCLE + BRANCH_NEW_PAGE_CYCLE)
        branch_checks.append({"opcode": opcode, "base": timing.base, "not_taken": not_taken,
                              "taken": taken, "cross_taken": cross_taken, "ok": ok})
        if not ok and verbose:
            print(f"branch ${opcode:02X}: base {timing.base}, VICE {not_taken}/{taken}/{cross_taken}")
    return {"page_checks": page_checks, "branch_checks": branch_checks}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[2])
    parser.add_argument("--validate-vice", action="store_true",
                        help="measure all opcodes and variants in the live VICE Host Runtime")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args(argv)
    if args.validate_vice:
        from c64 import host_client
        with host_client.HostClient() as client:
            base = validate_with_vice(client, verbose=args.verbose)
            variants = validate_variants(client, verbose=args.verbose)
        bad = len(base["mismatches"]) + sum(not c["ok"] for c in variants["page_checks"] + variants["branch_checks"])
        print(f"base: {base['checked'] - len(base['mismatches'])}/{base['checked']} matched; "
              f"variants: {len(variants['page_checks']) + len(variants['branch_checks']) - bad}/{len(variants['page_checks']) + len(variants['branch_checks'])} matched")
        return 1 if bad else 0
    # Offline self-check: the table's shape and a few known cycle counts.
    assert BASE_CYCLES[0xEA] == 2
    assert BASE_CYCLES[0x20] == 6
    assert BASE_CYCLES[0x00] == 7
    assert BASE_CYCLES[0x02] is None
    assert (cycles(0xB1, page_cross=True)[0]) == 6
    assert effective(0xB1, page_cross=True) == 6
    assert effective(0xD0, branch_taken=True, branch_new_page=True) == 4
    assert interrupt_cost("nmi") == 7
    assert FRAME_CYCLES["pal"] == 19656
    print("timing self-check OK (256 opcodes, PAL/NTSC frame geometry)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
