# Moving your setup to another machine

Nexus Code has no account and no background sync, so your settings only leave the machine when you move them yourself:

1. On the machine you're leaving, run **Profiles: Export Current Profile...** from the Command Palette, or press **Export Profile** in the _Get started with Nexus Code_ walkthrough. If you're on the Default profile you'll be asked to name it first; pick a name other than _Default_. Then pick **Local** and save the `.code-profile` file. (Picking **GitHub** saves it as a secret gist instead, and asks you to sign in to GitHub.)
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

To keep two machines in step automatically, the [Sync Settings](https://open-vsx.org/extension/zokugun/sync-settings) extension on Open VSX syncs through a local folder, a git repository, rsync or WebDAV, with no account. It's third-party and we haven't audited it. (The older _Settings Sync_ by Shan is deprecated on Open VSX and can't be installed.)
