# CLAUDE.md — Guidance for AI Coding Agents

This file orients AI agents (Claude Code and others) working in the **Nexus Code** repository. Read it before making changes. Human-facing planning lives in `docs/`.

## What this project is

Nexus Code is a **standalone code editor** — a fork of `microsoft/vscode` (VSCodium base) in the spirit of Cursor / Windsurf / Antigravity. It is **not** a VS Code extension pack; it is a full, rebranded desktop application. Three differentiating features layer on top of the VS Code core:

1. **Architecture-First Explorer** — interactive dependency graph with two-way sync to the file tree.
2. **Node-Code** — collapse a code selection into a visual node (inputs/outputs) inside the editor.
3. **Local AI panel** — assistant backed by local models via **Ollama** (HTTP `http://localhost:11434`).

The full vision, phased plan, and MVP scope are in `docs/ROADMAP.md` and `docs/MVP.md`. Architecture and where each feature lives (core patch vs. built-in extension) are in `docs/ARCHITECTURE.md`.

## Current status: MVP functional (phases 0–3 done)

**Phases 0–3 complete** (2026-07-03). The editor builds, runs rebranded as "Nexus Code", and ships both flagship extensions. The only open MVP item is the Windows installer (deliberately deferred; not needed for development).

**Where the code lives:** this repository **is** the editor — **`DEV-industry/Nexus-Code`**, trunk branch **`main`** (a standalone repo derived from `microsoft/vscode` at tag `1.126.0`; key commits `06a222cd` rebrand+AI panel, `ba9eea86` Copilot chat removal, `c2c949eb` dependency graph). Docs and planning live in `docs/`. For upstream rebases add the `upstream`=microsoft/vscode remote. Setup from scratch: `docs/GETTING-STARTED.md`. (History note: this repo was originally a GitHub fork of `microsoft/vscode` with docs in a separate repo — both were consolidated here and the fork was detached into a standalone repo so commits count as contributions.)

**What exists:**
- `extensions/nexus-ai` — AI chat panel (secondary sidebar): Ollama behind a `ModelProvider` interface, model list, one-click model install with progress, streaming chat, editor context. E2E verified.
- `extensions/nexus-graph` — dependency graph (side bar): import-scan analyzer behind `DependencyAnalyzer`, vendored Cytoscape webview, two-way editor sync, `nexusGraph.*` settings. E2E verified.
- Visual Debugging (`nexus-graph`): a DAP tracker requests the full stack on an exception stop and paints the crash path red on the graph. Needs the debugger to actually pause, so a core patch in `debugModel.ts` enables "uncaught"-style exception filters by default (VS Code ships them off).
- Explorer/Architecture tabs (core patch in `explorerViewlet.ts`): the file tree and the graph are exclusive tabs in the side bar, collapsing to icons when the labels no longer fit.
- Node-Code (`src/vs/workbench/contrib/nexus/`): `Ctrl+Alt+N` collapses a selection into a block naming its inferred inputs/outputs, `Ctrl+Alt+M` toggles the node under the cursor, clicking one marks its upstream/downstream neighbours. Lines are hidden via `setHiddenAreas(ranges, this)`; the block lives in the overlay layer because view-zone DOM never receives clicks, and its zone needs `showInHiddenAreas` or it collapses to 0px. Definitions persist per file in workspace storage.
- AI ↔ structure (phase 5): `Nexus AI: Filter the Dependency Graph…` turns a sentence into a graph filter, `Map This File into Nodes` turns a model proposal into collapsed nodes. The model proposes **terms and boundaries, never ids or ports** — pure code resolves them against live state, so a hallucination matches nothing. Node-Code is reached through five commands in `contrib/nexus/browser/nodeCodeCommands.ts`; nexus-ai reaches the graph through `activate()` exports (`graphBridge.ts`), never `.exports` directly, which throws while the extension is inactive.
- Chat context (`nexus-ai/src/contextGatherer.ts`): a chat message carries **structure, not just text** — the function the cursor is in written out as numbered steps nested the way the code nests (from the Blueprint API), where the file sits among its neighbours (from the graph API), then the source. Both extensions are optional and each is raced against a 1.5s cap, because the graph analyses the whole workspace the first time it is asked and a chat message is not the moment to block on that. The parts are budgeted in that order, so a small window keeps the structure and loses the wall of source. What was attached is named on the message itself (`.context-note`) — an assistant that quietly reads more than you offered it is one you stop trusting.
- AI ↔ Blueprint (`nexusAi.changeFunction`): the model is shown one function with numbered lines and answers with changes named by **line number and the expression written there** — never a node id or a pin id, which it would invent. `nexus-ai/src/pure/blueprintChange.ts` resolves those against the live drawing (line → innermost node, `find` → the pin whose text matches exactly), and anything that resolves to nothing is reported rather than dropped. Every resolved change then goes through `planEdit` before a person sees it, so the review list says up front which ones would be refused and why. `nexus-blueprint` hands this out through `activate()` exports (`src/api/nexusBlueprint.d.ts`, copied into `nexus-ai/src/api` and guarded by `build/nexus/check-api-copies.ts`). Applying re-reads the file between changes and re-finds each node by its structural key, because the first change applied renames the ids the rest were written against.
- Blueprint gestures that are really edits: dragging a wire between two value pins is `setPin` with the producer's name (refused if that name is introduced further down the file — it would parse and then throw); between two execution pins it is `move`. A comment on a node is the file's own comment, read from the leading `//` run that touches the statement (a blank line means it belongs to the block, not the line) and written back as `setNote`.
- Blueprint canvas (`nexus-blueprint/media`): a free graph, not a list. **Execution reads left to right**, as in a Blueprint, and pins sit on the left and right edges. Two things stop that running off the edge of the world, both measured over the same 300 real functions: a nested body gets a band of its own below its parent instead of a column (4835px mean → 4099), and a run wraps when it reaches `WRAP_WIDTH` (→ 2281 mean, 9268 max), at the cost of a median drawing going from 7 wire crossings to 11. A vertical layout measures better still (464 mean) and was rejected — this reads like a Blueprint. `layout.pins` is the single answer both the layout and the canvas use for where a pin is. Anything drawn inside a box has to be counted in `nodeSize` **and** drawn to exactly that height: a comment left to find its own wrap put every pin below it 15px off the wire meant to reach it, so `Box.note` carries the height and `canvas.js` sets it. Nodes are dragged anywhere, the view pans (any drag on empty canvas, or the middle/right button) and zooms toward the pointer; `F` frames the graph, `Rearrange` lays it out again. Getting around a wide drawing: `Ctrl+F` searches everything written on the nodes (`src/pure/find.ts`), `Q` straightens the wires between the selected nodes and `Shift`+`W A S D` aligns their edges (`src/pure/arrange.ts`), and a minimap in the corner shows where the view is. Both of those run **extension-side** and answer over the protocol, so there is one set of rules rather than a second copy in the webview; only the minimap, which is a picture of the view and decides nothing, lives in `canvas.js`. Wires are the graph editor's own spline — the tangent is the clamped delta, weighted 1x forwards and 2x/1.5x backwards — so a wire doubling back loops instead of kinking. Colours are the documented `FLinearColor` defaults put through the same gamma the editor renders with (`src/pure/palette.ts`), which is why a boolean is that dark red and a collection that gold; header colours are the same values at 30% intensity. The channel between boxes is 120px because a pin hangs 15px outside its box at each end and a wire behind a box cannot be seen at all; widening it from 70 cost only 2281→2450px of mean width, since a wider run wraps sooner. Node positions are **view state**, kept in `workspaceState` under a structural key (`kind:title:ordinal`) so they survive an edit that shifts every node id — and stamped with `PLACES_VERSION`, because a position only means something next to the ones laid out around it: kept across a change to the layout, a few remembered nodes sit where the old arrangement put them and the rest are somewhere new, which is the drawing arriving as a pile.
- `extensions/nexus-blueprint` — Blueprint (phase 6, in progress): one function drawn as nodes with pins and exec/data wires, editable in both directions. `src/pure/` is vscode-free and parses with `require('typescript')`, which resolves to the shared copy declared in `extensions/package.json`. **The invariants that make the write direction safe, and must not be traded away:** one node covers exactly one statement, every pin carries the span of the expression it reads, nothing is ever reprinted (an edit is a span replacement), and `planEdit` re-parses the result and refuses anything that would stop the file parsing. Whatever has no pin-and-wire form becomes a `code` node showing its source verbatim — measured over 9954 real functions here, **100% draw with no such node at all** (was 98.3%; the tail was `delete`, `void x`, `yield`, nested `function`/`type`/`interface`/`enum` declarations, `do…while`, and multi-declarator `let a, b`). The `code` path stays because a statement this parser cannot read has to say so rather than go missing. A new extension needs registering in three places: `build/gulpfile.extensions.ts`, `build/npm/dirs.ts`, and the `test-nexus-extensions*` globs in the root `package.json`.
- CI (`.github/workflows/nexus-ci.yml`): branding validation, compile, layer check, eslint, then the node and browser unit suites. Tests run against **transpiled** output — `npm run compile` mangles class names and upstream suites assert on them. The inherited upstream workflows are set to `workflow_dispatch`; they fail by construction in this fork.
- Core patches, all marked **`NEXUS PATCH`** (grep for it): product.json identity/Open VSX, Copilot/defaultChatAgent removal guards (6+ files), chat UI hiding, hygiene/filters allowances, `code.bat` env hardening.
- Conventions to keep: exact MS copyright header on new files (hygiene enforces), new JS files must be listed in `.eslint-allowed-javascript-files`, vendored libs need `build/filters.ts` + `.eslint-ignore` exclusions, don't commit lockfile drift.

### Build & run (working directory: repo root)

| Task | Command | Status |
|---|---|---|
| Install deps | `npm install` | `[available]` |
| Compile | `npm run compile` | `[available]` (~2 min after install) |
| Watch build | `npm run watch` | `[available]` |
| Launch dev build (Windows) | `.\scripts\code.bat` | `[available]` |
| Run unit tests | `npm run test-node` | `[untested]` |
| Package Windows installer | `npm run gulp vscode-win32-x64` | `[untested]` |

**Toolchain requirements (verified working):** Node 24.x (`.nvmrc` = 24.15.0; check enforces same major, ≥ minor.patch), npm < 12, Python 3, VS 2022 with C++ workload **plus** Spectre-mitigated libs + ATL + ATL/Spectre components (MSB8040 otherwise). Legacy `msvs_version` in `.npmrc` breaks node-gyp's VS discovery — must be absent. Details: `docs/SETUP-WINDOWS.md`.

## Core principles for agents working here

1. **Stay close to upstream.** This is a fork of a huge, actively-developed codebase. Prefer additive changes in isolated modules over edits scattered through VS Code core, so upstream rebases stay tractable. Every core patch is a future merge conflict — justify it.
2. **Feature placement matters** (see `docs/ARCHITECTURE.md`):
   - AI panel and Graph view should live as **built-in extensions / webviews** wherever possible (low upstream coupling).
   - Node-Code needs editor internals (view zones aren't in the extension API) → **core patch**, kept in a clearly-marked, self-contained area.
3. **Abstract the model provider.** All AI calls go through a provider interface. Ollama is the first implementation; LM Studio (OpenAI-compatible) and others come later. Never hardcode `localhost:11434` outside the Ollama provider.
4. **Local-first, private by default.** No calls to remote AI APIs. No telemetry. If you touch product config, telemetry stays off.
5. **Windows first.** Code must build and run on Windows 10/11 x64. Don't assume a POSIX shell in build scripts; the primary shell here is PowerShell (a Bash tool is also available for POSIX scripts).
6. **Branding = "Nexus Code".** Product name is final. When rebranding, the source of truth is `product.json` (see `docs/ROADMAP.md` Phase 1).

## Repo conventions

- Language of code & code comments: **English**. Human planning docs in `docs/` are written in **Polish** (the maintainer's working language); `README`, `CLAUDE.md`, and `AGENTS.md` are in English for tooling/interop.
- Keep new Nexus-specific code under a clearly namespaced area (proposed: `src/vs/workbench/contrib/nexus/…` for core patches, `extensions/nexus-*` for built-in extensions). Confirm the exact layout when Phase 0 lands and record it here.
- Don't commit secrets, model weights, or `node_modules`.

## Where to look

- `docs/GETTING-STARTED.md` — zero-to-running runbook (clone from `DEV-industry/Nexus-Code`, branch `main`; env traps: `msvs_version`, `ELECTRON_RUN_AS_NODE`; verified build steps).
- `docs/MVP.md` — scope of the first shippable version + acceptance criteria.
- `docs/ROADMAP.md` — phases 0–6, ordered.
- `docs/ARCHITECTURE.md` — technical design, feature-by-feature placement, risks.
- `docs/SETUP-WINDOWS.md` — build prerequisites on Windows.
