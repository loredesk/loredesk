import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(cliDir, "../..");
const distDir = join(cliDir, "dist");
const uiDistSrc = resolve(cliDir, "../ui/dist");
const uiDistDst = join(distDir, "ui");
const templatesSrc = resolve(repoRoot, "templates");
const templatesDst = join(distDir, "templates");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

// 1. Build the static Preact + Vite web UI so users never run a build.
execFileSync("pnpm", ["--filter", "@loredesk/ui", "build"], {
  cwd: repoRoot,
  stdio: "inherit",
});

// 2. Build the thin entry point separately so process.emitWarning is patched before node:sqlite loads.
await build({
  entryPoints: [join(cliDir, "src/bin.ts")],
  outfile: join(distDir, "bin.js"),
  bundle: false,
  format: "esm",
  platform: "node",
  target: "node22",
});

// 3. Bundle CLI + server + core (including SQL migrations) into dist/cli.js (built UI + templates sit alongside it).
await build({
  entryPoints: [join(cliDir, "src/cli.ts")],
  outfile: join(distDir, "cli.js"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "bundle",
  loader: { ".sql": "text" },
  banner: {
    js: 'import { createRequire as __loredeskCreateRequire } from "node:module"; const require = __loredeskCreateRequire(import.meta.url);',
  },
  external: ["node:*", "pg-native"],
});

await chmod(join(distDir, "bin.js"), 0o755);
await cp(uiDistSrc, uiDistDst, { recursive: true });
await cp(templatesSrc, templatesDst, { recursive: true });

execFileSync(process.execPath, [join(cliDir, "scripts/copy-readme.mjs")], {
  cwd: cliDir,
  stdio: "inherit",
});

console.log(
  `Built ${join(distDir, "bin.js")} + cli.js (with bundled SQL migrations), built Web UI, and templates.`,
);
