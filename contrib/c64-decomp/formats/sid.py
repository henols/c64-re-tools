"""
Name:        sid.py
Description: SID register streams and PSID / .sid tunes: byte-exact register-write event encoding,
             text event logs, PSID header parsing and exact tune-data extraction, and WAV preview via
             sidplayfp when available. Data round-trips byte-exactly; rendered audio is a preview only
             (decision D5 hashes the SID/CIA register state per frame).
Phase:       5 (asset formats).
"""
from __future__ import annotations

import shutil
import struct
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from formats import common

EVENT_STRUCT = "<IHB"       # tick u32, address u16, value u8
EVENT_SIZE = 7
SID_BASE = 0xD400


@dataclass(frozen=True)
class Event:
    tick: int
    address: int
    value: int


@dataclass
class RegisterStream:
    """A chronological list of SID/CIA register writes, in frame ticks."""
    events: list[Event] = field(default_factory=list)

    def encode(self) -> bytes:
        return b"".join(struct.pack(EVENT_STRUCT, e.tick, e.address & 0xFFFF, e.value & 0xFF)
                        for e in self.events)

    @classmethod
    def decode(cls, data: bytes) -> "RegisterStream":
        if len(data) % EVENT_SIZE:
            raise ValueError(f"SID event stream has {len(data)} bytes, a multiple of {EVENT_SIZE} required")
        return cls([Event(*struct.unpack_from(EVENT_STRUCT, data, at))
                    for at in range(0, len(data), EVENT_SIZE)])

    def roundtrip(self) -> bytes:
        return common.assert_roundtrip(self.encode(), self.decode(self.encode()).encode(), "SID stream")


def roundtrip_events(events: list[Event]) -> bytes:
    stream = RegisterStream(events)
    return common.assert_roundtrip(stream.encode(), RegisterStream.decode(stream.encode()).encode(), "SID events")


def from_register_dump(data: bytes, tick: int = 0, base: int = SID_BASE) -> RegisterStream:
    """Register snapshot at one tick -> event list for its nonzero bytes."""
    return RegisterStream([Event(tick, base + offset, value)
                           for offset, value in enumerate(data) if value])


def export_text(stream: RegisterStream, path: Path) -> None:
    lines = [f"tick={event.tick} addr=${event.address:04X} value=${event.value:02X}" for event in stream.events]
    path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")


def import_text(path: Path) -> RegisterStream:
    events = []
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = dict(token.split("=", 1) for token in line.split() if "=" in token)
        if not parts:
            continue
        events.append(Event(int(parts["tick"]), int(parts["addr"].lstrip("$"), 16),
                            int(parts["value"].lstrip("$"), 16)))
    return RegisterStream(events)


@dataclass(frozen=True)
class PsidInfo:
    """A parsed PSID/RSID v1-4 header; 'header' holds the exact original bytes for round-tripping."""
    magic: bytes
    version: int
    header: bytes
    data_offset: int
    load_address: int
    init_address: int
    play_address: int
    songs: int
    start_song: int
    speed: int
    flags: int
    data: bytes
    title: str = ""
    author: str = ""
    released: str = ""


def u16be(data: bytes, offset: int) -> int:
    return struct.unpack_from(">H", data, offset)[0]


def parse_psid(data: bytes) -> PsidInfo:
    """Parse a PSID/RSID v1-4 file without modifying any byte (HVSC SID file format)."""
    if len(data) < 0x76 or data[:4] not in (b"PSID", b"RSID"):
        raise ValueError("not a PSID/RSID file")
    version = u16be(data, 0x04)
    data_offset = u16be(data, 0x06)
    if version not in (1, 2, 3, 4) or data_offset > len(data):
        raise ValueError("unsupported PSID version or out-of-range data offset")
    if version == 1 and data_offset != 0x76 or version > 1 and data_offset != 0x7C:
        raise ValueError("invalid PSID data offset for version")
    title = _cstring(data, 0x16, 0x36)
    author = _cstring(data, 0x36, 0x56)
    released = _cstring(data, 0x56, 0x76)
    flags = u16be(data, 0x76) if version >= 2 else 0
    return PsidInfo(
        data[:4], version, data[:data_offset], data_offset,
        u16be(data, 0x08), u16be(data, 0x0A), u16be(data, 0x0C),
        u16be(data, 0x0E), u16be(data, 0x10),
        struct.unpack_from(">I", data, 0x12)[0], flags,
        data[data_offset:], title, author, released,
    )


def _cstring(data: bytes, start: int, end: int) -> str:
    raw = data[start:end]
    return raw.split(b"\x00", 1)[0].decode("latin-1", errors="replace")


def build_psid(info: PsidInfo, tune_data: bytes | None = None) -> bytes:
    """Reassemble a byte-exact PSID file from its parsed header and tune data."""
    payload = info.data if tune_data is None else tune_data
    return info.header + payload


def wav_preview(tune_path: Path, out_path: Path, seconds: int = 10) -> tuple[list[int], int] | None:
    """Render a WAV preview through sidplayfp if installed; returns (samples, rate) or None."""
    player = shutil.which("sidplayfp")
    if player is None:
        return None
    result = subprocess.run([player, "-w", str(out_path), "-t", str(seconds), str(tune_path)],
                            capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"sidplayfp failed: {result.stderr.strip()}")
    samples, rate, _channels, _width = common.wav_decode(out_path)
    return samples, rate
