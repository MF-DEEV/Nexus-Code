# Security

Please don't report security problems in a public issue.

Report them privately through GitHub instead: open the **Security** tab of this repository and choose **Report a vulnerability** (or go straight to [the new advisory form](https://github.com/MF-DEEV/Nexus-Code/security/advisories/new)). It helps to include:

- the commit or build you saw it on, and your OS
- the steps that reproduce it
- what an attacker could do with it

You'll get a reply in the advisory thread, and the fix is credited to you there unless you'd rather it wasn't.

## What belongs here

Anything in Nexus Code's own code: the built-in extensions in `extensions/nexus-*`, the core changes in `src/vs/workbench/contrib/nexus/`, and every change marked `NEXUS PATCH`. That includes the AI panel's handling of API keys, the commands the agent may run, the MCP bridge, background tasks and the worktrees they use.

If the same problem reproduces in Visual Studio Code itself, it comes from the code Nexus Code is built on. Report it to Microsoft as their [security policy](https://github.com/microsoft/vscode/security/policy) describes, and feel free to let us know too.
