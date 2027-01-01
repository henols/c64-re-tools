"""
The 6510 frontend: the decoder, the disassembler, the lift into the decompiler's IR, the timing model
and the static analysis. Phase 1-2 of docs/C64-recomp-build-plan.md; every module is a placeholder
until its phase. The recipe is the v60/, z80/ and m68000/ folders of arcade-decomp, and the Z80
profile in decompiler/cpu.py is the precedent for a second CPU.
"""