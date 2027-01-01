"""
Name:        rom.py
Description: program memory: loads a PRG (its load address and its bytes), reads region maps, and
               gives the canonical address of a byte. Image extraction (D64, T64, CRT, packers) stays
               in c64-re-tools: this module takes the captured PRG and classifies its bytes. Never
               stores a game's image; its SHA-256 goes in the knowledge provenance (decision D9).
Phase:       2 (PRG loading and region maps implemented; the device/memory-map model is to come).
"""
from __future__ import annotations

import hashlib
from pathlib import Path


def parse_address(text: str) -> int:
    """A hex address the way the tools write and read them: '0801', '$0801' or '0x0801'."""
    return int(text.strip().lstrip("$"), 16)


def sha256_bytes(data: bytes) -> str:
    """SHA-256 of bytes, hex — the one hash the snapshot and the reference share."""
    return hashlib.sha256(data).hexdigest()


class ProgramMemory:
    """A program's bytes at their load address. Addresses here are machine addresses."""

    def __init__(self, load_address: int, data: bytes, name: str = "program"):
        self.load_address = load_address
        self.data = data
        self.name = name

    def offset_of(self, address: int) -> int:
        """The offset of a machine address in the program, or -1 when it is not in it."""
        off = address - self.load_address
        return off if 0 <= off < len(self.data) else -1

    def byte_at(self, address: int) -> int:
        off = self.offset_of(address)
        if off < 0:
            raise KeyError(f"address {address:#x} is not in {self.name}")
        return self.data[off]

    def region(self, start: int, end: int) -> bytes:
        """The bytes of [start, end), clamped to the program."""
        lo = max(start, self.load_address)
        hi = min(end, self.load_address + len(self.data))
        if hi <= lo:
            return b""
        return self.data[lo - self.load_address : hi - self.load_address]

    def sha256(self) -> str:
        return sha256_bytes(self.data)


def load_prg(path) -> ProgramMemory:
    """A PRG: two load-address bytes (little endian) then the program's bytes."""
    path = Path(path)
    data = path.read_bytes()
    if len(data) < 2:
        raise ValueError(f"{path} is too short to be a PRG")
    load_address = data[0] | (data[1] << 8)
    return ProgramMemory(load_address, data[2:], name=path.stem)


class Region:
    """A range of the program and what its bytes are: code, data or fill."""

    __slots__ = ("start", "end", "kind")

    def __init__(self, start: int, end: int, kind: str):
        if kind not in ("code", "data", "fill"):
            raise ValueError(f"bad region kind {kind!r}")
        if end <= start:
            raise ValueError(f"region [{start:#x}, {end:#x}) is empty")
        self.start = start
        self.end = end
        self.kind = kind

    def covers(self, address: int) -> bool:
        return self.start <= address < self.end


def load_region_map(path) -> list[Region]:
    """Region map: lines '<start> <end> <kind>' (hex addresses, end exclusive), '#' comments.
    kind is code, data or fill. Addresses are machine addresses."""
    regions = []
    for line in Path(path).read_text().splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        start_s, end_s, kind = line.split()
        regions.append(Region(int(start_s, 16), int(end_s, 16), kind))
    return regions