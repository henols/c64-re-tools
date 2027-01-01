"""
Name:        typed.py
Description: typed/structured data definitions for tables, records and level data: a byte-exact
             pack/unpack layer with fixed little-endian widths, so decoded game data can be emitted
             as C structures and read back without guessing field order or padding.
Phase:       5 (asset formats).
"""
from __future__ import annotations

import struct
from dataclasses import dataclass

from . import common

FORMATS = {"u8": 1, "u16": 2, "u32": 4, "s8": 1, "s16": 2, "s32": 4, "bytes": 1}
STRUCT = {"u8": "<B", "u16": "<H", "u32": "<I", "s8": "<b", "s16": "<h", "s32": "<i"}


@dataclass(frozen=True)
class Field:
    name: str
    kind: str
    count: int = 1

    def size(self) -> int:
        return FORMATS[self.kind] * self.count

    def read(self, data: bytes, offset: int):
        if self.kind == "bytes":
            return data[offset:offset + self.count]
        code = STRUCT[self.kind]
        return struct.unpack_from(code * self.count, data, offset)

    def write(self, value) -> bytes:
        if self.kind == "bytes":
            if isinstance(value, (bytes, bytearray)):
                return bytes(value)
            return bytes(value)
        code = STRUCT[self.kind]
        values = value if isinstance(value, (tuple, list)) else (value,)
        return struct.pack(code * self.count, *values)


class Record:
    """A fixed-layout record: fields in order, no padding, exact byte count."""

    def __init__(self, name: str, fields: list[Field]):
        self.name = name
        self.fields = fields
        self.size = sum(field.size() for field in fields)

    def unpack(self, data: bytes, offset: int = 0) -> dict:
        at = offset
        out = {}
        for field in self.fields:
            value = field.read(data, at)
            out[field.name] = value[0] if field.count == 1 and field.kind != "bytes" else value
            at += field.size()
        return out

    def pack(self, record: dict) -> bytes:
        parts = []
        for field in self.fields:
            value = record[field.name]
            if field.count == 1 and field.kind != "bytes":
                value = (value,)
            parts.append(field.write(value))
        data = b"".join(parts)
        if len(data) != self.size:
            raise common.RoundtripError(f"{self.name}: packed {len(data)} bytes, expected {self.size}")
        return data

    def unpack_table(self, data: bytes, count: int, offset: int = 0) -> list[dict]:
        if len(data) - offset < count * self.size:
            raise ValueError(f"{self.name}: {count} records need {count * self.size} bytes")
        return [self.unpack(data, offset + index * self.size) for index in range(count)]

    def pack_table(self, records: list[dict]) -> bytes:
        return b"".join(self.pack(record) for record in records)
