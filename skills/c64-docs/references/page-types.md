# Page types

Each page that you write is one of these types. Use the parts of a type that the program needs. Do not add a part with no content. Write each page by the rules in `<skill>/references/style.md`. The section "Workflow" of `<skill>/SKILL.md` gives the steps to plan and write the pages.

## 1. The entry page

One entry page for the program: `README.md` in the project folder. A large subsystem can have an entry page of its own in `docs/`, for example `docs/rooms.md`.

The most interesting parts for a reader are the development of the program and its copy protection. Put them first, and explain them in depth. The entry page of the program has these parts, in this order:

1. **One paragraph.** What the program is, the authors and the year, and the reference files that the documentation is for. Tell which releases somebody examined and if somebody examined an authenticated original. Put these limits before any statement about history. Under it, write the evidence line of the section "Evidence" of `<skill>/references/style.md`.
2. **The development.** How the authors made the program, as the code and the leftovers tell it. Bytes in a later copy can come from a crack or a release. Do not tell where they came from without evidence. Explain each trace in depth: what the bytes are, how you identified them, and what they tell about the work of the authors. Use as many paragraphs as the traces need. Link the development page (section 6) for the full details.
3. **The copy protection.** How the protection of the reference files works, in depth. Tell what the loader left in memory, and explain each check and where the program hides it. Tell what happens when a check fails, and how the rebuild turns it off. Link the copy protection page (section 7) for the full details.
4. **Findings.** The bugs and the facts that a reader does not expect. Write a bulleted list, not a table. Each item has a title in bold, the facts and the evidence. It also has a link to the page with the details. Then tell what the finding means in practice. Examples are what a player sees, what a test or a fix can use, and what a preservation project must know. Mark an idea that no run showed as **Conclusion**, and a statement about history as **Inference**.
5. **How the program works.** A short walk through the program, from the start to the main loop. Tell what the program does at each stage and why. Use one mermaid diagram of the layers and one of the flow of the player. Under the diagrams, a numbered list tells how the layers work together. Link only the entry of each layer, for example the cold start, the main loop and the interrupt. Use about 5 to 8 links in the full section.
6. **The pages.** A table with one row for each page: the link and one sentence about its content. The sentences have no links to the code.
7. **The releases.** A small table gives each examined release: the label, the file, the SHA-256 of the file and where it came from. Then one line for each crack tells the group, what the crack adds around the program, and the bytes of the program that it changed. When a crack left a trace in the program that is interesting, give it a short paragraph. Tell what the trace is, how you identified it, and what it means in practice. Link the code of the trace one time. A group that left no such trace gets only its line. Do not describe the intro, the mover or the relocator of a crack. They are not part of the program.

   Examples of traces that are interesting:

   - A crack changed a check or other code of the program.
   - The program now uses bytes that a crack left in memory.
   - A group made its release from the crack of a different group.
   - A release is a memory dump of a program that ran.
   - A crack put a text or a tag into the program.
   - A crack damaged a part of the program, for example a level that does not load.
8. **The rebuild.** Which release is the base release, the program of the knowledge. Which changes of the release to the machine state stay, and how the loader sets them. A table of the switches of the project knowledge: the name, the kind, the default and the releases that have the switch on. How to build the default program and each release. What the runs that compare the reference file with the rebuild do, in words, and the ranges that they compare.
9. **Still open.** What is not known yet, and which run can find it.
10. **The reference.** One line with a link to `docs/reference/index.md`.

Look for findings of these kinds. They are often the most useful to a reader:

- A table or a variable that the program fills and never reads, or reads before it fills.
- A source of random numbers that is not random, for example a routine that reads memory with fixed contents. A test can use it to make a run repeat.
- Code that depends on bytes that a loader or a crack left in memory.
- A bug that a player can see, and the conditions that cause it.
- Data that is bigger than its space, and the bytes that it writes over.

```markdown
# <Program>

<What the program is. The authors and the year. The reference files that this documentation is for, and where they came from. Tell which releases somebody examined and if somebody examined an authenticated original.>

<The evidence line.>

## The development

<Several paragraphs: each trace, what it is, how you know, and what it tells.> The details are on [docs/development.md](docs/development.md).

## The copy protection

<Several paragraphs: the marks of the loader, each check, and what a failed check does.> The details are on [docs/protection.md](docs/protection.md).

## Findings

- **<Title of the finding>.** <What happens, and why.> **Observed** in <what the run did>. <What it means in practice, for example: a test can use it to make a run repeat (**Conclusion**).> See [combat.md](docs/combat.md).

## How the program works

<Two or three short paragraphs: what happens from the start to the play, in the words of the program.>

~~~mermaid
flowchart TB
  A["Start: build the charsets"] --> B["Title screen"]
  B --> C["Play: one pass of the main loop"]
  ...
~~~

1. **The start runs one time.** [`cold_start` `$0400`](src/cold_start.asm#L22) builds ... (**Code**)
2. **The main loop sets the pace.** ...

## The pages

| Page | Content |
|---|---|
| [docs/main_loop.md](docs/main_loop.md) | **The main loop.** <one sentence> |

## The releases

<A small table of the releases, and one line for each crack.>

<For each crack with a trace in the program: one short paragraph about the trace, how you know, and what it means in practice.>

## The rebuild

...

## Still open

- <question> — <the run that can answer it>

## The reference

[docs/reference/index.md](docs/reference/index.md)
```

## 2. The workspace index

A workspace with several projects has one `README.md` at its root. It lists each program of the workspace. It has a title, one sentence and a table with one row for each program. Each row has a link to the entry page of the program, the examined releases with the state of the authenticated original (copied from its entry page), and one sentence about the program. The sentence must not tell more than the examined releases show.

```markdown
# C64 games

Reverse-engineered C64 games. Each game has its own folder with its reference files, the rebuilt source and the documentation. A reference file can be a commercial release, a crack or a snapshot. The Examined column tells which release each program was examined from. A program is not an authenticated original until its entry page says so.

| Game | Examined | |
|---|---|---|
| [Bruce Lee](bruce_lee/README.md) | 3 cracked releases; authenticated original not verified | Datasoft 1984. How the program works, from the cold start to the last room. |
```

## 2b. The group entry page

A program with two or more versions in a group folder has one `README.md` in the group folder. It tells the parts of the program that the versions share. Each version has its own entry page in its project folder. The group entry page has these parts, in this order:

1. **One paragraph.** What the program is, who made it and when, and which versions and reference files the documentation is for. Tell if somebody examined an authenticated original. Under it, write the evidence line.
2. **The versions.** A table with one row for each version: the link to its entry page, the releases of the version, and its entry address. Under the table, tell how the versions are different and why the versions need a project each.
3. **The development**, **The copy protection** and **Findings**, as in the entry page of section 1, for the facts that the versions share. Write the label of the version before each name, for example `` `v1:speech_irq` `$29C8` ``.
4. **The pages.** A table of the shared pages in `docs/`, for example the development, the changes between the versions, the releases and the disk layout.
5. **Still open.**

Each fact goes in one place. A fact of all versions goes in the group entry page or a shared page. A fact of one version goes in the pages of that version.

```markdown
# <Program>

<What the program is. The authors and the year. The versions that this documentation is for.>

<The evidence line.>

## The versions

| Version | Releases | Entry |
|---|---|---|
| [v1](v1/README.md) | <release> | `$1158` |
| [v2](v2/README.md) | <base release>, <release> | `$115A` |

<How the versions are different: the moved code and data, with the labelled names.> The details are on [docs/versions.md](docs/versions.md).

## The development

...

## The pages

| Page | Content |
|---|---|
| [docs/development.md](docs/development.md) | **The development.** <one sentence> |

## Still open

- <question> — <the run that can answer it>
```

## 3. The subsystem page

One page for each subsystem, for example the main loop, the interrupt chain, the room generation or the sound player. It has these parts:

1. **What it does.** One paragraph in the words of the program. Tell what the subsystem does for the player and why the program needs it. Do not list the routines.
2. **The conventions.** The terms of the page, for example "a pass is one run of the main loop", and the evidence line. Use the conventions block of the template below, and change the terms for the program.
3. **How it works.** A small mermaid flowchart, then the explanation in prose. Put a fact that a reader does not expect into the text where it belongs. The findings of the entry page link to it. Link the entry routine of the subsystem one time. For the main routine, give a numbered list of what it does and why, in the order of the code. Name a helper routine only when the reader needs it. Add pseudo-code when a loop or a condition is not clear from the list.
4. **The data.** Only the data that a reader needs to understand the subsystem. For each structure, give the layout: the bytes, the entries and the meaning of each byte. The reference lists every variable, so do not make a table of each variable.
5. **The state machine.** For code that changes from one state to another: a mermaid `stateDiagram-v2` and a transition table. The transition table has the state, the condition, the next state and the name of the code that makes the change, without a link.
6. **The worked example.** One real case: read its bytes in the listing of the project knowledge, and tell what each byte gives. For example the first bytes of the map of level 1, and the screen cells that they give.
7. **Still open.**

```markdown
# <Subsystem>

<What it does for the player, and why the program needs it.>

**Conventions.**
- Addresses are C64 addresses. Names are the names of the knowledge.
- A *pass* is one run of the main loop. A *frame* is one raster interrupt.
- <The evidence line.>

## How it works

...

## The state machine of <thing>

The slider waits until its timer is 0, then moves one step. [`update_slider` `$3F8C`](../src/sliders.asm#L40) makes each change.

~~~mermaid
stateDiagram-v2
  state "Waiting ($00)" as Wait
  state "Moving ($01)" as Move
  [*] --> Wait
  Wait --> Move: timer = 0
~~~

| State | Condition | Next state | Code |
|---|---|---|---|
| Waiting `$00` | `move_timer` = 0 | Moving `$01` | `update_slider` |
```

## 4. The entity sections

A program often has many items of one kind: levels, rooms, enemies, tunes. Give each item one section of the same form, in a page for a group of items. Each section has these parts:

1. **The description.** What the item is, in one paragraph. Embed the image of the item when an asset or the reference has one.
2. **The data.** The entries of the item in each table, with the values. Write the names without links.
3. **The setup.** What the init handler of the item does, in a few sentences. Link the handler one time.
4. **The behaviour.** What the frame handler of the item does: a state diagram and a transition table.
5. **The links to other items.** The conditions in other items that change this item, for example a door that opens when another room is empty.

End the group page with a table of the dependencies between the items.

## 5. The data-format page

One page for each format of data, for example a packed map, a music stream or a sprite format. It has these parts:

1. **Where the data is.** The table of pointers, the range of the data, and the routine that reads it. Link the routine one time.
2. **The byte layout.** A table of each byte or bit field, with its meaning. For a stream: each command byte, its arguments and what it does.
3. **The decoder.** Pseudo-code of the routine that reads the format.
4. **A worked example.** The first bytes of one item: read them in the listing of the project knowledge, and tell what each byte means.
5. **The assets.** A link to the extracted files and images, for example `../assets/rooms/room00.png`. Embed the image.

```markdown
| Byte | Meaning |
|---|---|
| `$80` | End of the stream. |
| `$81-$FF` | The next `b & $7F` bytes are cells. |
| `$01-$7F` | The next byte, `b` times. |
```

## 6. The development page

One page, `docs/development.md`, that tells how the authors made the program, as the code and the data tell it. Keep the bytes that you found apart from your conclusions about where they came from. The facts come from the code, the texts and the leftovers. Get the leftovers from the leftover spaces of the project knowledge. If the knowledge has none, find the leftovers of the development in the program. This page is one of the most interesting pages for a reader. Explain each trace in depth: what the bytes are, how you identified them, and what they tell. Compare an old copy with the version that runs, byte by byte when it helps. Use the parts that the program has evidence for:

1. **The authors and the version.** The names, the dates and the version texts in the program, for example a credit line or "REV.2".
2. **The tools and the computer of the development.** The format of the source text in the leftovers, and the assembler. The computer that the authors used, for example an Apple II with a cross-assembler.
3. **Other versions of the program.** Traces of a version for another computer, for example key codes of the Atari 8-bit.
4. **Old versions in the image.** Old copies of code, tables, graphics or music. Tell what changed between the old copy and the version that runs.
5. **The original names.** Fragments of a symbol table or source text that give the names of the authors. Tell which names of the knowledge come from them.
6. **Unused and unfinished parts.** Code that nothing calls, texts and graphics that nothing shows, debug code and test code. Tell what each part did, or was to do.
7. **What the development tells.** A short statement about history, marked **Inference**, for example a possible order in which the authors made the parts. Give the other possible interpretations.

For each fact, give the evidence. A leftover in another space of the knowledge has no line in the source. Write its name without its address. Then give its space and its address, for example "`old_demo_input_stream` in bank3 at `$F300`".

## 7. The copy protection page

One page, `docs/protection.md`, that explains the copy protection of the program in depth. This page is one of the most interesting pages for a reader. It has these parts:

1. **The scheme.** How the protection works as a whole. Tell about the disk or the loader, and the marks that the loader leaves in memory. Tell which keys the program compares.
2. **Each check.** For each check, tell where it is and when it runs. Tell what it compares, and how the program hides it. Link the code of the check one time. Use a table for a summary of the checks, without links.
3. **The effect of a failed check.** What the program does when a check fails. Examples are a crash at once, a slow change of code, damaged data and a wipe of memory. Tell how long the effect takes to show.
4. **The releases.** In one or two sentences: which checks still run in each release. When a crack changed bytes of the program to stop a check, tell which bytes, and link the code of the change one time.
5. **The rebuild.** The switch that turns the protection off, the bytes that it changes, and the runs that show that the program operates without it. Tell in words what each run did.
6. **Still open.** The checks that no run reached, and the run that can reach them.
