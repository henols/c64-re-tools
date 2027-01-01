# Upstream contribution brief — c64-re-tools (D11)

**Proposed PR:** `feat(6510): contribute 6510 frontend, knowledge bridge and byte-exact
asset/format modules from c64-recomp` to `henols/c64-re-tools`.

**Scope decision (D11):** c64-recomp drives c64-re-tools over subprocess/MCP and JSON/knowledge
files; the two codebases are never merged. This contribution offers the reusable Python
modules upstream as an optional reference/contribution package, keeping the interface at
files and JSON. Nothing in c64-re-tools' emulator, toolchain or skills is forked or edited
in place.

## Why upstream

c64-re-tools already ships the VICE host runtime, ACME/DXA/Exomizer, a full 6510 Ghidra
decompiler and the `c64-*` skills, but has no reusable 6510 decoder/lift/IR frontend, no
knowledge→`symbols.txt` bridge and no byte-exact asset format/loader modules. c64-recomp
built those to decompile full C64 games into portable C11 plus byte-exact assets; they are
general C64 tooling and belong in the shared ecosystem, not in a private fork.

## Proposed file map

Upstream target `contrib/c64-decomp/` (or `packages/c64-decomp/`), mirroring the layout here:

| Area | Files | Upstream role |
|---|---|---|
| 6510 frontend | `6510/{disassembler,lift,analysis,interpreter,irvm,timing,function,compare_with_vice}.py` | All 256 opcodes, IR lift, timing/function analysis, VICE disassembly cross-check |
| Knowledge bridge | `tools/knowledge_bridge.py` | Knowledge text → `symbols.txt`, one direction only (D8) |
| Asset formats | `formats/{common,links,typed,charset,sprites,screen,sid,loader,tap,emit_c}.py` | Byte-exact PNG/WAV/text round-trips, provenance SHA-256, D64/T64/TAP/CRT/G64 loaders |
| Asset extraction | `tools/{extract_assets,asset_emit,extract_sprites,debug_slots}.py` | Asset manifest + C emitter, sprite slot decode |
| Machine model / seam | `c64/{rom,csource,devices,memory_map,frame,host_client}.py`, `tests/test_6510.py`, `tests/test_phase5.py`, `tests/test_machine_model.py` | PRG loading, VIC-II frame model, Host Runtime client, round-trip tests |
| Divergence log | `decompiler/NOTES.md` | Vendored arcade-decomp decompiler patch/cherry-pick log (D2) |

## Licensing and attribution

- BSD-3-Clause (arcade-decomp / c64-recomp), MIT (c64-re-tools); compatible. Keep the
  existing copyright headers and add a `contrib/c64-decomp/LICENSE` with BSD-3 attribution.
- Vendored decompiler/IR remain arcade-decomp's (BSD-3, Sebastian Toyos); divergence notes
  stay in `decompiler/NOTES.md` so upstream fixes are cherry-picked rather than re-merged.

## Verification evidence (this repo, 2027-01-01)

- `python -m pytest -q` → **121 passed** (opcode images, lift round-trips, differential
  interpreter, format/loader round-trips, synthetic KERNAL/TAP turbo pulse decoding,
  seam contracts, driver/runtime tests).
- `tools/recompile_scaffold.py`: byte round-trip 6445/6445, lift coverage 5534/5534
  (no `Unsupported`), differential 16602 cases / 0 disagreements.
- `tools/ci.py --verify-rebuild` PASS on spike Commando (D64), Doc Cosmos (packed D64),
  Pitfall II (bitmap D64), BUBBLEBO (VICE-spec T64); `boulderdash-recomp` driver
  doctor/smoke/unpack PASS and byte-exact TAP pulse provenance decoding.
- Pinned toolchain in `spike/LOCKFILE.md`: VICE 3.10 r46548, c64-re-tools 2.8.0, ACME 0.97,
  DXA 0.1.5, Exomizer 3.1.2, cc65 V2.19 - Git 0264732, c64run protocol 8.

## Known limits to disclose in the upstream issue

- Option A (decision): Target A verification is a byte-exact c64-source/ACME rebuild checked
  with `c64-testing` scenario checkpoints; linking generated C into a C64 PRG is infeasible
  (14,235,224 bytes of cc65 objects vs 64 KiB; 1265 `call_code` stubs).
- c64-re-tools' VICE session currently reports the `tape` flaw (no tape image loading);
  `formats/tap.py` decodes the container and custom pulse segments offline, but a full tape
  rebuild needs an upstream tape loading path.
- No game image, binary, capture or decompiled game data is in this contribution.

## Applying the bundle

```
python tools/upstream_bundle.py --out <staging-dir>
python tools/upstream_bundle.py --verify <staging-dir>
```

The manifest pins SHA-256 for every contributed file and the brief itself. Copy
`<staging-dir>/<paths>` under `contrib/c64-decomp/` in the c64-re-tools checkout, add the
tests to CI, and open the PR with the verification evidence above.
