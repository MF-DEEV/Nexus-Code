# AGENTS.md

Cross-tool instructions for AI coding agents working in **Nexus Code**.

This file is the ecosystem-standard entry point (`AGENTS.md`). The full, detailed guidance lives in **[`CLAUDE.md`](CLAUDE.md)** and the per-feature notes it points to (`extensions/*/CLAUDE.md`, `extensions/*/notes/`) — read it, and the note for whatever you are changing. This file is a short mirror so any agent/tool finds the essentials.

## TL;DR

- **Project:** Nexus Code — a standalone editor, forked from `microsoft/vscode` (VSCodium base), like Cursor/Windsurf. Not an extension pack.
- **Three features:** (1) architecture dependency **graph** synced to the file tree, (2) **Node-Code** — collapse code selections into visual nodes, (3) **local AI panel** via **Ollama** (`http://localhost:11434`).
- **Status:** MVP functional (phases 0–3 done; installer pending). This repo **is** the editor — standalone repo `MF-DEEV/Nexus-Code`, trunk branch `main`. Setup: `docs/GETTING-STARTED.md`.
- **Platform:** Windows first (10/11 x64; primary shell PowerShell); also builds/runs on Linux and macOS.
- **Non-negotiables:** local-first by default (a question is answered on this machine unless the reader has connected a service by hand in the panel's Cloud tab; nothing does that for them), telemetry off, stay close to upstream, abstract the model provider, product name is **"Nexus Code"**.
- **The agent's browser** (`extensions/nexus-ai/src/{browserServer,devServers}.ts`, `agent/browserTools.ts`, `pure/{browserTools,browserWords,browserConsole,devServer,browserChip,browserLaunch}.ts`): Agent mode opens the running app in a headless browser of its own, reads what the page logs, and is told after every change whether the page still logs it. The browser server is `@playwright/mcp` shipped as a dependency of the extension and run by the editor's own Node — never fetched at run time, never `npx`. Nothing is downloaded without a click (the one download, Playwright's Chromium where a machine has no Chrome or Edge, is a button with the size on it).
- **VS Code core build/coding guidance:** see `.github/copilot-instructions.md` and `.claude/CLAUDE.md` (inherited from upstream — layering, TS validation, style).

## Build and test

Windows is the primary platform; these are the same commands on macOS and Linux. Run them from the repository root.

| What | Command |
|---|---|
| Install dependencies | `npm install` |
| Compile (client + built-in extensions) | `npm run compile` |
| Run the editor from sources | `.\scripts\code.bat` (Windows) or `./scripts/code.sh` |
| Type-check the client | `npm run typecheck-client` |
| Type-check the built-in extensions | `npm run gulp compile-extensions` |
| Unit tests, Nexus extensions | `npm run test-nexus-extensions` |
| Unit tests, core | `npm run test-node` |
| Layer check | `npm run valid-layers-check` |
| Lint | `npx eslint extensions/nexus-ai/src extensions/nexus-graph/src extensions/nexus-blueprint/src src/vs/workbench/contrib/nexus build/nexus` |

CI (`.github/workflows/nexus-ci.yml`) runs the branding check, the two type-checks, the layer check, eslint and the unit suites; run them here before pushing rather than waiting for it.

## Rules of thumb

1. Prefer additive changes in isolated modules over scattered core edits — every core patch is a future merge conflict.
2. AI panel + Graph → built-in extensions / webviews. Node-Code → core patch (view zones aren't in the extension API).
3. All AI calls go through a provider interface; `localhost:11434` only inside the Ollama provider.
4. Code + comments in English; planning docs in `docs/` in Polish.

See `docs/` for MVP scope, roadmap, and architecture.
