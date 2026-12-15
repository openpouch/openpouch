import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { previewServer } from "../../packages/mcp/src/preview-server.js";

await previewServer(__PREVIEW_CHECK_VERSION__).connect(new StdioServerTransport());
