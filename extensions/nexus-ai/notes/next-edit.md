# Where the next change goes

Notes for agents changing next-edit prediction: what was measured, what was decided and why, and the traps that already bit once. Keep this file true when you change the code it describes. The index is [`extensions/nexus-ai/CLAUDE.md`](../CLAUDE.md).

Tab answers *what goes here*. This answers *where else*. After a change, a mark appears in the margin at the next place needing the same one; **Tab jumps there and a second Tab takes it**, to the end of the chain. `nexus-ai/src/nextEditWatch.ts`, `pure/nextEdit.ts`, and the `changeHint` branch at the top of `inlineCompletionProvider.ts`.

## The editor already draws all of it

VS Code 1.126 ships a complete next-edit-suggestion surface and the Copilot removal left every bit of it working: the mark in the margin and its menu, the collapsed and side-by-side views, the jump pill, the long-distance hint, twenty-one theme colours, and the whole two-step Tab — `tabShouldJumpToInlineEdit` is `!cursorAtInlineEdit` and `tabShouldAcceptInlineEdit` flips once `_jumpedToId` matches (`editor/contrib/inlineCompletions/browser/model/inlineCompletionsModel.ts`). The only gate on it, `product.defaultChatAgent?.completionsEnablementSetting`, is inert here because this fork has no `defaultChatAgent`.

So **nothing is drawn and no key is bound from this extension**. An `InlineCompletionItem` with `isInlineEdit`, an `insertText` and a `range` away from the cursor is the whole contribution. The editor also enforces the priority for free: a visible ghost-text completion suppresses the inline edit, so Tab at the cursor stays Tab at the cursor and this only speaks where the other half is silent.

**Four fields on that item look right and are traps.** Each was read out of the editor's own code before it could bite.

- **`jumpToPosition` — never set it.** It turns the item into `action.kind: 'jumpTo'` and *discards `insertText`* (`provideInlineCompletions.ts`), after which `tabShouldAcceptInlineEdit` is permanently false: Tab moves the cursor and leaves the reader in front of nothing. The two-step comes from an ordinary item whose range is simply elsewhere.
- **`displayLocation` — not in v1.** It becomes a `hint`, which takes over `targetRange` and switches the collapsed presentation off. An item carrying only a hint is worse still: its identity hashes to `"{}"`, so every such item in a session is the same item as far as deduplication and "already jumped to this one" are concerned.
- **`showRange` does nothing in this build** — it is converted across the wire and then read only into a log line. Every "only show this near the cursor" rule has to be ours.
- **`supportsRename` is dead here.** It reaches `RenameSymbolProcessor`, which asks `github.copilot.nes.prepareRename`; that command exists nowhere in this repository, the call rejects, and the item comes back untouched. The flagship case — rename a parameter, fix the uses — is therefore **not** free from the editor. It is done here, and done well.

## The one core patch, and the measurement that forced it

`editor/contrib/inlineCompletions/browser/model/inlineCompletionsSource.ts`, `UpdateRequest.satisfies`, marked `NEXUS PATCH`.

A provider says "ask me again, I have something now" by firing `onDidChange`. The editor receives it, checks it is the active editor, and triggers a fetch — all of which was verified happening in a running window. And then nothing: `provideInlineCompletionItems` was never called. A request is identified by position, version id and provider set, and after typing has stopped for 400ms all three are identical to the request the last keystroke already made, so the announced request was answered from that request's (empty) result.

The hint is now part of what makes a request the request it is: a request carrying a `changeHint` is not satisfied by one carrying a different one. Four lines, one function, no behaviour change for anybody not using `onDidChange`.

## The shape of the thing

**A burst, not a keystroke.** Nothing is read until typing has stopped for `settleMs` (400), and what is read is the difference between the file as it was when typing started and the file as it is now. Renaming `total` by typing is a dozen change events and the first of them turns it into `otal`. The per-document *shadow* that makes this possible is seeded for every visible document at activation — without that, **the first change in every document is thrown away**, because this extension activates on `onStartupFinished`, by which time the file about to be edited has long been open and no `onDidChangeActiveTextEditor` is coming. Measured the hard way: in a real window the first rename of a session produced nothing at all and every one after it worked.

**There is no guard on typing speed, and the first version had one.** It refused a burst whose keystrokes averaged under 120ms apart, on the theory that fast keystrokes are writing rather than editing. Driving a real window showed what that actually refuses: typing the six letters of `amount` over a selected word — the exact gesture the feature exists for. Four hundred milliseconds of silence says "this edit is finished" far better than a rate does, and a burst that really was writing is already refused for covering more than one line.

**A candidate is remembered by its text, not by its line number.** The editor's own doctrine is to track a range with a decoration, and that is right in core and unavailable here: `setDecorations` needs a visible editor and hands back no way to read a moved range. So a candidate carries `{ line, before }` and `relocate` finds it again at the moment of drawing, searching ±12 lines for the line's exact former text. Found once, it is drawn; found twice or not at all, it is dropped. That makes a stale range impossible rather than merely unlikely.

**What goes in the item is `pattern.to` and nothing else.** An earlier version rebuilt the whole candidate line and sliced the changed span back out of it, and got the slice wrong: in a real window the third jump of a chain produced `return amount   + owed; + owed;`. The item replaces the candidate's own span, so the text for it is the pattern's new text, with no arithmetic over the line.

## The refusals are the feature

A completion nobody wanted costs a glance. A *jump* nobody wanted moves the cursor out of the sentence somebody was writing. So most of `pure/nextEdit.ts` is reasons to say nothing:

- the burst spans more than one line, or added or removed lines — that is writing;
- the change came from undo or redo;
- it came from this extension: `EditService` and `RestoreService` hold `aiIsEditing()` across their writes, and the watch stays silent for as long as an inline review of ours is on screen;
- more than four ranges changed at once, or a save landed within 300ms — a formatter;
- there are more than `maxCandidates` places, which is a refactor and Rename Symbol already does that properly and all at once;
- the only candidate is on the line the cursor is already on, where the editor would draw an accept rather than the jump that was offered;
- the acceptance window is resting.

**And the suggestion is taken back, because the editor will not do it.** `_hideInlineEditOnSelectionChange` in the editor's controller is pinned to `true`, which makes the branch that would keep an inline edit through a cursor move dead — and the branch that *stops* one only runs for ghost text. An inline edit therefore survives arrow keys, clicks and scrolling until the text changes. Left alone that is the worst failure this feature has: walk forty lines away, press Tab expecting an indent, and be teleported back. So the watch drops its own proposal the moment the cursor leaves both ends of it and announces a new token with nothing behind it, which is the only way to clear one from an extension. Verified in a window: after walking away the mark is gone and Tab indents.

## Which places are worth offering

Ranking is the language server first, then reading order: a place something has just been underlined at, then the nearest place *below* the change, then above. Diagnostics are read from a standing `onDidChangeDiagnostics` subscription plus a `getDiagnostics()` snapshot taken when the burst opens, compared with `newProblems` from `pure/diagnostics.ts`. **`ProblemWatch` is deliberately not used**: `look()` opens preview tabs and waits up to eight seconds, which is the cost of an agent's tool loop, not of a keystroke. Diagnostics only re-order what was already found — in a file with no types a rename underlines nothing, and waiting for that would mean never speaking.

**Shortness is read as a reason to want fewer places, not as a reason to refuse.** The first gate was a flat minimum name length, and the numbers say what that buys: raising it from 3 to 8 takes wrong proposals from 6.1% down to 1.6% — by never speaking about `total`, `count` or `index`, which are the renames people actually make. So a name under `shortName` (6) is allowed only where it turns up in at most `shortNameCandidates` places.

## The numbers

Measured by `npm run eval-next-edit` over the inherited history, 1500 commits, no model and no language server. On the population this exists for — a change whose own word turns up in another hunk of the same file — it **speaks up on 34.8%**, points at **the right place 94.3%** of the time, and **makes the change the developer made 86.6%** of the time. On files changed in one place only, where the correct answer is silence, it **speaks up wrongly 3.2%** of the time.

The rule written before the numbers were known asked for 75% and at most 10% wrong. The wrong-proposal half is met with room to spare; the strict reading of accuracy — the line we would write is character-for-character the line that was committed — comes in at **72.5%**, two and a half points under. That strict reading counts as a failure every case where the developer also changed something else on the same line, where accepting the jump was still right. The default is on, and that judgement is written down rather than buried. Full method, the table that set the two ceilings, and how the first version of the corpus was wrong: [`docs/MEASUREMENTS.md`](../../../docs/MEASUREMENTS.md).

Counted at runtime as well, separately from Tab's own counts — the two share one status-bar item but never one number, because completions are taken far more often and would hide a run of jumps nobody wanted. Five offers in a row unused buys two minutes of silence; a full window of twenty under `minAcceptRate` buys ten, said out loud in the tooltip. It is never a permanent switch-off: a feature that quietly stops working and says nothing is the ambiguous silence the status bar exists to prevent, and the window lives in memory so a restart is a clean slate.

## Driving it

Two scripts, raw CDP (Playwright's `connectOverCDP` hangs against this build). The chain: rename a parameter, Tab-jump, Tab-accept, repeat, and assert the **whole buffer** afterwards — an assertion that only looked for the new name passed on `return amount   + owed; + owed;`. The quiet half: an edit with nothing else needing it must offer nothing, and after walking away from an offer Tab must indent rather than jump. Wait for the status bar to say `Nexus` before typing: editing before the extension is listening means the change it is meant to read never reaches it, which looks exactly like the feature not working.
