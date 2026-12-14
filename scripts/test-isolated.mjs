// Offline suite: never inherit account/provider credentials or the user's HOME.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const home = mkdtempSync(join(tmpdir(), 'openpouch-test-home-'));
try {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url)), 'run', ...process.argv.slice(2)], {
    stdio: 'inherit', cwd: fileURLToPath(new URL('..',import.meta.url)),
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home } : {}) },
  });
  process.exitCode = result.status ?? 1;
} finally { rmSync(home, {recursive:true,force:true}); }
