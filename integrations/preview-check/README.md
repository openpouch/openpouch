# OpenPouch Preview Check

**An optional, read-only MCP server for deciding whether a public preview fits.** Ask “Could I share a Node.js game and keep its existing link? Do not upload my work.” The assistant can explain why a new deployment may break game saves. It cannot change your app. For a one-time check, use the [browser version](https://openpouch.dev/check-preview) without installing anything.

This program is separate from the [full deployment server](../../docs/MCP.md). It has no project reader, account access, deployment or payment operation. The local process uses the computer's normal permissions. As with all third-party code, inspect the source and verify the download before running it. Your assistant and any other tools you enable have their own permissions and policies. Do not send sensitive information to a model.

## Verify the bundle

Version 0.1.0 uses the [MCPB desktop extension format](https://github.com/modelcontextprotocol/mcpb). It is unsigned. This project publishes its own package. No directory review, endorsement or automated install is implied. Follow any organization controls. If signatures are required, leave the file unopened and use a permitted alternative.

[Download the bundle](https://openpouch.dev/downloads/openpouch-preview-check-0.1.0.mcpb) · [Expected checksum](SHA256SUMS) · [Manifest](manifest.json) · [Server](../../packages/mcp/src/preview-server.ts) · [Decision rules](../../packages/mcp/src/preview-advice.ts)

In an empty tools folder outside the app, compare the SHA-256 digest with this repository. On macOS use `shasum -a 256 openpouch-preview-check-0.1.0.mcpb`. On Linux use `sha256sum openpouch-preview-check-0.1.0.mcpb`. Check both name and digest. Stop if anything differs.

```text
d633b156b3ad00bedba1d3148ac379f638a89ac81f5a62f528320813e9149ca4  openpouch-preview-check-0.1.0.mcpb
```

The bundle is a 1,328,434-byte ZIP with five ordinary files. The SHA-256 of `server/preview.mjs` is `d0bedc1e6158bd43747299bc49b435c7815613bc9633dfd0b06aa6802fe62d73`. Other entries are `manifest.json`, `NOTICE`, `LICENSE` and `THIRD-PARTY-NOTICES.txt`. There are no installation hooks, startup prompts, user configuration fields or further downloads by this server.

## Choose a client

**Claude Desktop.** With permission, use the [custom extension flow](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop) under Settings → Desktop app → Manage extensions → Advanced settings → Install Extension. Select the reviewed file and inspect the requested access. A managed client can disallow this. Successful package validation cannot establish compatibility with your desktop installation.

**Terminal and editors.** Use a supported Node.js version matching the [repository engines](../../package.json). Close the current session first. Work in a new private tools directory you control. The following macOS or Linux commands unpack the reviewed archive only after you have verified it. Stop if the directory already exists. The variable is valid in this shell. For a shared project or remote host, ask its owner before changing any configuration.

```sh
mkdir -m 700 openpouch-check-0.1.0 &&
  unzip -qq openpouch-preview-check-0.1.0.mcpb -d openpouch-check-0.1.0 &&
  CHECK="$(pwd -P)/openpouch-check-0.1.0/server/preview.mjs"
```

Register just one client. Use a fresh name and retain any existing entries. Both CLI examples below change the selected user's configuration, which can affect multiple workspaces. Review the program and installation path first.

**Codex**

```sh
codex mcp add openpouch-check -- node "$CHECK"
codex mcp get openpouch-check --json
```

**Claude Code**

```sh
claude mcp add --transport stdio --scope user openpouch-check -- node "$CHECK"
claude mcp get openpouch-check
```

**Copilot in VS Code.** For the native Copilot harness, merge the single `openpouch-check` entry into the appropriate user file, normally `$COPILOT_HOME/mcp-config.json` or `.copilot/mcp-config.json` under the execution user's home. Use the actual absolute file location in that environment. Relative paths below a project can execute the wrong program. See [Microsoft's configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration). Review any new server trust prompt. Tool selection and approval are distinct.

```json
{
  "mcpServers": {
    "openpouch-check": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/openpouch-check-0.1.0/server/preview.mjs"],
      "tools": ["check_openpouch_preview_fit", "check_openpouch_availability"]
    }
  }
}
```

In another stdio client, use the supported equivalent of `node` and the single absolute script argument. For offline-only review, leave the network tool disabled. If access to external sites is forbidden, keep network access disabled at the operating environment too.

## Verify the behavior

Restart the client if necessary. Check `tools/list`. This server should advertise exactly the following names. Leave it disabled if you see other operations or unexpected access. It cannot authenticate ownership.

| Tool | Arguments | Effects |
|---|---|---|
| `check_openpouch_preview_fit` | Required `goal`, `project`, `need`, `access` plus optional `capacity` | Local reasoning from fixed choices. No requests, filesystem calls or account access. |
| `check_openpouch_availability` | `{}` | On a requested call, one credential-free GET to `https://openpouch.sh/api/availability`. The public service sees ordinary connection information such as an IP address. No project, prompt, application link, referrer or account is included. |

Both return a JSON text item and the same object as `structuredContent`. Check the advertised input and output schemas. A malformed argument or unsupported operation fails. Never pass a private link, account list, prompt, key or file path to either tool.

| Field | Choices |
|---|---|
| `goal` | `keep` the current OpenPouch link, `new` when another link is acceptable, `unsure` when undecided |
| `project` | `files` for ready files, `build` for static build source, `node` for a Node server, `realtime` for WebSocket or multiplayer, `unknown`, `unsupported` |
| `need` | `preview` for temporary public data, `private`, `local`, `provider`, `uptime`, `storage`, `unsure` |
| `access` | `guest`, `account` when an account is an option, `unknown` |
| `capacity` | `unchecked` by default, `open_guest`, `open_account`, `busy`, `full`, `disabled` or `unavailable` |

The local result contains `decision`, `title`, `reason`, `next`, `verify`, `guide`, `lane`, `capacityUrl`, `capacityBasis` and `uploadAuthorized`. The last field is always false. Guide and verification text can be empty. Only a new compatible preview points to a capacity URL. A supplied capacity is caller-provided advice, never treated as proof.

1. Respect local work, other providers, restricted access, required uptime and storage first. Use `stay-local`, `use-another-environment`, `confirm-storage` or `clarify`. An unsupported runtime requires a different environment.
2. An unknown goal needs clarification before choosing an address. An existing address needs its owning account. A guest receives `account-needed`. An unknown runtime gives `review-runtime` before sharing. For a known existing app expect `verify-owner` even if new capacity is full. Verify the original target and exact current revision separately. Replacing a server can disconnect users. Back up data.
3. For a compatible new preview, `files` uses `static`, `build` uses `build`, and `node` or `realtime` uses `dynamic`. Start with `check-availability`. If the owner permits a public read, call the second tool and supply only the matching lane from this fresh reply. A closed or unknown lane gives `wait`. Account-only capacity needs an account. Even `review-upload` requires an independent public-file review and explicit permission.

The network result has `lookup` (`checked` or `unverified`), `scope` (`new`), `static`, `build`, `dynamic`, `reserved` and `uploadAuthorized`. Both flags are false. A malformed, contradictory or stale-cache-capable response yields all three lanes `unavailable` with `lookup` set to `unverified`. It accepts a direct 200 JSON response with `no-store`, the compact v1 field set, no duplicate keys or escapes, valid UTF-8 and at most 1,024 bytes in five seconds. No redirects, retries, arbitrary target, supplied credentials or remote text are passed through. See [capacity rules](../../docs/API.md#public-preview-capacity). The full service still decides admission on a real request.

### Try these cases

```json
{"goal":"keep","project":"realtime","need":"preview","access":"account","capacity":"full"}
```

This yields `verify-owner` and `lane: owned`. Switch to `goal: new` and expect `wait` in `dynamic`. Switch to `need: private` and expect `use-another-environment`. Never replace a live API with an incomplete static site. Review the [game example](../../examples/lantern-relay/README.md) to test browser continuity.

## Remove

Remove only the entry you added. Use `codex mcp remove openpouch-check` or `claude mcp remove --scope user openpouch-check` for the corresponding CLI example. Otherwise remove the specific extension or JSON entry in that client's settings. Confirm the tools are gone before removing your dedicated tools folder. This leaves applications, accounts and other clients alone.

## Rebuild and verify

Use a fresh reviewed checkout with its committed lockfile, a maintained Node.js satisfying the repository engines, npm and Python 3.9+. Use LF line endings. Run these commands from the repository root. Packaging refuses an existing output file.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build:release
npm run test:artifacts
node integrations/preview-check/build.mjs
python3 -I -B integrations/preview-check/pack.py --check
python3 -I -B integrations/preview-check/pack.py
```

Build uses an explicit input list for the MCP SDK, schema libraries and the three source files. It checks the only external import, `node:process`, and copies the notices. The in-memory packaging check compares the exact SHA-256 of the deterministic archive. The actual pack writes to `integrations/preview-check/build/`. The server runs from `dist/server/preview.mjs` without npm or a remote loader. Optionally validate the manifest with the reviewed `@anthropic-ai/mcpb` 2.1.2 CLI. Tests use synthetic inputs and a mocked network reply. Packaging, installation, enabling a server, making an external check and uploading an application require separate decisions.
