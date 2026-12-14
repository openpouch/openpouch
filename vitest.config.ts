import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests always run against the TypeScript sources (no build required for
// gate 2). Package exports point at dist/ for the compiled runtime; these
// aliases mirror tsconfig.json "paths".
const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  // Durable-state tests fsync real files. Bound workers for stable I/O budgets
  // on developer machines and CI; concurrency inside each race test is retained.
  test: { maxWorkers: 4 },
  resolve: {
    alias: {
      "@openpouch/core": src("packages/core/src/index.ts"),
      "@openpouch/adapter-render": src("packages/adapter-render/src/index.ts"),
      "@openpouch/adapter-vercel": src("packages/adapter-vercel/src/index.ts"),
      "@openpouch/adapter-run": src("packages/adapter-run/src/index.ts"),
      "@openpouch/cli": src("packages/cli/src/main.ts"),
    },
  },
});
