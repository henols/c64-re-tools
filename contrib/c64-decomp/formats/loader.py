"""
Name:        loader.py
Description: program loaders for C64 disks and cartridges: PRG, D64 (1541 sector chains and
             directory), T64 (tape directory and data blocks), TAP (raw tape pulses), CRT (cartridge ROM blocks) and G64
             (track offset table; GCR sector decoding delegated to VICE c1541). Produces Segments
             with load addresses and byte-exact extracted files.
Phase:       5 (asset formats).
"""
from __future__ import annotations

import struct
from dataclasses import dataclass
from pathlib import Path

from formats import common

SECTOR_BYTES = 256
D64_TRACKS = [21] * 17 + [19] * 7 + [18] * 6 + [17] * 5      # 683 sectors, 174848 bytes
DIR_TRACK = 18


@dataclass(frozen=True)
class Segment:
    """A byte block with its C64 load address (None when the container does not specify one)."""
    address: int | None
    data: bytes

    @property
    def end(self) -> int | None:
        return None if self.address is None else self.address + len(self.data) - 1


@dataclass(frozen=True)
class DirectoryEntry:
    name: str
    kind: str
    track: int
    sector: int
    blocks: int
    locked: bool = False
    closed: bool = True


def load_prg(data: bytes) -> Segment:
    if len(data) < 2:
        raise ValueError("PRG is shorter than its 2-byte load address")
    return Segment(common.u16le(data), data[2:])


def d64_offset(data: bytes, track: int, sector: int) -> int:
    if not 1 <= track <= len(D64_TRACKS) or not 0 <= sector < D64_TRACKS[track - 1]:
        raise ValueError(f"no D64 track {track} sector {sector}")
    return (sum(D64_TRACKS[:track - 1]) + sector) * SECTOR_BYTES


def d64_sector(data: bytes, track: int, sector: int) -> bytes:
    at = d64_offset(data, track, sector)
    return data[at:at + SECTOR_BYTES]


def parse_d64_directory(data: bytes) -> list[DirectoryEntry]:
    """Follow the track 18 directory chain and parse its 32-byte entries."""
    kinds = {1: "SEQ", 2: "PRG", 3: "USR", 4: "REL", 5: "DEL"}
    header = d64_sector(data, DIR_TRACK, 0)
    link = (header[0], header[1]) if header[0] else (DIR_TRACK, 1)
    entries, seen = [], set()
    track, sector = link
    while (track, sector) not in seen and track:
        seen.add((track, sector))
        block = d64_sector(data, track, sector)
        # Every directory sector starts with a 2-byte chain link, then 32-byte entries.
        for at in range(2, len(block) - 30, 32):
            entry = block[at:at + 32]
            if len(entry) < 32:
                continue
            file_type = entry[0]
            kind = file_type & 0x0F
            if kind == 0 or kind not in kinds:
                continue
            name = entry[3:19].rstrip(b"\xa0").decode("latin-1", errors="replace").strip("\x00")
            length = entry[28] | (entry[29] << 8)
            entries.append(DirectoryEntry(
                name=name, kind=kinds[kind], track=entry[1], sector=entry[2], blocks=length,
                locked=bool(file_type & 0x40), closed=bool(file_type & 0x80),
            ))
        first = False
        track, sector = block[0], block[1]
    return entries


def extract_d64_file(data: bytes, entry: DirectoryEntry) -> bytes:
    """Follow the file's sector chain: link at +0/+1, payload 254 bytes from +2."""
    out = bytearray()
    seen, track, sector = set(), entry.track, entry.sector
    while (track, sector) not in seen and track:
        seen.add((track, sector))
        block = d64_sector(data, track, sector)
        nxt, used = block[0], block[1]
        # On the final sector (link 0), byte 1 is the index of the file's last byte.
        out += block[2:] if nxt else block[2:used + 1]
        if not nxt:
            return bytes(out)
        track, sector = nxt, used
    raise ValueError(f"D64 chain did not terminate for {entry.name}")


def extract_d64(data: bytes, name: str | None = None) -> dict[str, bytes]:
    """All PRG files in a D64 (or one by name), with their load-address prefix intact."""
    files = {}
    for entry in parse_d64_directory(data):
        if entry.kind != "PRG" or not entry.closed:
            continue
        if name is not None and entry.name != name:
            continue
        files[entry.name] = extract_d64_file(data, entry)
    return files


T64_MAGIC = b"C64 tape image file"


def parse_t64(data: bytes) -> dict:
    """A T64 tape image: VICE/C64S header at 0x00, or the legacy 0x28-header variant."""
    if len(data) < 0x60 or T64_MAGIC not in (data[0x28:0x28 + 19], data[:19]):
        raise ValueError("not a T64 tape image")
    if data[:19] == T64_MAGIC:
        return _parse_t64_vice(data)
    entries = []
    for at in range(0x60, len(data) - 31, 32):
        raw = data[at:at + 32]
        if raw[0] not in (1, 2, 3) or raw[:2] in (b"\x00\x00", b"\xff\xff"):
            break
        start = struct.unpack_from("<I", raw, 24)[0]
        end = struct.unpack_from("<I", raw, 28)[0]
        entries.append({"name": raw[1:24].rstrip(b"\x00").decode("latin-1", errors="replace"),
                        "type": raw[0], "start": start, "end": end, "offset": at + 32,
                        "layout": "legacy"})
    return {"entries": entries, "data_start": 0x60 + 32 * len(entries), "layout": "legacy"}


def _parse_t64_vice(data: bytes) -> dict:
    """VICE/C64S T64: 64-byte header at 0x00, 32-byte directory entries at 0x40.

    Each entry stores a little-endian start/end address pair (+2/+4, end exclusive),
    a file data offset (+8) and a 16-byte PETSCII name (+16). The file payload omits
    the load address; reconstruct it with ``extract_t64_prg``.
    """
    max_entries = struct.unpack_from("<H", data, 0x22)[0]
    used_entries = struct.unpack_from("<H", data, 0x24)[0]
    count = max_entries or used_entries or 1
    entries = []
    for index in range(min(count, (len(data) - 0x40) // 32)):
        at = 0x40 + index * 32
        raw = data[at:at + 32]
        if raw[0] not in (1, 2, 3, 4, 5):
            continue
        start, end = struct.unpack_from("<HH", raw, 2)
        offset = struct.unpack_from("<I", raw, 8)[0]
        entries.append({"name": raw[16:32].rstrip(b"\x00").decode("latin-1", errors="replace").strip(),
                        "type": raw[0], "cbm_type": raw[1], "start": start, "end": end,
                        "offset": offset, "layout": "vice"})
    return {"entries": entries,
            "data_start": min((e["offset"] for e in entries), default=0x40 + 32 * count),
            "layout": "vice"}


def extract_t64_prg(data: bytes, entry: dict) -> bytes:
    """Rebuild a byte-exact PRG (load address + payload) for a parsed T64 entry."""
    if entry.get("layout") == "vice":
        length = entry["end"] - entry["start"]
        payload = data[entry["offset"]:entry["offset"] + length]
        return struct.pack("<H", entry["start"]) + payload
    return data[entry["offset"]:]


@dataclass(frozen=True)
class CrtChip:
    kind: int
    bank: int
    address: int
    data: bytes


def parse_crt(data: bytes) -> dict:
    """A C64 .crt cartridge: header plus 'C64 CHIP' ROM blocks."""
    if len(data) < 64 or data[:16] != b"C64 CARTRIDGE   ":
        raise ValueError("not a C64 CRT cartridge")
    header_size = struct.unpack_from(">I", data, 0x10)[0]
    chips, at = [], header_size
    while at + 20 <= len(data):
        if data[at:at + 8] != b"C64 CHIP":
            break
        length = struct.unpack_from(">I", data, at + 8)[0]
        kind = struct.unpack_from(">H", data, at + 12)[0]
        bank = struct.unpack_from(">H", data, at + 14)[0]
        address = struct.unpack_from(">H", data, at + 16)[0]
        size = struct.unpack_from(">H", data, at + 18)[0]
        end = at + length
        if end > len(data):
            raise ValueError("CRT chip extends past the file")
        chips.append(CrtChip(kind, bank, address, data[at + 20:end]))
        at = end
    return {"version": struct.unpack_from(">H", data, 0x14)[0],
            "type": struct.unpack_from(">H", data, 0x18)[0],
            "name": data[0x1A:0x3A].decode("latin-1", errors="replace").rstrip("\x00"),
            "chips": chips}


def parse_g64(data: bytes) -> dict:
    """A G64 disk's header and half-track offset table (GCR decoding is via VICE c1541)."""
    if len(data) < 12 or data[:8] != b"GCR-1541":
        raise ValueError("not a G64 image")
    tracks = data[0x09]
    if len(data) < 12 + 8 * tracks:
        raise ValueError("G64 track tables extend past the file")
    offsets = list(struct.unpack_from(f"<{tracks}I", data, 0x0C))
    speeds = list(struct.unpack_from(f"<{tracks}I", data, 0x0C + 4 * tracks))
    return {"version": data[0x08], "tracks": tracks, "max_track_size": common.u16le(data, 0x0A),
            "offsets": offsets, "speed_zones": speeds, "size": len(data)}


def load_image(path: Path) -> dict:
    """Dispatch by extension, returning segments or the container's parsed structure."""
    suffix = path.suffix.lower()
    data = path.read_bytes()
    if suffix == ".prg":
        return {"segments": [load_prg(data)]}
    if suffix == ".d64":
        return {"files": extract_d64(data), "directory": parse_d64_directory(data)}
    if suffix == ".t64":
        return {"tape": parse_t64(data)}
    if suffix == ".tap":
        from formats import tap
        return {"raw_tape": tap.parse_tap(data)}
    if suffix == ".crt":
        return {"cartridge": parse_crt(data)}
    if suffix == ".g64":
        return {"gcr": parse_g64(data)}
    raise ValueError(f"unsupported image type {suffix}")
