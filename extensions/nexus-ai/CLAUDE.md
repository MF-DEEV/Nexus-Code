# nexus-ai — notes for agents

This extension is the AI panel and everything in the product that talks to a model. What was measured, what was decided and why, and the traps that already bit once are kept per feature in [`notes/`](notes/). **Before changing a file below, read its note**; when a change makes a note untrue, fix the note in the same commit. Paths are relative to `src/` unless they start with `media/`. A file can belong to more than one feature (`media/main.js` draws most of them), and a file no row names has no note yet.

| If you are changing… | Read |
|---|---|
| `providers/*`, `cloudConnections.ts`, `pure/cloud.ts`, `modelCatalog.ts`, `modelInstaller.ts`, `modelLibrary.ts`, `pure/{catalog,library,models,picker,claudeVersions}.ts`, `media/logos.js` | [`notes/cloud-and-models.md`](notes/cloud-and-models.md) |
| `inlineCompletionProvider.ts`, `inlineModel.ts`, `completionContext.ts`, `inlineStatus.ts`, `pure/{fim,fimFamilies,completionShape,completionCache}.ts` | [`notes/tab-completion.md`](notes/tab-completion.md) |
| `nextEditWatch.ts`, `nextEditModel.ts`, `pure/nextEdit.ts`, `pure/nextEditPrompt.ts`, `eval/nextEdit.eval.ts`, `generate` in `providers/*`, the next-edit half of `inlineCompletionProvider.ts` and `inlineStatus.ts` | [`notes/next-edit.md`](notes/next-edit.md) |
| `inlinePrompt.ts`, `pure/inlinePrompt.ts` | [`notes/inline-prompt.md`](notes/inline-prompt.md) |
| `terminalContext.ts`, `terminalPrompt.ts`, `pure/terminal.ts` | [`notes/terminal.md`](notes/terminal.md) |
| `browserServer.ts`, `devServers.ts`, `agent/browserTools.ts`, `pure/{browserTools,browserWords,browserConsole,browserLaunch,browserChip,devServer}.ts` | [`notes/browser.md`](notes/browser.md) |
| `inlineReview.ts`, `editService.ts`, `checkpointStore.ts`, `restoreService.ts`, `changesReview.ts`, `sessionWindow.ts`, `pure/{checkpoints,changes}.ts`, the pending-changes bar and the undo dialog in `media/main.js` | [`notes/changes.md`](notes/changes.md) |
| `tasksWindow.ts`, `tasksIndicator.ts`, `tasksNotifier.ts`, `tasks/*`, `pure/tasks/*`, the Send caret (`#background`, `#send-menu`, `drawSendGroup`, `runInBackground`) in `media/main.js` | [`notes/background-tasks.md`](notes/background-tasks.md) |
| `agent/{agentSession,toolRunner,commandRunner,problemWatch}.ts`, `pure/{tools,agentLoop,commandSafety,diagnostics}.ts`, `cliHandoff` in `pure/cloud.ts` | [`notes/agent.md`](notes/agent.md) |
| `pure/testLoop.ts`, the end point and `runTests` in `agent/agentSession.ts`, `testsHook`/`askTestCommand` in `chatViewProvider.ts`, `testsFor` in `tasks/taskManager.ts`, `Read.tests`, `tests` on `Turn`, the line under the answer in `media/main.js` | [`notes/tests.md`](notes/tests.md) |
| `pure/{modes,edits,safety,retry}.ts` | [`notes/modes-and-edits.md`](notes/modes-and-edits.md) |
| `mcpBridge.ts`, `mcpServers.ts`, `mcpWindow.ts`, `toolRuntime.ts`, `pure/tool*.ts`, `pure/{mcpState,mcpAgentTools,mcpCatalog}.ts` | [`notes/tools-and-mcp.md`](notes/tools-and-mcp.md) |
| `pure/{usage,prices}.ts`, `#usage` in `media/main.js` | [`notes/usage.md`](notes/usage.md) |
| `media/*`, `chatViewProvider.ts`, `fileIcons.ts`, `pure/{markdown,highlight,mentions,icons,reasoning}.ts`, `MAKERS` in `pure/models.ts` | [`notes/panel.md`](notes/panel.md) |
| `imageStore.ts`, `pure/images.ts`, and the image parts of `chatViewProvider.ts`, `pure/toolWire.ts` and `media/main.js` | [`notes/images.md`](notes/images.md) |
| `repoIndex.ts`, `indexStatus.ts`, `searchCommand.ts`, `index/*`, `pure/index/*`, `search_codebase` in `pure/tools.ts` | [`notes/codebase-index.md`](notes/codebase-index.md) |
| `projectRules.ts`, `pure/projectRules.ts` | [`notes/project-rules.md`](notes/project-rules.md) |
| `projectCommands.ts`, `pure/projectCommands.ts`, the `/` list and the command pill in `media/main.js`, `mode`/`said` on `Turn` | [`notes/commands.md`](notes/commands.md) |
| `contextGatherer.ts`, `graphBridge.ts`, `blueprintBridge.ts`, `filterCommand.ts`, `mapFileCommand.ts`, `changeFunctionCommand.ts`, `pure/{blueprintChange,plan,proposal}.ts`, `api/*` | [`notes/structure.md`](notes/structure.md) |
| `findFolders`, `findSymbols` and `symbolPart` in `contextGatherer.ts`, `foldersMatching` in `pure/picked.ts`, `pure/symbols.ts`, the folder and symbol rows of the `@` list, `symbolElement` and `SCOPES`/`scopeFlags` in `media/main.js`, `pure/scopes.ts`, `problemsBlock` in `chatViewProvider.ts`, `describeProblemsWithin` in `pure/diagnostics.ts`, `docsCorpus.ts`, `pure/index/docs.ts`, `problems`/`docs` on `Turn`, `docHits` and the `problems`/`docs` buckets in `pure/reasoning.ts`, the `docs` wiring and `IndexGate` in `extension.ts` | [`notes/mentions.md`](notes/mentions.md) |
| `problemActions.ts`, `pure/problemActions.ts` (`problemFrom`, `fixLimits`, `BAR_MOST_CHARS`), `outlineOf` in `contextGatherer.ts`, `ready`/`ask`/`PromptAsk` and `cutOff` in `inlinePrompt.ts`/`pure/inlinePrompt.ts`, `stopsAtMaxTokens` in `pure/cloud.ts`, `askedIn` on `Turn` and the `mode` of `ask()` in `chatViewProvider.ts` | [`notes/problem-actions.md`](notes/problem-actions.md) |
| `addToChat.ts`, `pure/picked.ts`, the pinned pills and `stagePinned` in `media/main.js`, `pinned`/`unread` on `Turn`, the `pinned` half of `contextGatherer.ts` | [`notes/add-to-chat.md`](notes/add-to-chat.md) |
| `gitContext.ts`, `gitText.ts`, `gitWriter.ts`, `pure/git.ts`, `gitBlock`/`reviewChanges`/`GIT_SHARE` and the `scopes` of `ask()` in `chatViewProvider.ts`, the `git` part in `contextGatherer.ts`, the `git` row of `SCOPES` and the `also` words of `withScopes` in `media/main.js`, the `git` title and `changes` bucket in `pure/reasoning.ts`, `git` on `Turn`, the `scm/*` menus and `nexusAi.git.*` settings in `package.json`, and `WorktreeGit.run` as the runner they read through | [`notes/git.md`](notes/git.md) |

Several features are half in core, in `src/vs/workbench/contrib/nexus/`; the root [`CLAUDE.md`](../../CLAUDE.md) maps those files to the same notes.

One lesson holds for every feature here that sends a prompt:

- **The context window is a correctness setting, not a tuning knob.** Ollama used to default `num_ctx` to **4096 tokens** whatever the model was capable of (current versions size it to available VRAM instead), and silently discards everything past whatever it settles on — measured on a 5137-token prompt, the model was handed 2050 of it and answered from the remains, which for an edit means quoting a file it was never shown (0/4 placed at the default, 4/4 with the window set). `chat()` therefore always passes `contextWindow` (`nexusAi.contextWindow`, capped by the model's own limit) and `maxTokens`, the latter because a small model that starts repeating itself otherwise fills the panel until somebody presses Stop. The other half of the same lesson: **a prompt example must be real code**, never placeholder prose — `the exact lines as they are in the file now` in the edit template came back copied verbatim into edit blocks until it was replaced with a worked example.
