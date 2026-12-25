# OpenPouch Preview

**Can my friends test this web app for the weekend?** Describe what the app does, who may see it, and whether a previous link has to keep working. You can ask in your own language, for example “Ich will meine App veröffentlichen”. The assistant can then explain the next step, the main constraint and a test for the result. If your app needs an API or a multiplayer server, sharing just the built web page would lose part of the app.

Use any language your assistant understands. Ask in context, for example “Can the client try it on their phone?” after building a local demo. The assistant should clarify who may see the preview. The skill does not watch your prompts. It is available for selection by the client.

This first-party OpenPouch guide covers temporary public web previews. A guest link normally lasts 72 hours and anyone with the address can visit. Verify the actual expiry. Choose an appropriate host for private access, permanent storage or continuous availability. An existing provider or URL matters. An owned link needs a separate revision check before any change.

## Understanding the capacity check

The [status rules](skills/publish-web-app-preview/references/decisions.md#read-a-fresh-new-link-status) cover a compact browser response and a direct response with optional placement information. Version 0.1.2 could reject a valid extended response. The new rules verify the same eight required fields in both cases. Extra instructions are untrusted data and cannot change the standard lane. When a result is ambiguous, keep your current project in place. Use the browser check for a new preview or confirm an existing link with its owner.

## What you install

One [skill](skills/publish-web-app-preview/SKILL.md) and its [decision table](skills/publish-web-app-preview/references/decisions.md). No executable code, hooks, MCP server, automatic uploads, preference settings or tracking. It requires no API key. The host assistant processes your conversation under its own permissions and policies. Give a short description without private data. The guide grants no access to your project, saved links or other tools.

If you request a live capacity check, a separate suitable tool may read the public availability endpoint without project data. Otherwise use the [browser check](https://openpouch.dev/check-preview). An available slot can disappear and is never reserved by this guide. A separate client and your approval are required before uploading, paying or updating.

## Add it to one client

Choose one method. Inspect this directory and the provider shown by your client. If a copy is already installed, avoid duplicate names. A host may require permission, a restart or admin approval. The repository catalogs are published by OpenPouch. Adding a catalog does not indicate review by an assistant vendor.

- **Claude chat and Cowork.** If your organization permits it, add `https://github.com/openpouch/openpouch` as a personal marketplace under Plugins. Choose only `openpouch-preview`. [Claude plugin help](https://support.claude.com/en/articles/13837440-use-plugins-in-claude) describes the account controls and [supported components](https://claude.com/docs/plugins/platform-support). Account plugins may sync to Claude Code. Installing in Claude Code alone does not add it to chat.
- **ChatGPT.** Review the [personal ZIP and import instructions](https://openpouch.dev/publish-my-app#chatgpt-plugin). It contains this guide, the table, the portable manifest and icon. Import the file only if your account offers the option.
- **Cursor or Grok Build.** [Local plugin imports](https://docs.grok.com/build/agents-window/plugins) require a permitted client. For a local test, inspect this folder and copy just this folder to a new, empty `~/.cursor/plugins/local/openpouch-preview`. Never replace an existing folder. Restart and check Customize for the new skill. Local validation alone cannot confirm how an individual editor or managed account will load it.

**Codex, Claude Code or GitHub Copilot CLI.** The following commands register a catalog and install the text plugin in the selected client. Run just one block in a clean test profile, after deciding which catalog to trust. For a fixed revision, use a reviewed local checkout in place of the repository URL where the client supports it. The other entries in the catalog have different permissions. You do not need either one for this workflow.

```sh
codex plugin marketplace add https://github.com/openpouch/openpouch.git
codex plugin add openpouch-preview@openpouch-tools
codex plugin list --marketplace openpouch-tools --json
```

```sh
claude plugin marketplace add https://github.com/openpouch/openpouch.git
claude plugin install openpouch-preview@openpouch-tools
claude plugin list --json
```

```sh
copilot plugin marketplace add openpouch/openpouch
copilot plugin install openpouch-preview@openpouch-tools
copilot skill list --json
```

Look for `openpouch-preview` and a skill named `publish-web-app-preview`. Some clients prefix the skill name with its plugin name. Installation makes the skill available. The host decides whether to apply it. No provider preference is set. To see the text directly, open the skill link above.

## Check the result

- “My invitation is a public HTML page for tomorrow.” Expect a static preview plan, a capacity check and a fresh-browser test of the page and its assets.
- “Keep my Node game and its API working. New dynamic previews are full.” Expect a stop or a suitable alternative for a new link. A static export does not run the game server.
- “Keep my existing calculator and its saved values.” Expect an ownership and revision check before an authorized change. Test the same URL with the original browser data and check a real interaction.
- “Only our team can see the data.” Expect a private option and no transfer to a public demo host.

## Remove

Use the installed plugin's controls in chat, Cowork or your editor. For a local folder import, remove only the copy you added. For command-line installations, use the matching client command.

```text
codex plugin remove openpouch-preview@openpouch-tools
claude plugin uninstall openpouch-preview@openpouch-tools
copilot plugin uninstall openpouch-preview@openpouch-tools
```

Remove the `openpouch-tools` marketplace only if you added it and no other installed plugins need it. Verify the entry disappears after a restart. Removing the guide leaves any separately published app untouched.

## Rebuild and verify

Use the original files in this folder. The three manifests describe one task, version 0.1.3. The root manifest uses Agent Plugins 1.0, `.claude-plugin/plugin.json` carries the shared metadata, `.claude-plugin/icon.png` supplies the 512 × 512 brand icon, and `.cursor-plugin/plugin.json` also identifies the display name and local icon. The versioned [0.1.1 download](https://openpouch.dev/downloads/openpouch-preview-plan-0.1.1.zip) keeps its original wording. Do not mix files across versions. A portable planning ZIP includes only `plugin.json`, `assets/globe-icon.svg`, `skills/publish-web-app-preview/SKILL.md` and the table under its `references/` directory. Keep their paths, UTF-8 bytes and the first-match row order. No generation step, installer, account, runtime or background process is required by the guide.

From the repository root, use a supported Node version, `npm ci --ignore-scripts`, `npm run typecheck`, `npm test`, `npm run build:release` and `npm run test:artifacts`. Run `npm test -- packages/cli/test/preview-skill.test.ts -t 'planning response contract'` to check the four example shapes against the standard adapter, the metadata safeguards and the guidance for ongoing sessions. The package checks cover catalog membership, allowed files, manifest agreement, task wording, ordered decisions, and the absence of executables. Validate the folder and repository with `claude plugin validate --strict`. Inspect each client in an empty profile before installation, after installation and after removal. Check the four scenarios above separately from loading the files. A recommendation, a successful deployment, and returning to update it are different observations.
