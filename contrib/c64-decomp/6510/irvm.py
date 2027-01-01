# license:BSD-3-Clause
# copyright-holders:Sebastian Toyos (arcade-decomp), c64-recomp
"""
Name:        irvm.py
Description: runs IR statements (ir/ir.py) over a machine state: the other half of the lift's
             differential test — 6510/lift.py translates an instruction to IR, this executes the IR,
             and 6510/interpreter.py executes the same instruction directly; the two must agree.

It evaluates the expressions the 6510 lift produces and no others: Const, Reg, Flag, Temp, Load and
the ops add sub and or xor eq shl shr zext trunc select carry_add carry_sub overflow_add
overflow_sub (ir.py's docstring). The flag ops are the ones the lift's arithmetic and compares are
built from: carry_add is the carry out of a + b + carry_in at the operands' width, carry_sub the
borrow out of a - b - borrow_in (the 6502's C out is the opposite, which the lift turns around), and
the overflow ops the signed overflow of the sum or difference (the operands' signs agreeing and the
result's not). Shift counts are masked the way x86 masks them (ir.py's docstring), and a count at or
past the width shifts the value to zero.

Registers keep the widths the 6510 Profile gives them (A X Y 8-bit, SP 16-bit — the stack pointer as
the stack address, as 6510/lift.py models it); flags are the four kept (s z ov cy). Memory is the
64 KB image, little-endian, wrapped with 0xFFFF as FlatMemory does.
"""
from ir import ir

MASKS = ir.MASKS


class IRMachine:
    """A machine state the IR statements run against."""

    def __init__(self, memory, reg_widths=(8, 8, 8, 16)):
        self.mem = bytearray(memory)
        self.reg_widths = tuple(reg_widths)
        self.regs = [0] * len(reg_widths)
        self.flags = {"s": 0, "z": 0, "ov": 0, "cy": 0}
        self.temps = {}

    # ---- memory ----

    def r8(self, address):
        return self.mem[address & 0xFFFF]

    def r16(self, address):
        return self.r8(address) | (self.r8(address + 1) << 8)

    def w8(self, address, value):
        self.mem[address & 0xFFFF] = value & 0xFF

    # ---- expressions ----

    def eval(self, node):
        if isinstance(node, ir.Const):
            return node.value
        if isinstance(node, ir.Reg):
            return self.regs[node.index]
        if isinstance(node, ir.Flag):
            return self.flags[node.name]
        if isinstance(node, ir.Temp):
            return self.temps[node.name]
        if isinstance(node, ir.Load):
            address = self.eval(node.address) & 0xFFFF
            return self.r8(address) if node.bits == 8 else self.r16(address)
        if isinstance(node, ir.Op):
            return self.eval_op(node)
        raise ValueError(f"irvm: no {type(node).__name__} in expressions")

    def eval_op(self, node):
        name = node.name
        args = [self.eval(arg) for arg in node.args]
        bits = node.bits
        mask = MASKS[bits]
        if name == "add":
            return (args[0] + args[1]) & mask
        if name == "sub":
            return (args[0] - args[1]) & mask
        if name == "mul":
            return (args[0] * args[1]) & mask
        if name == "and":
            return args[0] & args[1] & mask
        if name == "or":
            return (args[0] | args[1]) & mask
        if name == "xor":
            return (args[0] ^ args[1]) & mask
        if name == "shl":
            count = self._count(args[1], bits)
            return 0 if count >= bits else (args[0] << count) & mask
        if name == "shr":
            count = self._count(args[1], bits)
            return 0 if count >= bits else args[0] >> count
        if name == "eq":
            return 1 if args[0] == args[1] else 0
        if name == "ne":
            return 1 if args[0] != args[1] else 0
        if name in ("lt", "le"):
            left, right = self._signed(args[0], args[1])
            return 1 if (left < right if name == "lt" else left <= right) else 0
        if name in ("ult", "ule"):
            return 1 if (args[0] < args[1] if name == "ult" else args[0] <= args[1]) else 0
        if name == "zext" or name == "trunc":
            return args[0] & mask
        if name == "sext":
            # ir.sext(value, bits) carries the width to extend from as a Const second operand
            value = args[0]
            from_bits = args[1]
            if value >> (from_bits - 1) & 1:
                value -= 1 << from_bits
            return value & mask
        if name == "select":
            return args[1] if args[0] else args[2]
        if name in ("carry_add", "carry_sub", "overflow_add", "overflow_sub"):
            # the flag ops work at the operands' width (ir.py: "flags of a + b + carry_in at the
            # operands' width"); every expression node carries its width in .bits
            width_bits = node.args[0].bits
            width_mask = (1 << width_bits) - 1
            sign = 1 << (width_bits - 1)
            if name == "carry_add":
                return 1 if args[0] + args[1] + args[2] > width_mask else 0
            if name == "carry_sub":
                return 1 if args[0] < args[1] + args[2] else 0
            if name == "overflow_add":
                result = (args[0] + args[1] + args[2]) & width_mask
            else:
                result = (args[0] - args[1] - args[2]) & width_mask
            return 1 if (~(args[0] ^ args[1]) & (args[0] ^ result) & sign) else 0
        raise ValueError(f"irvm: no op {name}")

    @staticmethod
    def _count(count, bits):
        """x86's shift-count mask (ir.py's docstring): 5 bits, 6 for 64-bit values."""
        return count & (0x3F if bits == 64 else 0x1F)

    @staticmethod
    def _signed(left, right):
        def signed(value, bits):
            return value - (1 << bits) if value >> (bits - 1) & 1 else value
        bits = 8
        return signed(left, bits), signed(right, bits)

    # ---- statements ----

    def run(self, statements):
        for statement in statements:
            if isinstance(statement, ir.SetTemp):
                self.temps[statement.temp.name] = self.eval(statement.value)
            elif isinstance(statement, ir.SetReg):
                width = self.reg_widths[statement.index]
                self.regs[statement.index] = self.eval(statement.value) & MASKS[width]
            elif isinstance(statement, ir.SetFlag):
                self.flags[statement.name] = 1 if self.eval(statement.value) else 0
            elif isinstance(statement, ir.Store):
                address = self.eval(statement.address) & 0xFFFF
                value = self.eval(statement.value)
                if statement.bits == 8:
                    self.w8(address, value)
                else:
                    self.w8(address, value)
                    self.w8(address + 1, value >> 8)
            else:
                raise ValueError(f"irvm: no {type(statement).__name__} statements")