"""
Name:        test_6510.py
Description: the 6510 frontend's tests (Phase 1): the disassembler's byte round-trip over an image of
             every opcode, the lift's differential test against the reference interpreter (6510/
             interpreter.py) through the IR machine (6510/irvm.py), and the known instruction vectors —
             the recompile scaffold's checks (tools/recompile_scaffold.py) run on synthetic images, so
             no game image is needed (decision D9).
Run: python tests/test_6510.py   (or: python -m unittest discover tests)
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

from importlib import import_module  # noqa: E402  (the digit-named 6510 package needs importlib)

dis = import_module("6510.disassembler")
lift = import_module("6510.lift")
interpreter = import_module("6510.interpreter")
irvm = import_module("6510.irvm")
import recompile_scaffold as scaffold  # noqa: E402
from decompiler import cpu as cpu_mod  # noqa: E402
from c64 import host_client  # noqa: E402

timing = import_module("6510.timing")
oracle = import_module("6510.compare_with_vice")

EXOTIC = {"sha", "shx", "shy", "tas", "las", "ane", "sbx", "arr", "asr", "lxa"}


def synthetic_image():
    """A 64 KB image of deterministic pseudo-random bytes: every opcode's operands are readable."""
    image = bytearray(0x10000)
    for i in range(0x10000):
        image[i] = (i * 37 + (i >> 8) * 91) & 0xFF
    return image


def place(image, opcode, address):
    """Write an opcode with operand bytes at 'address' (the scaffold's synthetic layout)."""
    image[address:address + 3] = bytes([opcode, (opcode * 13) & 0xFF, (opcode * 29) & 0xFF])
    return dis.decode(dis.FlatMemory(image, 0xFFFF), address)


def run_pair(image, address, state):
    """Run the instruction at 'address' on both engines from the same state; return the two end states.

    The interpreter mutates its state, so the IR machine runs from a copy of the state as it was."""
    mem = dis.FlatMemory(image, 0xFFFF)
    instruction = dis.decode(mem, address)
    before = state.copy()

    interp = interpreter.Interpreter(image)
    interp.state = state
    interp.step(instruction)

    lifter = lift.Lifter(mem, prefix=f"t{address:04X}_")
    lifted = lift.lift_data(lifter, instruction)
    machine = irvm.IRMachine(image)
    machine.regs = [before.a, before.x, before.y, before.sp]
    machine.flags = before.flags()
    if lifted:
        machine.run(lifter.statements)
    return instruction, state, machine


def states_agree(state, machine):
    return (state.a == machine.regs[0] and state.x == machine.regs[1]
            and state.y == machine.regs[2] and state.sp == machine.regs[3]
            and all(getattr(state, flag) == machine.flags[flag] for flag in ("s", "z", "ov", "cy")))


class TestDisassembler(unittest.TestCase):
    def test_roundtrip_every_opcode(self):
        """Decode at each opcode's address, re-encode, and the bytes come back identical."""
        image = synthetic_image()
        for opcode in range(0x100):
            address = 0x0200 + opcode * 4
            instruction = place(image, opcode, address)
            operand = instruction.operands[0] if instruction.operands else None
            value = operand.value if operand is not None else 0
            expected = dis.encode(opcode, value, address)
            actual = bytes(image[address:address + instruction.length])
            self.assertEqual(actual, expected, f"opcode ${opcode:02X}: {instruction.text}")

    def test_known_instructions(self):
        """The instructions the earlier manual checks knew: operands, targets and lengths."""
        image = synthetic_image()
        mem = dis.FlatMemory(image, 0xFFFF)
        image[0x0800:0x0810] = bytes([0xA9, 0x40,             # LDA #$40
                                      0x8D, 0x11, 0xD0,       # STA $D011
                                      0x20, 0x23, 0xE1,       # JSR $E123
                                      0x4C, 0x00, 0x08,       # JMP $0800
                                      0x60])                  # RTS
        ins = dis.decode(mem, 0x0800)
        self.assertEqual((ins.mnemonic, ins.operands[0].mode, ins.operands[0].value), ("lda", "imm", 0x40))
        ins = dis.decode(mem, 0x0802)
        self.assertEqual((ins.mnemonic, ins.operands[0].mode, ins.operands[0].value), ("sta", "abs", 0xD011))
        ins = dis.decode(mem, 0x0805)
        self.assertEqual((ins.mnemonic, ins.flow, ins.target), ("jsr", dis.FLOW_CALL, 0xE123))
        ins = dis.decode(mem, 0x0808)
        self.assertEqual((ins.mnemonic, ins.flow, ins.target), ("jmp", dis.FLOW_JUMP, 0x0800))
        ins = dis.decode(mem, 0x080B)
        self.assertEqual((ins.mnemonic, ins.flow), ("rts", dis.FLOW_RETURN))

    def test_branch_targets_and_conditions(self):
        image = synthetic_image()
        mem = dis.FlatMemory(image, 0xFFFF)
        image[0x0800:0x0804] = bytes([0xD0, 0x05])    # BNE +5 -> $0807
        ins = dis.decode(mem, 0x0800)
        self.assertEqual((ins.mnemonic, ins.flow, ins.target, ins.condition),
                         ("bne", dis.FLOW_BRANCH, 0x0807, "bne"))
        image[0x0800:0x0804] = bytes([0xF0, 0x05])    # BEQ +5
        ins = dis.decode(mem, 0x0800)
        self.assertEqual(ins.condition, "beq")

    def test_jam_and_brk_are_invalid(self):
        image = synthetic_image()
        mem = dis.FlatMemory(image, 0xFFFF)
        image[0x0800] = 0x02                          # JAM
        ins = dis.decode(mem, 0x0800)
        self.assertEqual((ins.mnemonic, ins.flow, ins.length), ("jam", dis.FLOW_INVALID, 1))
        image[0x0800] = 0x00                          # BRK
        ins = dis.decode(mem, 0x0800)
        self.assertEqual((ins.mnemonic, ins.flow), ("brk", dis.FLOW_INVALID))

    def test_indirect_jump_pointer(self):
        image = synthetic_image()
        mem = dis.FlatMemory(image, 0xFFFF)
        image[0x0800:0x0803] = bytes([0x6C, 0x00, 0x20])    # JMP ($2000)
        ins = dis.decode(mem, 0x0800)
        self.assertEqual((ins.mnemonic, ins.target, ins.target_pointer), ("jmp", None, 0x2000))


class TestLiftDifferential(unittest.TestCase):
    """The lift against the reference interpreter: every liftable opcode, random states."""

    def test_every_opcode_agrees(self):
        image = synthetic_image()
        checked = 0
        for opcode in range(0x100):
            address = 0x0200 + opcode * 4
            instruction = place(image, opcode, address)
            if instruction.flow in scaffold.CONTROL_FLOWS:
                continue                      # control: function.py lifts it, not the differential
            if instruction.mnemonic in EXOTIC:
                continue                      # the lift refuses these; the gate lists them
            for seed in range(3):
                ok, detail = scaffold.differential_case(image, address, seed * 104729 + opcode)
                self.assertIsNotNone(ok, f"opcode ${opcode:02X}: {detail}")
                self.assertTrue(ok, f"opcode ${opcode:02X} {instruction.text}: {detail}")
                checked += 1
        self.assertGreater(checked, 500)

    def test_status_bits_agree(self):
        """PHP/PLP's status byte: the interpreter's table is the lift's (N=7, V=6, Z=1, C=0)."""
        self.assertEqual(interpreter.STATUS_BITS, lift.STATUS_BITS)


class TestLiftVectors(unittest.TestCase):
    """The instructions whose 6502 semantics the lift got wrong once (the scaffold's first failures):
    each is run on both engines from a fixed state and the flags checked."""

    def _check(self, code, state, expect):
        image = synthetic_image()
        image[0x0800:0x0800 + len(code)] = bytes(code)
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine), f"{instruction.text}: engines disagree")
        for flag, value in expect.items():
            self.assertEqual(getattr(end, flag), value,
                             f"{instruction.text}: {flag} = {getattr(end, flag)}, expected {value}")
        return end, machine

    def test_sbc_carry_is_not_the_borrow(self):
        """SBC: C out = NOT borrow out. $10 - $05 - 1 (borrow in, C=0): no borrow, so C=1, A=$0A."""
        state = interpreter.State(a=0x10)
        state.cy = 0
        self._check([0xE9, 0x05], state, {"cy": 1, "s": 0, "z": 0, "a": 0x0A})

    def test_sbc_borrow_sets_carry_clear(self):
        """SBC with a borrow out: $05 - $10 - 1 borrows, so C=0."""
        state = interpreter.State(a=0x05)
        state.cy = 0
        self._check([0xE9, 0x10], state, {"cy": 0, "s": 1})

    def test_carry_out_of_subtraction(self):
        state = interpreter.State(a=0x05)
        state.cy = 1                          # borrow in = 0: $05 - $03 = $02, no borrow
        self._check([0xE9, 0x03], state, {"cy": 1, "a": 0x02})

    def test_adc_carry(self):
        """ADC: $80 + $80 + 0 = $00 with the carry out."""
        state = interpreter.State(a=0x80)
        self._check([0x69, 0x80], state, {"cy": 1, "z": 1, "ov": 1, "a": 0x00})

    def test_cmp_carry(self):
        """CMP: C = 1 when nothing borrowed. $10 vs $20 borrows (C=0, N=1); $20 vs $10 does not."""
        state = interpreter.State(a=0x10)
        self._check([0xC9, 0x20], state, {"cy": 0, "s": 1, "z": 0})
        state = interpreter.State(a=0x20)
        self._check([0xC9, 0x10], state, {"cy": 1, "s": 0, "z": 0})

    def test_inc_wrap_sets_overflow(self):
        """INC $FF -> $00 crosses the sign: V=1 (the boundary-equality formula missed the wrap)."""
        image = synthetic_image()
        image[0x0800:0x0803] = bytes([0xEE, 0x1C, 0x00])  # INC $001C (absolute: three bytes)
        image[0x001C] = 0xFF
        state = interpreter.State()
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.ov, end.z, end.s, machine.mem[0x001C]), (1, 1, 0, 0x00))

    def test_inc_no_wrap_no_overflow(self):
        image = synthetic_image()
        image[0x0800:0x0803] = bytes([0xEE, 0x1C, 0x00])  # INC $001C
        image[0x001C] = 0x40                             # no sign flip: V stays 0
        state = interpreter.State()
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.ov, end.z, machine.mem[0x001C]), (0, 0, 0x41))

    def test_pla_sets_flags(self):
        """PLA sets N and Z from the value it pops."""
        image = synthetic_image()
        image[0x0800:0x0801] = bytes([0x68])             # PLA
        image[0x01FE] = 0x80                             # what PHA would have pushed at $01FF-1
        state = interpreter.State(sp=0x01FE)
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.a, end.s, end.z, end.sp), (0x80, 1, 0, 0x01FF))

    def test_rotate_uses_the_carry_it_found(self):
        """ROR A with C=1: the carry-in lands in bit 7 (the statement-order bug read the new carry)."""
        image = synthetic_image()
        image[0x0800:0x0801] = bytes([0x6A])             # ROR A
        state = interpreter.State(a=0x40)
        state.cy = 1
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.a, end.cy, end.s), (0xA0, 0, 1))   # ($40>>1)|$80 = $A0, out bit = 0

    def test_rol_with_carry_set(self):
        image = synthetic_image()
        image[0x0800:0x0801] = bytes([0x2A])             # ROL A
        state = interpreter.State(a=0x40)
        state.cy = 1
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.a, end.cy, end.s), (0x81, 0, 1))   # ($40<<1)|1 = $81

    def test_loads_set_no_flags(self):
        """LDA sets no flags (the interpreter's first bug): N, Z keep what they were."""
        image = synthetic_image()
        image[0x0800:0x0802] = bytes([0xA9, 0x00])       # LDA #$00
        state = interpreter.State()
        state.s, state.z = 1, 1
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.a, end.s, end.z), (0x00, 1, 1))

    def test_inx_dex_touch_the_right_register(self):
        """DEX decrements X and leaves Y alone (the interpreter's register pick was wrong)."""
        image = synthetic_image()
        image[0x0800:0x0801] = bytes([0xCA])             # DEX
        state = interpreter.State(x=0x00, y=0x42)
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.x, end.y, end.s), (0xFF, 0x42, 1))

    def test_bit_test(self):
        """BIT: Z from A&M, V from bit 6, N from bit 7; the carry is untouched."""
        image = synthetic_image()
        image[0x0800:0x0803] = bytes([0x2C, 0x1C, 0x00])  # BIT $001C (absolute: three bytes)
        image[0x001C] = 0xC0                             # bits 7 and 6 set
        state = interpreter.State(a=0x40)
        state.cy = 1
        instruction, end, machine = run_pair(image, 0x0800, state)
        self.assertTrue(states_agree(end, machine))
        self.assertEqual((end.z, end.ov, end.s, end.cy), (0, 1, 1, 1))

    def test_exotic_opcodes_are_refused(self):
        """The exotic store/transfer combinations raise Unsupported, as the lift documents."""
        image = synthetic_image()
        mem = dis.FlatMemory(image, 0xFFFF)
        for opcode, mnemonic in ((0x93, "sha"), (0x9B, "tas"), (0x9C, "shy"), (0x9E, "shx"),
                                 (0xBB, "las"), (0x8B, "ane"), (0xCB, "sbx"), (0x6B, "arr")):
            image[0x0800] = opcode
            instruction = dis.decode(mem, 0x0800)
            self.assertEqual(instruction.mnemonic, mnemonic)
            lifter = lift.Lifter(mem, prefix="t_")
            with self.assertRaises(lift.Unsupported):
                lift.lift_data(lifter, instruction)


class TestTimingAndOracle(unittest.TestCase):
    """Phase 1 gate: cycle timing for all 256 opcodes, the M6510 Profile, and the VICE oracle's logic."""

    def test_base_cycle_table_complete(self):
        self.assertEqual(len(timing.BASE_CYCLES), 256)
        self.assertEqual(len(timing.JAM_OPS), 12)
        for opcode, mnemonic, mode in dis.OPCODES:
            if mnemonic == "jam":
                self.assertIsNone(timing.BASE_CYCLES[opcode])
            else:
                self.assertIsInstance(timing.BASE_CYCLES[opcode], int)
                self.assertGreaterEqual(timing.BASE_CYCLES[opcode], 2)

    def test_cycle_penalties_and_frame_geometry(self):
        self.assertEqual(timing.effective(0xEA), 2)                # NOP imp
        self.assertEqual(timing.effective(0xB1, page_cross=True), 6)   # LDA (zp),Y +1
        self.assertEqual(timing.effective(0xB1, page_cross=False), 5)
        self.assertEqual(timing.effective(0x91, page_cross=True), 6)   # STA (zp),Y: no penalty
        self.assertEqual(timing.effective(0xD0, branch_taken=True, branch_new_page=True), 4)
        self.assertEqual(timing.effective(0xD0, branch_taken=True, branch_new_page=False), 3)
        self.assertEqual(timing.effective(0xD0, branch_taken=False), 2)
        self.assertEqual(timing.cycles(0xD0), (4, 2))
        self.assertEqual(timing.cycles(0xD0, branch_taken=True, branch_new_page=False), (3, 3))
        self.assertEqual(timing.interrupt_cost("irq"), 7)
        self.assertEqual(timing.interrupt_cost("nmi", delayed=True), 8)
        self.assertEqual(timing.FRAME_CYCLES, {"pal": 19656, "ntsc": 17095})
        self.assertEqual(timing.frame_cycles("pal", badlines=1), 19656 - 40)

    def test_page_cross_opcodes_and_branch_set(self):
        # Every abs,X / abs,Y / (zp),Y read is penalized; stores and RMW are not.
        self.assertEqual(len(timing.PAGE_CROSS_OPS), sum(
            1 for op, mnemonic, mode in dis.OPCODES
            if mode in ("abx", "aby", "izy") and mnemonic not in timing.NON_PAGE_CROSS_MNEMONICS))
        self.assertIn(0x1C, timing.PAGE_CROSS_OPS)   # NOP abs,X reads and pays +1
        self.assertNotIn(0x9C, timing.PAGE_CROSS_OPS)  # SHY abx is a store
        self.assertNotIn(0xD3, timing.PAGE_CROSS_OPS)  # DCP (zp),Y is RMW
        self.assertEqual(len(timing.BRANCH_OPS), 8)

    def test_profile_and_use(self):
        cpu_mod.use(cpu_mod.M6510)
        from decompiler import dataflow
        self.assertIn("frame_wait", dataflow.INTERRUPT_EFFECTS)
        self.assertIn("take_interrupts", dataflow.INTERRUPT_EFFECTS)
        self.assertEqual(dataflow.KEPT, frozenset((0, 1, 2)))
        self.assertEqual(dataflow.FLAGS, [("f", name) for name in ("z", "s", "ov", "cy")])
        cpu_mod.use(cpu_mod.V60)  # restore the default profile for other tests

    def test_oracle_normalization_and_comparison(self):
        self.assertEqual(oracle.normalize_text(".byte $02"), "JAM")
        self.assertEqual(oracle.normalize_text("ISB ($12),Y"), "ISC ($12),Y")
        self.assertEqual(oracle.normalize_text("USBC #$12"), "SBC #$12")
        self.assertEqual(oracle.normalize_text("LDA ($ff,x)"), "LDA ($FF,X)")
        mem = oracle.make_memory(bytes([0xA9, 0x12, 0x34]), 0x0400)
        cmp = oracle.compare_one(mem, 0x0400, {"bytes": "a912", "text": "LDA #$12"})
        self.assertTrue(cmp.ok)
        bad = oracle.compare_one(mem, 0x0400, {"bytes": "a913", "text": "LDA #$13"})
        self.assertFalse(bad.ok)

    def test_host_frame_codec(self):
        msg = {"type": "request", "op": "disassemble", "params": {"address": 1024, "count": 1}}
        frame = host_client._encode_frame(msg, [b"\xa9\x00"])
        body_len = int.from_bytes(frame[:4], "big")
        body = frame[4:4 + body_len]
        self.assertIn(b'"attachments":[2]', body)
        self.assertEqual(frame[4 + body_len:4 + body_len + 6], b"\x00\x00\x00\x02\xa9\x00")


if __name__ == "__main__":
    unittest.main(verbosity=2)