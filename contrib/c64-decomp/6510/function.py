# license:BSD-3-Clause
# copyright-holders:Sebastian Toyos (arcade-decomp), c64-recomp
"""
Name:        function.py
Description: the game's functions as control-flow graphs of IR blocks, built from the analysed program
Version:     0.1.0
Created:     31-12-2026
Modified:    31-12-2026
Author:      c64-recomp

Takes the functions 6510/analysis.py splits the program into, lifts every instruction to IR
(6510/lift.py for data, here for control), and builds the blocks the decompiler's passes work on.

Unlike the Z80 Builder (z80/function.py), which keeps the sound board's timing model — every block
starts with Effect("z80_block", cycles, fetches) so the reference can run the board's events — the
6510 Builder carries no timing yet: the C64's frame and IRQ model (c64/frame.py, 6510/timing.py) lands
with the reference harness. The control flow is what the decompiler needs first: a jump is a Goto or a
TailCall into another function, a branch is a Branch on its condition code, a JSR is a Call that comes
back to the next instruction, RTS and RTI are Returns, and JMP ($xxxx) is a ComputedJump through the
pointer it reads.

The 6510's branch condition codes read the flags the way the 6502 does: BCS/BCC the carry, BNE/BEQ
the zero flag, BVS/BVC the overflow, BMI/BPL the sign — the decompiler's cy, z, ov and s.
"""
from decompiler.function import Block, Function
from ir import ir

from . import disassembler as dis
from . import lift

CONDITIONS = ("bpl", "bmi", "bvc", "bvs", "bcc", "bcs", "bne", "beq")


def condition(name):
    """IR condition of a 6510 branch condition code, from the flags."""
    flags = {"z": ir.Flag("z"), "cy": ir.Flag("cy"), "ov": ir.Flag("ov"), "s": ir.Flag("s")}
    table = {
        "bcs": flags["cy"], "bcc": lift.lnot(flags["cy"]),
        "bne": lift.lnot(flags["z"]), "beq": flags["z"],
        "bvs": flags["ov"], "bvc": lift.lnot(flags["ov"]),
        "bmi": flags["s"], "bpl": lift.lnot(flags["s"]),
    }
    return table[name]


def leaders(program):
    """Where blocks start: the entries, every jump/branch/call target, and the instruction after
    anything that branches, jumps, returns or calls."""
    instructions = program.analysis.instructions
    found = set(program.entries)
    for address, instruction in instructions.items():
        following = (address + instruction.length) & 0xFFFF
        for target in program.successors(instruction):
            if target != following:
                found.add(target)
        if instruction.flow in (dis.FLOW_BRANCH, dis.FLOW_JUMP, dis.FLOW_RETURN, dis.FLOW_CALL):
            found.add(following)
    return found & set(instructions)


class Builder:
    """Lifts the functions of a 6510/analysis.Program."""

    def __init__(self, program):
        self.program = program
        self.entries = program.entries
        self.leaders = leaders(program)

    def build_all(self):
        return {entry: self.build(entry) for entry in sorted(self.entries)}

    def build(self, entry):
        body = self.program.bodies[entry]
        function = Function(entry, self.program.names[entry])
        order = sorted(body)
        current = None
        for position, address in enumerate(order):
            instruction = body[address]
            if current is not None and address in self.leaders:
                if current.end is None:
                    current.end = ir.Goto(address)
                current = None
            if current is None:
                current = Block(address)
                function.blocks[address] = current
            current.addresses.append(address)
            before = len(current.statements)
            self.lift(function, current, instruction, body)
            for statement in current.statements[before:]:
                statement.origin = address
            if current.end is not None and not hasattr(current.end, "origin"):
                current.end.origin = address
            following = (address + instruction.length) & 0xFFFF
            if current.end is None and (position + 1 >= len(order) or order[position + 1] != following
                                        or following in self.entries):
                current.end = self.transfer(entry, following)
                current.end.origin = address
            if current.end is not None:
                current = None
        self.close_transfers(function)
        return function

    def transfer(self, entry, target):
        """How execution gets to 'target': a jump in this function, or into another one."""
        if target != entry and target in self.entries:
            return ir.TailCall(target)
        return ir.Goto(target)

    def close_transfers(self, function):
        """Branch and jump targets in other functions get a block of their own with the tail call."""
        def resolve(target, origin):
            if target in function.blocks:
                return target
            if target in self.entries:
                label = ("tail", target)
                if label not in function.blocks:
                    function.blocks[label] = Block(label, end=ir.TailCall(target))
                    function.blocks[label].end.origin = origin
                return label
            raise lift.Unsupported(f"function {function.entry:04X}: no code at {target:04X}")

        for block in list(function.blocks.values()):
            end = block.end
            origin = block.addresses[-1] if block.addresses else None
            if isinstance(end, ir.Goto):
                end.target = resolve(end.target, origin)
            elif isinstance(end, ir.Branch):
                end.target = resolve(end.target, origin)
                end.otherwise = resolve(end.otherwise, origin)
            elif isinstance(end, ir.Switch):
                end.cases = {case: resolve(target, origin) for case, target in end.cases.items()}

    def lift(self, function, block, instruction, body):
        address = instruction.address
        mnemonic = instruction.mnemonic
        following = (address + instruction.length) & 0xFFFF
        statements = block.statements

        lifter = lift.Lifter(self.program.mem, prefix=f"t{address:04X}_")
        if lift.lift_data(lifter, instruction):
            statements += lifter.statements
            return

        target = instruction.target
        code = instruction.condition
        if mnemonic == "jmp" and target is not None:
            block.end = self.transfer(function.entry, target)
            return
        if mnemonic == "jmp":
            # JMP ($xxxx): the target is the word the pointer names
            block.end = ir.ComputedJump(ir.Load(lift.c16(instruction.target_pointer), 16))
            return
        if mnemonic in CONDITIONS and code is not None:
            block.end = ir.Branch(condition(code), target, following)
            return
        if mnemonic == "jsr":
            statements.append(ir.Call(target=target, return_address=following))
            block.end = ir.Goto(following)
            return
        if mnemonic in ("rts", "rti"):
            block.end = ir.Return()
            return
        raise lift.Unsupported(f"{address:04X}: {instruction.text}")