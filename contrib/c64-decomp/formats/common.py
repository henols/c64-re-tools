"""
Name:        common.py
Description: shared asset-format helpers: 16-bit LE words, byte grids, C64 palette, hashing,
             byte-exact round-trip assertions, and pure-stdlib PNG/WAV encode/decode. formats/ is a
             namespace package (no __init__.py), so a game's tools/formats/ adds its own formats.
Phase:       5 (asset formats, extraction and C emission).
"""
from __future__ import annotations

import hashlib
import struct
import zlib
import wave

from c64 import devices


class RoundtripError(AssertionError):
    """A format's decode/encode cycle did not reproduce the original bytes."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def crc32(data: bytes) -> str:
    return f"{zlib.crc32(data) & 0xFFFFFFFF:08x}"


def word16(value: int) -> bytes:
    """One 16-bit little-endian word."""
    return struct.pack("<H", value & 0xFFFF)


def u16le(data: bytes, offset: int = 0) -> int:
    return struct.unpack_from("<H", data, offset)[0]


def pack_words(words) -> bytes:
    return b"".join(word16(word) for word in words)


def unpack_words(data: bytes) -> list[int]:
    if len(data) % 2:
        raise ValueError("word data has an odd length")
    return list(struct.unpack(f"<{len(data) // 2}H", data))


def grid(width: int, height: int, data: bytes, stride: int | None = None):
    """A height x width grid of bytes, rows in memory order."""
    stride = width if stride is None else stride
    if len(data) < height * stride:
        raise ValueError(f"grid {width}x{height} stride {stride} needs {height * stride} bytes, got {len(data)}")
    return [list(data[row * stride:row * stride + width]) for row in range(height)]


def palette(index: int) -> tuple[int, int, int]:
    return devices.color(index)


def assert_roundtrip(original: bytes, restored: bytes, label: str = "asset") -> bytes:
    """Refuse to accept a format that does not reproduce every byte exactly."""
    if original != restored:
        first = next((i for i, (a, b) in enumerate(zip(original, restored)) if a != b), min(len(original), len(restored)))
        raise RoundtripError(f"{label}: round-trip differs at byte {first}: "
                             f"{len(original)} bytes original, {len(restored)} bytes restored, "
                             f"sha256 {sha256(original)} vs {sha256(restored)}")
    return restored


def png_encode(rows, path) -> None:
    """Write an RGB PNG from a list of rows of (r, g, b) tuples, using only the stdlib."""
    height = len(rows)
    width = len(rows[0]) if height else 0
    raw = b"".join(b"\x00" + b"".join(bytes(rgb) for rgb in row) for row in rows)
    data = zlib.compress(raw, 9)
    chunks = [b"IHDR" + struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0), b"IDAT" + data, b"IEND"]
    payload = b"\x89PNG\r\n\x1a\n" + b"".join(
        struct.pack(">I", len(chunk) - 4) + chunk + struct.pack(">I", zlib.crc32(chunk) & 0xFFFFFFFF)
        for chunk in chunks)
    with open(path, "wb") as handle:
        handle.write(payload)


def png_decode(path) -> list[list[tuple[int, int, int]]]:
    """Read a non-interlaced 8-bit RGB PNG (colour type 2), returning rows of RGB tuples."""
    payload = open(path, "rb").read()
    if payload[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    pos, width, height, depth, ctype = 8, 0, 0, 0, 0
    idat = []
    while pos < len(payload):
        length = struct.unpack_from(">I", payload, pos)[0]
        kind = payload[pos + 4:pos + 8]
        body = payload[pos + 8:pos + 8 + length]
        crc = struct.unpack_from(">I", payload, pos + 8 + length)[0]
        if zlib.crc32(kind + body) & 0xFFFFFFFF != crc:
            raise ValueError(f"PNG CRC mismatch in {kind!r}")
        if kind == b"IHDR":
            width, height, depth, ctype = struct.unpack_from(">IIBB", body, 0)
            if depth != 8 or ctype != 2:
                raise ValueError("only 8-bit RGB PNGs are supported")
        elif kind == b"IDAT":
            idat.append(body)
        elif kind == b"IEND":
            break
        pos += 12 + length
    raw = zlib.decompress(b"".join(idat))
    stride = width * 3
    rows, prev = [], bytearray(stride)
    for y in range(height):
        at = y * (stride + 1)
        filt = raw[at]
        line = bytearray(raw[at + 1:at + 1 + stride])
        if filt == 0:
            pass
        elif filt == 1:
            for i in range(3, stride):
                line[i] = (line[i] + line[i - 3]) & 0xFF
        elif filt == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif filt == 3:
            for i in range(stride):
                left = line[i - 3] if i >= 3 else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif filt == 4:
            for i in range(stride):
                up = prev[i]
                left = line[i - 3] if i >= 3 else 0
                ul = prev[i - 3] if i >= 3 else 0
                p = left + up - ul
                pa, pb, pc = abs(p - left), abs(p - up), abs(p - ul)
                pred = left if pa <= pb and pa <= pc else (up if pb <= pc else ul)
                line[i] = (line[i] + pred) & 0xFF
        else:
            raise ValueError(f"unknown PNG filter {filt}")
        rows.append([tuple(line[x:x + 3]) for x in range(0, stride, 3)])
        prev = line
    return rows


def wav_encode(samples, rate: int, path, width: int = 1) -> None:
    """Write a mono 8-bit (width 1) or 16-bit signed (width 2) PCM WAV from integer samples."""
    if width == 1:
        fmt, payload = 1, bytes(s & 0xFF for s in samples)
    else:
        fmt = 1
        payload = b"".join(struct.pack("<h", ((int(s) + 32768) % 65536) - 32768) for s in samples)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(width)
        handle.setframerate(rate)
        handle.writeframes(payload)


def wav_decode(path) -> tuple[list[int], int, int, int]:
    """Read a mono PCM WAV -> (samples, rate, channels, sample width)."""
    with wave.open(str(path), "rb") as handle:
        channels, width, rate = handle.getnchannels(), handle.getsampwidth(), handle.getframerate()
        raw = handle.readframes(handle.getnframes())
    if channels != 1:
        raise ValueError("only mono WAVs are supported")
    if width == 1:
        samples = list(raw)
    elif width == 2:
        samples = list(struct.unpack(f"<{len(raw) // 2}h", raw))
    else:
        raise ValueError("only 8- and 16-bit WAVs are supported")
    return samples, rate, channels, width
