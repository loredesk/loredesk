import { defineConfig } from "vitest/config";

function rawSqlPlugin() {
  return {
    name: "loredesk-raw-sql",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      const filePath = id.split("?", 1)[0];
      if (!filePath?.endsWith(".sql")) return null;
      return {
        code: `export default ${JSON.stringify(code)};\n`,
        map: null,
      };
    },
  };
}

export default defineConfig({
  plugins: [rawSqlPlugin()],
  test: {
    include: ["packages/core/src/**/*.test.ts", "packages/server/src/**/*.test.ts"],
    exclude: [
      // SQLite-driver, SQLite-file-path, and SQLite-only PRAGMA / migration tests
      "packages/core/src/storage/sqlite.contract.test.ts",
      "packages/core/src/storage/storage.test.ts",
      "packages/core/src/storage/open-concurrency.test.ts",
      "packages/core/src/storage/migrate.test.ts",
      "packages/core/src/storage/migration-010.test.ts",
    ],
    setupFiles: ["./scripts/vitest-postgres-setup.ts"],
    maxWorkers: 4,
    testTimeout: 15_000,
  },
});
