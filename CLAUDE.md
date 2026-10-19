# CLAUDE.md — Guidance for AI Coding Agents

This file orients AI agents (Claude Code and others) working in the **Nexus Code** repository. Read it before making changes. Human-facing planning lives in `docs/`. The detail of each feature lives beside its code and is listed under **What exists** below; read the note for what you are changing before you change it.

## What this project is

Nexus Code is a **standalone code editor** — a fork of `microsoft/vscode` (VSCodium base) in the spirit of Cursor / Windsurf / Antigravity. It is **not** a VS Code extension pack; it is a full, rebranded desktop application. Three differentiating features layer on top of the VS Code core:

1. **Architecture-First Explorer** — interactive dependency graph with two-way sync to the file tree.
2. **Node-Code** — collapse a code selection into a visual node (inputs/outputs) inside the editor.
3. **Local AI panel** — assistant backed by local models via **Ollama** (HTTP `http://localhost:11434`).

The full vision, phased plan, and MVP scope are in `docs/ROADMAP.md` and `docs/MVP.md`. Architecture and where each feature lives (core patch vs. built-in extension) are in `docs/ARCHITECTURE.md`.

## Current status: MVP functional (phases 0–3 done)

**Phases 0–3 complete** (2026-07-03). The editor builds, runs rebranded as "Nexus Code", and ships both flagship extensions. The only open MVP item is the Windows installer (deliberately deferred; not needed for development).

**Where the code lives:** this repository **is** the editor — **`MF-DEEV/Nexus-Code`**, trunk branch **`main`** (moved from `DEV-industry/Nexus-Code` in October 2026 when that account was suspended — every branch came across unchanged, the issues and PRs did not, so a number like `#42` in code or notes names an issue of the old repo; a standalone repo derived from `microsoft/vscode` at tag `1.126.0`; key commits `06a222cd` rebrand+AI panel, `ba9eea86` Copilot chat removal, `c2c949eb` dependency graph). Docs and planning live in `docs/`. For upstream rebases add the `upstream`=microsoft/vscode remote. Setup from scratch: `docs/GETTING-STARTED.md`. (History note: this repo was originally a GitHub fork of `microsoft/vscode` with docs in a separate repo — both were consolidated here and the fork was detached into a standalone repo so commits count as contributions.)

**What exists:**
- `extensions/nexus-ai` — AI chat panel (secondary sidebar): Ollama behind a `ModelProvider` interface, model picker, model library, one-click install with progress, streaming chat, editor context. E2E verified against a live model.
  Its notes: [`extensions/nexus-ai/CLAUDE.md`](extensions/nexus-ai/CLAUDE.md), which Claude Code loads on its own when a file in the extension is read, maps the extension's files to these notes in `extensions/nexus-ai/notes/`:
  - [`cloud-and-models.md`](extensions/nexus-ai/notes/cloud-and-models.md) — answering somewhere other than this machine (API keys, CLI subscriptions, `ModelRouter`), the model library window and the catalogue behind it.
  - [`tab-completion.md`](extensions/nexus-ai/notes/tab-completion.md) — Tab: grey inline completions through Ollama's fill-in-the-middle endpoint.
  - [`next-edit.md`](extensions/nexus-ai/notes/next-edit.md) — the other half of Tab: after a change, where the same change goes next, and the two-step Tab that jumps then takes it.
  - [`inline-prompt.md`](extensions/nexus-ai/notes/inline-prompt.md) — asking in the file: Ctrl+K on a selection, the answer streamed into the document (core patch).
  - [`problem-actions.md`](extensions/nexus-ai/notes/problem-actions.md) — the lightbulb on a problem: Fix with Nexus AI (the bar over the function it is in, sent without typing) and Explain with Nexus AI (a Chat turn in the panel).
  - [`terminal.md`](extensions/nexus-ai/notes/terminal.md) — asking in a terminal (Ctrl+K there, core patch) and reading one (`@terminal`, Explain/Fix the Last Terminal Command).
  - [`browser.md`](extensions/nexus-ai/notes/browser.md) — looking at the running app: the agent's headless browser, dev-server discovery, the page check after every change.
  - [`changes.md`](extensions/nexus-ai/notes/changes.md) — reviewing a change in the file (core patch), checkpoints and going back, and the pending-changes bar.
  - [`background-tasks.md`](extensions/nexus-ai/notes/background-tasks.md) — background tasks, each in a worktree of its own, and how their work comes home.
  - [`agent.md`](extensions/nexus-ai/notes/agent.md) — Agent mode: the tag protocol, the loop, running commands, reading the editor's problems.
  - [`tests.md`](extensions/nexus-ai/notes/tests.md) — the tests as part of the loop: the command read out of `AGENTS.md`, three rounds of red, a test written beside the change, and a test changed while the tests were failing said out loud.
  - [`modes-and-edits.md`](extensions/nexus-ai/notes/modes-and-edits.md) — the five modes and the `nexus-edit` conflict-block edit path.
  - [`tools-and-mcp.md`](extensions/nexus-ai/notes/tools-and-mcp.md) — the MCP bridge (core patch) and tool calling over three wires.
  - [`usage.md`](extensions/nexus-ai/notes/usage.md) — what a question used and cost.
  - [`panel.md`](extensions/nexus-ai/notes/panel.md) — the panel webview, files named in a question and `@` pills, the reasoning trail.
  - [`images.md`](extensions/nexus-ai/notes/images.md) — a picture in the question.
  - [`codebase-index.md`](extensions/nexus-ai/notes/codebase-index.md) — `@codebase` and the agent's `search_codebase`: the index, BM25F + embeddings fused by rank.
  - [`project-rules.md`](extensions/nexus-ai/notes/project-rules.md) — the project's own `AGENTS.md` given to the model with every question.
  - [`add-to-chat.md`](extensions/nexus-ai/notes/add-to-chat.md) — pointing at something and saying "this": Ctrl+L, the editor and Explorer menus, the pinned pill and how what it points at is read.
  - [`commands.md`](extensions/nexus-ai/notes/commands.md) — `/` in the composer: the project's own prompts (`.nexus/commands`, `.github/prompts`, `.claude/commands`), run by name, one message in the mode the file asks for when that raises nothing.
  - [`mentions.md`](extensions/nexus-ai/notes/mentions.md) — what `@` names besides a file: folders, symbols, `@problems` and `@docs`.
  - [`structure.md`](extensions/nexus-ai/notes/structure.md) — chat context from the graph and Blueprint, and the AI commands that drive the graph, Node-Code and Blueprint.
  - [`git.md`](extensions/nexus-ai/notes/git.md) — the reader's own changes: the commit message in the Source Control box (never committed), `@git`, Review My Changes, and a branch described for its pull request (a small core patch in `scmInput.ts`).
- `extensions/nexus-graph` — dependency graph (side bar): per-language lexers and resolvers (JS/TS with tsconfig aliases and workspace packages, Python, Go, Rust, Java) behind `DependencyAnalyzer`, kept current by a file watcher, vendored Cytoscape webview, two-way editor sync, `nexusGraph.*` settings. E2E verified. Notes: [`extensions/nexus-graph/CLAUDE.md`](extensions/nexus-graph/CLAUDE.md) — how each language is read and resolved, the layered layout, what the panel is for, dragged positions, how a drag feels, the chalk drawing, Visual Debugging (core patch in `debugModel.ts`) and the Explorer/Architecture tabs (core patch in `explorerViewlet.ts`).
- `extensions/nexus-blueprint` — Blueprint (phase 6, in progress): one function drawn as nodes with pins and exec/data wires, editable in both directions. Notes: [`extensions/nexus-blueprint/CLAUDE.md`](extensions/nexus-blueprint/CLAUDE.md) — the invariants that make the write direction safe, editing, the palette, the canvas — and [`extensions/nexus-blueprint/notes/diff.md`](extensions/nexus-blueprint/notes/diff.md) for a change seen as a difference in the graph.
- Node-Code (`src/vs/workbench/contrib/nexus/`): `Ctrl+Alt+N` collapses a selection into a block naming its inferred inputs/outputs, `Ctrl+Alt+M` toggles the node under the cursor, clicking one marks its upstream/downstream neighbours. Lines are hidden via `setHiddenAreas(ranges, this)`; the block lives in the overlay layer because view-zone DOM never receives clicks, and its zone needs `showInHiddenAreas` or it collapses to 0px. Definitions persist per file in workspace storage.
- Moving a setup to another machine (#43, `contrib/nexus/browser/profileTransfer.ts`): there is no Settings Sync, on purpose — product.json has no `configurationSync.store`, so upstream's sync UI never registers, and we found no maintained open server to point it at. Instead "Profiles: Export Current Profile..." and "Profiles: Import Profile from File..." in the palette, and a `nexusProfileTransfer` step in the Setup walkthrough, over upstream's own `.code-profile` export. Import makes a new profile, unless one of that name exists: then the editor's button reads Replace and, confirmed, overwrites it (Default included). Nothing secret travels because of three upstream facts: SecretStorage (API keys) and extension state (`nexusAi.model`, the Cloud tab's connections) are both `StorageTarget.MACHINE`, and the export's global state keeps `StorageTarget.USER` alone. `profileTransfer.test.ts` pins all three through the real classes, on storage laid out the way the Default profile shares the application database. What travels and what doesn't, for readers, is README's "Moving your setup to another machine".
- Core patches under `src/vs/workbench/contrib/nexus/` have no notes file beside them, on purpose: that folder is in the retrieval evals' corpus, where a page of prose outranks the code it describes. Their notes live with the feature they belong to:
  - `browser/{inlinePrompt,inlinePromptWidget}.ts`, `common/promptRegion.ts` → [`extensions/nexus-ai/notes/inline-prompt.md`](extensions/nexus-ai/notes/inline-prompt.md) (and `problem-actions.md` for `ask` and `linesFor`)
  - `browser/inlineEditController.ts` → [`extensions/nexus-ai/notes/changes.md`](extensions/nexus-ai/notes/changes.md) (and `inline-prompt.md`)
  - `browser/sessionChanges.ts` → [`extensions/nexus-ai/notes/changes.md`](extensions/nexus-ai/notes/changes.md)
  - `browser/{terminalPrompt,terminalPromptWidget,terminalPromptActions}.ts` → [`extensions/nexus-ai/notes/terminal.md`](extensions/nexus-ai/notes/terminal.md)
  - `browser/{mcpBridge,mcpWindow,mcpMarks}.ts` → [`extensions/nexus-ai/notes/tools-and-mcp.md`](extensions/nexus-ai/notes/tools-and-mcp.md) (and `browser.md`)
  - `browser/nexusOverlay.ts`, the window every overlay shares → [`extensions/nexus-ai/notes/tools-and-mcp.md`](extensions/nexus-ai/notes/tools-and-mcp.md) (and `background-tasks.md`)
  - `browser/{modelLibrary,makerMarks}.ts` → [`extensions/nexus-ai/notes/cloud-and-models.md`](extensions/nexus-ai/notes/cloud-and-models.md)
  - `browser/tasksWindow.ts` → [`extensions/nexus-ai/notes/background-tasks.md`](extensions/nexus-ai/notes/background-tasks.md)
  - `browser/nodeCode*.ts`, `common/{nodeCode,nodeCodeApi}.ts` → Node-Code, above, and [`extensions/nexus-ai/notes/structure.md`](extensions/nexus-ai/notes/structure.md)
  - `browser/webviewTip.ts`, a menu row's tooltip drawn beside the AI panel → [`extensions/nexus-ai/notes/panel.md`](extensions/nexus-ai/notes/panel.md)
  - `browser/profileTransfer.ts` → the "Moving a setup" line above
  - `browser/nexus.contribution.ts` registers all of the above; read the note of the feature whose registration you are changing (the terminal prompt's is discussed in [`terminal.md`](extensions/nexus-ai/notes/terminal.md), `useCtrlK` in [`inline-prompt.md`](extensions/nexus-ai/notes/inline-prompt.md)); a stylesheet in `browser/media/` goes with the widget it styles

**Across the repo:**

A new extension needs registering in three places: `build/gulpfile.extensions.ts`, `build/npm/dirs.ts`, and the `test-nexus-extensions*` globs in the root `package.json`.
- CI (`.github/workflows/nexus-ci.yml`): branding validation, compile, layer check, eslint, then the node and browser unit suites. Tests run against **transpiled** output — `npm run compile` mangles class names and upstream suites assert on them. The inherited upstream workflows are set to `workflow_dispatch`; they fail by construction in this fork.
- Icons (`build/nexus/build-icons.ts`): every raster icon is generated from `resources/nexus/nexus-icon-1024.png` — .ico (7 sizes), .icns (8 entries), and the win32/linux/server PNGs. The artwork is white line work that arrived **on an opaque black tile**, which is what the shell showed in the task bar; alpha is recovered from luminance with a black point of 32 and a white point of 240, which are the two ends of the measured histogram (89% of the tile sits at luma 20-29 and the strokes at 240-255), so the ground goes fully clear and the antialiasing survives. RGB is written as white everywhere, which is why the downscale can average alpha alone and no fringe is possible. `validate-branding.ts` now fails on an icon whose corners are opaque or that is less than 40% transparent, checking the PNGs and the large .ico entries — proven by putting the old tile back and watching it exit 1. A dev build embeds its icon in the exe, so after regenerating run `node_modules/rcedit/bin/rcedit.exe ".build/electron/Nexus Code.exe" --set-icon resources/win32/code.ico` (the app must be closed) or rebuild `.build/electron`; the packaged app picks it up from `winIcon` on its own.
- Core patches, all marked **`NEXUS PATCH`** (grep for it): product.json identity/Open VSX, Copilot/defaultChatAgent removal guards (6+ files, including the ripgrep-shim step of desktop packaging in `build/gulpfile.vscode.ts`), chat UI hiding, hygiene/filters allowances, `code.bat` env hardening, the MCP bridge and the overlay windows (inside `contrib/nexus/`, with `build/lib/i18n.resources.json` the one upstream file any of them touches), the Setup walkthrough's profile-transfer step (`welcomeGettingStarted/common/gettingStartedContent.ts`, #43) and its next-edit step beside it (with `media/nexusNextEdit.svg`, see [`next-edit.md`](extensions/nexus-ai/notes/next-edit.md)) - and without upstream's video-tutorial step or any link to VS Code's site (Git's download page and the in-editor Workspace Trust screen instead; `walkthroughs.test.ts` fails on one coming back), no second question about a sign-in the reader asked for in the MCP window (`api/browser/mainThreadMcp.ts`, `contrib/url/browser/trustedDomainsValidator.ts`, one line each), the page a sign-in comes back to (`api/node/loopbackServer.ts`, see [`tools-and-mcp.md`](extensions/nexus-ai/notes/tools-and-mcp.md)), `IMcpRegistry.setSavedInput` taking a resolved value so the MCP catalogue's tokens are kept with the secrets (`mcp/common/mcpRegistry{,Types}.ts`, see [`tools-and-mcp.md`](extensions/nexus-ai/notes/tools-and-mcp.md)), upstream's "Generate Commit Message" kept out of the Source Control box where there is no default chat agent (`scm/browser/scmInput.ts`, see [`git.md`](extensions/nexus-ai/notes/git.md)), four lines in `editor/contrib/inlineCompletions/browser/model/inlineCompletionsSource.ts` so that a request a provider *announced* is not answered from the one the last keystroke already made (see [`next-edit.md`](extensions/nexus-ai/notes/next-edit.md)), and the slides of Animate UI's tabs where the current item is found only in code: the editor tabs' pill (`parts/editor/multiEditorTabsControl.ts`, beside the tabs because they are found by index), the activity bar's and panel tabs' mark (`parts/compositeBarActions.ts`), the radio control (`base/browser/ui/radio/radio.ts`), the menus' entrance in `base/browser/ui/menu/menu.ts`, whose CSS reaches a shadow root, and the exits and entrances upstream widgets had none of: the quick input (`quickInputController.ts`), hovers (`platform/hover/browser/hoverWidget.ts`, whose copy is lifted over the workbench because its context view hides with it), dialogs (`base/browser/ui/dialog/dialog.ts`), the notification centre and toasts (`parts/notifications/`), completions and parameter hints (`suggestWidget.ts`, `parameterHintsWidget.ts`), and the side bar's sections folding over the accordion's 350ms (`base/browser/ui/splitview/paneview.ts`). A context view itself has no exit: a menu draws in a shadow root, which a copy cannot carry.
- **Motion is Animate UI's** (animate-ui.com, the `@animate-ui` registry in the shadcn MCP server): every interactive thing takes its behaviour from an item there, never a timing of its own. The values, and which item each interaction is, are in `src/vs/base/common/nexusMotion.ts`; `build/nexus/motion-tokens.ts` writes them into the stylesheets (and fails CI on drift) and copies the webview helpers `extensions/nexus-ai/media/nexusMotion.{css,js}` into nexus-graph and nexus-blueprint. The workbench's side is `vs/base/browser/ui/nexusMotion` (`SlidingIndicator`, `removeWithExit`/`leaveWithExit` for an exit played on a copy - `lift` lays it over the workbench in a bare copy of its host, for a host that hides as it goes - with `menuExit`, `tooltipExit` and `removeWithDialogExit`, `popoverEnter` for something shown by code, `markArriving`) and `contrib/nexus/browser/media/nexusMotion.css`, which also moves upstream widgets by CSS alone where it can (buttons, list rows, popups, find, zones, tabs' words), all under `.monaco-enable-motion`, so reduce motion stills everything. Something drawn afresh on every change can never transition: a tab, chip or bar is built once and only told its state.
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
| Package macOS app (Apple Silicon) | `npm run gulp vscode-darwin-arm64-min` → `../VSCode-darwin-arm64/Nexus Code.app` | `[available]` (~1 min after compile) |

The macOS `.app` comes out only linker-signed (identifier `Electron`, no sealed resources): copy it with `ditto` and run `codesign --force --deep --sign -` on the copy before using it as an installed app. The server packaging (`vscode-reh*`) still calls the Copilot ripgrep shim unguarded and would fail the same way the desktop package did before its guard.

**Toolchain requirements (verified working):** Node 24.x (`.nvmrc` = 24.15.0; check enforces same major, ≥ minor.patch), npm < 12, Python 3, VS 2022 with C++ workload **plus** Spectre-mitigated libs + ATL + ATL/Spectre components (MSB8040 otherwise). Legacy `msvs_version` in `.npmrc` breaks node-gyp's VS discovery — must be absent. Details: `docs/SETUP-WINDOWS.md`.

## Core principles for agents working here

1. **Stay close to upstream.** This is a fork of a huge, actively-developed codebase. Prefer additive changes in isolated modules over edits scattered through VS Code core, so upstream rebases stay tractable. Every core patch is a future merge conflict — justify it.
2. **Feature placement matters** (see `docs/ARCHITECTURE.md`):
   - AI panel and Graph view should live as **built-in extensions / webviews** wherever possible (low upstream coupling).
   - Node-Code needs editor internals (view zones aren't in the extension API) → **core patch**, kept in a clearly-marked, self-contained area.
3. **Abstract the model provider.** All AI calls go through a provider interface. Ollama is the first implementation; LM Studio (OpenAI-compatible) and others come later. Never hardcode `localhost:11434` outside the Ollama provider.
4. **Local-first, private by default.** No telemetry — if you touch product config, telemetry stays off. A question is answered on this machine unless the reader has connected a service by hand in the Cloud tab, which nothing does for them and no default turns on; with nothing connected, the editor makes no request to any model API anywhere. Adding a remote backend means adding it to `pure/cloud.ts` behind that same gate, never widening the gate.
5. **Windows first.** Code must build and run on Windows 10/11 x64. Don't assume a POSIX shell in build scripts; the primary shell here is PowerShell (a Bash tool is also available for POSIX scripts).
6. **Branding = "Nexus Code".** Product name is final. When rebranding, the source of truth is `product.json` (see `docs/ROADMAP.md` Phase 1).

## Repo conventions

- Language of code & code comments: **English**. Human planning docs in `docs/` are written in **Polish** (the maintainer's working language); `README`, `CLAUDE.md`, and `AGENTS.md` are in English for tooling/interop.
- Keep new Nexus-specific code under a clearly namespaced area (proposed: `src/vs/workbench/contrib/nexus/…` for core patches, `extensions/nexus-*` for built-in extensions). Confirm the exact layout when Phase 0 lands and record it here.
- **Feature notes.** This file keeps one line per feature; the detail goes in `extensions/<extension>/CLAUDE.md` or `extensions/<extension>/notes/<feature>.md`, and is updated in the same commit as the code it describes. Not under an extension's `src/` or `media/`, `docs/` or `src/vs/workbench/contrib/nexus/`: those are the retrieval evals' corpus. Each extension's `.vscodeignore` excludes `AGENTS.md`, `CLAUDE.md` and `notes/**`, so none of it ships. An extension's own `AGENTS.md` stays a few lines pointing at its `CLAUDE.md`: Nexus AI's project-rules reader takes `AGENTS.md` before `CLAUDE.md` in each folder and fits the whole chain into 8000 characters nearest-first, so a long file there pushes the root `AGENTS.md` out of the prompt when Nexus is used on this repository. This file loads into every session; `build/nexus/check-agent-notes.ts` (run in CI) fails if it grows past 25k characters or a note past 40k, and on any relative link in them that does not resolve.
- Don't commit secrets, model weights, or `node_modules`.

## Where to look

- `docs/GETTING-STARTED.md` — zero-to-running runbook (clone from `MF-DEEV/Nexus-Code`, branch `main`; env traps: `msvs_version`, `ELECTRON_RUN_AS_NODE`; verified build steps).
- `docs/MVP.md` — scope of the first shippable version + acceptance criteria.
- `docs/ROADMAP.md` — phases 0–6, ordered.
- `docs/ARCHITECTURE.md` — technical design, feature-by-feature placement, risks.
- `docs/SETUP-WINDOWS.md` — build prerequisites on Windows.
