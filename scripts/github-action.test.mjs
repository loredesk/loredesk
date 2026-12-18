import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertRealpathWithinWorkspace,
  assertSafeExportTarget,
  assertSupportedNodeVersion,
  buildCliArgs,
  extractActionOutputs,
  formatGithubOutputs,
  main,
  parseInputs,
  resolveCliBinPath,
  validateActor,
  validateLoredeskVersion,
} from "../action/run.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ACTION_YML_PATH = join(REPO_ROOT, "action.yml");
const WORKSPACE = "/tmp/fake-workspace";

describe("GitHub Action input validation (action/run.mjs)", () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("Node version check", () => {
    it.each(["22.16.0", "22.16.1", "22.20.8", "24.0.0", "v22.16.0"])("accepts Node %s", (ver) => {
      expect(() => assertSupportedNodeVersion(ver)).not.toThrow();
    });

    it.each(["22.15.9", "22.0.0", "20.19.0", "18.20.4"])(
      "rejects Node %s and points users to actions/setup-node",
      (ver) => {
        expect(() => assertSupportedNodeVersion(ver)).toThrow(/actions\/setup-node/);
      },
    );

    it("rejects unparseable versions", () => {
      expect(() => assertSupportedNodeVersion("invalid")).toThrow(/Unable to parse/);
    });
  });

  describe("parseInputs defaults and mode handling", () => {
    it("applies import defaults", () => {
      const parsed = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
      });
      expect(parsed.mode).toBe("import");
      expect(parsed.path.cliArg).toBe(".");
      expect(parsed.db.cliArg).toBe("./lore.db");
      expect(parsed.from).toBe("okf");
      expect(parsed.onExisting).toBe("skip");
      expect(parsed.defaultType).toBeUndefined();
      expect(parsed.includeDrafts).toBe(false);
      expect(parsed.actor).toBeUndefined();
      expect(parsed.loredeskVersion).toBe("latest");
    });

    it("applies export defaults", () => {
      const parsed = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "export",
      });
      expect(parsed.mode).toBe("export");
      expect(parsed.path.cliArg).toBe("./okf");
      expect(parsed.db.cliArg).toBe("./lore.db");
      expect(parsed.includeDrafts).toBe(false);
      expect(parsed.loredeskVersion).toBe("latest");
    });

    it("requires GITHUB_WORKSPACE", () => {
      expect(() => parseInputs({ INPUT_MODE: "import" })).toThrow(/GITHUB_WORKSPACE/);
    });

    it.each([undefined, "", "sync", "IMPORT", "export ", "import\nexport"])(
      "rejects invalid mode %j",
      (mode) => {
        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: mode,
          }),
        ).toThrow(/mode/);
      },
    );

    it("ignores valid mode-irrelevant inputs while still validating them", () => {
      const exp = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "export",
        INPUT_FROM: "obsidian",
        INPUT_ON_EXISTING: "update",
        INPUT_DEFAULT_TYPE: "Note",
      });
      expect(buildCliArgs(exp)).toEqual(["export", "./okf", "--db=./lore.db", "--json"]);

      expect(() =>
        parseInputs({
          GITHUB_WORKSPACE: WORKSPACE,
          INPUT_MODE: "export",
          INPUT_FROM: "roam",
        }),
      ).toThrow(/from/);

      const imp = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
        INPUT_INCLUDE_DRAFTS: "true",
      });
      expect(buildCliArgs(imp)).toEqual([
        "import",
        ".",
        "--db=./lore.db",
        "--from=okf",
        "--on-existing=skip",
        "--json",
      ]);

      expect(() =>
        parseInputs({
          GITHUB_WORKSPACE: WORKSPACE,
          INPUT_MODE: "import",
          INPUT_INCLUDE_DRAFTS: "yes",
        }),
      ).toThrow(/include-drafts/);
    });
  });

  describe("enum and option validation", () => {
    it.each(["roam", "OKF", "markdown", "okf\n", "okf\0"])("rejects bad from %j", (from) => {
      expect(() =>
        parseInputs({
          GITHUB_WORKSPACE: WORKSPACE,
          INPUT_MODE: "import",
          INPUT_FROM: from,
        }),
      ).toThrow(/from/);
    });

    it.each(["overwrite", "SKIP", "merge", "skip\n"])(
      "rejects bad on-existing %j",
      (onExisting) => {
        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: "import",
            INPUT_ON_EXISTING: onExisting,
          }),
        ).toThrow(/on-existing/);
      },
    );

    it.each(["yes", "no", "1", "0", "TRUE", "false\n"])(
      "rejects bad include-drafts %j",
      (includeDrafts) => {
        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: "export",
            INPUT_INCLUDE_DRAFTS: includeDrafts,
          }),
        ).toThrow(/include-drafts/);
      },
    );

    it.each(["-x", "--flag", "   ", "Note\nEvil", "Note\0"])(
      "rejects bad default-type %j",
      (defaultType) => {
        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: "import",
            INPUT_DEFAULT_TYPE: defaultType,
          }),
        ).toThrow(/default-type/);
      },
    );
  });

  describe("actor validation", () => {
    it.each(["agent:ci", "human:alice", "agent:gh-bot_1.2", "human:0user"])(
      "accepts valid actor %s",
      (actor) => {
        expect(validateActor(actor)).toBe(actor);
      },
    );

    it.each([
      "bot:ci",
      "agent:",
      "human:",
      "agent:-leading-dash",
      "agent:UpperCase",
      "human:with space",
      "--as=human:alice",
      "agent:ci\nhuman:bob",
      "agent:ci\0",
    ])("rejects invalid actor %j", (actor) => {
      expect(() => validateActor(actor)).toThrow(/actor/);
    });
  });

  describe("loredesk-version validation", () => {
    it.each(["latest", "next", "local", "0.2.1", "1.2.3-rc.1", "1.2.3-beta.0+build.1", "canary"])(
      "accepts %s",
      (ver) => {
        expect(validateLoredeskVersion(ver)).toBe(ver);
      },
    );

    it.each([
      "^1.2.3",
      "~0.2.1",
      ">=1.0.0",
      "1.2",
      "01.2.3",
      "latest; touch pwned",
      "latest && id",
      "$(id)",
      "https://evil.example/pkg.tgz",
      "file:../evil",
      "--ignore-scripts",
      "../local",
      "latest\nfoo",
      "latest\0",
      "@scope/loredesk",
      " latest",
    ])("rejects %j", (ver) => {
      expect(() => validateLoredeskVersion(ver)).toThrow(/loredesk-version/);
    });
  });

  describe("workspace path confinement and flag-injection guards", () => {
    it("allows relative and absolute paths inside GITHUB_WORKSPACE", () => {
      const parsed = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
        INPUT_PATH: join(WORKSPACE, "docs/notes"),
        INPUT_DB: "data/lore.db",
      });
      expect(parsed.path.cliArg).toBe("./docs/notes");
      expect(parsed.db.cliArg).toBe("./data/lore.db");
    });

    it("rejects db ':memory:' with a clear error", () => {
      for (const db of [":memory:", "./:memory:"]) {
        expect(() =>
          parseInputs({ GITHUB_WORKSPACE: WORKSPACE, INPUT_MODE: "import", INPUT_DB: db }),
        ).toThrow(/':memory:' is not supported/);
      }
    });

    it("keeps dash-prefixed relative paths safe via ./ prefix", () => {
      const parsed = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
        INPUT_PATH: "./-weird-docs",
        INPUT_DB: "./-desk.db",
      });
      expect(parsed.path.cliArg).toBe("./-weird-docs");
      expect(parsed.db.cliArg).toBe("./-desk.db");
      expect(buildCliArgs(parsed)).toEqual([
        "import",
        "./-weird-docs",
        "--db=./-desk.db",
        "--from=okf",
        "--on-existing=skip",
        "--json",
      ]);
    });

    it.each(["..", "../outside", "docs/../../outside", "/etc/passwd", `${WORKSPACE}-other/docs`])(
      "rejects path traversal %j",
      (badPath) => {
        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: "import",
            INPUT_PATH: badPath,
          }),
        ).toThrow(/outside GITHUB_WORKSPACE/);

        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: "import",
            INPUT_DB: badPath,
          }),
        ).toThrow(/outside GITHUB_WORKSPACE/);
      },
    );

    it.each(["-x", "--help", "--db=other.db", "-"])("rejects leading dash path %j", (badPath) => {
      expect(() =>
        parseInputs({
          GITHUB_WORKSPACE: WORKSPACE,
          INPUT_MODE: "import",
          INPUT_PATH: badPath,
        }),
      ).toThrow(/must not start with '-'/);

      expect(() =>
        parseInputs({
          GITHUB_WORKSPACE: WORKSPACE,
          INPUT_MODE: "import",
          INPUT_DB: badPath,
        }),
      ).toThrow(/must not start with '-'/);
    });

    it.each(["docs\nevil", "docs\revil", "docs\0evil"])(
      "rejects control characters in path %j",
      (badPath) => {
        expect(() =>
          parseInputs({
            GITHUB_WORKSPACE: WORKSPACE,
            INPUT_MODE: "import",
            INPUT_PATH: badPath,
          }),
        ).toThrow(/NUL bytes or newlines/);
      },
    );

    it("rejects db resolving to the workspace root directory", () => {
      expect(() =>
        parseInputs({
          GITHUB_WORKSPACE: WORKSPACE,
          INPUT_MODE: "import",
          INPUT_DB: ".",
        }),
      ).toThrow(/workspace root directory/);
    });

    it("rejects symlinks that escape GITHUB_WORKSPACE or dangle", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-symlink-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      const outside = join(root, "outside");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(workspace, "real-sub"), { recursive: true });

      symlinkSync(outside, join(workspace, "escape-link"));
      symlinkSync(join(outside, "missing"), join(workspace, "dangling-link"));
      symlinkSync(join(workspace, "real-sub"), join(workspace, "inside-link"));

      expect(() =>
        assertRealpathWithinWorkspace(workspace, join(workspace, "escape-link", "lore.db"), "db"),
      ).toThrow(/symlink outside GITHUB_WORKSPACE/);

      expect(() =>
        assertRealpathWithinWorkspace(workspace, join(workspace, "dangling-link"), "path"),
      ).toThrow(/dangling symlink/);

      expect(() =>
        assertRealpathWithinWorkspace(workspace, join(workspace, "inside-link", "lore.db"), "db"),
      ).not.toThrow();
    });
  });

  describe("export target safety checks (assertSafeExportTarget)", () => {
    it("allows a missing target or missing nested target under regular directories", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-export-safe-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      mkdirSync(join(workspace, "nested"), { recursive: true });

      expect(() => assertSafeExportTarget(workspace, join(workspace, "okf"), "path")).not.toThrow();
      expect(() =>
        assertSafeExportTarget(workspace, join(workspace, "nested", "deep", "okf"), "path"),
      ).not.toThrow();
    });

    it("allows an existing regular directory containing regular files and subdirectories", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-export-dir-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      const okfDir = join(workspace, "okf");
      mkdirSync(join(okfDir, "company", "deep"), { recursive: true });
      writeFileSync(join(okfDir, "index.md"), "# Index\n", "utf8");
      writeFileSync(join(okfDir, "company", "deep", "pricing.md"), "# Pricing\n", "utf8");

      expect(() => assertSafeExportTarget(workspace, okfDir, "path")).not.toThrow();
    });

    it("rejects target path or ancestor components that are symlinks (even inside workspace)", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-export-target-sym-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      const outside = join(root, "outside");
      mkdirSync(join(workspace, "real-dir"), { recursive: true });
      mkdirSync(outside, { recursive: true });

      symlinkSync(join(workspace, "real-dir"), join(workspace, "okf-inside-link"));
      symlinkSync(outside, join(workspace, "okf-outside-link"));
      symlinkSync(join(outside, "missing"), join(workspace, "okf-dangling-link"));

      expect(() =>
        assertSafeExportTarget(workspace, join(workspace, "okf-inside-link"), "path"),
      ).toThrow(/okf-inside-link.*symlink/);
      expect(() =>
        assertSafeExportTarget(workspace, join(workspace, "okf-inside-link", "sub"), "path"),
      ).toThrow(/okf-inside-link.*symlink/);
      expect(() =>
        assertSafeExportTarget(workspace, join(workspace, "okf-outside-link"), "path"),
      ).toThrow(/okf-outside-link.*symlink/);
      expect(() =>
        assertSafeExportTarget(workspace, join(workspace, "okf-dangling-link"), "path"),
      ).toThrow(/okf-dangling-link.*symlink/);
    });

    it("rejects target path or existing ancestor that is a regular file", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-export-file-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "okf"), "not a directory\n", "utf8");

      expect(() => assertSafeExportTarget(workspace, join(workspace, "okf"), "path")).toThrow(
        /okf.*not a directory/,
      );
      expect(() =>
        assertSafeExportTarget(workspace, join(workspace, "okf", "nested"), "path"),
      ).toThrow(/okf.*not a directory/);
    });

    it("rejects symlinks anywhere inside the export target tree (file, dangling, dir, deep)", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-export-nested-sym-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "secret.md"), "outside\n", "utf8");

      // (a) Direct file symlink inside okf
      const caseA = join(workspace, "case-a");
      mkdirSync(caseA, { recursive: true });
      symlinkSync(join(outside, "secret.md"), join(caseA, "index.md"));
      expect(() => assertSafeExportTarget(workspace, caseA, "path")).toThrow(
        /case-a\/index\.md.*symlink/,
      );

      // (b) Dangling symlink inside okf
      const caseB = join(workspace, "case-b");
      mkdirSync(caseB, { recursive: true });
      symlinkSync(join(outside, "will-be-created.md"), join(caseB, "log.md"));
      expect(() => assertSafeExportTarget(workspace, caseB, "path")).toThrow(
        /case-b\/log\.md.*symlink/,
      );

      // (c) Symlinked subdirectory pointing outside workspace
      const caseC = join(workspace, "case-c");
      mkdirSync(caseC, { recursive: true });
      symlinkSync(outside, join(caseC, "contracts"));
      expect(() => assertSafeExportTarget(workspace, caseC, "path")).toThrow(
        /case-c\/contracts.*symlink/,
      );

      // (d) Deeply nested dangling symlink inside real subdirectories
      const caseD = join(workspace, "case-d");
      mkdirSync(join(caseD, "a", "b"), { recursive: true });
      symlinkSync(join(outside, "nope", "deep.md"), join(caseD, "a", "b", "deep.md"));
      expect(() => assertSafeExportTarget(workspace, caseD, "path")).toThrow(
        /case-d\/a\/b\/deep\.md.*symlink/,
      );

      // (e) Symlink pointing inside workspace is still rejected inside export tree
      const caseE = join(workspace, "case-e");
      mkdirSync(caseE, { recursive: true });
      writeFileSync(join(workspace, "innocent.md"), "inside\n", "utf8");
      symlinkSync(join(workspace, "innocent.md"), join(caseE, "alias.md"));
      expect(() => assertSafeExportTarget(workspace, caseE, "path")).toThrow(
        /case-e\/alias\.md.*symlink/,
      );
    });

    it("rejects non-regular entries (Unix domain sockets) as target or inside export tree", async () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-export-sock-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      const okfDir = join(workspace, "okf");
      mkdirSync(okfDir, { recursive: true });

      const targetSockPath = join(workspace, "sock-target");
      const nestedSockPath = join(okfDir, "nested.sock");

      const listen = (sockPath) =>
        new Promise((res, rej) => {
          const srv = createServer();
          srv.once("error", rej);
          srv.listen(sockPath, () => res(srv));
        });

      const srv1 = await listen(targetSockPath);
      const srv2 = await listen(nestedSockPath);
      try {
        expect(() => assertSafeExportTarget(workspace, targetSockPath, "path")).toThrow(
          /sock-target.*not a directory/,
        );
        expect(() => assertSafeExportTarget(workspace, okfDir, "path")).toThrow(
          /non-regular entry 'okf\/nested\.sock'/,
        );
      } finally {
        await new Promise((res) => srv1.close(() => res(undefined)));
        await new Promise((res) => srv2.close(() => res(undefined)));
      }
    });

    it("runs export target checks during --preflight", () => {
      const root = mkdtempSync(join(tmpdir(), "loredesk-action-preflight-"));
      tempDirs.push(root);
      const workspace = join(root, "ws");
      const outside = join(root, "outside");
      mkdirSync(join(workspace, "okf"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(join(outside, "dangling.md"), join(workspace, "okf", "log.md"));

      let stderr = "";
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderr += String(chunk);
        return true;
      });
      try {
        const badExit = main(["--preflight"], {
          GITHUB_WORKSPACE: workspace,
          INPUT_MODE: "export",
          INPUT_PATH: "okf",
          INPUT_LOREDESK_VERSION: "local",
        });
        expect(badExit).toBe(1);
        expect(stderr).toContain("okf/log.md");

        const goodExit = main(["--preflight"], {
          GITHUB_WORKSPACE: workspace,
          INPUT_MODE: "export",
          INPUT_PATH: "fresh-okf",
          INPUT_LOREDESK_VERSION: "local",
        });
        expect(goodExit).toBe(0);
      } finally {
        stderrSpy.mockRestore();
      }
    });
  });

  describe("CLI args, bin path, and output formatting", () => {
    it("builds full import and export argv arrays with --flag=value", () => {
      const imp = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
        INPUT_PATH: "knowledge",
        INPUT_DB: "desk/lore.db",
        INPUT_FROM: "obsidian",
        INPUT_ON_EXISTING: "update",
        INPUT_DEFAULT_TYPE: "Runbook",
        INPUT_ACTOR: "agent:ci",
      });
      expect(buildCliArgs(imp)).toEqual([
        "import",
        "./knowledge",
        "--db=./desk/lore.db",
        "--from=obsidian",
        "--on-existing=update",
        "--default-type=Runbook",
        "--as=agent:ci",
        "--json",
      ]);

      const exp = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "export",
        INPUT_PATH: "bundle",
        INPUT_DB: "desk/lore.db",
        INPUT_INCLUDE_DRAFTS: "true",
        INPUT_ACTOR: "human:ci",
      });
      expect(buildCliArgs(exp)).toEqual([
        "export",
        "./bundle",
        "--db=./desk/lore.db",
        "--include-drafts",
        "--as=human:ci",
        "--json",
      ]);
    });

    it("resolves local and published CLI paths", () => {
      const localInputs = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
        INPUT_LOREDESK_VERSION: "local",
      });
      expect(resolveCliBinPath(localInputs, { GITHUB_ACTION_PATH: "/repo/loredesk" })).toBe(
        "/repo/loredesk/packages/cli/dist/bin.js",
      );

      const publishedInputs = parseInputs({
        GITHUB_WORKSPACE: WORKSPACE,
        INPUT_MODE: "import",
        INPUT_LOREDESK_VERSION: "0.2.1",
      });
      expect(resolveCliBinPath(publishedInputs, { RUNNER_TEMP: "/runner/temp" })).toBe(
        "/runner/temp/loredesk-action/node_modules/loredesk/dist/bin.js",
      );

      expect(() => resolveCliBinPath(publishedInputs, {})).toThrow(/RUNNER_TEMP/);
    });

    it("extracts import and export outputs and guards against newline injection", () => {
      expect(
        extractActionOutputs("import", {
          change: "c-1",
          concepts: ["a", "b"],
          created: 2,
          updated: 0,
          skipped: ["index.md"],
        }),
      ).toEqual({
        change: "c-1",
        concepts: "2",
        created: "2",
        updated: "0",
        skipped: "1",
        files: "",
      });

      expect(
        extractActionOutputs("import", {
          concepts: [],
          created: 0,
          updated: 0,
          skipped: [],
        }),
      ).toEqual({
        change: "",
        concepts: "0",
        created: "0",
        updated: "0",
        skipped: "0",
        files: "",
      });

      expect(
        extractActionOutputs("export", {
          dir: "/tmp/okf",
          concepts: 2,
          files: ["company/pricing.md", "index.md", "log.md", "overview.md"],
          events: 1,
        }),
      ).toEqual({
        change: "",
        concepts: "2",
        created: "",
        updated: "",
        skipped: "",
        files: "4",
      });

      expect(formatGithubOutputs({ change: "c-1", concepts: "2" })).toBe(
        "change=c-1\nconcepts=2\n",
      );
      expect(() => formatGithubOutputs({ change: "c-1\nevil=1" })).toThrow(/NUL or newline/);
      expect(() => formatGithubOutputs({ change: "c-1\revil=1" })).toThrow(/NUL or newline/);
      expect(() => formatGithubOutputs({ change: "c-1\0" })).toThrow(/NUL or newline/);
    });
  });
});

describe("action.yml static security checks", () => {
  const rawYaml = readFileSync(ACTION_YML_PATH, "utf8");
  const lines = rawYaml.split(/\r?\n/);

  /**
   * Extracts top-level keys inside a YAML mapping section (2-space indented keys).
   * @param {string} sectionName
   * @returns {string[]}
   */
  function extractSectionKeys(sectionName) {
    const keys = [];
    let inSection = false;
    for (const line of lines) {
      if (/^[A-Za-z0-9_-]+:/.test(line)) {
        inSection = line.trim() === `${sectionName}:`;
        continue;
      }
      if (!inSection) continue;
      const match = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
      if (match?.[1]) keys.push(match[1]);
    }
    return keys;
  }

  /**
   * Extracts all `run:` block bodies from action.yml.
   * @returns {string[]}
   */
  function extractRunBlocks() {
    const blocks = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const match = /^(\s*)run:\s*(.*)$/.exec(line);
      if (!match) continue;
      const baseIndent = match[1].length;
      const rest = match[2].trim();
      if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
        const body = [];
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j] ?? "";
          if (next.trim() === "") {
            body.push(next);
            continue;
          }
          const indent = /^(\s*)/.exec(next)?.[1].length ?? 0;
          if (indent <= baseIndent) break;
          body.push(next);
          i = j;
        }
        blocks.push(body.join("\n"));
      } else {
        blocks.push(rest);
      }
    }
    return blocks;
  }

  it("is a composite action with no external uses:", () => {
    expect(rawYaml).toMatch(/using:\s*["']?composite["']?/);
    for (const line of lines) {
      expect(line).not.toMatch(/^\s*-?\s*uses:/);
    }
  });

  it("passes every declared input via env: as INPUT_*", () => {
    const inputNames = extractSectionKeys("inputs");
    expect(inputNames.length).toBeGreaterThanOrEqual(9);
    expect(inputNames).toEqual(
      expect.arrayContaining([
        "mode",
        "path",
        "db",
        "from",
        "on-existing",
        "default-type",
        "include-drafts",
        "actor",
        "loredesk-version",
      ]),
    );

    for (const name of inputNames) {
      const envKey = `INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
      const expected = new RegExp(
        `^\\s*${envKey}:\\s*\\$\\{\\{\\s*inputs\\.${name}\\s*\\}\\}\\s*$`,
        "m",
      );
      expect(rawYaml, `Missing env mapping for input '${name}'`).toMatch(expected);
    }
  });

  it("never interpolates GitHub Actions expressions inside run: blocks", () => {
    const runBlocks = extractRunBlocks();
    expect(runBlocks.length).toBeGreaterThanOrEqual(1);
    for (const block of runBlocks) {
      expect(block).not.toContain(`\${{ inputs.`);
      expect(block).not.toContain(`\${{`);
      expect(block).not.toMatch(/\bnpx\b/);
    }
  });

  it("installs published loredesk safely with --ignore-scripts and quoted version", () => {
    const runBlocks = extractRunBlocks();
    const combined = runBlocks.join("\n");
    expect(combined).toContain("--ignore-scripts");
    expect(combined).toContain("--no-save");
    expect(combined).toContain(`"loredesk@\${VERSION}"`);
  });
});
