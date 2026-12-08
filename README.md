<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/logo-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/media/logo-light.png">
    <img alt="Nexus Code" src="docs/media/logo-light.png" width="420">
  </picture>
</p>

<p align="center">
  A code editor that shows how your project fits together, with an AI that runs on your own machine.
</p>

<p align="center">
  <a href="LICENSE.txt"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-454c56?style=flat-square&labelColor=24292f"></a>
  <img alt="macOS, Windows, Linux" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-454c56?style=flat-square&labelColor=24292f">
  <img alt="Based on VS Code 1.126" src="https://img.shields.io/badge/based%20on-VS%20Code%201.126-454c56?style=flat-square&labelColor=24292f">
  <a href="https://ollama.com"><img alt="Local models through Ollama" src="https://img.shields.io/badge/models-Ollama-454c56?style=flat-square&labelColor=24292f"></a>
  <a href="https://open-vsx.org"><img alt="Extensions from Open VSX" src="https://img.shields.io/badge/extensions-Open%20VSX-454c56?style=flat-square&labelColor=24292f"></a>
  <img alt="No telemetry" src="https://img.shields.io/badge/telemetry-none-454c56?style=flat-square&labelColor=24292f">
</p>

<p align="center">
  <a href="#features">Features</a>&nbsp;&nbsp;&nbsp;
  <a href="#private-by-default">Privacy</a>&nbsp;&nbsp;&nbsp;
  <a href="#build-from-source">Build from source</a>&nbsp;&nbsp;&nbsp;
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img alt="Nexus Code: the dependency graph, a block folded into a node, a function edited as a Blueprint graph, and Cmd+K rewriting a selection" src="docs/media/hero.gif" width="100%">
</p>

Nexus Code is a desktop editor built on VS Code 1.126, so the editor, the terminal, debugging, Git and extensions from [Open VSX](https://open-vsx.org) work the way you're used to. It adds a dependency graph of your project that stays in step with the file tree, Node-Code, which folds a block of code into a card naming what goes in and what comes out, and an AI panel that answers with models running on your machine through [Ollama](https://ollama.com).

## Features

Shortcuts are written for macOS. On Windows and Linux, use <kbd>Ctrl</kbd> where they say <kbd>Cmd</kbd>.

### Dependency graph

The **Architecture** tab next to Explorer draws your project as a graph of files and the imports between them, laid out in layers. Click a file to see what it imports and what imports it, double-click to open it, and open any file to have the graph move to it. Imports are read by a lexer for each language, with resolvers for JavaScript and TypeScript (including `tsconfig` paths and workspace packages), Python, Go, Rust and Java, and the graph updates as files change.

<img alt="The dependency graph following the open file" src="docs/media/graph.gif" width="100%">

### Node-Code

Select a block and press <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>N</kbd>. The block folds into a card listing the values it reads and the ones it hands on. In TypeScript, JavaScript, Python, Go, Rust and Java these come from a real parse with every name resolved through its scope; in other languages the card marks them as a guess. Nodes can sit inside other nodes, open in place with <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd>, and find their code again after a checkout or an edit made outside the editor.

<img alt="A block of code folded into a node with its inputs and outputs" src="docs/media/node-code.gif" width="100%">

### AI panel and Agent mode

Ask about the open file, a selection, a folder, `@codebase`, `@git` or the last terminal command. In Agent mode the assistant reads files on its own, makes changes, runs the tests named in your `AGENTS.md`, reads the output and tries again, for up to three rounds, until they pass. Before a turn writes to a file, a copy is kept, so you can see what each answer changed and put any of it back.

<img alt="Agent mode fixing a failing test" src="docs/media/ai-agent.gif" width="100%">

<sub>The model's replies in this recording are scripted, so the clip shows the whole loop in a few seconds. The editor, the file reads, the edit and the test run are real.</sub>

### Tab and next edit

Grey completions come from your local model through Ollama's fill-in-the-middle endpoint. After you change something, Nexus also predicts where the same change is needed next: the first <kbd>Tab</kbd> jumps there and the second one applies it.

<img alt="A Tab completion followed by a next-edit jump" src="docs/media/tab.gif" width="100%">

### Ask in the file

Select some code, press <kbd>Cmd</kbd>+<kbd>K</kbd>, and say what should change. The answer is written straight into the file as a diff you can keep or throw away. The same shortcut works in a terminal: describe what you want and the command lands on the line for you to read before you run it.

<img alt="Cmd+K rewriting a selection in place" src="docs/media/inline-prompt.gif" width="100%">

### Blueprint

In TypeScript or JavaScript, <kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> opens the function you're in as a graph of nodes with execution and data wires. It works in both directions: change a node or a wire and the code changes with it, edit the code and the graph follows. Every edit is checked to still parse and compile before it is written.

<img alt="A function drawn as a Blueprint graph" src="docs/media/blueprint.gif" width="100%">

### Background tasks

Type a job into the AI panel, press <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> instead of Enter, and keep working. Each task runs in its own Git worktree, on your local model, on Claude Code or on Codex, and when it's done you look at what it changed and apply it to your workspace with one click. Routines start a task on their own: on a schedule, after a commit, when a file is saved, or when the tests fail.

<img alt="A background task working in its own worktree" src="docs/media/background-tasks.gif" width="100%">

<sub>As in the Agent recording, the model's replies here are scripted. The worktree, the test run, the commit and Apply to Workspace are real.</sub>

## Private by default

Nexus Code sends no telemetry. With nothing connected, every question is answered on your machine and the editor makes no request to any model API. A cloud model (by API key, or through the Claude Code, Codex or Gemini CLI you're already signed in to) and a [SearXNG](https://docs.searxng.org) instance for `@web` search are used only after you connect them yourself in the AI panel's **Cloud** tab. API keys are kept in the OS keychain, never in a settings file.

## Build from source

There are no installers yet, so for now you build Nexus Code yourself. You need Node.js 24 (see `.nvmrc`), npm older than 12, Python 3 and a C++ toolchain: the Xcode command line tools on macOS, or Visual Studio 2022 with the C++ workload plus the Spectre-mitigated libraries and ATL on Windows.

```sh
git clone https://github.com/MF-DEEV/Nexus-Code.git
cd Nexus-Code
npm install
npm run compile
./scripts/code.sh          # .\scripts\code.bat on Windows
```

Then install [Ollama](https://ollama.com) and pull a coding model, for example `ollama pull qwen2.5-coder:7b`. It shows up in the AI panel's model picker on its own. The full runbook, including the Windows traps we've hit, is in [`docs/GETTING-STARTED.md`](docs/GETTING-STARTED.md).

## Documentation

The planning docs are written in Polish.

| Doc                                                  | What's in it                                          |
| ---------------------------------------------------- | ----------------------------------------------------- |
| [`docs/GETTING-STARTED.md`](docs/GETTING-STARTED.md) | From a clean machine to a running dev build           |
| [`docs/SETUP-WINDOWS.md`](docs/SETUP-WINDOWS.md)     | Setting up the Windows build environment              |
| [`docs/MOVING-SETUP.md`](docs/MOVING-SETUP.md)       | Moving your settings to another machine               |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)       | How the editor is put together and why                |
| [`docs/ROADMAP.md`](docs/ROADMAP.md)                 | What's done and what comes next                       |
| [`docs/MVP.md`](docs/MVP.md)                         | What the first release covers                         |
| [`docs/MEASUREMENTS.md`](docs/MEASUREMENTS.md)       | The measurements behind the numbers in the code       |
| [`AGENTS.md`](AGENTS.md) / [`CLAUDE.md`](CLAUDE.md)  | Notes for AI coding agents working in this repository |

## License

Nexus Code is MIT licensed (see [`LICENSE.txt`](LICENSE.txt)) and builds on [`microsoft/vscode`](https://github.com/microsoft/vscode), which is MIT licensed too. Microsoft's Marketplace and branding can't be redistributed in a fork, so Nexus Code ships its own branding and gets extensions from [Open VSX](https://open-vsx.org).
