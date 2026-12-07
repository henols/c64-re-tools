// The tools that skill scripts run on this machine: ACME, DXA, Exomizer and
// c64run. The discovery rule and the emulator-side tools are in tools.ts.

import { INSTALL_STEPS, type ToolSpec } from "@henols/c64-core/native/tools.ts";

export * from "@henols/c64-core/native/tools.ts";

export const ACME: ToolSpec = {
  name: "ACME",
  envVar: "C64RT_ACME",
  binaries: ["acme"],
  where: "on this machine",
  remedy: INSTALL_STEPS,
};

export const DXA: ToolSpec = {
  name: "dxa",
  envVar: "C64RT_DXA",
  binaries: ["dxa"],
  where: "on this machine",
  remedy: INSTALL_STEPS,
};

export const EXOMIZER: ToolSpec = {
  name: "Exomizer",
  envVar: "C64RT_EXOMIZER",
  binaries: ["exomizer"],
  where: "on this machine",
  remedy: INSTALL_STEPS,
};

export const C64RUN: ToolSpec = {
  name: "c64run",
  envVar: "C64RT_C64RUN",
  binaries: ["c64run"],
  where: "on this machine",
  remedy: INSTALL_STEPS,
};
