import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesk, createFakeClock, openDatabase } from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { UI_CSP } from "./static-ui.js";

describe("static UI Content-Security-Policy (#003)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it("sets a script-src 'self' CSP on index.html and SPA fallback HTML responses", async () => {
    const clock = createFakeClock("2026-12-16T09:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());
    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-ui-csp-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<!doctype html><div id="app">ok</div>');
    await writeFile(join(uiDir, "assets", "app.js"), "console.log('ui');");
    const app = createApp({ desk, uiDir });

    for (const path of ["/", "/index.html", "/concepts/company/pricing", "/sleep"]) {
      const res = await app.request(path, { headers: { host: "127.0.0.1" } });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-security-policy"), path).toBe(UI_CSP);
    }
    expect(UI_CSP).toContain("script-src 'self'");
    expect(UI_CSP).not.toContain("script-src 'self' 'unsafe-inline'");
    const asset = await app.request("/assets/app.js", { headers: { host: "127.0.0.1" } });
    expect(asset.status).toBe(200);
    const head = await app.request("/", { method: "HEAD", headers: { host: "127.0.0.1" } });
    expect(head.headers.get("content-security-policy")).toBe(UI_CSP);
  });
});
