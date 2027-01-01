import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { registerStaticUi, type SafeResolvePathImpl, safeResolve } from "./static-ui.js";

describe("safeResolve path hardening", () => {
  const platforms = [
    {
      label: "path.posix",
      pathImpl: path.posix,
      root: "/srv/loredesk/ui",
      fsRoot: "/",
    },
    {
      label: "path.win32",
      pathImpl: path.win32,
      root: "C:\\loredesk\\ui",
      fsRoot: "C:\\",
    },
  ] as const;

  describe.each(platforms)("$label", ({ pathImpl, root, fsRoot }) => {
    it("resolves valid static UI files, nested paths, and harmless trailing slashes", () => {
      expect(safeResolve(root, "/assets/index.js", pathImpl)).toBe(
        pathImpl.join(root, "assets", "index.js"),
      );
      expect(safeResolve(root, "/favicon.svg", pathImpl)).toBe(pathImpl.join(root, "favicon.svg"));
      expect(safeResolve(root, "/assets/chunks/vendor/app.mjs", pathImpl)).toBe(
        pathImpl.join(root, "assets", "chunks", "vendor", "app.mjs"),
      );
      expect(safeResolve(root, "/tasks/", pathImpl)).toBe(pathImpl.join(root, "tasks"));
      expect(safeResolve(root, "/concepts/intro/", pathImpl)).toBe(
        pathImpl.join(root, "concepts", "intro"),
      );
      // Filenames that merely start with reserved prefixes or ".." are still valid.
      expect(safeResolve(root, "/assets/console.js", pathImpl)).toBe(
        pathImpl.join(root, "assets", "console.js"),
      );
      expect(safeResolve(root, "/assets/null.js", pathImpl)).toBe(
        pathImpl.join(root, "assets", "null.js"),
      );
      expect(safeResolve(root, "/assets/auxiliary.svg", pathImpl)).toBe(
        pathImpl.join(root, "assets", "auxiliary.svg"),
      );
      expect(safeResolve(root, "/assets/com10.js", pathImpl)).toBe(
        pathImpl.join(root, "assets", "com10.js"),
      );
      expect(safeResolve(root, "/assets/..bundle.js", pathImpl)).toBe(
        pathImpl.join(root, "assets", "..bundle.js"),
      );
    });

    it("handles filesystem roots correctly and rejects empty or root pathnames", () => {
      expect(safeResolve(fsRoot, "/assets/index.js", pathImpl)).toBe(
        pathImpl.join(fsRoot, "assets", "index.js"),
      );
      expect(safeResolve(fsRoot, "/", pathImpl)).toBeUndefined();
      expect(safeResolve(root, "/", pathImpl)).toBeUndefined();
      expect(safeResolve(root, "", pathImpl)).toBeUndefined();
    });

    it("rejects raw and encoded backslashes", () => {
      const inputs = [
        "\\assets\\index.js",
        "assets\\index.js",
        "/assets\\index.js",
        "/%5cassets/index.js",
        "/%5Cassets/index.js",
        "/assets/%5c../secret",
        "/assets/%5C..%5Csecret",
      ];
      for (const input of inputs) {
        expect(safeResolve(root, input, pathImpl), input).toBeUndefined();
      }
    });

    it("rejects NUL bytes and malformed percent encoding", () => {
      const inputs = [
        "/index.html\0.js",
        "/index.html%00.js",
        "/%00",
        "\0",
        "/%",
        "/%2",
        "/%ZZ",
        "/%E0%A4%A",
        "/assets/%C0%AFsecret",
      ];
      for (const input of inputs) {
        expect(safeResolve(root, input, pathImpl), input).toBeUndefined();
      }
    });

    it("rejects Windows drive letters in any segment including leading whitespace", () => {
      const inputs = [
        "C:\\Windows\\win.ini",
        "/C:/Windows/win.ini",
        "/c:/Windows/win.ini",
        "/%43:/Windows/win.ini",
        "/%43%3a/Windows/win.ini",
        "/ C:/Windows/win.ini",
        "/%20C:/Windows/win.ini",
        "  D:/secret.txt",
        "assets/D:/secret",
        "/assets/D:/secret",
        "/assets/ D:secret",
        "C:relative.txt",
      ];
      for (const input of inputs) {
        expect(safeResolve(root, input, pathImpl), input).toBeUndefined();
      }
    });

    it("rejects UNC prefixes", () => {
      const inputs = [
        "//server/share/file",
        "///server/share/file",
        " //server/share/file",
        "\\\\server\\share\\file",
        "/%5c%5cserver%5cshare",
        "/%5C%5Cserver%5Cshare%5Cfile",
        "/%2fserver/share/file",
      ];
      for (const input of inputs) {
        expect(safeResolve(root, input, pathImpl), input).toBeUndefined();
      }
    });

    it("rejects Windows device paths and reserved device names", () => {
      const inputs = [
        "\\\\?\\C:\\secret",
        "\\\\.\\pipe\\foo",
        "//?/C:/secret",
        "//./pipe/foo",
        "/CON",
        "/con",
        "/PRN",
        "/AUX",
        "/aux",
        "/NUL",
        "/NUL.txt",
        "/nul.tar.gz",
        "/COM1",
        "/com9.js",
        "/LPT1",
        "/lpt9.html",
        "/assets/CON",
        "/assets/NUL.txt",
        "/concepts/aux",
        "/CON .txt",
        "/%6e%75%6c.txt",
      ];
      for (const input of inputs) {
        expect(safeResolve(root, input, pathImpl), input).toBeUndefined();
      }
    });

    it("rejects traversal and dot segments", () => {
      const inputs = [
        "../secret",
        "/../secret",
        "/%2e%2e/secret",
        "/%2E%2E/secret",
        "assets/../../secret",
        "/assets/../../secret",
        "/assets/%2e%2e/%2e%2e/secret",
        ".",
        "/.",
        "..",
        "/..",
        "/./index.html",
        "/assets/./index.js",
        "/%2e/index.html",
        "/assets/.. ",
        "/assets//index.js",
      ];
      for (const input of inputs) {
        expect(safeResolve(root, input, pathImpl), input).toBeUndefined();
      }
    });
  });

  describe("post-resolution containment checks with custom pathImpl", () => {
    it("rejects when resolve escapes to another Windows drive (absolute relative result)", () => {
      const escapingWin32: SafeResolvePathImpl = {
        sep: path.win32.sep,
        resolve: (...args) => (args.length === 1 ? "C:\\loredesk\\ui" : "D:\\secret.txt"),
        relative: path.win32.relative,
        isAbsolute: path.win32.isAbsolute,
      };
      expect(safeResolve("C:\\loredesk\\ui", "/assets/index.js", escapingWin32)).toBeUndefined();
    });

    it("rejects when resolve escapes to a UNC path", () => {
      const escapingUnc: SafeResolvePathImpl = {
        sep: path.win32.sep,
        resolve: (...args) =>
          args.length === 1 ? "C:\\loredesk\\ui" : "\\\\attacker\\share\\secret.txt",
        relative: path.win32.relative,
        isAbsolute: path.win32.isAbsolute,
      };
      expect(safeResolve("C:\\loredesk\\ui", "/assets/index.js", escapingUnc)).toBeUndefined();
    });

    it("rejects when resolve escapes to a sibling prefix directory", () => {
      const siblingEscape: SafeResolvePathImpl = {
        sep: path.posix.sep,
        resolve: (...args) => (args.length === 1 ? "/srv/ui" : "/srv/ui-sibling/secret.txt"),
        relative: path.posix.relative,
        isAbsolute: path.posix.isAbsolute,
      };
      expect(safeResolve("/srv/ui", "/assets/index.js", siblingEscape)).toBeUndefined();
    });

    it("rejects when resolve escapes outside root even if relative lies", () => {
      const lyingRelative: SafeResolvePathImpl = {
        sep: path.posix.sep,
        resolve: (...args) => (args.length === 1 ? "/srv/ui" : "/srv/ui-sibling/secret.txt"),
        relative: () => "assets/index.js",
        isAbsolute: () => false,
      };
      expect(safeResolve("/srv/ui", "/assets/index.js", lyingRelative)).toBeUndefined();
    });

    it("rejects when relative returns empty, dot, parent traversal, or absolute path", () => {
      for (const badRel of ["", ".", "..", "../outside", "/etc/passwd"]) {
        const badRelativeImpl: SafeResolvePathImpl = {
          sep: path.posix.sep,
          resolve: path.posix.resolve,
          relative: () => badRel,
          isAbsolute: path.posix.isAbsolute,
        };
        expect(safeResolve("/srv/ui", "/assets/index.js", badRelativeImpl), badRel).toBeUndefined();
      }
    });

    it("rejects when resolve returns the root itself (including filesystem root)", () => {
      const rootSelfPosix: SafeResolvePathImpl = {
        sep: path.posix.sep,
        resolve: () => "/",
        relative: path.posix.relative,
        isAbsolute: path.posix.isAbsolute,
      };
      expect(safeResolve("/", "/assets/index.js", rootSelfPosix)).toBeUndefined();

      const rootSelfWin32: SafeResolvePathImpl = {
        sep: path.win32.sep,
        resolve: () => "C:\\",
        relative: path.win32.relative,
        isAbsolute: path.win32.isAbsolute,
      };
      expect(safeResolve("C:\\", "/assets/index.js", rootSelfWin32)).toBeUndefined();
    });

    it("performs case-insensitive and separator-aware containment comparison on Win32", () => {
      const mixedWin32: SafeResolvePathImpl = {
        sep: path.win32.sep,
        resolve: (...args) =>
          args.length === 1 ? "C:\\Loredesk\\UI" : "c:/loredesk/ui/assets/index.js",
        relative: () => "assets\\index.js",
        isAbsolute: path.win32.isAbsolute,
      };
      expect(safeResolve("C:\\Loredesk\\UI", "/assets/index.js", mixedWin32)).toBe(
        "c:/loredesk/ui/assets/index.js",
      );
    });
  });
});

describe("registerStaticUi HTTP behavior", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createTestApp(): Promise<{ app: Hono; indexHtml: string }> {
    const baseDir = await mkdtemp(path.join(tmpdir(), "loredesk-static-ui-path-"));
    cleanups.push(() => rm(baseDir, { recursive: true, force: true }));

    const uiDir = path.join(baseDir, "ui");
    const siblingDir = path.join(baseDir, "ui-sibling");
    await mkdir(path.join(uiDir, "assets", "nested"), { recursive: true });
    await mkdir(siblingDir, { recursive: true });

    const indexHtml = '<!doctype html><div id="app">loredesk-ui</div>';
    await writeFile(path.join(uiDir, "index.html"), indexHtml);
    await writeFile(path.join(uiDir, "favicon.svg"), "<svg></svg>");
    await writeFile(path.join(uiDir, "assets", "index.js"), "export const ok = true;");
    await writeFile(path.join(uiDir, "assets", "nested", "chunk.js"), "export const nested = 1;");
    await writeFile(path.join(baseDir, "secret.txt"), "TOP_SECRET_OUTSIDE_FILE");
    await writeFile(path.join(siblingDir, "leak.txt"), "SIBLING_DIR_SECRET");

    const app = new Hono();
    registerStaticUi(app, uiDir);
    app.get("/api/health", (c) => c.json({ ok: true }));
    app.get("/mcp", (c) => c.text("mcp-endpoint"));

    return { app, indexHtml };
  }

  it("serves valid static files, SPA fallback routes, missing asset 404s, and HEAD requests", async () => {
    const { app, indexHtml } = await createTestApp();

    const rootRes = await app.request("/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await rootRes.text()).toBe(indexHtml);

    const jsRes = await app.request("/assets/index.js");
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await jsRes.text()).toBe("export const ok = true;");

    const nestedRes = await app.request("/assets/nested/chunk.js");
    expect(nestedRes.status).toBe(200);
    expect(await nestedRes.text()).toBe("export const nested = 1;");

    const svgRes = await app.request("/favicon.svg");
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRes.headers.get("cache-control")).toBe("no-cache");

    // SPA routes, including trailing slash and reserved-name concepts like /concepts/aux.
    for (const spaRoute of ["/tasks", "/tasks/", "/concepts/aux", "/projects/alpha"]) {
      const res = await app.request(spaRoute);
      expect(res.status, spaRoute).toBe(200);
      expect(res.headers.get("content-type"), spaRoute).toBe("text/html; charset=utf-8");
      expect(await res.text(), spaRoute).toBe(indexHtml);
    }

    // Missing assets return 404.
    for (const missing of ["/assets/missing.js", "/missing.png"]) {
      const res = await app.request(missing);
      expect(res.status, missing).toBe(404);
      expect(await res.text(), missing).toBe("Not Found");
    }

    // HEAD requests preserve headers and return empty body.
    const headRoot = await app.request("/", { method: "HEAD" });
    expect(headRoot.status).toBe(200);
    expect(headRoot.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await headRoot.text()).toBe("");

    const headAsset = await app.request("/assets/index.js", { method: "HEAD" });
    expect(headAsset.status).toBe(200);
    expect(headAsset.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(await headAsset.text()).toBe("");

    const headMissing = await app.request("/assets/missing.js", { method: "HEAD" });
    expect(headMissing.status).toBe(404);
  });

  it("does not shadow /api/* or /mcp routes", async () => {
    const { app } = await createTestApp();

    const apiRes = await app.request("/api/health");
    expect(apiRes.status).toBe(200);
    expect(await apiRes.json()).toEqual({ ok: true });

    const mcpRes = await app.request("/mcp");
    expect(mcpRes.status).toBe(200);
    expect(await mcpRes.text()).toBe("mcp-endpoint");
  });

  it("never serves outside files for unsafe or encoded traversal requests", async () => {
    const { app, indexHtml } = await createTestApp();

    const assetLikeUnsafePaths = [
      "/%2e%2e/secret.txt",
      "/%2e%2e/ui-sibling/leak.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/%5c..%5csecret.txt",
      "/%43:/Windows/win.ini",
      "/index.html%00.js",
      "http://localhost//server/share/secret.txt",
      "/NUL.txt",
    ];
    for (const unsafePath of assetLikeUnsafePaths) {
      const res = await app.request(unsafePath);
      expect(res.status, unsafePath).toBe(404);
      const body = await res.text();
      expect(body, unsafePath).not.toContain("TOP_SECRET_OUTSIDE_FILE");
      expect(body, unsafePath).not.toContain("SIBLING_DIR_SECRET");
      expect(body, unsafePath).not.toContain("loredesk-ui");
    }

    const extensionlessUnsafePaths = [
      "/%5c%5cserver%5cshare",
      "http://localhost//server/share",
      "/%E0%A4%A",
      "/%2e%2e/secret",
    ];
    for (const unsafePath of extensionlessUnsafePaths) {
      const res = await app.request(unsafePath);
      expect(res.status, unsafePath).toBe(200);
      const body = await res.text();
      expect(body, unsafePath).toBe(indexHtml);
      expect(body, unsafePath).not.toContain("TOP_SECRET_OUTSIDE_FILE");
    }
  });
});
