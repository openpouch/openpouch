#!/usr/bin/env node
// Explicit offline operator action, not an HTTP/MCP capability. For production,
// obtain owner approval and stop run-d/build writers before executing this.
import { resolve } from 'node:path';
import { preparePublicRoot } from '../dist/publication.js';

const [dataDir, mode, ...extra] = process.argv.slice(2);
if (!dataDir || mode !== '--offline' || extra.length) {
  process.stderr.write('Usage: node prepare-public-root.mjs <data-dir> --offline\nStop run-d and its build writers first.\n');
  process.exitCode = 2;
} else {
  try {
    const result = await preparePublicRoot(resolve(dataDir));
    process.stdout.write(JSON.stringify({ ok: true, published: result.published.length, unchanged: result.unchanged.length, nextStep: 'Set the Caddy wildcard file-server root to <data-dir>/public/<slug>, verify it, then restart run-d.' }) + '\n');
  } catch {
    // Filesystem errors can contain private names, paths or untrusted strings.
    process.stderr.write("Public-root preparation failed. Keep writers stopped and reconcile the offline instance before retrying.\n");
    process.exitCode = 1;
  }
}
