# license:BSD-3-Clause
# copyright-holders:Sebastian Toyos (arcade-decomp), c64-recomp
"""
Name:        interpreter.py
Description: a reference 6502/6510 for the lifted subset: executes one instruction at a time, the
             independent oracle 6510/lift.py is differentially tested against (the recompile scaffold's
             semantic check, beside the byte round-trip and the VICE disassembly comparison).

It is a model of the 6502 as the lift reads it, not a full emulator:
- the flags it keeps are the four the IR keeps (s z ov cy); B, D and I are not kept, as the lift
  documents, so CLI/SEI/CLD/SED change nothing observable and PHP/PLP move the four kept flags only;
- SP is the stack pointer as a 16-bit address on page $01 ($0100-$01FF), as the lift's SP register is.
  Pushes and pops move it by one or two; the page wrap on underflow/overflow is not modelled (a stack
  deeper than 255 bytes or a TXS below the page is outside the lifted subset — D4's stack model is a
  Phase 1 design item);
- the zero-page wraps are the real ones: indexed zero-page operands wrap the byte, the indirect pair
  ($ff,x and ($ff),y) reads $ff and $00, absolute indexed addresses wrap the word;
- JMP ($xxxx) reads the word the way the IR does (the 6502's page-boundary bug — the high byte from
  (ptr & 0xff00) — is a known deviation, logged in decompiler/NOTES.md);
- JAM stops the machine; BRK stops it too (the real CPU would push and vector — outside the subset).

The addressing modes, the flag formulas and the illegal opcodes are the ones 6510/lift.py translates,
written out directly here so a translation bug shows as a difference: ADC's carry and overflow, SBC's
active-low borrow (C out = NOT borrow out), the compare's C (1 when nothing borrowed), INC/DEC's V
(the sign flip, $ff <-> $00 included), the shift/rotate carries, and the combination opcodes' flag
order (the last flag-setting sub-operation wins: SLO's N/Z from the ORA, RRA's carry into the ADC,
DCP's C from the CMP).
"""
from . import disassembler as dis

# The status byte's bits PHP/PLP use: the four kept flags where the 6510 has them (N=7, V=6, Z=1, C=0).
# Written out here, not imported from the lift, so a wrong bit position in one shows as a difference.
STATUS_BITS = (("s", 7), ("ov", 6), ("z", 1), ("cy", 0))


class State:
    """The machine's registers and flags at one moment."""

    def __init__(self, a=0, x=0, y=0, sp=0x01FF):
        self.a = a
        self.x = x
        self.y = y
        self.sp = sp          # the stack pointer as a 16-bit address on page $01
        self.s = 0
        self.z = 0
        self.ov = 0
        self.cy = 0
        self.halted = False

    def flags(self):
        return {"s": self.s, "z": self.z, "ov": self.ov, "cy": self.cy}

    def copy(self):
        state = State(self.a, self.x, self.y, self.sp)
        state.s, state.z, state.ov, state.cy = self.s, self.z, self.ov, self.cy
        state.halted = self.halted
        return state


def _mask(value, bits):
    return value & ((1 << bits) - 1)


def _carry_add(a, b, carry, bits):
    return 1 if a + b + carry > (1 << bits) - 1 else 0


def _carry_sub(a, b, borrow, bits):
    """The borrow out: 1 when a - b - borrow would go below zero."""
    return 1 if a < b + borrow else 0


def _overflow(a, b, result, bits):
    """The signed overflow of a + b (or a - b): the operands' signs agree and the result's does not."""
    sign = 1 << (bits - 1)
    return 1 if (~(a ^ b) & (a ^ result) & sign) else 0


class Interpreter:
    """Runs 6510 instructions over a 64 KB memory, one at a time."""

    def __init__(self, memory):
        self.mem = bytearray(memory)
        self.state = State()

    # ---- memory ----

    def r8(self, address):
        return self.mem[address & 0xFFFF]

    def r16(self, address):
        return self.r8(address) | (self.r8(address + 1) << 8)

    def w8(self, address, value):
        self.mem[address & 0xFFFF] = value & 0xFF

    def w16(self, address, value):
        self.w8(address, value)
        self.w8(address + 1, value >> 8)

    # ---- addressing (the same wraps as the lift) ----

    def address_of(self, operand):
        mode = operand.mode
        if mode == "zp":
            return operand.value & 0xFF
        if mode == "zpx":
            return (operand.value + self.state.x) & 0xFF
        if mode == "zpy":
            return (operand.value + self.state.y) & 0xFF
        if mode == "abx":
            return (operand.value + self.state.x) & 0xFFFF
        if mode == "aby":
            return (operand.value + self.state.y) & 0xFFFF
        return operand.value & 0xFFFF      # abs; rel's target is resolved; ind goes through pointer_of

    def pointer_of(self, operand):
        """The pointer an indirect operand names: the word at a zero-page address (the pair wraps in
        page $00), or, for ($wwww), the word itself."""
        if operand.mode == "izx":
            return self.r16((operand.value + self.state.x) & 0xFF)
        if operand.mode == "izy":
            return (self.r16(operand.value & 0xFF) + self.state.y) & 0xFFFF
        return operand.value & 0xFFFF

    def operand_address(self, operand):
        """The address a load or store operand reads or writes: the pointer for the indirect modes, the
        (wrapped) address for the rest."""
        if operand.mode in ("izx", "izy"):
            return self.pointer_of(operand)
        return self.address_of(operand)

    # ---- flags ----

    def set_sz(self, result):
        self.state.s = (result >> 7) & 1
        self.state.z = 1 if result == 0 else 0

    def status_byte(self):
        byte = 0
        for name, bit in STATUS_BITS:
            if getattr(self.state, name):
                byte |= 1 << bit
        return byte

    def load_status(self, byte):
        for name, bit in STATUS_BITS:
            setattr(self.state, name, (byte >> bit) & 1)

    # ---- the stack ----

    def push(self, value):
        self.state.sp = (self.state.sp - 1) & 0xFFFF
        self.w8(self.state.sp, value)

    def pop(self):
        value = self.r8(self.state.sp)
        self.state.sp = (self.state.sp + 1) & 0xFFFF
        return value

    # ---- one instruction ----

    def step(self, instruction):
        """Execute one decoded instruction. Returns the instruction (the machine's pc is the caller's:
        the scaffold steps instruction by instruction, so no pc bookkeeping happens here)."""
        state = self.state
        mnemonic = instruction.mnemonic
        operands = instruction.operands

        if mnemonic == "jam":
            state.halted = True
            return instruction
        if mnemonic == "brk":
            state.halted = True
            return instruction
        if mnemonic == "nop":
            return instruction      # the lift's NOP too: no statements, nothing changes

        # loads — the 6502's loads set no flags (N, Z and the rest are untouched)
        if mnemonic in ("lda", "ldx", "ldy"):
            value = self.read_operand(operands[0])
            setattr(state, mnemonic[2], value)
            return instruction
        if mnemonic == "lax":
            value = self.read_operand(operands[0])
            state.a = state.x = value
            return instruction

        # stores
        if mnemonic in ("sta", "stx", "sty", "sax"):
            if mnemonic == "sta":
                value = state.a
            elif mnemonic == "stx":
                value = state.x
            elif mnemonic == "sty":
                value = state.y
            else:
                value = state.a & state.x
            self.write_operand(operands[0], value)
            return instruction

        # arithmetic
        if mnemonic == "adc":
            value = self.read_operand(operands[0])
            total = state.a + value + state.cy
            result = _mask(total, 8)
            state.ov = _overflow(state.a, value, result, 8)
            state.cy = _carry_add(state.a, value, state.cy, 8)
            state.a = result
            self.set_sz(result)
            return instruction
        if mnemonic == "sbc":
            value = self.read_operand(operands[0])
            borrow = 1 - state.cy            # the 6502's carry is an active-low borrow
            result = _mask(state.a - value - borrow, 8)
            state.ov = _overflow(state.a, value, result, 8)
            state.cy = 1 - _carry_sub(state.a, value, borrow, 8)   # C out = NOT borrow out
            state.a = result
            self.set_sz(result)
            return instruction

        # logic
        if mnemonic in ("and", "ora", "eor"):
            value = self.read_operand(operands[0])
            result = {"and": state.a & value, "ora": state.a | value, "eor": state.a ^ value}[mnemonic]
            state.a = result
            state.ov = 0
            self.set_sz(result)
            return instruction

        # compares
        if mnemonic in ("cmp", "cpx", "cpy"):
            value = self.read_operand(operands[0])
            left = state.a if mnemonic == "cmp" else state.x if mnemonic == "cpx" else state.y
            result = _mask(left - value, 8)
            state.cy = 1 if left >= value else 0    # C = 1 when nothing borrowed
            self.set_sz(result)
            return instruction

        # inc/dec of memory
        if mnemonic in ("inc", "dec"):
            address = self.operand_address(operands[0])
            old = self.r8(address)
            result = _mask(old + 1 if mnemonic == "inc" else old - 1, 8)
            self.w8(address, result)
            self.set_sz(result)
            state.ov = ((old >> 7) ^ (result >> 7)) & 1     # the sign flip, $ff <-> $00 included
            return instruction

        # shifts and rotates
        if mnemonic in ("asl", "lsr", "rol", "ror"):
            return self.shift(mnemonic, operands[0])

        # the illegal combinations: a memory change then a register operation, in that order
        if mnemonic in ("slo", "rla", "sre", "rra", "dcp", "isc"):
            return self.combination(mnemonic, operands[0])

        if mnemonic == "anc":
            value = operands[0].value
            state.a = _mask(state.a & value, 8)
            state.ov = 0
            self.set_sz(state.a)
            state.cy = (state.a >> 7) & 1
            return instruction

        # bit test
        if mnemonic == "bit":
            value = self.read_operand(operands[0])
            state.z = 1 if (state.a & value) == 0 else 0
            state.ov = (value >> 6) & 1
            state.s = (value >> 7) & 1
            return instruction

        # register transfers
        if mnemonic in ("inx", "dex", "iny", "dey"):
            register = "x" if mnemonic[-1] == "x" else "y"
            result = _mask(getattr(state, register) + 1 if mnemonic[0] == "i"
                           else getattr(state, register) - 1, 8)
            setattr(state, register, result)
            self.set_sz(result)
            return instruction
        transfers = {"tax": ("x", "a"), "txa": ("a", "x"), "tay": ("y", "a"), "tya": ("a", "y")}
        if mnemonic in transfers:
            to, frm = transfers[mnemonic]
            setattr(state, to, getattr(state, frm))
            return instruction
        if mnemonic == "tsx":
            state.x = state.sp & 0xFF
            return instruction
        if mnemonic == "txs":
            state.sp = 0x0100 | state.x
            return instruction

        # the stack
        if mnemonic == "pha":
            self.push(state.a)
            return instruction
        if mnemonic == "pla":
            state.a = self.pop()
            self.set_sz(state.a)
            return instruction
        if mnemonic == "php":
            self.push(self.status_byte())
            return instruction
        if mnemonic == "plp":
            self.load_status(self.pop())
            return instruction

        # flags
        if mnemonic == "clc":
            state.cy = 0
            return instruction
        if mnemonic == "sec":
            state.cy = 1
            return instruction
        if mnemonic == "clv":
            state.ov = 0
            return instruction
        if mnemonic in ("cli", "sei", "cld", "sed"):
            return instruction      # I, D are not kept: nothing observable changes

        # control instructions (jmp jsr rts rti and the eight branches) are not stepped here: the
        # scaffold's differential test steps data instructions one at a time, and a whole-program run
        # follows the instruction's target itself
        raise ValueError(f"{instruction.text}: control instruction, not stepped")

    # ---- operand reads and writes ----

    def read_operand(self, operand):
        if operand.mode == "imm":
            return operand.value & 0xFF
        if operand.mode == "acc":
            return self.state.a
        return self.r8(self.operand_address(operand))

    def write_operand(self, operand, value):
        if operand.mode == "acc":
            self.state.a = value & 0xFF
        else:
            self.w8(self.operand_address(operand), value)

    # ---- shifts, rotates and combinations ----

    def shift(self, mnemonic, operand):
        state = self.state
        if operand.mode == "acc":
            value = state.a
            address = None
        else:
            address = self.operand_address(operand)
            value = self.r8(address)
        carry_in = state.cy
        if mnemonic == "asl":
            state.cy = (value >> 7) & 1
            result = _mask(value << 1, 8)
        elif mnemonic == "lsr":
            state.cy = value & 1
            result = value >> 1
        elif mnemonic == "rol":
            state.cy = (value >> 7) & 1
            result = _mask((value << 1) | carry_in, 8)
        else:
            state.cy = value & 1
            result = _mask((value >> 1) | (carry_in << 7), 8)
        self.set_sz(result)
        if address is None:
            state.a = result
        else:
            self.w8(address, result)
        return None

    def combination(self, mnemonic, operand):
        state = self.state
        address = self.operand_address(operand)
        value = self.r8(address)
        if mnemonic in ("slo", "rla", "sre", "rra"):
            # the memory is shifted or rotated: the carry comes from the shifted-out bit, the memory
            # holds the result, and N/Z are set here but overwritten by the register operation after
            carry_in = state.cy
            if mnemonic == "slo":
                state.cy = (value >> 7) & 1
                moved = _mask(value << 1, 8)
            elif mnemonic == "rla":
                state.cy = (value >> 7) & 1
                moved = _mask((value << 1) | carry_in, 8)
            elif mnemonic == "sre":
                state.cy = value & 1
                moved = value >> 1
            else:
                state.cy = value & 1
                moved = _mask((value >> 1) | (carry_in << 7), 8)
            self.w8(address, moved)
            self.set_sz(moved)
            # then the register operation, whose flags are the instruction's
            if mnemonic == "slo":
                state.a = _mask(state.a | moved, 8)
                state.ov = 0
                self.set_sz(state.a)
            elif mnemonic == "rla":
                state.a = _mask(state.a & moved, 8)
                state.ov = 0
                self.set_sz(state.a)
            elif mnemonic == "sre":
                state.a = _mask(state.a ^ moved, 8)
                state.ov = 0
                self.set_sz(state.a)
            else:  # rra: the ADC reads the carry the rotate just set
                total = state.a + moved + state.cy
                result = _mask(total, 8)
                state.ov = _overflow(state.a, moved, result, 8)
                state.cy = _carry_add(state.a, moved, state.cy, 8)
                state.a = result
                self.set_sz(result)
            return None
        # dcp and isc: the memory is decremented or incremented, then compared or subtracted
        old = value
        moved = _mask(old + 1 if mnemonic == "isc" else old - 1, 8)
        self.w8(address, moved)
        self.set_sz(moved)
        state.ov = ((old >> 7) ^ (moved >> 7)) & 1
        if mnemonic == "dcp":
            result = _mask(state.a - moved, 8)
            state.cy = 1 if state.a >= moved else 0
            self.set_sz(result)
        else:  # isc: SBC of the incremented value, the carry as it was before the instruction
            borrow = 1 - state.cy
            result = _mask(state.a - moved - borrow, 8)
            state.ov = _overflow(state.a, moved, result, 8)
            state.cy = 1 - _carry_sub(state.a, moved, borrow, 8)
            state.a = result
            self.set_sz(result)
        return None