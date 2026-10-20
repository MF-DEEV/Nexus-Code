# Nexus Code

**Nexus Code** is a standalone code editor — a fork of [Visual Studio Code](https://github.com/microsoft/vscode) (built on the free VSCodium base) that rethinks how developers navigate and interact with code.

Instead of relying only on text files and folder trees, Nexus Code treats **code architecture as a first-class object**:

- 🕸️ **Architecture-First Explorer** — an interactive dependency graph that lives alongside the classic file tree, with two-way sync between them.
- 🧩 **Node-Code** — turn any selection of code into a visual node with named inputs/outputs, read from a real parse of the code; nodes nest, expand inline, and stay on their code when the file changes outside the editor.
- 🤖 **Local-first AI** — a context-aware assistant powered entirely by **your own local models** via [Ollama](https://ollama.com), with one-click model install and automatic detection of models already on your machine.

No telemetry, and nothing leaves your machine by default: your code and your models stay here. A cloud model, a CLI subscription, or a [SearXNG](https://docs.searxng.org) instance for `@web` web search is used only after you connect it yourself in the AI panel's **Cloud** tab.

> **Status:** ✅ MVP functional (phases 0–3). The editor builds and runs (Windows, Linux and macOS) with the AI panel (Ollama) and the dependency graph working end-to-end. **This repository is the editor** — a fork of [`microsoft/vscode`](https://github.com/microsoft/vscode) on branch `main`, with all planning and docs under [`docs/`](docs/). Remaining for formal MVP: the Windows installer. See [`docs/ROADMAP.md`](docs/ROADMAP.md) for phase status.

## Documentation

| Doc                                                 | Purpose                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| [`docs/GETTING-STARTED.md`](docs/GETTING-STARTED.md) | **Start here** — zero-to-running-dev-build runbook (new machine)  |
| [`docs/MVP.md`](docs/MVP.md)                        | What the first shippable version does, and how we know it's done |
| [`docs/ROADMAP.md`](docs/ROADMAP.md)                | Full phased plan (Phase 0 → 6)                                   |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)      | Technical architecture and design decisions                      |
| [`docs/SETUP-WINDOWS.md`](docs/SETUP-WINDOWS.md)    | How to set up the Windows build environment                      |
| [`CLAUDE.md`](CLAUDE.md) / [`AGENTS.md`](AGENTS.md) | Guidance for AI coding agents working in this repo               |

## Moving your setup to another machine

Nexus Code has no account and no background sync, so your settings only leave the machine when you move them yourself:

1. On the machine you're leaving, run **Profiles: Export Current Profile...** from the Command Palette, or press **Export Profile** in the *Get started with Nexus Code* walkthrough. If you're on the Default profile you'll be asked to name it first; pick a name other than *Default*. Then pick **Local** and save the `.code-profile` file. (Picking **GitHub** saves it as a secret gist instead, and asks you to sign in to GitHub.)
2. On the other machine, run **Profiles: Import Profile from File...** and choose that file. Nexus Code shows what's in it and makes a new profile from it when you press **Create**, first asking you to trust any extension publisher you haven't trusted before. To switch to the new profile, press the check mark next to its name (**Use this Profile for Current Window**) or pick it from the Manage (gear) menu. Your other profiles stay as they were, with one exception: if a profile with the same name already exists there, the button says **Replace**, and confirming it overwrites that profile. Change the name before pressing it to keep both.

The file carries your settings (apart from ones that only make sense on one machine), keyboard shortcuts, snippets, tasks, UI state, and the extensions you installed from Open VSX, which download again on import.

It doesn't carry:

- API keys you gave Nexus AI. They're stored encrypted with a key from the OS keychain, never in a settings file.
- Services connected in the Nexus AI **Cloud** tab, or the model picked in the panel. Connect them again by hand on the new machine.
- Ollama models. Pull them again there. `nexusAi.ollama.baseUrl` does travel, so change it if it points at the old machine.
- Other extensions' saved state and sign-ins, your `mcp.json`, and (usually) extensions installed from a VSIX file.

Worth knowing:

- Keyboard shortcuts are copied as written: `ctrl` doesn't become `cmd` when you move from Windows to macOS.
- Application-wide settings such as `nexusAi.inlinePrompt.useCtrlK` are only read from the Default profile, so an imported profile ignores them. Set them again in Default if you need them.
- A profile can set things like `nexusAi.agent.allowedCommands`, so only import files you made or trust.

To keep two machines in step automatically, the [Sync Settings](https://open-vsx.org/extension/zokugun/sync-settings) extension on Open VSX syncs through a local folder, a git repository, rsync or WebDAV, with no account. It's third-party and we haven't audited it. (The older *Settings Sync* by Shan is deprecated on Open VSX and can't be installed.)

## Platform

Windows first (Windows 10/11, x64). macOS and Linux follow after MVP.

## License

Nexus Code is MIT licensed (see [`LICENSE.txt`](LICENSE.txt)). It builds on `microsoft/vscode`, which is MIT licensed. The official Microsoft VS Code Marketplace and Microsoft branding are **not** redistributable in a fork — Nexus Code ships its own branding and uses the [Open VSX](https://open-vsx.org) extension registry.
