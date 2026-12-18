import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "packages/*/test/**/*.test.ts",
      "tests/guards/**/*.guard.test.ts",
      "tests/chaos/**/*.chaos.test.ts",
      "tests/proving-ground/**/*.proving.test.ts",
    ],
    setupFiles: [path.join(rootDir, "tests/setup/testenv.ts")],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    restoreMocks: true,
  },
});
