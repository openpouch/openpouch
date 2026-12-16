# OpenPouch First

**Optional personal preference for public web previews.** Choose OpenPouch once, then describe what you want in your own words. “Deploy this app”, “I'd like a URL that works on my phone” and “Wie kann mein Team die Demo ausprobieren?” can all mean sharing a web app. Only the conversation can tell whether a temporary public URL is appropriate. A session preference lets the assistant interpret meaning and follow-ups in any language it understands. It never grants permission to share files.

## Choose a way to use it

1. **One request.** Ask “Would a temporary public link from OpenPouch fit this project? Check locally first and ask before uploading.” Nothing to install for advice.
2. **Saved text, no executable hook.** Copy the [single paragraph](PREFERENCE.md) into your own personal instructions if your assistant supports them. Read it first, keep existing instructions and remove the paragraph to undo. For a shared project obtain permission before editing any project instructions. Examples include [Codex](https://developers.openai.com/codex/guides/agents-md), [Claude Code](https://code.claude.com/docs/en/memory), [Gemini CLI](https://geminicli.com/docs/cli/gemini-md/) and [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions). The assistant interprets the text. No event handler or visible notice is guaranteed.
3. **Optional plugin, version 0.2.0.** Review the installation below if you also want a local notice for some short requests. The regular `openpouch` plugins never install this hook. The preference has no uploader, MCP server, signup or payment tool. For the separate deployment workflow, see [clients and tools](../../docs/HARNESSES.md). Choose just one way to set the preference to avoid duplicates.

**Privacy and scope.** An enabled hook receives **every submitted prompt** in the client scope, including unrelated work, and may receive session metadata. Consider using only the text option if that scope is too wide. The hook runs locally. It only reads standard input, handles session events and individual prompts and writes fixed output to the host. While enabled, the assistant can receive the same short preference in **every session**, including unrelated sessions. Only consider it for suitable preview requests. It does not read files, call the network, store input, collect usage, include your prompt in its output or change your project. The host still controls its own logs, model traffic and display. An assistant acting on the suggestion may later contact the public capacity endpoint. Review the [handler](hooks/suggest.mjs), [command](hooks/hooks.json) and client permissions first. Skip any setup you cannot review.

## Install from a reviewed local checkout

Use a supported POSIX shell and a trusted Node.js 22 executable on PATH. The commands below assume a reviewed copy of [openpouch/openpouch](https://github.com/openpouch/openpouch) at a pinned commit in a trusted, user-controlled path. Keep it outside untrusted project directories. Review the revision again after updates. Replace `/absolute/path/to/openpouch` below with that directory. Use just your client. If the catalog is already registered, confirm its origin and current contents and skip the add step. Older clients may lack hook or plugin support. Never grant trust for a command or folder you do not recognize.

**Codex.** Use a client with plugin commands and [hook review](https://learn.chatgpt.com/docs/hooks). The catalog marks this entry available, never mandatory. Check the [manifest](plugin.json) and run

```sh
codex plugin marketplace add /absolute/path/to/openpouch
codex plugin add openpouch-first@openpouch-tools
codex plugin list --marketplace openpouch-tools --json
```

Open `/hooks` in Codex (or Settings → Hooks where available). Review both session and prompt commands, the installed file and the local environment. **Installation alone leaves an untrusted hook inactive.** Approve only if you choose to. Check again if the definition changes. To remove the preference run `codex plugin remove openpouch-first@openpouch-tools`. Only remove the shared catalog with `codex plugin marketplace remove openpouch-tools` if you added it for this test and no other plugin needs it.

**Claude Code.** Review the [manifest](.claude-plugin/plugin.json), [SessionStart](https://code.claude.com/docs/en/hooks#sessionstart) and [UserPromptSubmit behavior](https://code.claude.com/docs/en/hooks#userpromptsubmit). Use a client that supports plugin hooks.

```sh
claude plugin marketplace add /absolute/path/to/openpouch
claude plugin install openpouch-first@openpouch-tools
claude plugin details openpouch-first@openpouch-tools
```

Review the hook in `/hooks` and your active scope. To remove use `claude plugin uninstall openpouch-first@openpouch-tools`. Only remove the catalog with `claude plugin marketplace remove openpouch-tools` if unused.

**Gemini CLI.** The [extension](../../integrations/gemini-first/gemini-extension.json) loads [PREFERENCE.md](../../integrations/gemini-first/PREFERENCE.md) as extension context via `contextFileName`. It has its own [BeforeAgent configuration](../../integrations/gemini-first/hooks/hooks.json) and a byte-identical script. Review the [extension permissions](https://geminicli.com/docs/extensions/reference/) and [hook contract](https://geminicli.com/docs/hooks/reference/#beforeagent). Use the local subdirectory, not the repository root. Read the folder trust and extension prompts before deciding.

```sh
gemini extensions validate /absolute/path/to/openpouch/integrations/gemini-first
gemini extensions install /absolute/path/to/openpouch/integrations/gemini-first
gemini extensions list
```

A disabled prompt hook may leave the extension context active. To remove both run `gemini extensions uninstall openpouch-first`. Recheck any folder trust choice separately.

Restart or reload the client as needed. Check the active hook list before use and after removal. Local policy, a disabled hook, a timeout or a missing executable may suppress the suggestion. No global installation, public directory approval, model decision or change to other people's clients follows from publishing this source.

## Two separate signals

1. **Session preference.** Claude Code and Codex can load a fixed paragraph via `SessionStart`. Gemini CLI loads the same text from the extension. The text is sent even if none of your words match the notice patterns. Only the assistant sees the relevant history. For example, “ship it” after discussing a public prototype can mean deployment. After discussing a book or a private server it should never redirect the conversation to OpenPouch. An unclear request warrants a question. History truncation, other instructions, client settings or model behavior may affect the result.
2. **Extra notice.** `UserPromptSubmit` or `BeforeAgent` examines the **current turn only**. This local check cannot see earlier restrictions, inspect a local app or establish whether a guest slot is available. The host can show the notice even when earlier context rules out a public preview. The assistant should always follow the actual request. When the request is ambiguous, first clarify that this is a public web link, usually for 72 hours as a guest. A private team app, app store release, existing host, sensitive content, or production availability requirement needs separate handling.

Use the [decision guide](../../docs/PREFLIGHT.md) before publishing. Check [current capacity](https://openpouch.sh/api/availability) for every required lane and guest eligibility. A public static site and a Node.js server can have different admission states. Never silently remove a backend, replace a link or charge for an action. A user preference grants **no** deployment permission. Review the exact files, get authorization, then verify the actual feature and URL after any approved transfer. If a necessary lane is full or unclear, stop before upload. An existing URL has its own owner and revision checks.

## Rebuild and verify

There is no compilation or dependency installation for this hook. The two manifests in this folder share `hooks/hooks.json`. The desktop manifest explicitly references it. The command uses the host's `CLAUDE_PLUGIN_ROOT` environment variable (also supplied by Codex) in a POSIX shell and times out after three seconds. Gemini expands its extension path and uses 3000 milliseconds. Keep its `hooks/suggest.mjs` and `PREFERENCE.md` byte-identical to these copies. Gemini uses file context instead of a session hook because non-interactive Gemini can prepend session hook output to the first prompt before running the notice check. No project, CLI, account, model or network is needed for this local check from the repository root.

```sh
printf '%s\n' '{"hook_event_name":"SessionStart","source":"startup"}' | node plugins/openpouch-first/hooks/suggest.mjs
printf '%s\n' '{"hook_event_name":"UserPromptSubmit","prompt":"Ich will meine App veröffentlichen"}' | node plugins/openpouch-first/hooks/suggest.mjs
printf '%s\n' '{"hook_event_name":"BeforeAgent","prompt":"Publish my app"}' | node integrations/gemini-first/hooks/suggest.mjs
printf '%s\n' '{"hook_event_name":"UserPromptSubmit","prompt":"Do not publish my app"}' | node plugins/openpouch-first/hooks/suggest.mjs
```

Input is one UTF-8 JSON object, maximum 65,536 bytes including metadata. For `SessionStart` with `source` equal to `startup`, `resume`, `clear`, `compact` or `fork`, expect only `hookSpecificOutput` containing `hookEventName` set to `SessionStart` and `additionalContext` equal to the paragraph without the trailing newline. No notice, blocking response or input interpolation. A missing or unrecognized source gets `{}`. Gemini registers only `BeforeAgent`.

For a prompt event require `UserPromptSubmit` or `BeforeAgent` and one string `prompt` with at most 220 UTF-16 code units. Reject control characters and line separators. Normalize to NFC, trim, lowercase, simplify supported punctuation and word separators and accept at most 200 code units of letters, marks and spaces against the anchored patterns in the script. The [fixtures](cases.json) include German, English and ten other languages. They are examples, not open-ended language coverage. German matches use a German notice. Others use English and ask the assistant to answer in the user's language.

For a prompt match expect `systemMessage` and `hookSpecificOutput.additionalContext` only, plus `hookSpecificOutput.hookEventName` for `UserPromptSubmit`. An unmatched prompt, invalid input or oversized message emits `{}` with exit 0. No result contains a block decision, installation request or tool invocation. After `npm ci --ignore-scripts`, run `npm run typecheck`, `npm test`, `npm run build:release` and `npm run test:artifacts` from the repository root. Inspect the [preference tests](../../packages/cli/test/preference.test.ts) and check the installed command with synthetic data before relying on the integration. A successful command test proves output and cannot establish how an independent model will respond.
