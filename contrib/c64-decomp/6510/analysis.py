# license:BSD-3-Clause
# copyright-holders:Sebastian Toyos (arcade-decomp), c64-recomp
"""
Name:        analysis.py
Description: the C64 game's program, found from its entry points and split into functions
Version:     0.1.0
Created:     31-12-2026
Modified:    31-12-2026
Author:      c64-recomp

Starts at the game's entry points — the boot (the BASIC SYS handoff), the IRQ vector, and the named
routines the knowledge describes — follows every jump, branch and call, and splits the code into
functions. Every JSR target is a function, as is every entry; a function's body is the code reachable
from its entry without going through another function's entry (running into one is a tail call).

The program lives in the 64 KB RAM image. Unlike the Z80 sound program (which starts at a reset and an
interrupt and runs in one contiguous block), the C64 game's code is scattered through RAM with data and
the KERNAL interleaved, so the analysis follows control flow from the entries rather than decoding a
fixed range: code the entries never reach comes in through its entry (a named routine).

Program has the attributes the decompiler takes from the Z80's: entries, bodies, names, symbols, mem,
successors(), and an analysis with instructions and jump_tables; and 'reached', the addresses the
program runs.
"""
from dataclasses import dataclass, field

from . import disassembler as dis


@dataclass
class Symbol:
    kind: str
    name: str
    count: int = 0          # jumps: entries in the table
    table: str = ""         # via: the table the jump uses


@dataclass
class Analysis:
    instructions: dict = field(default_factory=dict)     # address -> dis.Instruction
    jump_tables: dict = field(default_factory=dict)      # address of a jump through a table -> its targets
    call_tables: dict = field(default_factory=dict)      # address of a call through a table -> its targets
    pointer_tables: dict = field(default_factory=dict)
    return_jumps: dict = field(default_factory=dict)
    push_jumps: dict = field(default_factory=dict)
    pointer_writes: list = field(default_factory=list)
    described_targets: dict = field(default_factory=dict)
    invalid: list = field(default_factory=list)          # addresses that are not instructions (data)


class Program:
    """The analysed game program, split into functions."""

    def __init__(self, image, entries, symbols=None):
        self.image = image
        self.mem = dis.FlatMemory(image, 0xFFFF)
        self.symbols = symbols or {}
        self.analysis = Analysis()
        self.entries = set(entries)
        self.decode_all()
        # every JSR target is a function of its own
        self.entries |= {instruction.target for instruction in self.analysis.instructions.values()
                         if instruction.flow == dis.FLOW_CALL and instruction.target is not None}
        self.reached = self.reachable()
        self.bodies = {entry: self.walk(entry) for entry in sorted(self.entries)}
        self.split_shared_code()
        self.names = self.choose_names()

    def reachable(self):
        """The addresses the program runs from the entries: every jump, branch, call and jump table
        followed."""
        found = set()
        work = list(self.entries)
        while work:
            address = work.pop()
            if address in found or address not in self.analysis.instructions:
                continue
            found.add(address)
            instruction = self.analysis.instructions[address]
            work += self.successors(instruction)
            if instruction.flow == dis.FLOW_CALL and instruction.target is not None:
                work.append(instruction.target)
        return found

    def split_shared_code(self):
        """Code two functions both run into (one jumps into the middle of the other) becomes a function
        of its own, which both reach with a tail call."""
        while True:
            owners = {}
            for entry, body in self.bodies.items():
                for address in body:
                    owners.setdefault(address, set()).add(entry)
            starts = {successor for body in self.bodies.values()
                      for address, instruction in body.items()
                      for successor in self.successors(instruction)
                      if successor in body and len(owners.get(successor, ())) > 1
                      and owners[successor] != owners.get(address, set())}
            if not starts:
                return
            self.entries |= starts
            self.bodies = {entry: self.walk(entry) for entry in sorted(self.entries)}

    def decode_all(self):
        """Decode from the entries, following control flow. An address that is not an instruction (data,
        or a JAM) ends that path; it is recorded in 'invalid', not raised."""
        work = sorted(self.entries)
        instructions = self.analysis.instructions
        while work:
            address = work.pop()
            while address not in instructions:
                instruction = self._decode_or_mark(address)
                if instruction is None:
                    break
                instructions[address] = instruction
                if instruction.target is not None and instruction.flow in (dis.FLOW_CALL, dis.FLOW_JUMP,
                                                                            dis.FLOW_BRANCH):
                    work.append(instruction.target)
                work += self.analysis.jump_tables.get(address, [])
                if instruction.flow in (dis.FLOW_JUMP, dis.FLOW_RETURN, dis.FLOW_INVALID):
                    break
                address = (address + instruction.length) & 0xFFFF

    def _decode_or_mark(self, address):
        """Decode at 'address', or None if it is not an instruction (the byte is marked as data)."""
        try:
            instruction = dis.decode(self.mem, address)
        except Exception:  # noqa: BLE001 — a read past the image ends the path
            self.analysis.invalid.append(address)
            return None
        if instruction.flow == dis.FLOW_INVALID:
            self.analysis.invalid.append(address)
            return None
        return instruction

    def successors(self, instruction):
        """Addresses execution can continue at inside the same function."""
        following = []
        flow = instruction.flow
        after = (instruction.address + instruction.length) & 0xFFFF
        if flow in (dis.FLOW_NORMAL, dis.FLOW_BRANCH, dis.FLOW_CALL):
            following.append(after)
        if flow in (dis.FLOW_BRANCH, dis.FLOW_JUMP) and instruction.target is not None:
            following.append(instruction.target)
        following += self.analysis.jump_tables.get(instruction.address, [])
        return following

    def walk(self, entry):
        body = {}
        stack = [entry]
        while stack:
            address = stack.pop()
            if address in body or (address != entry and address in self.entries):
                continue
            instruction = self.analysis.instructions.get(address)
            if instruction is None:
                continue
            body[address] = instruction
            stack += self.successors(instruction)
        return body

    def choose_names(self):
        named = {address: symbol.name for address, symbol in self.symbols.items()
                 if symbol.kind in ("func", "code", "loop", "routine")}
        return {entry: named.get(entry, f"func_{entry:04x}") for entry in sorted(self.entries)}


def load_program(image, entries, symbols=None):
    """The game program from a 64 KB RAM image and its entry points."""
    return Program(image, entries, symbols)