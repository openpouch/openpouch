# OpenPouch agent integrations

**Advice only.** [OpenPouch Preview Check](preview-check/README.md) is an independent, read-only MCP server and desktop bundle. It exposes fixed local choices and a public capacity request. It cannot upload or inspect your project.

Start with the [installation and verification guide](../docs/HARNESSES.md). The [canonical deployment skill](../skills/openpouch-deploy/SKILL.md) covers a new public preview, an exact-link revision and a handoff. Install in a trusted project only with permission. The skill includes a [local checker](../docs/PREFLIGHT.md) with no installation hook, credentials or automatic upload.

| Package | Files |
|---|---|
| Portable skill | [OpenPouch deployment](../skills/openpouch-deploy/) and optional client display metadata |
| Codex | [Optional skills-only plugin](../plugins/openpouch/) and [catalog installation](../docs/HARNESSES.md#optional-plugin-catalogs) |
| Claude Code | [Project copy](claude-code/) or [plugin](claude-code-plugin/) with MCP |
| Kimi Code CLI | [Plugin](kimi-plugin/) with MCP |
| OpenClaw | [Workspace copy](openclaw/) |

Compatibility copies use the same content. Plugin directories named `deploy` require that name in frontmatter. Run the artifact checks to detect drift. Being installable from a checkout does not imply publication, indexing or model preference. Check the installed CLI and the server before using a feature described in source.
