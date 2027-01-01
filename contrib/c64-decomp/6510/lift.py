# license:BSD-3-Clause
# copyright-holders:Sebastian Toyos (arcade-decomp), c64-recomp
"""
Name:        lift.py
Description: translates decoded 6510 data instructions into IR statements that do what VICE's 6510 core
             does — the contract of arcade-decomp's z80/lift.py. The flags the program can see map to
             the decompiler's s, z, ov and cy (the 6502's N, V and the tested bit; B and D are not
             kept, as Z80 dropped H and N — documented there). Zero-page addressing per decision D3:
             16-bit addresses, zero page is $00XX (the natural 16-bit reading; the indexed zero-page
             forms wrap the byte, the absolute indexed forms wrap the word).

The registers are the decompiler's: A, X and Y are 8-bit registers kept as variables, SP is the stack
pointer as a 16-bit register holding the stack address (the 6510's stack lives on page $01, $0100 to
$01FF, so SP runs $0100..$01FF; pushes and pops move it by one or two and store at it, as the Z80
lift does). Every memory read becomes a temporary in the order VICE's core makes it.

Control instructions (JMP, JSR, the eight branches, RTS, RTI) are left to the caller, as in the Z80
lifter; BRK and the JAM opcodes are FLOW_INVALID and never reach the lifter. CLI, SEI, CLD and SED
(the interrupt mask and decimal mode) are not kept: the IR has no B or D flag and interrupts are
modelled by Effects, so they lift to nothing here.

The illegal opcodes the game code may use are lifted as the combination they are (SLO = ASL+ORA,
RLA = ROL+AND, SRE = LSR+EOR, RRA = ROR+ADC, DCP = DEC+CP, ISC = INC+SB, SAX = A&X store, LAX =
load A and X, ANC = AND with the carry from bit 7). The exotic store/transfer combinations (SHA,
SHX, SHY, TAS, LAS, ANE, SBX, ARR) raise Unsupported rather than guess.
"""
from ir import ir

A, X, Y, SP = 0, 1, 2, 3
WIDTHS = {A: 8, X: 8, Y: 8, SP: 16}
NAMES = {A: "a", X: "x", Y: "y", SP: "sp"}
REGS = {"a": A, "x": X, "y": Y}

# The status byte's bits, for PHP/PLP: the kept flags where the 6510's status register has them
# (N=7, V=6, Z=1, C=0; the B and D bits are not kept)
STATUS_BITS = (("s", 7), ("ov", 6), ("z", 1), ("cy", 0))

ARITHMETIC = ("adc", "sbc")
LOGIC = ("and", "ora", "eor")
COMPARE = ("cmp", "cpx", "cpy")
SHIFTS = ("asl", "lsr", "rol", "ror")
# The illegal opcodes that are a memory shift/rotate followed by a register operation
COMBINATIONS = {"slo": ("asl", "ora"), "rla": ("rol", "and"), "sre": ("lsr", "eor"),
                "rra": ("ror", "adc"), "dcp": ("dec", "cmp"), "isc": ("inc", "sbc")}
# The illegal opcodes whose behaviour is quirky enough not to guess at
EXOTIC = ("sha", "shx", "shy", "tas", "las", "ane", "sbx", "arr")


class Unsupported(Exception):
    """An instruction the lifter does not translate."""


def reg(index):
    return ir.Reg(index, WIDTHS[index])


def c8(value):
    return ir.const(value, 8)


def c16(value):
    return ir.const(value, 16)


def lnot(value):
    return ir.op("eq", (value, ir.const(0, value.bits)), 1)


class Lifter:
    """The IR statements of one instruction."""

    def __init__(self, mem, prefix="t", carry=None):
        self.mem = mem
        self.statements = []
        self.prefix = prefix
        # the carry the instruction finds when one before it in its block left a constant, else None
        self.known_carry = carry
        self.count = 0

    def emit(self, statement):
        self.statements.append(statement)

    def temp(self, value, hint="value"):
        self.count += 1
        temp = ir.Temp(f"{self.prefix}{self.count}_{hint}", value.bits)
        self.emit(ir.SetTemp(temp, value))
        return temp

    def load(self, address, bits=8, hint="value"):
        return self.temp(ir.Load(address, bits), hint)

    def held(self, value, hint="value"):
        """'value' as a temporary (a constant as it is): what an instruction reads that sets the flags,
        so that a branch on them can compare what was compared (decompiler/conditions.py)."""
        return value if isinstance(value, (ir.Const, ir.Temp)) else self.temp(value, hint)

    def store(self, address, value):
        self.emit(ir.Store(address, value, value.bits))

    # ---- registers ----

    def read_reg(self, name):
        return reg(REGS[name])

    def write_reg(self, name, value):
        self.emit(ir.SetReg(REGS[name], value))

    def read_sp(self):
        return reg(SP)

    # ---- operands ----

    def address(self, operand):
        """The memory address an operand names, as a 16-bit IR expression."""
        mode = operand.mode
        if mode == "zp":
            return c16(operand.value)
        if mode == "zpx":
            return self._zp_index(operand.value, X)
        if mode == "zpy":
            return self._zp_index(operand.value, Y)
        if mode == "abs":
            return c16(operand.value)
        if mode == "abx":
            return self._wrap(ir.op("add", (c16(operand.value), ir.zext(reg(X), 16)), 16))
        if mode == "aby":
            return self._wrap(ir.op("add", (c16(operand.value), ir.zext(reg(Y), 16)), 16))
        if mode == "izx":
            # ($bb,x): the pointer is the word at (bb + X) mod 256 — the real 6510 wraps the zero-page
            # pair inside page $00 ($FF,x reads $FF and $00, not $FF and $0100)
            return self.load_zp_word(self._zp_index(operand.value, X))
        if mode == "izy":
            # ($bb),y: the pointer is the word at bb (the same zero-page wrap), plus Y, wrapped to 16 bits
            return self._wrap(ir.op("add", (self.load_zp_word(c16(operand.value)),
                                            ir.zext(reg(Y), 16)), 16))
        raise Unsupported(f"no address in {operand.text}")

    def load_zp_word(self, zp):
        """The 16-bit word at a zero-page address, the way the 6510 reads it: the low byte at zp, the
        high byte at (zp + 1) mod 256 (the pair never leaves page $00)."""
        low = self.load(zp, 8, "zpo")
        high = self.load(ir.op("and", (ir.op("add", (zp, c16(1)), 16), c16(0xFF)), 16), 8, "zpi")
        return ir.op("or", (low, ir.op("shl", (ir.zext(high, 16), c8(8)), 16)), 16)

    @staticmethod
    def _zp_index(value, index_reg):
        """(value + index) mod 256, as a 16-bit zero-page address: the 6510 wraps the zero-page index."""
        return ir.op("and", (ir.op("add", (c16(value), ir.zext(reg(index_reg), 16)), 16), c16(0xFF)), 16)

    @staticmethod
    def _wrap(expr):
        """The 6510 wraps an absolute indexed address to 16 bits."""
        return ir.op("and", (expr, c16(0xFFFF)), 16)

    def value8(self, operand, hint="value"):
        if operand.mode == "imm":
            return c8(operand.value)
        if operand.mode == "acc":
            return reg(A)
        return self.load(self.address(operand), 8, hint)

    def put8(self, operand, value):
        if operand.mode == "acc":
            self.write_reg("a", value)
        else:
            self.store(self.address(operand), value)

    # ---- flags ----

    def flag(self, name, value):
        self.emit(ir.SetFlag(name, value))

    def sign_zero(self, result):
        self.flag("s", ir.bit(result, result.bits - 1))
        self.flag("z", lnot(result))

    def compare(self, left, right):
        """CMP/CPX/CPY: the subtraction's N, Z and C; the V flag is untouched. The 6502's C after a
        compare is 1 when nothing borrowed (left >= right), the opposite of carry_sub's borrow."""
        whole = ir.op("sub", (left, right), 8)
        result = self.temp(whole, "difference")
        self.flag("cy", lnot(ir.op("carry_sub", (left, right, ir.const(0, 1)), 1)))
        self.sign_zero(result)

    # ---- instruction families ----

    def arithmetic(self, name, value):
        """ADC and SBC on A. SBC is A - M - (1 - C): the 6510's carry is an active-low borrow."""
        a = self.held(reg(A), "a")
        value = self.held(value, "operand")
        if name == "adc":
            carry = ir.Flag("cy")
            whole = ir.op("add", (ir.op("add", (a, value), 8), ir.zext(carry, 8)), 8)
            result = self.temp(whole, "sum")
            self.flag("ov", ir.op("overflow_add", (a, value, carry), 1))
            self.flag("cy", ir.op("carry_add", (a, value, carry), 1))
        else:
            # the 6502's carry is an active-low borrow: the borrow in is NOT C, and the C out is NOT the
            # borrow out (carry_sub returns the borrow, as the Z80 lift's SBC — whose C is the borrow —
            # uses it directly)
            borrow = lnot(ir.Flag("cy"))
            whole = ir.op("sub", (ir.op("sub", (a, value), 8), ir.zext(borrow, 8)), 8)
            result = self.temp(whole, "difference")
            self.flag("ov", ir.op("overflow_sub", (a, value, borrow), 1))
            self.flag("cy", lnot(ir.op("carry_sub", (a, value, borrow), 1)))
        self.sign_zero(result)
        self.write_reg("a", result)

    def shifted(self, name, value):
        """The result of ASL/LSR/ROL/ROR of 'value', with its carry and N, Z set. The V flag is untouched.
        The result is bound to its temporary before the carry is set (as the Z80 lift does): the rotate's
        carry-in reads Flag("cy"), and the statement order must let it read the carry the instruction
        found, not the one the shifted-out bit just put there."""
        carry_in = ir.zext(self.known_carry or ir.Flag("cy"), 8)
        if name == "asl":
            result = ir.op("shl", (value, c8(1)), 8)
            carry_out = ir.bit(value, 7)
        elif name == "lsr":
            result = ir.op("shr", (value, c8(1)), 8)
            carry_out = ir.bit(value, 0)
        elif name == "rol":
            result = ir.op("or", (ir.op("shl", (value, c8(1)), 8), carry_in), 8)
            carry_out = ir.bit(value, 7)
        else:
            result = ir.op("or", (ir.op("shr", (value, c8(1)), 8), ir.op("shl", (carry_in, c8(7)), 8)), 8)
            carry_out = ir.bit(value, 0)
        result = self.temp(result, name)
        self.flag("cy", carry_out)
        self.sign_zero(result)
        return result

    def logic(self, name, value):
        """AND/OR/EOR on A: N and Z from the result, V cleared, C untouched. The 6502's ora/eor are
        the IR's or/xor (the decompiler's passes know the IR's names, not the mnemonics)."""
        op_name = {"and": "and", "ora": "or", "eor": "xor"}[name]
        result = self.temp(ir.op(op_name, (self.held(reg(A), "a"), self.held(value, "operand")), 8), name)
        self.write_reg("a", result)
        self.sign_zero(result)
        self.flag("ov", ir.const(0, 1))

    def inc_dec(self, mnemonic, operand):
        """INC/DEC of a memory byte: N and Z from the result, V when bit 7 changed ($7F <-> $80 and the
        wrap $FF <-> $00 both cross it — the 6502's V is the sign flip, not a value equal to a boundary)."""
        address = self.address(operand)
        value = self.load(address, 8)
        step = "add" if mnemonic == "inc" else "sub"
        result = self.temp(ir.op(step, (value, c8(1)), 8), mnemonic)
        self.sign_zero(result)
        self.flag("ov", ir.bit(ir.op("xor", (value, result), 8), 7))
        self.store(address, result)

    def push(self, value):
        self.emit(ir.SetReg(SP, ir.op("sub", (reg(SP), c8(1)), 16)))
        self.store(reg(SP), value)

    def pop(self, bits=8, hint="value"):
        value = self.load(reg(SP), bits, hint)
        self.emit(ir.SetReg(SP, ir.op("add", (reg(SP), c8(1)), 16)))
        return value

    def status_byte(self):
        """The status register as PHP pushes it: the kept flags where the 6510 has them."""
        f = c8(0)
        for flag, bit in STATUS_BITS:
            f = ir.op("or", (f, ir.op("shl", (ir.zext(ir.Flag(flag), 8), c8(bit)), 8)), 8)
        return f

    def set_flags_from_status(self, status):
        for flag, bit in STATUS_BITS:
            self.flag(flag, ir.bit(status, bit))


def is_register(operand):
    return operand.mode == "acc"


def lift_data(lifter, instruction):
    """Appends the statements of a data instruction to the lifter; False for control instructions."""
    mnemonic = instruction.mnemonic
    operands = instruction.operands

    if mnemonic in EXOTIC:
        raise Unsupported(f"{instruction.address:04X}: {instruction.text}")

    if mnemonic == "nop":
        return True

    # ---- loads ----
    if mnemonic in ("lda", "ldx", "ldy"):
        lifter.write_reg({"lda": "a", "ldx": "x", "ldy": "y"}[mnemonic], lifter.value8(operands[0]))
        return True
    if mnemonic == "lax":
        value = lifter.value8(operands[0])
        lifter.write_reg("a", value)
        lifter.write_reg("x", value)
        return True

    # ---- stores ----
    if mnemonic == "sta":
        lifter.put8(operands[0], lifter.read_reg("a"))
        return True
    if mnemonic == "stx":
        lifter.put8(operands[0], lifter.read_reg("x"))
        return True
    if mnemonic == "sty":
        lifter.put8(operands[0], lifter.read_reg("y"))
        return True
    if mnemonic == "sax":
        lifter.put8(operands[0], ir.op("and", (lifter.read_reg("a"), lifter.read_reg("x")), 8))
        return True

    # ---- arithmetic and logic ----
    if mnemonic in ARITHMETIC:
        lifter.arithmetic(mnemonic, lifter.value8(operands[0]))
        return True
    if mnemonic in LOGIC:
        lifter.logic(mnemonic, lifter.value8(operands[0]))
        return True
    if mnemonic in COMPARE:
        lifter.compare(lifter.read_reg({"cmp": "a", "cpx": "x", "cpy": "y"}[mnemonic]),
                       lifter.value8(operands[0]))
        return True

    # ---- inc/dec ----
    if mnemonic in ("inc", "dec"):
        lifter.inc_dec(mnemonic, operands[0])
        return True

    # ---- shifts and rotates ----
    if mnemonic in SHIFTS:
        operand = operands[0]
        if operand.mode == "acc":
            lifter.write_reg("a", lifter.shifted(mnemonic, lifter.read_reg("a")))
        else:
            address = lifter.address(operand)
            lifter.store(address, lifter.shifted(mnemonic, lifter.load(address, 8)))
        return True

    # ---- the illegal combinations: a memory change then a register operation ----
    if mnemonic in COMBINATIONS:
        first, then = COMBINATIONS[mnemonic]
        operand = operands[0]
        address = lifter.address(operand)
        value = lifter.load(address, 8)
        if first in SHIFTS:
            # SLO RLA SRE RRA: the memory is shifted or rotated (its carry and N, Z set)
            moved = lifter.shifted(first, value)
        else:
            # DCP ISC: the memory is decremented or incremented (N, Z and the sign-flip V set)
            step = "add" if first == "inc" else "sub"
            moved = lifter.temp(ir.op(step, (value, c8(1)), 8), first)
            lifter.sign_zero(moved)
            lifter.flag("ov", ir.bit(ir.op("xor", (value, moved), 8), 7))
        lifter.store(address, moved)
        if then in ("ora", "and", "eor"):
            lifter.logic(then, moved)
        elif then == "adc":
            lifter.arithmetic("adc", moved)
        elif then == "sbc":
            lifter.arithmetic("sbc", moved)
        elif then == "cmp":
            lifter.compare(lifter.read_reg("a"), moved)
        return True

    if mnemonic == "anc":
        # AND immediate, then the carry from bit 7 of the result
        result = lifter.temp(ir.op("and", (lifter.held(reg(A), "a"), lifter.value8(operands[0])), 8), "anc")
        lifter.write_reg("a", result)
        lifter.sign_zero(result)
        lifter.flag("ov", ir.const(0, 1))
        lifter.flag("cy", ir.bit(result, 7))
        return True

    # ---- bit test ----
    if mnemonic == "bit":
        value = lifter.held(lifter.value8(operands[0]), "tested")
        tested = ir.op("and", (value, lifter.read_reg("a")), 8)
        lifter.flag("z", lnot(tested))
        lifter.flag("ov", ir.bit(value, 6))
        lifter.flag("s", ir.bit(value, 7))
        return True

    # ---- register transfers ----
    if mnemonic in ("inx", "dex", "iny", "dey"):
        # increment/decrement a register: N and Z from the result; C and V untouched
        regname = "x" if mnemonic in ("inx", "dex") else "y"
        step = "add" if mnemonic in ("inx", "iny") else "sub"
        result = lifter.temp(ir.op(step, (lifter.read_reg(regname), c8(1)), 8), mnemonic)
        lifter.write_reg(regname, result)
        lifter.sign_zero(result)
        return True
    if mnemonic == "tax":
        lifter.write_reg("x", lifter.read_reg("a"))
        return True
    if mnemonic == "txa":
        lifter.write_reg("a", lifter.read_reg("x"))
        return True
    if mnemonic == "tay":
        lifter.write_reg("y", lifter.read_reg("a"))
        return True
    if mnemonic == "tya":
        lifter.write_reg("a", lifter.read_reg("y"))
        return True
    if mnemonic == "tsx":
        # X = the stack pointer's low byte (the 6510's S)
        lifter.write_reg("x", ir.trunc(reg(SP), 8))
        return True
    if mnemonic == "txs":
        # S = X: the stack stays on page $01, so SP = $0100 | X
        lifter.emit(ir.SetReg(SP, ir.op("or", (c16(0x0100), ir.zext(reg(X), 16)), 16)))
        return True

    # ---- the stack ----
    if mnemonic == "pha":
        lifter.push(lifter.read_reg("a"))
        return True
    if mnemonic == "pla":
        value = lifter.pop(8, "a")
        lifter.write_reg("a", value)
        lifter.sign_zero(value)    # PLA sets N and Z from the value it pops (the carry is untouched)
        return True
    if mnemonic == "php":
        lifter.push(lifter.status_byte())
        return True
    if mnemonic == "plp":
        lifter.set_flags_from_status(lifter.pop(8, "status"))
        return True

    # ---- flag operations ----
    if mnemonic == "clc":
        lifter.flag("cy", ir.const(0, 1))
        return True
    if mnemonic == "sec":
        lifter.flag("cy", ir.const(1, 1))
        return True
    if mnemonic == "clv":
        lifter.flag("ov", ir.const(0, 1))
        return True
    if mnemonic in ("cli", "sei", "cld", "sed"):
        # the interrupt mask and decimal mode: not kept (no B or D flag in the IR)
        return True

    return False