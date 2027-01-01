"""
Name:        compare_with_vice.py
Description: the opcode oracle: checks 6510/disassembler.py against VICE's monitor disassembler
             (c64_disassemble through the c64-re-tools Host Runtime) at every opcode and at every
             even offset of real programs, illegal opcodes included — the mirror of arcade-decomp's
             konami/reference/compare_m68k_with_mame.py.
Usage:       python -m 6510.compare_with_vice [--program FILE ...] [--opcode-image] [--json OUT]
             python -m 6510.compare_with_vice --self-test
Phase:       1.
"""
from __future__ import annotations

import argparse
import importlib
import json
import re
import sys
from dataclasses import dataclass

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent.parent))

from c64 import host_client  # noqa: E402

disassembler = importlib.import_module("6510.disassembler")

BASE_ADDRESS = 0x0400          # RAM in every VIC bank, always visible in the CPU view
OPERAND_BYTES = (0x12, 0x34)   # deterministic operand bytes for the opcode image
MAX_WRITE = 4096               # host protocol limit for memoryWrite
HEX_FIX = re.compile(r"\$([0-9A-Fa-f]{2,4})")

# VICE and ACME/c64-re-tools spell a few illegal opcodes differently. These aliases are recorded
# in the report (not hidden): the decoder's mnemonics follow c64-re-tools' src/opcodes.ts, while
# VICE's monitor uses its own names and ".byte $xx" for JAM.
VICE_ALIASES = {"NOOP": "NOP", "ISB": "ISC", "SHS": "TAS", "USBC": "SBC"}


def normalize_text(text: str) -> str:
    """Bring VICE and 6510/disassembler.py mnemonics/operands to one comparison spelling."""
    words = text.strip().upper().split(None, 1)
    if not words:
        return ""
    mnemonic = VICE_ALIASES.get(words[0], words[0])
    if mnemonic.startswith(".BYTE"):
        return "JAM"
    rest = words[1] if len(words) > 1 else ""
    rest = HEX_FIX.sub(lambda m: "$" + m.group(1).upper(), rest)
    rest = rest.replace(",x", ",X").replace(",y", ",Y")
    return mnemonic + (" " + rest if rest else "")


@dataclass
class Comparison:
    address: int
    ours: str
    vice: str
    ours_bytes: int
    vice_bytes: int
    ok: bool
    reason: str = ""


def normalize_vice(instruction: dict) -> tuple[str, int, bytes]:
    """The normalized VICE mnemonic, instruction length and bytes."""
    return normalize_text(instruction["text"]), len(bytes.fromhex(instruction["bytes"])), bytes.fromhex(instruction["bytes"])


def make_memory(data: bytes, base: int = BASE_ADDRESS) -> disassembler.FlatMemory:
    """A 64 KiB 6510 address space with `data` placed at `base` (wrapping at $FFFF)."""
    buf = bytearray(0x10000)
    for index, byte in enumerate(data):
        buf[(base + index) & 0xFFFF] = byte
    return disassembler.FlatMemory(buf, 0xFFFF)


def compare_one(mem: disassembler.FlatMemory, address: int, vice_instruction: dict) -> Comparison:
    """Compare our decode at `address` with the VICE instruction at the same address."""
    ours = disassembler.decode(mem, address)
    vice_text, vice_len, vice_bytes = normalize_vice(vice_instruction)
    our_text = normalize_text(ours.text)
    reasons = []
    if our_text != vice_text:
        reasons.append(f"text {our_text!r} != {vice_text!r}")
    if ours.length != vice_len:
        reasons.append(f"length {ours.length} != {vice_len}")
    expected = bytes(mem.r8(address + index) for index in range(vice_len))
    if expected != vice_bytes:
        reasons.append(f"bytes {expected.hex()} != {vice_bytes.hex()}")
    return Comparison(address, our_text, vice_text, ours.length, vice_len,
                      not reasons, "; ".join(reasons))


def write_image(client, data: bytes, base: int = BASE_ADDRESS) -> None:
    """Write all bytes of an image to VICE RAM in protocol-sized chunks."""
    for start in range(0, len(data), MAX_WRITE):
        client.memory_write(base + start, data[start:start + MAX_WRITE])


def check_opcode_image(client, base: int = BASE_ADDRESS) -> list[Comparison]:
    """Disassemble all 256 opcodes with fixed operands and compare them one by one."""
    results = []
    for opcode in range(256):
        image = bytes([opcode, *OPERAND_BYTES])
        # Pad the tail so VICE RAM matches the zero-filled 64 KiB model of make_memory.
        client.memory_write(base, image + bytes(16))
        vice = client.disassemble(base, 1)[0]
        results.append(compare_one(make_memory(image + bytes(16), base), base, vice))
    return results


def check_program(client, data: bytes, base: int = BASE_ADDRESS, step: int = 2) -> list[Comparison]:
    """Write `data` to VICE RAM and compare every `step`-aligned offset against VICE."""
    if not data:
        return []
    # A 16-byte zero pad clears any bytes left by an earlier image for instructions near the end.
    padded = data + bytes(16)
    write_image(client, padded, base)
    mem = make_memory(padded, base)
    results = []
    for offset in range(0, len(data), step):
        address = (base + offset) & 0xFFFF
        vice = client.disassemble(address, 1)[0]
        results.append(compare_one(mem, address, vice))
    return results


def load_program(path: str, strip_prg_header: bool = True) -> bytes:
    """A raw binary or a PRG (two-byte load address header) as a byte image."""
    data = open(path, "rb").read()
    if strip_prg_header and len(data) > 2:
        return data[2:]
    return data


def summarize(label: str, results: list[Comparison]) -> dict:
    bad = [r for r in results if not r.ok]
    return {"label": label, "checked": len(results), "matched": len(results) - len(bad),
            "failed": len(bad), "percent": round(100.0 * (len(results) - len(bad)) / max(len(results), 1), 2),
            "mismatches": [{"address": r.address, "ours": r.ours, "vice": r.vice, "reason": r.reason} for r in bad]}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[2])
    parser.add_argument("--host", help="host:port of the c64-re-tools Host Runtime (default C64RT_HOST or 127.0.0.1:6464)")
    parser.add_argument("--program", action="append", default=[], help="program image to check at every even offset (repeatable)")
    parser.add_argument("--opcode-image", action="store_true", help="check an image of all 256 opcodes")
    parser.add_argument("--step", type=int, default=2, help="offset step for program checks (default 2)")
    parser.add_argument("--json", help="write the full report as JSON")
    parser.add_argument("--self-test", action="store_true", help="run the offline normalizer/compare self-test")
    args = parser.parse_args(argv)

    if args.self_test:
        checks = [
            (normalize_text("LDA #$00"), "LDA #$00"),
            (normalize_text("NOOP $3412,X"), "NOP $3412,X"),
            (normalize_text("ISB ($12),Y"), "ISC ($12),Y"),
            (normalize_text("USBC #$12"), "SBC #$12"),
            (normalize_text("SHS $3412,Y"), "TAS $3412,Y"),
            (normalize_text("JAM"), "JAM"),
            (normalize_text(".byte $02"), "JAM"),
            (normalize_text("ORA ($ff,x)"), "ORA ($FF,X)"),
        ]
        for got, want in checks:
            assert got == want, (got, want)
        sample = bytes([0xA9, 0x12, 0x8D, 0x34, 0x12])
        vice = {"bytes": "a912", "text": "LDA #$12"}
        assert compare_one(make_memory(sample, BASE_ADDRESS), BASE_ADDRESS, vice).ok
        print("self-test: 8 normalizations + compare_one OK")
        return 0

    reports = []
    with host_client.HostClient(host=args.host) as client:
        vice = client.ready.get("vice", {})
        revision = vice.get("revision", 0)
        if revision and revision < 45971:
            raise RuntimeError(f"VICE r{revision} is older than the pinned r45971 joystick/keyboard fix")
        client.request("execution", {"action": "pause", "space": "c64"})
        base = BASE_ADDRESS
        if args.opcode_image:
            reports.append(summarize("opcode image (256 opcodes)", check_opcode_image(client, base)))
        for path in args.program:
            data = load_program(path)
            results = check_program(client, data, base, args.step)
            reports.append(summarize(path, results))

    print(f"VICE oracle: {vice.get('version', '?')} r{vice.get('revision', '?')}")
    total_bad = 0
    for report in reports:
        print(f"{report['label']}: {report['matched']}/{report['checked']} matched ({report['percent']}%), "
              f"{report['failed']} failed")
        for mismatch in report["mismatches"][:25]:
            print(f"  ${mismatch['address']:04X}: {mismatch['reason']}")
        total_bad += report["failed"]
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(reports, f, indent=2)
    return 1 if total_bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
