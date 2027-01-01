"""
Name:        debug_slots.py
Description: render a gameplay capture with each enabled sprite's bounding box overlaid and
             labelled with its slot number, so a human/observer can say which slot is the player,
             which are enemies, which are effects. Usage:
    python tools/debug_slots.py <capture-dir> -o out.png
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from c64 import devices, frame  # noqa: E402
from tools.render_state import load_state, render_to_png  # noqa: E402

SLOT_COLORS = [
    (255, 0, 0), (0, 255, 0), (0, 128, 255), (255, 0, 255),
    (255, 255, 0), (0, 255, 128), (255, 128, 0), (128, 0, 255),
]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("capture")
    ap.add_argument("-o", "--out", default="slots.png")
    ap.add_argument("--scale", type=int, default=2)
    args = ap.parse_args(argv)

    cap = Path(args.capture)
    vic, colour = load_state(str(cap / "entry_state.json"))
    memory = (cap / "image.bin").read_bytes()
    pixels = frame.render_frame(memory, vic, colour)

    from PIL import Image, ImageDraw
    img = Image.new("RGB", (320 * args.scale, 200 * args.scale))
    px = img.load()
    for y, row in enumerate(pixels):
        for x, rgb in enumerate(row):
            for dy in range(args.scale):
                for dx in range(args.scale):
                    px[x * args.scale + dx, y * args.scale + dy] = rgb
    draw = ImageDraw.Draw(img)

    d015 = vic.registers[0x15]
    import hashlib
    cia2 = bytes.fromhex(json.loads((cap / "entry_state.json").read_text())["io"]["cia2"]["bytes"])
    bank = {0: 0xC000, 1: 0x8000, 2: 0x4000, 3: 0x0000}[cia2[0] & 3]
    scr = bank + ((vic.registers[0x18] >> 4) & 0x0F) * 0x400
    for slot in range(8):
        if not (d015 >> slot) & 1:
            continue
        x = vic.registers[slot] - frame.SCREEN_X
        y = vic.registers[8 + slot] - frame.SCREEN_Y
        c = SLOT_COLORS[slot]
        ptr = memory[scr + 0x3F8 + slot]
        h = hashlib.sha256(memory[bank + ptr * 64: bank + ptr * 64 + 63]).hexdigest()[:6]
        label = f"{slot}:{h}:{vic.registers[0x1f + slot] & 0xf:x}"
        # outline box
        for i in range(24):
            for j in range(2):
                fx, fy = x + i, y + j
                if 0 <= fx < 320 and 0 <= fy < 200:
                    for dy in range(args.scale):
                        for dx in range(args.scale):
                            px[(fx * args.scale) + dx, (fy * args.scale) + dy] = c
                fx, fy = x + i, y + 20 + j
                if 0 <= fx < 320 and 0 <= fy < 200:
                    for dy in range(args.scale):
                        for dx in range(args.scale):
                            px[(fx * args.scale) + dx, (fy * args.scale) + dy] = c
        for j in range(21):
            for i in range(2):
                fx, fy = x + i, y + j
                if 0 <= fx < 320 and 0 <= fy < 200:
                    for dy in range(args.scale):
                        for dx in range(args.scale):
                            px[(fx * args.scale) + dx, (fy * args.scale) + dy] = c
                fx, fy = x + 22 + i, y + j
                if 0 <= fx < 320 and 0 <= fy < 200:
                    for dy in range(args.scale):
                        for dx in range(args.scale):
                            px[(fx * args.scale) + dx, (fy * args.scale) + dy] = c
        # label at top-left of box: slot:blockhash:color
        lx, ly = max(0, x) * args.scale, max(0, y - 7) * args.scale
        draw.text((lx, ly), label, fill=c)

    img.save(args.out)
    print(f"wrote {args.out} (d015={d015:02x})")


if __name__ == "__main__":
    main()