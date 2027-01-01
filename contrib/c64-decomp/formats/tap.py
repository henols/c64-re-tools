"""
Name:        tap.py
Description: C64 raw tape (TAP) container parser, byte-exact encoder and pulse decoders
              (Phase 8 format module). Handles C64-TAPE-RAW v0/v1 pulse streams including
              v1 24-bit overflow pulses, the KERNAL pulse-pair byte framing and custom
              turbo-loader pulse segments (sync leader + ED 00 marker + payload).
Phase:       8 (new game shapes / format modules).
"""
from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass

SIGNATURE = b"C64-TAPE-RAW"
HEADER_SIZE = 20

# KERNAL pulse classes (C64 CPU cycles): short 384, medium 528, long 688.
KERNAL_SHORT = 384
KERNAL_MEDIUM = 528
KERNAL_LONG = 688
# Custom turbo loaders use two shorter pulse classes and one pulse per bit.
TURBO_THRESHOLD = 400       # cycles separating the two pulse classes
TURBO_GAP = 10000           # cycles above this are tape gaps, not data pulses
TURBO_SYNC_BYTE = 0xE3      # sync leader byte at the tape's pulse phase
TURBO_MARKER = b"\xED\x00"  # end-of-sync marker preceding each payload
TURBO_HEADER = 3            # bytes between the marker and the block data
TURBO_MIN_SYNC = 8          # minimum sync bytes for a valid turbo segment


@dataclass(frozen=True)
class TapHeader:
    version: int
    platform: int
    video: int
    reserved: int
    declared_size: int


@dataclass(frozen=True)
class TapImage:
    header: TapHeader
    pulses: bytes
    overflow_cycles: dict[int, int]

    def pulse_cycles(self, version: int | None = None) -> list[int]:
        """Pulse durations in C64 CPU cycles (v0: byte*8, v1: 24-bit value after $00)."""
        version = self.header.version if version is None else version
        cycles, at = [], 0
        while at < len(self.pulses):
            byte = self.pulses[at]
            at += 1
            if byte == 0 and version >= 1:
                if at + 3 > len(self.pulses):
                    raise ValueError("truncated v1 overflow pulse")
                cycles.append(self.overflow_cycles.get(at - 1,
                                                      self.pulses[at] | (self.pulses[at + 1] << 8)
                                                      | self.pulses[at + 2] << 16))
                at += 3
            else:
                cycles.append(byte * 8 if byte else 2048)
        return cycles

    def encode(self) -> bytes:
        """Rebuild the exact original TAP file (header + pulse bytes)."""
        return (SIGNATURE + bytes([self.header.version, self.header.platform,
                                   self.header.video, self.header.reserved])
                + struct.pack("<I", self.header.declared_size) + self.pulses)


def parse_tap(data: bytes) -> TapImage:
    """Parse a C64-TAPE-RAW image without discarding a single pulse byte."""
    if len(data) < HEADER_SIZE or data[:12] != SIGNATURE:
        raise ValueError("not a C64-TAPE-RAW tape image")
    version, platform, video, reserved = data[12:16]
    if version not in (0, 1):
        raise ValueError(f"unsupported TAP version {version}")
    declared = struct.unpack_from("<I", data, 16)[0]
    pulses = data[HEADER_SIZE:]
    if declared != len(pulses):
        raise ValueError(f"TAP declared size {declared} does not match payload {len(pulses)}")
    overflow: dict[int, int] = {}
    if version >= 1:
        at = 0
        while at < len(pulses):
            if pulses[at] == 0:
                if at + 3 >= len(pulses):
                    raise ValueError("truncated v1 overflow pulse")
                overflow[at] = pulses[at + 1] | (pulses[at + 2] << 8) | (pulses[at + 3] << 16)
                at += 4
            else:
                at += 1
    return TapImage(TapHeader(version, platform, video, reserved, declared), pulses, overflow)


def build_tap(version: int, pulses: bytes, platform: int = 0, video: int = 0,
              reserved: int = 0) -> bytes:
    """Build a C64-TAPE-RAW image from a pulse byte stream."""
    if version not in (0, 1):
        raise ValueError(f"unsupported TAP version {version}")
    return (SIGNATURE + bytes([version, platform, video, reserved])
            + struct.pack("<I", len(pulses)) + pulses)


@dataclass(frozen=True)
class TapKernalByte:
    value: int
    start_pulse: int    # pulse index of this byte's long+medium marker
    parity_ok: bool


def decode_kernal_bytes(cycles: list[int], start: int = 0,
                        end: int | None = None) -> list[TapKernalByte]:
    """Decode KERNAL pulse-pair byte frames (long+medium start, 9 data/parity pairs).

    Stops at the first malformed pair or the long+short end marker, so callers can
    walk a known block range without interpreting leader pulses as data.
    """
    stop = len(cycles) if end is None else min(end, len(cycles))
    at, out = start, []
    while at + 20 <= stop:
        marker_at = at
        a, b = cycles[at], cycles[at + 1]
        if a != KERNAL_LONG:
            break
        if b == KERNAL_SHORT:       # long + short: end-of-data marker
            break
        if b != KERNAL_MEDIUM:
            break
        at += 2
        bits: list[int] = []
        valid = True
        for _ in range(9):
            p, q = cycles[at], cycles[at + 1]
            if p == KERNAL_SHORT and q == KERNAL_MEDIUM:
                bits.append(0)
            elif p == KERNAL_MEDIUM and q == KERNAL_SHORT:
                bits.append(1)
            else:
                valid = False
                break
            at += 2
        if not valid:
            break
        out.append(TapKernalByte(sum(bit << i for i, bit in enumerate(bits[:8])),
                                 marker_at, sum(bits) % 2 == 1))
    return out


@dataclass(frozen=True)
class TapTurboSegment:
    start_pulse: int
    end_pulse: int
    gap_cycles: int
    phase: int
    sync_byte: int
    sync_bytes: int
    header: bytes       # TURBO_HEADER bytes following the ED 00 marker
    payload: bytes      # marker-excluded bytes of the segment (header + data)
    sha256: str

    @property
    def data(self) -> bytes:
        """Segment data excluding the leading header bytes."""
        return self.payload[TURBO_HEADER:]


def _turbo_start(cycles: list[int], threshold: int, gap: int) -> int | None:
    """First tape gap followed by a run of only the two turbo pulse classes."""
    cuts = [i for i, c in enumerate(cycles) if c >= gap]
    for idx, cut in enumerate(cuts):
        a = cut + 1
        b = cuts[idx + 1] if idx + 1 < len(cuts) else len(cycles)
        run = [c for c in cycles[a:b] if c < gap]
        classes = set(run)
        if len(run) < 16 or len(classes) != 2:
            continue
        if min(classes) <= threshold < max(classes) < gap:
            return a
    return None


def decode_turbo_segments(image: TapImage, threshold: int = TURBO_THRESHOLD,
                          gap: int = TURBO_GAP, sync_byte: int = TURBO_SYNC_BYTE,
                          min_sync: int = TURBO_MIN_SYNC) -> list[TapTurboSegment]:
    """Decode custom turbo-loader segments from a TAP pulse stream.

    The stream is split at long tape gaps; each gap-separated run is aligned by trying
    all 8 pulse phases and picking the longest identical sync-byte leader immediately
    followed by the ED 00 marker. Payload SHA-256 gives byte-exact provenance without
    shipping game bytes with the core.
    """
    cycles = image.pulse_cycles()
    start = _turbo_start(cycles, threshold, gap)
    if start is None:
        return []
    cuts = [i for i, c in enumerate(cycles) if c >= gap and i >= start]
    starts = [start] + [c + 1 for c in cuts]
    ends = cuts + [len(cycles)]
    segments: list[TapTurboSegment] = []
    for a, b in zip(starts, ends):
        pulses = [c for c in cycles[a:b] if c < gap]
        if len(pulses) < 8 * (min_sync + 2 + TURBO_HEADER):
            continue
        candidates = []
        for phase in range(8):
            bits = [1 if p > threshold else 0 for p in pulses]
            data = bytes(sum(bits[i + k] << k for k in range(8))
                         for i in range(phase, len(bits) - 7, 8))
            leader = 0
            while leader < len(data) and data[leader] == sync_byte:
                leader += 1
            if leader < min_sync or data[leader:leader + 2] != TURBO_MARKER:
                continue
            candidates.append((leader, phase, data))
        if not candidates:
            continue
        leader, phase, data = max(candidates, key=lambda c: (c[0], -c[1]))
        payload = data[leader + len(TURBO_MARKER):]
        segments.append(TapTurboSegment(
            start_pulse=a, end_pulse=b,
            gap_cycles=cycles[b] if b < len(cycles) else 0,
            phase=phase, sync_byte=sync_byte, sync_bytes=leader,
            header=payload[:TURBO_HEADER], payload=payload,
            sha256=hashlib.sha256(payload).hexdigest(),
        ))
    return segments
