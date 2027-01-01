"""Phase 5 tests: byte-exact asset format round-trips, extraction, and C asset emission."""
from __future__ import annotations

import json
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT.parent))

from c64 import devices  # noqa: E402
from formats import charset, common, emit_c, links, loader, sid, sprites, screen, tap  # noqa: E402
from tools import asset_emit, extract_assets, extract_sprites, render_state  # noqa: E402

SPIKE = ROOT.parent / "spike-work" / "commando"
CAPTURE = SPIKE / ".c64-re-tools" / "local" / "capture" / "commando-arcade"
PRG = SPIKE / "commando-arcade.prg"
D64 = SPIKE / "game.d64"
CC65 = ROOT.parent / "tools" / "cc65" / "bin" / "cc65.exe"


class TestCommon(unittest.TestCase):
    def test_words_and_grid(self):
        self.assertEqual(common.word16(0x1234), b"\x34\x12")
        self.assertEqual(common.u16le(common.pack_words([0x8001, 0x00FF])), 0x8001)
        self.assertEqual(common.unpack_words(common.pack_words([1, 0xFFFF])), [1, 0xFFFF])
        self.assertEqual(common.grid(2, 2, b"\x01\x02\x03\x04"), [[1, 2], [3, 4]])
        with self.assertRaises(ValueError):
            common.unpack_words(b"\x01")
        with self.assertRaises(ValueError):
            common.grid(2, 2, b"\x01")

    def test_roundtrip_error_reports_first_byte(self):
        with self.assertRaises(common.RoundtripError) as ctx:
            common.assert_roundtrip(b"\x01\x02", b"\x01\x03", "x")
        self.assertIn("byte 1", str(ctx.exception))

    def test_png_roundtrip_and_filters(self):
        with tempfile.TemporaryDirectory() as tmp:
            rows = [[(0, 0, 0), (devices.color(4)), (255, 255, 255)], [devices.color(2), (1, 2, 3), (0, 0, 0)]]
            path = Path(tmp) / "a.png"
            common.png_encode(rows, path)
            self.assertEqual(common.png_decode(path), rows)
            # Hand-craft a Paeth-filtered PNG to verify filter 4 decoding.
            raw = bytes([0x04] + [0, 0, 0] * 3)
            payload = b"\x89PNG\r\n\x1a\n"
            for c in (b"IHDR" + struct.pack(">IIBBBBB", 3, 1, 8, 2, 0, 0, 0),
                      b"IDAT" + zlib.compress(raw), b"IEND"):
                payload += struct.pack(">I", len(c) - 4) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)
            path2 = Path(tmp) / "b.png"
            path2.write_bytes(payload)
            self.assertEqual(common.png_decode(path2), [[(0, 0, 0), (0, 0, 0), (0, 0, 0)]])

    def test_wav_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            samples = [0, 128, 255, 17]
            path = Path(tmp) / "a.wav"
            common.wav_encode(samples, 22050, path)
            self.assertEqual(common.wav_decode(path), (samples, 22050, 1, 1))
            s16 = [-32000, 0, 32767]
            path2 = Path(tmp) / "b.wav"
            common.wav_encode(s16, 44100, path2, width=2)
            self.assertEqual(common.wav_decode(path2)[0], s16)


class TestLinksAndTyped(unittest.TestCase):
    def test_linkset_and_roundtrip(self):
        data = b"\x01\x02\x03"
        ls = links.LinkSet()
        ls.add("a", "sprite", data, 0x1000)
        self.assertEqual(ls.verify(b"\x00" * 0x1000 + data), [])
        problems = ls.verify(b"\x00" * 0x1000 + b"\x00\x02\x03")
        self.assertEqual(len(problems), 1)
        self.assertTrue(problems[0].startswith("a: "))
        encoded = links.roundtrip(lambda d: d, lambda d: d, data)
        self.assertEqual(encoded, data)

    def test_record_pack_unpack(self):
        from formats.typed import Field, Record
        r = Record("test", [Field("a", "u8"), Field("b", "u16"), Field("tail", "bytes", 3)])
        item = {"a": 7, "b": 0x1234, "tail": b"abc"}
        packed = r.pack(item)
        self.assertEqual(len(packed), r.size)
        self.assertEqual(r.unpack(packed), item)
        self.assertEqual(r.pack_table([r.unpack(packed)]), packed)
        self.assertEqual(r.unpack_table(packed * 2, 2), [item, item])


class TestSprites(unittest.TestCase):
    def test_multicolor_and_hires_roundtrip(self):
        rng = random.Random(5)
        for mc in (False, True):
            for _ in range(40):
                data = bytes(rng.randrange(256) for _ in range(63))
                self.assertEqual(sprites.roundtrip_sprite(data, mc, 2, 1, 3), data)

    def test_png_export_import_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            rng = random.Random(7)
            for mc in (False, True):
                data = bytes(rng.randrange(256) for _ in range(63))
                grid = sprites.decode_sprite(data, mc, 5, 2, 7)
                path = Path(tmp) / "s.png"
                sprites.grid_to_png(grid, 5, 2, 7, path, scale=2)
                self.assertEqual(sprites.png_to_grid(path, scale=2, own=5, mc0=2, mc1=7), grid)
                self.assertEqual(sprites.encode_sprite(grid, mc), data)

    def test_capture_extraction_and_roundtrip(self):
        recs, meta = sprites.extract_capture(CAPTURE)
        self.assertEqual(recs, [])
        caps = extract_assets.discover_captures(SPIKE)
        found = 0
        for cap in caps:
            recs, meta = sprites.extract_capture(cap)
            for r in sprites.dedupe(recs, meta):
                sprites.roundtrip_sprite(bytes.fromhex(r["data"]), r["mc"], r["color"],
                                         meta["mc0"], meta["mc1"])
                found += 1
        self.assertGreater(found, 0)

    def test_extract_sprites_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            cap = next(c for c in extract_assets.discover_captures(SPIKE)
                       if sprites.extract_capture(c)[0])
            bundle, sheet = Path(tmp) / "b.json", Path(tmp) / "sheet.png"
            extract_sprites.main([str(cap), "--out", str(bundle), "--sheet", str(sheet)])
            self.assertTrue(bundle.is_file())
            self.assertTrue(sheet.is_file())


class TestCharsetScreenSid(unittest.TestCase):
    def test_charset_hires_and_multicolor(self):
        rng = random.Random(11)
        data = bytes(rng.randrange(256) for _ in range(256 * 8))
        self.assertEqual(charset.roundtrip_charset(data, mc=False), data)
        self.assertEqual(charset.roundtrip_charset(data, mc=True), data)

    def test_charset_sheet_and_capture(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, info = charset.extract_from_capture(CAPTURE, count=256)
            self.assertEqual(len(data), 2048)
            self.assertEqual(charset.roundtrip_charset(data), data)
            path = Path(tmp) / "sheet.png"
            charset.export_sheet(charset.decode_tiles(data), path, own=1, mc0=0, mc1=0)
            self.assertEqual(len(common.png_decode(path)), 16 * 8)
            self.assertEqual(charset.decode_d018(sprites.load_capture(CAPTURE)[0])["d018"],
                             info["d018"])

    def test_screen_roundtrip_and_png(self):
        with tempfile.TemporaryDirectory() as tmp:
            cells = bytes(i % 256 for i in range(1000))
            colors = bytes(i % 16 for i in range(1000))
            c1, c2 = screen.roundtrip_screen(cells, colors)
            self.assertEqual((c1, c2), (cells, colors))
            scr = screen.Screen(cells=list(cells), colors=list(colors))
            path = Path(tmp) / "screen.png"
            screen.export_png(scr, path)
            pixels = screen.import_png(path)
            self.assertEqual(len(pixels), 25)
            self.assertEqual(pixels[0][0], devices.color(0))

    def test_sid_stream_and_psid(self):
        with tempfile.TemporaryDirectory() as tmp:
            stream = sid.RegisterStream([sid.Event(3, 0xD400, 0x21), sid.Event(10, 0xD412, 0xFF)])
            encoded = stream.roundtrip()
            self.assertEqual(len(encoded), 2 * sid.EVENT_SIZE)
            txt = Path(tmp) / "events.txt"
            sid.export_text(stream, txt)
            self.assertEqual(sid.import_text(txt).events, stream.events)
            vic, memory, color = sprites.load_capture(CAPTURE)
            dump = bytes.fromhex(json.loads((CAPTURE / "entry_state.json").read_text())["io"]["sid"]["bytes"])
            self.assertEqual(sid.from_register_dump(dump).events, [])  # silent SID snapshot
            header = bytearray(0x7C)
            header[0:4] = b"PSID"
            header[4:6] = struct.pack(">H", 2)
            header[6:8] = struct.pack(">H", 0x7C)
            struct.pack_into(">H", header, 0x08, 0x0800)
            struct.pack_into(">H", header, 0x0E, 1)
            struct.pack_into(">I", header, 0x12, 0x00010001)
            header[0x16:0x36] = b"Title\x00".ljust(32, b"\x00")
            payload = bytes(range(10))
            psid = bytes(header) + payload
            info = sid.parse_psid(psid)
            self.assertEqual(info.title, "Title")
            self.assertEqual(sid.build_psid(info), psid)
            self.assertEqual(sid.parse_psid(psid).data, payload)


class TestLoader(unittest.TestCase):
    def test_d64_directory_and_byte_exact_prg(self):
        with open(D64, "rb") as f:
            data = f.read()
        entries = loader.parse_d64_directory(data)
        self.assertEqual(len(entries), 20)
        self.assertEqual(entries[0].name, "COMMANDO-ARCADE-")
        self.assertEqual(entries[0].blocks, 37)
        extracted = loader.extract_d64(data, "COMMANDO-ARCADE-")["COMMANDO-ARCADE-"]
        self.assertEqual(extracted, PRG.read_bytes())
        with self.assertRaises(ValueError):
            loader.d64_offset(data, 0, 0)

    def test_prg_t64_crt_g64(self):
        with tempfile.TemporaryDirectory() as tmp:
            prg = common.word16(0x0801) + b"\x00\x01\x02"
            seg = loader.load_prg(prg)
            self.assertEqual((seg.address, seg.data, seg.end), (0x0801, b"\x00\x01\x02", 0x0803))
            t64 = bytearray(0x60)
            t64[0x28:0x28 + 19] = b"C64 tape image file"
            entry = bytearray(32)
            entry[0] = 0x01
            entry[1:25] = b"NAME".ljust(24, b"\x00")
            struct.pack_into("<I", entry, 24, 0x0801)
            struct.pack_into("<I", entry, 28, 0x0803)
            t64.extend(entry)
            t64.extend(b"\xaa\xbb")
            tape = loader.parse_t64(bytes(t64))
            self.assertEqual(tape["entries"][0]["name"], "NAME")
            crt = bytearray(64)
            crt[0:16] = b"C64 CARTRIDGE   "
            struct.pack_into(">I", crt, 0x10, 64)
            chip = bytearray(20) + b"\x11\x22\x33\x44"
            chip[0:8] = b"C64 CHIP"
            struct.pack_into(">I", chip, 8, 24)
            struct.pack_into(">H", chip, 12, 0x0001)
            struct.pack_into(">H", chip, 18, 4)
            cart = loader.parse_crt(bytes(crt + chip))
            self.assertEqual(cart["chips"][0].data, b"\x11\x22\x33\x44")
            g64 = bytearray(12 + 16)
            g64[0:8] = b"GCR-1541"
            g64[9] = 2
            struct.pack_into("<H", g64, 0x0A, 7928)
            struct.pack_into("<II", g64, 0x0C, 10, 100)
            struct.pack_into("<II", g64, 0x14, 3, 0)
            parsed = loader.parse_g64(bytes(g64))
            self.assertEqual(parsed["offsets"], [10, 100])
            self.assertEqual(parsed["speed_zones"], [3, 0])
            # TAP v0/v1 raw pulse streams round-trip byte-exactly.
            pulses = bytes([0x30, 0x22, 0x42, 0x00, 0x10, 0x0B, 0x00, 0x30])
            tap0 = tap.build_tap(0, pulses)
            parsed0 = tap.parse_tap(tap0)
            self.assertEqual(parsed0.encode(), tap0)
            self.assertEqual(parsed0.pulse_cycles(), [384, 272, 528, 2048, 128, 88, 2048, 384])
            tap1 = tap.build_tap(1, pulses)
            parsed1 = tap.parse_tap(tap1)
            self.assertEqual(parsed1.encode(), tap1)
            self.assertEqual(parsed1.pulse_cycles(), [384, 272, 528, 2832, 384])
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "sample.tap"
                path.write_bytes(tap1)
                self.assertEqual(loader.load_image(path)["raw_tape"].encode(), tap1)

    def test_t64_vice_layout(self):
        # VICE/C64S T64 header at 0x00, directory at 0x40, payload at the recorded offset.
        header = bytearray(0x40)
        header[0:19] = b"C64 tape image file"
        struct.pack_into("<H", header, 0x20, 0x0100)
        struct.pack_into("<H", header, 0x22, 1)
        struct.pack_into("<H", header, 0x24, 1)
        header[0x28:0x40] = b"ASS PRESENTS:".ljust(24, b" ")
        entry = bytearray(32)
        entry[0] = 1
        entry[1] = 0x82
        payload = b"\x9e\x32\x30\x35\x39\x00"
        struct.pack_into("<HH", entry, 2, 0x080B, 0x080B + len(payload))
        struct.pack_into("<I", entry, 8, 0x60)
        entry[16:32] = b"BUBBLE BOBBLE+  "
        data = bytes(header + entry + payload)
        tape = loader.parse_t64(data)
        self.assertEqual(tape["layout"], "vice")
        self.assertEqual(tape["data_start"], 0x60)
        self.assertEqual(tape["entries"][0]["name"], "BUBBLE BOBBLE+")
        self.assertEqual(loader.extract_t64_prg(data, tape["entries"][0]),
                         common.word16(0x080B) + payload)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bubblebo.t64"
            path.write_bytes(data)
            self.assertEqual(loader.load_image(path)["tape"]["layout"], "vice")

    @staticmethod
    def _kernal_frame(value: int) -> list[int]:
        bits = [(value >> i) & 1 for i in range(8)]
        bits.append(1 - (sum(bits) & 1))  # odd parity over the 9 bits
        cycles = [tap.KERNAL_LONG, tap.KERNAL_MEDIUM]
        for bit in bits:
            cycles.extend([tap.KERNAL_SHORT, tap.KERNAL_MEDIUM] if bit == 0
                          else [tap.KERNAL_MEDIUM, tap.KERNAL_SHORT])
        return cycles

    @staticmethod
    def _turbo_bits(data: bytes) -> list[int]:
        """Encode bytes as one pulse per bit (272 for 0, 528 for 1), LSB first."""
        out: list[int] = []
        for byte in data:
            for k in range(8):
                out.append(tap.KERNAL_MEDIUM if (byte >> k) & 1 else 272)
        return out

    @staticmethod
    def _encode_pulses(cycles: list[int]) -> bytes:
        out = bytearray()
        for cycle in cycles:
            if cycle > 2040:
                out.extend((0, cycle & 0xFF, (cycle >> 8) & 0xFF, (cycle >> 16) & 0xFF))
            else:
                out.append(cycle // 8)
        return bytes(out)

    def test_kernal_and_turbo_pulse_decoding(self):
        # A KERNAL block followed by a v1 gap and two custom turbo segments.
        block = self._kernal_frame(0x89) + self._kernal_frame(0x03)
        block += [tap.KERNAL_LONG, tap.KERNAL_SHORT]
        leader = [272] * 16
        gap_value = 320000
        payload_a = b"\x50\x00\x90" + bytes(range(16))
        payload_b = b"\xdd\x03\xdd\x11\x22"
        sync = bytes([tap.TURBO_SYNC_BYTE] * 96) + tap.TURBO_MARKER
        seg_a = self._turbo_bits(sync + payload_a)
        seg_b = self._turbo_bits(sync + payload_b)
        pulses = leader + block + [gap_value] + [272] * 16 + [gap_value] + seg_a + [gap_value] + seg_b
        image = tap.parse_tap(tap.build_tap(1, self._encode_pulses(pulses)))
        self.assertEqual(image.pulse_cycles(), leader + block + [gap_value] + [272] * 16
                         + [gap_value] + seg_a + [gap_value] + seg_b)
        decoded = tap.decode_kernal_bytes(image.pulse_cycles(), len(leader))
        self.assertEqual([b.value for b in decoded], [0x89, 0x03])
        self.assertTrue(all(b.parity_ok for b in decoded))
        segments = tap.decode_turbo_segments(image)
        self.assertEqual(len(segments), 2)
        self.assertEqual([s.payload for s in segments], [payload_a, payload_b])
        self.assertEqual([s.data for s in segments], [payload_a[3:], payload_b[3:]])
        self.assertEqual([s.gap_cycles for s in segments], [gap_value, 0])
        self.assertTrue(all(len(s.sha256) == 64 for s in segments))
        import hashlib
        self.assertEqual(segments[0].sha256, hashlib.sha256(payload_a).hexdigest())
        self.assertEqual(segments[1].phase, 0)
        self.assertEqual(segments[0].sync_bytes, 96)
        self.assertEqual(segments[1].sync_byte, tap.TURBO_SYNC_BYTE)


class TestAssetEmission(unittest.TestCase):
    def test_full_extraction_and_c_compile(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "assets"
            result = extract_assets.extract(SPIKE, out, [CAPTURE])
            self.assertGreater(result["count"], 0)
            manifest = json.loads((out / "manifest.json").read_text())
            self.assertEqual(manifest["count"], result["count"])
            self.assertTrue(all(len(a["sha256"]) == 64 for a in manifest["assets"]))
            self.assertTrue((out / "assets.h").is_file())
            self.assertTrue((out / "assets.c").is_file())
            self.assertTrue(list((out / "png").glob("*.png")))
            # C sources compile cleanly under a native C11 compiler.
            cc = shutil.which("gcc") or shutil.which("clang")
            if cc:
                build = subprocess.run([cc, "-std=c11", "-Wall", "-Wextra", "-fsyntax-only",
                                        str(out / "assets.c")], capture_output=True, text=True)
                self.assertEqual(build.returncode, 0, build.stderr)
            if CC65.is_file():
                proc = subprocess.run([str(CC65), "-t", "c64", "-O", str(out / "assets.c"),
                                       "-o", str(out / "assets.o")], capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(proc.stderr, "")
            # Re-emitting from the bundle reproduces the same C arrays.
            bundle = out / "extraction.json"
            before = (out / "assets.c").read_bytes()
            asset_emit.main([str(bundle), "--out", str(out)])
            self.assertEqual((out / "assets.c").read_bytes(), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
