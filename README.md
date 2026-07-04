# Nexus Code

**Nexus Code** is a standalone code editor — a fork of [Visual Studio Code](https://github.com/microsoft/vscode) (built on the free VSCodium base) that rethinks how developers navigate and interact with code.

Instead of relying only on text files and folder trees, Nexus Code treats **code architecture as a first-class object**:

- 🕸️ **Architecture-First Explorer** — an interactive dependency graph that lives alongside the classic file tree, with two-way sync between them.
- 🧩 **Node-Code** — turn any selection of code into a visual node with named inputs/outputs, expandable inline.
- 🤖 **Local-first AI** — a context-aware assistant powered entirely by **your own local models** via [Ollama](https://ollama.com), with one-click model install and automatic detection of models already on your machine.

No cloud API keys. No telemetry. Your code and your models stay on your machine.

> **Status:** ✅ MVP functional (phases 0–3). The editor builds and runs (Windows and Linux) with the AI panel (Ollama) and the dependency graph working end-to-end. **This repository is the editor** — a fork of [`microsoft/vscode`](https://github.com/microsoft/vscode) on branch `nexus`, with all planning and docs under [`docs/`](docs/). Remaining for formal MVP: the Windows installer. See [`docs/ROADMAP.md`](docs/ROADMAP.md) for phase status.

## Documentation

| Doc                                                 | Purpose                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| [`docs/GETTING-STARTED.md`](docs/GETTING-STARTED.md) | **Start here** — zero-to-running-dev-build runbook (new machine)  |
| [`docs/MVP.md`](docs/MVP.md)                        | What the first shippable version does, and how we know it's done |
| [`docs/ROADMAP.md`](docs/ROADMAP.md)                | Full phased plan (Phase 0 → 6)                                   |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)      | Technical architecture and design decisions                      |
| [`docs/SETUP-WINDOWS.md`](docs/SETUP-WINDOWS.md)    | How to set up the Windows build environment                      |
| [`CLAUDE.md`](CLAUDE.md) / [`AGENTS.md`](AGENTS.md) | Guidance for AI coding agents working in this repo               |

## Platform

Windows first (Windows 10/11, x64). macOS and Linux follow after MVP.

## License

Nexus Code is MIT licensed (see [`LICENSE.txt`](LICENSE.txt)). It builds on `microsoft/vscode`, which is MIT licensed. The official Microsoft VS Code Marketplace and Microsoft branding are **not** redistributable in a fork — Nexus Code ships its own branding and uses the [Open VSX](https://open-vsx.org) extension registry.
