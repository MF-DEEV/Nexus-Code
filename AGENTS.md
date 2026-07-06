# AGENTS.md

Cross-tool instructions for AI coding agents working in **Nexus Code**.

This file is the ecosystem-standard entry point (`AGENTS.md`). The full, detailed guidance lives in **[`CLAUDE.md`](CLAUDE.md)** — read it. This file is a short mirror so any agent/tool finds the essentials.

## TL;DR

- **Project:** Nexus Code — a standalone editor, forked from `microsoft/vscode` (VSCodium base), like Cursor/Windsurf. Not an extension pack.
- **Three features:** (1) architecture dependency **graph** synced to the file tree, (2) **Node-Code** — collapse code selections into visual nodes, (3) **local AI panel** via **Ollama** (`http://localhost:11434`).
- **Status:** MVP functional (phases 0–3 done; installer pending). This repo **is** the editor — standalone repo `DEV-industry/Nexus-Code`, trunk branch `main`. Setup: `docs/GETTING-STARTED.md`.
- **Platform:** Windows first (10/11 x64; primary shell PowerShell); also builds/runs on Linux.
- **Non-negotiables:** local-first (no remote AI APIs), telemetry off, stay close to upstream, abstract the model provider, product name is **"Nexus Code"**.
- **VS Code core build/coding guidance:** see `.github/copilot-instructions.md` and `.claude/CLAUDE.md` (inherited from upstream — layering, TS validation, style).

## Rules of thumb

1. Prefer additive changes in isolated modules over scattered core edits — every core patch is a future merge conflict.
2. AI panel + Graph → built-in extensions / webviews. Node-Code → core patch (view zones aren't in the extension API).
3. All AI calls go through a provider interface; `localhost:11434` only inside the Ollama provider.
4. Code + comments in English; planning docs in `docs/` in Polish.

See `docs/` for MVP scope, roadmap, and architecture.
