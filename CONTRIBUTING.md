# Contributing to Nexus Code

Thanks for wanting to help. Nexus Code is a fork of [Visual Studio Code](https://github.com/microsoft/vscode), so it's worth knowing where a change belongs before you start.

- **A bug or idea about Nexus Code's own features** (the dependency graph, Node-Code, Blueprint, the AI panel, Tab and next edit, background tasks) belongs here.
- **A bug that also happens in Visual Studio Code** belongs upstream in [microsoft/vscode](https://github.com/microsoft/vscode/issues). We take upstream fixes when we rebase.
- **A security problem** goes through [SECURITY.md](SECURITY.md), never a public issue.

## Getting a build

The short version is in the README under [Build from source](README.md#build-from-source). The full runbook, including the Windows toolchain traps, is [`docs/GETTING-STARTED.md`](docs/GETTING-STARTED.md) (the planning docs are written in Polish).

## Before you open a pull request

CI runs these, and running them locally first saves a round trip:

```sh
node build/nexus/validate-branding.ts
node build/nexus/check-api-copies.ts
node build/nexus/check-agent-notes.ts
node build/nexus/motion-tokens.ts --check
npm run typecheck-client
npm run gulp compile-extensions
npm run valid-layers-check
npm run compile && npm run test-nexus-extensions
```

The pre-commit hook also runs hygiene on the files you staged.

## How the code is kept

- **Stay close to upstream.** Prefer new code in `extensions/nexus-*` or `src/vs/workbench/contrib/nexus/` over edits scattered through VS Code's own files. When a core file has to change, mark the change with a `NEXUS PATCH` comment that says why, since every one of them is a future merge conflict.
- **Every new source file starts with the same copyright header** as the files around it; hygiene fails without it. A new JavaScript file also needs a line in `.eslint-allowed-javascript-files`.
- **Tabs, not spaces**, and every string a user sees goes through `nls.localize` (or `vscode.l10n` in an extension).
- **Model calls go through the provider interface.** Nothing outside the Ollama provider talks to `localhost:11434`, and nothing sends a request to a model API unless the user connected that service in the Cloud tab. There is no telemetry, and changes that add any won't be merged.
- **Feature notes travel with the code.** Each extension keeps notes on what was measured and decided in `extensions/<extension>/CLAUDE.md` and `extensions/<extension>/notes/`. Update the note in the same commit as the behaviour it describes.
- **A new built-in extension** is registered in three places: `build/gulpfile.extensions.ts`, `build/npm/dirs.ts`, and the `test-nexus-extensions*` scripts in the root `package.json`.

## Pull requests

Keep one change per pull request, describe what it does and how you checked it, and include screenshots or a short recording for anything you can see in the editor. By contributing you agree that your work is released under the [MIT License](LICENSE.txt), like the rest of the project.
