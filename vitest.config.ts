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
    include: ["packages/*/src/**/*.test.ts", "scripts/**/*.test.mjs"],
  },
});
