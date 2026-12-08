// Media tools: c64_autostart, c64_program_load, c64_disk_attach and
// c64_snapshot. Paths are absolute; the host-client reads the file and the
// Host Runtime receives only its bytes.

import { extname } from "node:path";

import { z } from "zod";

import { formatC64Address } from "../../c64.ts";
import { refuseNotPrg } from "../../host-client/image.ts";
import { readProjectFile, toolFile } from "../../host-client/transfer.ts";
import { WireFailure } from "../../protocol/messages.ts";
import { AUTOSTART_TYPES, DISK_TYPES, MAX_SNAPSHOTS, ROM_KINDS, RUN_STATES } from "../../protocol/vice.ts";
import { OutInput, writeOut, WrittenOutput } from "../output.ts";
import { AddressInput } from "../inputs.ts";
import { AddressOutput, defineTool, requireFields, TransientName } from "../server.ts";

const FilePath = z.string().min(1).describe("the absolute path of a file in a project folder, for example /home/me/game/build/game.prg");

const list = (types: readonly string[]) => types.map((type) => `.${type}`).join(", ");

const c64Autostart = defineTool({
  name: "c64_autostart",
  title: "Autostart a program or image",
  description:
    `Start a program, or a disk, tape or cartridge image, from the project (${list(AUTOSTART_TYPES)}). ` +
    "The C64 resets and loads the file. With run true (the default), it also runs the file. A disk image stays in drive 8. " +
    "A cartridge stays in the C64 through every reset, as on a real C64. An autostart of a file that is not a cartridge detaches it first. " +
    "Both joysticks are centred first: joystick port 1 uses the keyboard lines, and a held direction changes the RUN that the autostart types. " +
    "Without index, a disk image loads like LOAD\"*\",8,1. index selects one directory entry by its number in the directory list of the disk (0 is the first entry). " +
      "The tool refuses an index of a DEL entry, or an index after the last entry. " +
    "The machine runs when this tool returns, and the load continues. The emulator keeps warp mode on until it types RUN. " +
    "A key in that time stops the autostart, so c64_keyboard refuses keys until then. Run frames with c64_execution advance-frames, then type again. " +
    "The c64_timing stopwatch starts again from zero.",
  inputSchema: z
    .object({
      path: FilePath,
      index: z.number().int().min(0).max(0xfffe).optional().describe("directory entry of a disk image, 0 is the first entry. Without it, the first file loads as with LOAD\"*\""),
      run: z.boolean().default(true).describe("true runs the program after it loads"),
    })
    .strict(),
  outputSchema: z.object({
    state: z.enum(RUN_STATES),
    joysticksCentred: z.array(z.union([z.literal(1), z.literal(2)])).optional().describe("the joystick ports that held a direction or fire and were centred before the reset"),
  }),
  readOnly: false,
  async run(input, session) {
    const type = extname(input.path).slice(1).toLowerCase();
    if (input.index !== undefined && !(DISK_TYPES as readonly string[]).includes(type)) {
      throw new WireFailure("invalid-input", `index selects an entry of a disk image (${list(DISK_TYPES)}). A .${type} file has no directory: leave out index.`);
    }
    // VICE numbers the directory entries from 1, and its 0 loads "*".
    const { file, root } = toolFile(input.path, "read");
    return session.autostart({ path: file, index: input.index === undefined ? 0 : input.index + 1, run: input.run, root });
  },
});

const c64ProgramLoad = defineTool({
  name: "c64_program_load",
  title: "Load a PRG into memory",
  description:
    "Load a PRG file from the project into memory, with no reset and no start. The CPU stops and stays stopped. " +
    "The bytes go where the CPU writes them. Without address, the program goes to the load address in its first two bytes. " +
    "With address, it goes there instead.",
  inputSchema: z
    .object({
      path: FilePath,
      address: AddressInput.optional().describe("load here instead of at the file's own load address"),
    })
    .strict(),
  outputSchema: z.object({ state: z.enum(RUN_STATES), loadAddress: AddressOutput, size: z.number().int().min(1).max(0x10000) }),
  readOnly: false,
  async run(input, session) {
    // The same rule as every PRG reader of the scripts: .prg or no extension.
    refuseNotPrg(input.path, extname(input.path).slice(1).toLowerCase(), "Use c64_autostart, or c64_disk_attach for a disk image");
    const { file, root } = toolFile(input.path, "read");
    const result = await session.programLoad(input.address === undefined ? { path: file, root } : { path: file, address: input.address, root });
    return { state: result.state, loadAddress: formatC64Address(result.loadAddress), size: result.size };
  },
});

const c64DiskAttach = defineTool({
  name: "c64_disk_attach",
  title: "Attach a disk image",
  description:
    `Put a disk image from the project into drive 8 (${list(DISK_TYPES)}). ` +
    "Nothing loads or runs. To load from the disk, type LOAD on the C64 or use c64_autostart. " +
    "This does not change the run state of the machine.",
  inputSchema: z.object({ path: FilePath }).strict(),
  outputSchema: z.object({ attached: z.boolean() }),
  readOnly: false,
  async run(input, session) {
    const { file, root } = toolFile(input.path, "read");
    return session.diskAttach({ path: file, root });
  },
});

const c64Rom = defineTool({
  name: "c64_rom",
  title: "Replace a ROM",
  description:
    "Replace one ROM of this machine with an image from the project, for example a custom KERNAL or a drive ROM. " +
    "The kinds are: " + ROM_KINDS.join(", ") + ". " +
    "The emulator starts again with the ROM. The machine starts from power on and loses its memory, breakpoints and disk. " +
    "Call this first, before you load a program. The ROM stays for the rest of the session. A ROM image has at most 1 MiB. " +
    "The window must be closed.",
  inputSchema: z.object({ kind: z.enum(ROM_KINDS), path: FilePath }).strict(),
  outputSchema: z.object({ state: z.enum(RUN_STATES) }),
  readOnly: false,
  async run(input, session) {
    const { file, root } = toolFile(input.path, "read");
    return session.romSet({ kind: input.kind, path: file, root });
  },
});

const c64Snapshot = defineTool({
  outActions: ["save"],
  name: "c64_snapshot",
  title: "Machine snapshots",
  description:
    "Save and restore the whole machine state, attached disks included. Action save keeps a snapshot under a name you choose. " +
    "With out, save also writes it to that file as a snapshot file (.vsf), so a later session can use it. " +
    "Action restore puts the machine back in that state and stops the CPU. Give name for a snapshot of this session, or file for a .vsf file. " +
    "A file restores only in the emulator version and with the machine settings that saved it. The c64_timing stopwatch keeps its reading. " +
    `Action list gives the names, and action remove removes one. A session keeps at most ${MAX_SNAPSHOTS} snapshots until it ends.`,
  inputSchema: z
    .object({
      action: z.enum(["save", "restore", "list", "remove"]),
      name: TransientName.optional().describe("save and remove, and restore without file: 1 to 64 letters, digits, dots, underscores or hyphens"),
      out: OutInput.optional().describe("save only: also write the snapshot to this file, the absolute path of a file in a project folder, for example /home/me/game/snapshots/room0.vsf. An existing file is overwritten. The result then also gives the absolute path of the file, the number of bytes and a SHA-256"),
      file: FilePath.optional().describe("restore only: the absolute path of a .vsf file in a project folder, in place of name"),
    })
    .strict(),
  outputSchema: z.object({
    saved: z.boolean().optional(),
    name: z.string().optional(),
    restored: z.boolean().optional(),
    state: z.enum(RUN_STATES).optional(),
    snapshots: z.array(z.string()).optional(),
    removed: z.boolean().optional(),
    ...WrittenOutput,
  }),
  readOnly: false,
  async run(input, session, out) {
    const { action, ...fields } = input;
    if (action === "list") {
      requireFields(action, fields, []);
      return session.snapshot({ action });
    }
    if (action === "restore") {
      if (fields.name !== undefined && fields.file !== undefined) throw new WireFailure("invalid-input", "Action restore takes name or file, not both.");
      if (fields.name === undefined && fields.file === undefined) throw new WireFailure("invalid-input", "Action restore needs name (a snapshot of this session) or file (the absolute path of a .vsf file).");
    }
    if (action === "restore" && fields.file !== undefined) {
      requireFields(action, fields, ["file"], ["file"]);
      const { file, root } = toolFile(fields.file, "read");
      return session.snapshotRestore(readProjectFile(file, { root, what: "file" }).bytes);
    }
    if (action === "save") {
      requireFields(action, fields, ["name", "out"], ["name"]);
      const saved = await session.snapshot({ action, name: fields.name! });
      return out === undefined ? saved : { ...saved, ...writeOut(out, await session.snapshotExport(fields.name!)) };
    }
    requireFields(action, fields, ["name"], ["name"]);
    return session.snapshot({ action, name: fields.name! });
  },
});

export const mediaTools = [c64Autostart, c64ProgramLoad, c64DiskAttach, c64Rom, c64Snapshot];
