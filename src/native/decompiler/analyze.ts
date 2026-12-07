// The decompiler analysis: the Ghidra SLEIGH decoder and decompiler with the NMOS
// 6510 language, in this process as a WebAssembly module. Knowledge seeds go
// in, the structural result comes out, and the result is checked completely
// before the script imports it.

import { describeError } from "@henols/c64-core/errors.ts";
import { WireFailure } from "@henols/c64-core/protocol/messages.ts";
import { checkDecompilerResult, checkRequestBounds, DECOMPILER_LIMITS, imageRange, seedsInside, type DecompilerParams, type DecompilerResult, type SeedReport } from "../types.ts";
import type { ToolContext } from "@henols/c64-core/native/run.ts";

type Wasm = typeof import("./wasm.ts");

/** The longest reason that the result check accepts. */
const MAX_REASON = 1000;

export async function analyze(
  params: DecompilerParams,
  image: Buffer,
  context: ToolContext,
): Promise<{ result: DecompilerResult; seeds: SeedReport }> {
  checkRequestBounds(params, DECOMPILER_LIMITS);
  const { start, end, body } = imageRange(params.imageKind, image);

  // The decoder sees only the loaded bytes; labels may name any address.
  const { entryPoints, codeStarts, dataRanges, report } = seedsInside(params, start, end);
  if (entryPoints.length === 0) {
    throw new WireFailure("invalid-input", "Give at least one entry point inside the program, for example the SYS address of its BASIC loader.");
  }
  context.signal.throwIfAborted();
  // The decoder module (4.7 MB) loads when an analysis runs, not when a script that can run one starts.
  const [{ walk }, wasm] = await Promise.all([import("./walk.ts"), import("./wasm.ts")]);

  let walked: Omit<ReturnType<typeof walk>, "refusedSeeds">;
  let refusedSeeds: ReturnType<typeof walk>["refusedSeeds"];
  try {
    wasm.loadImage(body, start);
    ({ refusedSeeds, ...walked } = walk(body, start, end, { entryPoints, codeStarts, dataRanges, labels: params.labels }));
  } catch (error) {
    context.log?.(`The decoder failed: ${describeError(error)}`);
    throw new WireFailure("operation-failed", `The decoder failed: ${describeError(error)}. Nothing was imported.`);
  }
  const { decompilations, notDecompiled } = decompileRoutines(params, walked.functions, body, start, context, wasm);

  let result: DecompilerResult;
  try {
    result = checkDecompilerResult({ ...walked, decompilations, notDecompiled, completeness: { functions: true, regions: true, references: true }, toolVersion: wasm.SLEIGH_VERSION });
  } catch (error) {
    context.log?.(`Decompiler result rejected: ${describeError(error)}`);
    throw new WireFailure("operation-failed", `The decompiler returned an incomplete or inconsistent result. Nothing was imported. The check found: ${describeError(error)}.`);
  }
  return { result, seeds: { refused: [...report.refused, ...refusedSeeds].sort((a, b) => a.address - b.address), dataRanges: report.dataRanges, dataRangesLeftOut: report.dataRangesLeftOut } };
}

/** The requested routines as C text, within the character bounds; the labels name routines and data. */
function decompileRoutines(params: DecompilerParams, functions: DecompilerResult["functions"], body: Uint8Array, start: number, context: ToolContext, { decompile, loadImage, setName }: Wasm): Pick<DecompilerResult, "decompilations" | "notDecompiled"> {
  const decompilations: DecompilerResult["decompilations"] = [];
  const notDecompiled: NonNullable<DecompilerResult["notDecompiled"]> = [];
  if (params.decompile.length === 0) return { decompilations, notDecompiled };
  const entries = new Set(functions.map((fn) => fn.entry));
  // A trap in the decompiler drops its image: the next routine loads it again.
  let prepared = false;
  const prepare = () => {
    if (prepared) return;
    loadImage(body, start);
    for (const label of params.labels) {
      try {
        setName(label.address, label.name, entries.has(label.address) ? "function" : "data");
      } catch (error) {
        // The decompiler then prints its own name for the address.
        context.log?.(`The decompiler refused the name ${label.name}: ${describeError(error)}`);
      }
    }
    prepared = true;
  };
  let remaining = DECOMPILER_LIMITS.decompiledTotalChars;
  for (const entry of params.decompile) {
    if (!entries.has(entry)) {
      notDecompiled.push({ entry, reason: "no function starts at this address" });
      continue;
    }
    if (remaining <= 0) {
      notDecompiled.push({ entry, reason: "the decompiled text of the other routines used the whole limit" });
      continue;
    }
    let text: string;
    try {
      prepare();
      text = decompile(entry);
    } catch (error) {
      prepared = false;
      context.log?.(`The decompiler failed at ${entry}: ${describeError(error)}`);
      notDecompiled.push({ entry, reason: describeError(error).slice(0, MAX_REASON) || "the decompiler gave no reason" });
      continue;
    }
    const limit = Math.min(DECOMPILER_LIMITS.decompiledChars, remaining);
    const truncated = text.length > limit;
    if (truncated) text = text.slice(0, limit);
    remaining -= text.length;
    decompilations.push({ entry, text, truncated });
  }
  return { decompilations, notDecompiled };
}
