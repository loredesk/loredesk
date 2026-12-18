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
    include: ["packages/cli/e2e/**/*.e2e.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // e2e files build the CLI (vite) themselves; run them one at a time to avoid concurrent builds.
    fileParallelism: false,
  },
});
