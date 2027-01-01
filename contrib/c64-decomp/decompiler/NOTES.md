# decompiler/ divergence log (risk R11, decision D2)

`decompiler/` is vendored from arcade-decomp (BSD 3-Clause, Sebastian Toyos) and is allowed to diverge
for 6510 quirks. The sync rule: cherry-pick upstream fixes, never re-merge wholesale. Every divergence
is logged here with the reason, so the next cherry-pick knows what it must not overwrite.

| Date | Pass / module | Change | Reason |
|---|---|---|---|
| 2026-12-31 | function.py | Removed the V60 Builder, flag_condition and CONDITION_NAMES; kept only the shared Block/Function dataclasses | c64-recomp decompiles the 6510 only; its Builder lives in 6510/function.py, as the Z80 Builder lives in z80/function.py. The passes read Block/Function, never the Builder. |
| 2026-12-31 | cpu.py | Added the M6510 Profile (A/X/Y 0-2 8-bit, SP 3 as a 16-bit stack-address register, address_bits 16, return_address_bytes 2) | The 6510 frontend's register model; the Z80 Profile is the template. |
| 2027-01-01 | cpu.py | Set M6510 `interrupt_effects=("frame_wait", "take_interrupts")` | D7 raster/IRQ frame definition: interrupt handlers may run at frame waits and interrupt-enabled code; `dataflow.INTERRUPT_EFFECTS` uses this to protect context registers. |
| 2027-01-01 | cprint.py | Flag-helper prefix `c64_` when `cpu.current.name == "6510"` | `cpu.current.name` is `"6510"`; emitting `6510_carry_add8` is not a valid C identifier, so the portable runtime helpers are named `c64_<op><width>` (declared in `runtime/include/c64_runtime.h`). |