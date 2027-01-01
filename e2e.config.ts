import { web } from "@e2e-dev/web";
import { defineConfig } from "e2e";

export default defineConfig({
  tests: "tests/e2e-web/**/*.e2e.ts",
  output: ".e2e",
  workers: 1,
  retries: 0,
  targets: [
    {
      name: "web",
      engine: web({
        browser: "chromium",
        chromiumSandbox: false,
        viewport: { width: 1280, height: 800 },
      }),
      app: {
        url: "http://127.0.0.1:0",
        readyUrl: "http://127.0.0.1:{port}/api/v1/health",
        command: {
          executable: process.execPath,
          args: ["scripts/e2e-web-server.mjs", "--port", "{port}"],
          startupTimeout: 30_000,
          log: ".e2e/logs/app.log",
        },
      },
    },
  ],
});
