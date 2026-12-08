# c64-re-tools

<img src="../assets/branding/c64-re-tools-transparent.svg" alt="C64 RE Tools" width="440">


Let an AI agent work on Commodore 64 programs. The agent drives a real VICE
emulator and runs ACME, DXA, a decompiler and Exomizer. Use it to build new C64 apps and games,
and to reverse engineer old ones.

It works with Claude Code, Codex, pi, opencode, Gemini, Copilot, Cursor and
Windsurf.

## What it can do

Ask for what you want in plain words. The agent picks the skill for each step.

**Build new apps and games**

- Assemble 6510 source with ACME, with errors by file and line, and symbols.
- Pack and crunch a program with Exomizer into one PRG that unpacks itself, checked byte for byte before it is written.
- Load and run the program in VICE. Set breakpoints and watchpoints, step, and read the CPU history and the call stack.
- Read, write, search and compare memory, and disassemble it.
- Show the VIC-II, sprite, SID and CIA state, and capture the screen.
- Type on the keyboard, press keys of the keyboard matrix (also several together, and RESTORE), and move the joystick.
- Count cycles, profile the code, and wait for a raster line.
- Run many steps in one go and keep screens, snapshots and coverage as files.
- Tell what any address or register value means on the C64.
- Add features and fixes to a program. Each change has a switch, so you can build the program with it or without it.
- Test a program with scenarios: steps with expected values that give PASS or FAIL.

**Reverse engineer existing programs**

- Read D64, D71, D81, G64, T64 and CRT images, list BASIC and find the SYS address.
- Find packers and capture the unpacked program from the emulator.
- Analyse the code with DXA and the built-in decompiler: a port of Ghidra's SLEIGH decoder and decompiler with its own NMOS 6510 language, with all 256 opcodes. Nothing to install.
- Keep names, regions and comments as text in the project, ready for git.
- Compare releases, and find routines that several programs share.
- Generate ACME source that rebuilds the program byte for byte, and its documentation.
- Test that a rebuild behaves as the reference program: PASS, FAIL or INCONCLUSIVE.
- Export a rebuild as the start of a new program: one value for each switch, unused code removed, as a zip file.

## How it works

VICE and the Host Runtime run on your computer, where VICE can open a window.
The agent runs in a dev container in your project. It reaches VICE through an
MCP server, and it runs ACME, DXA, the decompiler, Exomizer and c64run through its skills.

## Install

### Host

You need Node.js 22.18 or newer and VICE 3.9 or later (`x64sc`, `c1541`, `petcat`)
with its ROM files. Use the latest VICE release.

VICE 3.10 and older have a joystick and keyboard flaw (VICE bug #2202). The
nightly builds (SVN r45971 or later) have the fix. When you compile VICE from
source, give `configure` the SVN revision of the source, or the Host Runtime
cannot see the fix:

```
SVN_REVISION_OVERRIDE=46290 ./configure ...
x64sc -version    # x64sc (VICE 3.10 SVN r46290)
```

Start the Host Runtime, and leave it running:

```
npx -y --package=@henols/c64-re-tools@latest c64-re-tools-host
```

### Dev container

You need Docker or Podman. Copy the example into your project:

```
mkdir -p .devcontainer
curl -fsSL -o .devcontainer/devcontainer.json https://raw.githubusercontent.com/henols/c64-re-tools/main/devcontainer/example/devcontainer.json
```

Its comments tell what to change: the harness, the release channel, the image
and the address of the Host Runtime. If the project already has a
`devcontainer.json`, copy the c64-re-tools Feature, `runArgs` and `forwardPorts` into it.
`forwardPorts` lets the editor forward the page of a c64-testing play run to
http://localhost:6465/ of your computer, or to a free port when 6465 is in use;
rebuild the container after you add it.

Open the project in the container, for example with "Reopen in Container" in
VS Code, or with `npx -y @devcontainers/cli up --workspace-folder .`. The
Feature gives the container ACME, dxa, Exomizer and c64run. At each
start it installs the newest toolkit of its channel into the project, with the
tools of that version. It reads its options only when the container is built:
rebuild after a change.

### VICE service image

CI publishes the Host Runtime with a headless VICE as a container image:
`ghcr.io/henols/vice-host`, for linux/amd64 only.

| Tag | Meaning |
| --- | --- |
| `sha-<short>` | One commit of main. It never changes. |
| `vX.Y.Z`, `vX.Y.Z-rc.N` | A release. It never changes. |

There is no `latest` tag. Pin the `sha-<short>` tag, or its digest, in your compose file.

```
docker run --rm ghcr.io/henols/vice-host:sha-1a2b3c4 --version
# {"service":"0.0.0-sha-1a2b3c4","protocol":6,"vice":"3.10","viceRevision":46290}
```

- The image labels `se.henols.vice.service.version`, `se.henols.vice.protocol.version` and `se.henols.vice.revision` hold the same versions. VICE is SVN r45971 or later.
- The health check opens a TCP connection to the host port and closes it. It sends no data, so it needs no token. `docker inspect` shows `healthy` when the host listens.
- The container runs as uid 10001. It works with `--read-only --tmpfs /tmp`.
- With no token the host accepts every client: publish port 6464 on a private network only. To require a token, see [Remote service](#remote-service). For ROMs, limits, logs and tests, see [Operating the service](#operating-the-service).

### Remote service

The MCP server and the Host Runtime can run on different machines with no shared
file system. Every file (PRG, D64) goes over the connection, so each
file is limited to 16 MiB, and a directory to 4096 files.

Start the service with a token:

```
docker run --rm -p 6464:6464 -e C64RT_HOST_TOKEN=<token> ghcr.io/henols/vice-host:sha-1a2b3c4
```

Put the address and the token in the MCP server declaration of the agent:

```json
{
  "mcpServers": {
    "c64-re-tools": {
      "command": "npx",
      "args": ["-y", "@henols/c64-re-tools@latest"],
      "env": {
        "C64RT_HOST": "vice.example.net:6464",
        "C64RT_HOST_TOKEN": "<token>"
      }
    }
  }
}
```

Check the link without a VICE session. The command exits 0 when every step is `ok`:

```
C64RT_HOST=vice.example.net:6464 C64RT_HOST_TOKEN=<token> npx -y --package=@henols/c64-re-tools@latest c64-re-tools doctor
```

It checks that the host is reachable, that it accepts the token, that protocol and
release fit, and that VICE is r45971 or later.

| Message | Cause and remedy |
| --- | --- |
| The host runtime is not running or cannot be reached | The service is down, or the address, the port or a firewall is wrong. |
| The host runtime refused the token | `C64RT_HOST_TOKEN` is missing or wrong. Set it to the token of the service. |
| The host runtime is older / the client is older | Update the older side. Protocol 6 is the first with a token. |
| VICE too old | Use a service image with VICE r45971 or later. |

To rotate the token, restart the service with the new token, and then change
`C64RT_HOST_TOKEN` in the MCP declaration. The service reads the token only at start.
The token travels in clear text over TCP: use a private network or a TLS tunnel.

### Operating the service

**ROMs.** The image holds the ROMs that VICE ships: C64 KERNAL, BASIC, character set and the 1541 DOS ROM. It cannot hold DolffyDOS, other KERNAL replacements or the CMD FD/HD drive ROMs: their licences do not allow it. To use such ROMs, mount a directory and name it in `C64RT_ROM_DIR`:

```
docker run --rm -p 6464:6464 -e C64RT_HOST_TOKEN=<token> \
  -v /srv/c64roms:/roms:ro -e C64RT_ROM_DIR=/roms ghcr.io/henols/vice-host:sha-1a2b3c4
```

The host reads the directory at each VICE start. A file name picks the ROM (case does not matter): `kernal`, `basic`, `chargen`, `dos1540`, `dos1541`, `dos1541ii`, `dos1570`, `dos1571`, `dos1581`, `dos2000`, `dos4000` or `doscmdhd`. A name that is not in the list is ignored. A ROM that is not in the directory stays the ROM of VICE. A ROM that VICE cannot load stops the host at start. The ROM applies to every session of the service: one service runs one ROM set, so run a second service for a second set. For one session only, a client can send a ROM over the connection with the `c64_rom` tool. VICE then starts again with that ROM and the machine starts from power on, so call it before you load a program. The ROM stays until the session ends and no other session sees it.

**Limits.** Set these variables on the service. `0` means no limit.

| Variable | Default | Meaning |
| --- | --- | --- |
| `C64RT_MAX_SESSIONS` | 4 | Most VICE sessions at the same time. The next client gets the error `limit-exceeded` and the host closes its connection. |
| `C64RT_IDLE_TIMEOUT_S` | 900 | A session with no request for this time stops. |
| `C64RT_SESSION_MAX_S` | 14400 | A session stops after this time, active or not. |

One VICE session needs about one CPU core while the program runs (more with warp) and about 50 MiB of memory (measured: 43 MiB). For compose, give the container `cpus: <sessions>` and `mem_limit: <sessions x 128 MiB>`, plus 256 MiB for the host.

**Log.** The host writes to stderr and nothing else: the container has no log file. Each session has one line at its start and one at its stop, with an 8-digit hexadecimal session id:

```
connection 1: session 830e2e71 started (pal) from 10.0.0.5:46864
connection 1: session 830e2e71 stopped after 1 s: client closed
```

The reason of a stop is `client closed`, `client lost`, `idle timeout`, `time limit` or `host stopping`. The log holds no token and no file contents. The start of the host logs the limits that apply.

**Stop and restart.** On SIGTERM or SIGINT the host stops every VICE session and exits with code 0. A client that disconnects stops its own VICE at once. Give the container `stop_grace_period: 20s` and `init: true`. After a stop no VICE process stays.

**Smoke test.** This test starts a session on the remote service, loads a PRG, reads its bytes from memory, takes a screenshot and stops the session. It exits 0 when every step is `ok`, and 1 at the first step that fails. Run it after each deployment:

```
C64RT_HOST=vice.example.net:6464 C64RT_HOST_TOKEN=<token> npx -y --package=@henols/c64-re-tools@latest c64-re-tools smoke
```

**Check that a client with no token is refused.** Run the same command with `--expect-refused`. It sends no token. It exits 0 only when the host refuses the client, and 1 when the host accepts it. A service that runs with no token accepts every client, so this check fails on it.

```
C64RT_HOST=vice.example.net:6464 npx -y --package=@henols/c64-re-tools@latest c64-re-tools smoke --expect-refused
```

## Use it

Start the agent in the project, for example `claude`, and ask for what you want:

```
Write a game in ACME where a sprite moves with the joystick and the border
flashes when it hits the edge. Build it, run it, and show me the screen.
```
```
The music stops when the title screen starts. Find out why.
```
```
Reverse engineer releases/game.d64. Find how it starts, unpack it if it is
packed, and name the main routines.
```
```
Find the routine that draws the score, and explain how it works.
```

The agent keeps what it learns about a program as text in
`.c64-re-tools/knowledge/`. Commit that folder with the project. If a command
reports conflicts after a `git pull`, run `knowledge.ts merge`.

Several programs in one repository: open the repository root in the dev
container and give each program its own folder. A folder with `.c64-re-tools/` is a project.

## Settings

Set the host variables where the Host Runtime starts, and the others in
`containerEnv` of the `devcontainer.json`.

| Variable | Meaning |
| --- | --- |
| `C64RT_VICE`, `C64RT_C1541`, `C64RT_PETCAT` | Full path of the VICE tool, when it is not on `PATH` (host). |
| `C64RT_HOST` | `host:port` of the Host Runtime, when it is not on 127.0.0.1, `host.docker.internal` or `host.containers.internal` at port 6464. |
| `C64RT_HOST_TOKEN` | Host: the token that every client must send. MCP server and `doctor`: the token to send. Never logged. See [Remote service](#remote-service). |
| `C64RT_ROM_DIR`, `C64RT_MAX_SESSIONS`, `C64RT_IDLE_TIMEOUT_S`, `C64RT_SESSION_MAX_S` | Host: a ROM directory and the session limits. See [Operating the service](#operating-the-service). |
| `C64RT_VIDEO` | `pal` (default) or `ntsc`. |
| `C64RT_TRACE` | A directory for the trace of the MCP server and the skill scripts. See [Trace](#trace). |

## Trace

Turn on the trace when a tool fails and its error does not tell why. Each
program then writes what it does to a directory, as JSON lines. The Host
Runtime also keeps a copy of the VICE log. The agent does not see the trace.

On the host, `--log-dir` names the directory, and `--log-console` prints the
same events:

```
npx -y --package=@henols/c64-re-tools@latest c64-re-tools-host --log-dir $HOME/c64-trace --log-console
```

For the MCP server and the skill scripts, set `C64RT_TRACE` to an absolute
directory in `containerEnv` of the `devcontainer.json`.

## License

MIT. See [LICENSE](../LICENSE).
