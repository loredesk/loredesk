import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = join(rootDir, "plugins", "loredesk");
const coreRequire = createRequire(new URL("../packages/core/package.json", import.meta.url));
const { parse: parseYaml } = coreRequire("yaml");

const DISALLOWED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const DISALLOWED_ENV_PATTERNS = [/^PATH$/, /^NODE_/, /^NPM_CONFIG_/, /^BUN_/, /^UV_/, /^PYTHON/];

/**
 * Recursively walks `dir` and returns `{ files, dirs }` as POSIX relative paths.
 * @param {string} dir
 * @param {string} baseDir
 * @returns {{ files: string[], dirs: string[] }}
 */
function walkTree(dir, baseDir = dir) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const dirs = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relPath = relative(baseDir, fullPath).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      dirs.push(relPath);
      const sub = walkTree(fullPath, baseDir);
      files.push(...sub.files);
      dirs.push(...sub.dirs);
    } else {
      files.push(relPath);
    }
  }
  return { files, dirs };
}

/**
 * Validates `.mcp.json` args and env rules.
 * @param {unknown} mcpConfig
 * @param {string} expectedVersion
 * @returns {string[]}
 */
function validateMcpConfig(mcpConfig, expectedVersion) {
  /** @type {string[]} */
  const errors = [];
  if (!mcpConfig || typeof mcpConfig !== "object" || Array.isArray(mcpConfig)) {
    return ["Expected .mcp.json to be a JSON object"];
  }
  const servers = /** @type {Record<string, unknown>} */ (mcpConfig).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return ["Missing mcpServers object"];
  }
  const loredesk = /** @type {Record<string, unknown>} */ (servers).loredesk;
  if (!loredesk || typeof loredesk !== "object" || Array.isArray(loredesk)) {
    return ["Missing mcpServers.loredesk object"];
  }
  const server = /** @type {Record<string, unknown>} */ (loredesk);
  if (server.command !== "npx") {
    errors.push(`Expected command === "npx", got ${JSON.stringify(server.command)}`);
  }
  if (!Array.isArray(server.args) || server.args.length < 3) {
    errors.push("Expected args to be an array with at least 3 elements");
  } else {
    const expectedPinned = `loredesk@${expectedVersion}`;
    if (server.args[0] !== "-y") {
      errors.push(`Expected args[0] === "-y", got ${JSON.stringify(server.args[0])}`);
    }
    if (server.args[1] === "loredesk") {
      errors.push(`Unpinned package "loredesk" is not allowed; expected ${expectedPinned}`);
    } else if (server.args[1] !== expectedPinned) {
      errors.push(
        `Expected args[1] === ${JSON.stringify(expectedPinned)}, got ${JSON.stringify(server.args[1])}`,
      );
    }
    if (server.args[2] !== "mcp") {
      errors.push(`Expected args[2] === "mcp", got ${JSON.stringify(server.args[2])}`);
    }
  }
  if (server.env !== undefined) {
    if (typeof server.env !== "object" || server.env === null || Array.isArray(server.env)) {
      errors.push("Expected env to be an object");
    } else {
      for (const key of Object.keys(server.env)) {
        if (DISALLOWED_ENV_PATTERNS.some((re) => re.test(key))) {
          errors.push(`Disallowed env key: ${key}`);
        }
      }
    }
  }
  return errors;
}

/**
 * Counts words in Markdown outside fenced code blocks.
 * @param {string} markdown
 * @returns {number}
 */
function countProseWords(markdown) {
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  /** @type {string[]} */
  const proseLines = [];
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      proseLines.push(line);
    }
  }
  const text = proseLines
    .join(" ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>|]/g, " ");
  return text
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w)).length;
}

describe("official Claude plugin bundle (plugins/loredesk)", () => {
  const cliPkg = JSON.parse(readFileSync(join(rootDir, "packages/cli/package.json"), "utf8"));
  const expectedVersion = /** @type {string} */ (cliPkg.version);

  it("contains all required files and no disallowed directories or OS junk files", () => {
    const requiredFiles = [
      ".claude-plugin/plugin.json",
      ".mcp.json",
      "skills/loredesk/SKILL.md",
      "README.md",
      "LICENSE",
    ];
    for (const rel of requiredFiles) {
      expect(existsSync(join(pluginDir, rel)), `Missing required file: ${rel}`).toBe(true);
    }

    const { files, dirs } = walkTree(pluginDir);
    expect(dirs.some((d) => d === "bin" || d.endsWith("/bin") || d.startsWith("bin/"))).toBe(false);
    for (const file of files) {
      const base = file.split("/").pop() ?? "";
      expect(DISALLOWED_FILES.has(base), `Disallowed OS metadata file found: ${file}`).toBe(false);
    }
  });

  it("has a valid .claude-plugin/plugin.json matching packages/cli/package.json and safe userConfig defaults", () => {
    const raw = readFileSync(join(pluginDir, ".claude-plugin/plugin.json"), "utf8");
    const manifest = JSON.parse(raw);

    expect(manifest.name).toBe("loredesk");
    expect(manifest.displayName).toBe("Loredesk");
    expect(manifest.version).toBe(expectedVersion);
    expect(typeof manifest.description).toBe("string");
    expect(manifest.description.trim().length).toBeGreaterThan(20);
    expect(manifest.license).toBe("MIT");
    expect(Object.hasOwn(manifest, "user_config")).toBe(false);
    expect(manifest.userConfig).toBeDefined();
    expect(typeof manifest.userConfig).toBe("object");

    const fields = Object.entries(manifest.userConfig);
    expect(fields.length).toBeGreaterThanOrEqual(2);
    for (const [key, field] of fields) {
      expect(typeof field.type, `userConfig.${key}.type`).toBe("string");
      expect(field.type.trim().length, `userConfig.${key}.type non-empty`).toBeGreaterThan(0);
      expect(typeof field.title, `userConfig.${key}.title`).toBe("string");
      expect(field.title.trim().length, `userConfig.${key}.title non-empty`).toBeGreaterThan(0);
      expect(typeof field.description, `userConfig.${key}.description`).toBe("string");
      expect(
        field.description.trim().length,
        `userConfig.${key}.description non-empty`,
      ).toBeGreaterThan(0);
      expect(typeof field.default, `userConfig.${key}.default`).toBe("string");
      expect(field.default.trim().length, `userConfig.${key}.default non-empty`).toBeGreaterThan(0);
      expect(field.required, `userConfig.${key}.required`).toBe(false);
    }
  });

  it("has a valid version-pinned .mcp.json with no disallowed env vars", () => {
    const raw = readFileSync(join(pluginDir, ".mcp.json"), "utf8");
    const mcpConfig = JSON.parse(raw);

    expect(validateMcpConfig(mcpConfig, expectedVersion)).toEqual([]);
    expect(mcpConfig.mcpServers.loredesk).toEqual({
      command: "npx",
      args: ["-y", `loredesk@${expectedVersion}`, "mcp"],
      env: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude plugin placeholder
        LOREDESK_DB: "${user_config.db_path}",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude plugin placeholder
        LOREDESK_AS: "${user_config.actor}",
      },
    });

    // Reject unpinned package name
    expect(
      validateMcpConfig(
        { mcpServers: { loredesk: { command: "npx", args: ["-y", "loredesk", "mcp"] } } },
        expectedVersion,
      ).some((msg) => msg.includes("Unpinned")),
    ).toBe(true);

    // Reject disallowed env keys
    for (const badKey of [
      "PATH",
      "NODE_OPTIONS",
      "NPM_CONFIG_REGISTRY",
      "BUN_INSTALL",
      "UV_CACHE_DIR",
      "PYTHONPATH",
    ]) {
      expect(
        validateMcpConfig(
          {
            mcpServers: {
              loredesk: {
                command: "npx",
                args: ["-y", `loredesk@${expectedVersion}`, "mcp"],
                env: { [badKey]: "x" },
              },
            },
          },
          expectedVersion,
        ).some((msg) => msg.includes(`Disallowed env key: ${badKey}`)),
      ).toBe(true);
    }
  });

  it("has a valid skills/loredesk/SKILL.md with YAML frontmatter and non-empty body", () => {
    const raw = readFileSync(join(pluginDir, "skills/loredesk/SKILL.md"), "utf8");
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
    expect(match, "SKILL.md must start with YAML frontmatter delimited by ---").not.toBeNull();
    const frontmatter = parseYaml(match?.[1] ?? "");
    const body = (match?.[2] ?? "").trim();

    expect(frontmatter).toBeTypeOf("object");
    expect(frontmatter.name).toBe("loredesk");
    expect(typeof frontmatter.description).toBe("string");
    expect(frontmatter.description.trim().length).toBeGreaterThan(20);
    expect(frontmatter.description).not.toMatch(/[\r\n]/);
    expect(body.length).toBeGreaterThan(100);
  });

  it("has a README.md with >= 40 words outside code blocks and matching root LICENSE", () => {
    const readme = readFileSync(join(pluginDir, "README.md"), "utf8");
    expect(countProseWords(readme)).toBeGreaterThanOrEqual(40);
    expect(readme).not.toMatch(/\bzero\s+api\s+keys?\b/i);
    expect(readme).toContain(`loredesk@${expectedVersion}`);

    const pluginLicense = readFileSync(join(pluginDir, "LICENSE"), "utf8");
    const rootLicense = readFileSync(join(rootDir, "LICENSE"), "utf8");
    expect(pluginLicense).toBe(rootLicense);
  });
});
