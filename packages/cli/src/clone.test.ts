import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createTarGz, openDesk, walkMarkdownFiles } from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, parseGitHubCloneSource, resolveTemplatesDir, runCli } from "./index.js";

function captureCli(
  argv: string[],
  options: {
    env?: Record<string, string | undefined>;
    fetch?: CliIo["fetch"];
    dnsLookup?: CliIo["dnsLookup"];
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const promise = runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.dnsLookup !== undefined ? { dnsLookup: options.dnsLookup } : {}),
  });
  return promise.then((code) => ({ code, stdout, stderr }));
}

function makeRawTarGzWithPath(entryPath: string, content: string): Uint8Array {
  const blockSize = 512;
  const data = Buffer.from(content, "utf8");
  const header = new Uint8Array(blockSize);
  const writeStr = (offset: number, length: number, value: string) => {
    const bytes = Buffer.from(value, "utf8");
    header.set(bytes.subarray(0, Math.min(bytes.length, length)), offset);
  };
  const writeOct = (offset: number, length: number, value: number) => {
    writeStr(offset, length - 1, value.toString(8).padStart(length - 1, "0"));
    header[offset + length - 1] = 0;
  };
  writeStr(0, 100, entryPath);
  writeOct(100, 8, 0o644);
  writeOct(108, 8, 0);
  writeOct(116, 8, 0);
  writeOct(124, 12, data.byteLength);
  writeOct(136, 12, 1_700_000_000);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  writeStr(257, 6, "ustar\0");
  writeStr(263, 2, "00");
  let checksum = 0;
  for (let i = 0; i < blockSize; i++) checksum += header[i] ?? 0;
  writeStr(148, 6, checksum.toString(8).padStart(6, "0"));
  header[154] = 0;
  header[155] = 0x20;

  const chunks: Uint8Array[] = [header, data];
  const remainder = data.byteLength % blockSize;
  if (remainder !== 0) chunks.push(new Uint8Array(blockSize - remainder));
  chunks.push(new Uint8Array(blockSize * 2));
  return gzipSync(Buffer.concat(chunks));
}

describe("loredesk clone", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDir(prefix = "loredesk-clone-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it("clones a public desk with provenance, protects non-empty desks without --force, and re-clones idempotently", async () => {
    const dir = await makeTempDir();
    const sourceDbPath = join(dir, "source.db");
    const sourceDesk = await openDesk({ path: sourceDbPath });
    cleanups.push(() => sourceDesk.close());

    await sourceDesk.changes.write("human:owner", {
      id: "company/overview",
      type: "Concept",
      title: "Company Overview",
      body: "Shared public knowledge.",
      status: "published",
    });
    await sourceDesk.changes.write("human:owner", {
      id: "company/handbook",
      type: "Guide",
      title: "Team Handbook",
      body: "See [Company Overview](overview.md).",
      status: "published",
    });

    const server = await startNodeServer({
      desk: sourceDesk,
      host: "127.0.0.1",
      port: 0,
      publicRead: true,
      publicRateLimit: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => server.close());

    // 1. Cloning into an empty initialized desk succeeds without --force
    const targetDb = join(dir, "cloned.db");
    const initEmpty = await captureCli(["init", "--db", targetDb], { env: {} });
    expect(initEmpty.code).toBe(0);

    const first = await captureCli(
      ["clone", server.url, "--allow-private", "--db", targetDb, "--json"],
      { env: {} },
    );
    expect(first.code).toBe(0);
    const firstJson = JSON.parse(first.stdout) as {
      source: string;
      change: string;
      created: number;
      updated: number;
      unchanged: number;
      concepts: string[];
    };
    expect(firstJson.source).toBe(`${server.url}/p/bundle.tar.gz`);
    expect(firstJson.change).toBe("c-1");
    expect(firstJson.created).toBe(2);
    expect(firstJson.concepts).toEqual(["company/handbook", "company/overview"]);

    // Verify extra.provenance fields
    const clonedDesk = await openDesk({ path: targetDb });
    cleanups.push(() => clonedDesk.close());
    const read1 = await clonedDesk.changes.read({ ids: ["company/overview"] });
    const prov = read1.concepts[0]?.extra.provenance as Record<string, unknown> | undefined;
    expect(prov).toBeDefined();
    expect(prov?.source).toBe("loredesk-clone");
    expect(prov?.source_key).toBe(`${server.url}/p/bundle.tar.gz#company/overview`);
    expect(prov?.source_url).toBe(`${server.url}/p/bundle.tar.gz`);
    expect(prov?.source_path).toBe("company/overview.md");
    expect(typeof prov?.imported_at).toBe("string");
    expect(String(prov?.source_hash)).toMatch(/^sha256:[0-9a-f]{64}$/);
    await clonedDesk.close();

    // 2. Cloning into a non-empty desk WITHOUT --force fails clearly
    const refused = await captureCli(["clone", server.url, "--allow-private", "--db", targetDb], {
      env: {},
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Target desk is not empty (2 concept(s)). Pass --force");

    // 3. Re-cloning identical content WITH --force --on-existing update is 100% idempotent
    const second = await captureCli(
      [
        "clone",
        server.url,
        "--allow-private",
        "--force",
        "--on-existing",
        "update",
        "--db",
        targetDb,
        "--json",
      ],
      { env: {} },
    );
    expect(second.code).toBe(0);
    const secondJson = JSON.parse(second.stdout) as {
      change?: string;
      created: number;
      updated: number;
      unchanged: number;
    };
    expect(secondJson.change).toBeUndefined();
    expect(secondJson.created).toBe(0);
    expect(secondJson.updated).toBe(0);
    expect(secondJson.unchanged).toBe(2);

    // 4. LOREDESK_CLONE_ALLOW_PRIVATE=1 env var also enables private clone targets
    const envDb = join(dir, "from-env.db");
    const envRes = await captureCli(["clone", server.url, "--db", envDb, "--json"], {
      env: { LOREDESK_CLONE_ALLOW_PRIVATE: "1" },
    });
    expect(envRes.code).toBe(0);
  });

  it("parses GitHub shorthands and URLs and clones with top-level stripping, subpath filtering, and provenance", async () => {
    expect(parseGitHubCloneSource("github:acme/handbook")).toEqual({
      owner: "acme",
      repo: "handbook",
      canonicalUrl: "https://github.com/acme/handbook",
      tarballUrl: "https://codeload.github.com/acme/handbook/tar.gz/HEAD",
      keyPrefix: "github:acme/handbook",
    });
    expect(parseGitHubCloneSource("github:acme/handbook@v1.2/docs/okf")).toEqual({
      owner: "acme",
      repo: "handbook",
      ref: "v1.2",
      subpath: "docs/okf",
      canonicalUrl: "https://github.com/acme/handbook/tree/v1.2/docs/okf",
      tarballUrl: "https://codeload.github.com/acme/handbook/tar.gz/v1.2",
      keyPrefix: "github:acme/handbook@v1.2/docs/okf",
    });
    expect(
      parseGitHubCloneSource(
        "https://github.com/loredesk/loredesk/tree/main/templates/saas-engineering",
      ),
    ).toEqual({
      owner: "loredesk",
      repo: "loredesk",
      ref: "main",
      subpath: "templates/saas-engineering",
      canonicalUrl: "https://github.com/loredesk/loredesk/tree/main/templates/saas-engineering",
      tarballUrl: "https://codeload.github.com/loredesk/loredesk/tar.gz/main",
      keyPrefix: "github:loredesk/loredesk@main/templates/saas-engineering",
    });

    // Build a realistic GitHub codeload tarball containing the saas-engineering template plus non-md repo files
    const saasDir = join(resolveTemplatesDir(), "saas-engineering");
    const saasFiles = await walkMarkdownFiles(saasDir);
    const repoMap = new Map<string, string>([
      ["loredesk-deadbeef/LICENSE", "MIT License\n"],
      ["loredesk-deadbeef/package.json", '{"name":"loredesk"}\n'],
      ["loredesk-deadbeef/templates/saas-engineering/loredesk.template.json", '{"name":"saas"}\n'],
      ["loredesk-deadbeef/root-doc.md", "---\ntype: Concept\ntitle: Root Doc\n---\n\nRoot body.\n"],
    ]);
    for (const file of saasFiles) {
      repoMap.set(`loredesk-deadbeef/templates/saas-engineering/${file.path}`, file.content);
    }
    const repoTarball = createTarGz(repoMap, "2026-12-20T00:00:00Z");

    const requestedUrls: string[] = [];
    const mockFetch: CliIo["fetch"] = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      return new Response(Buffer.from(repoTarball), {
        status: 200,
        headers: { "content-type": "application/gzip" },
      });
    };
    const publicDns: CliIo["dnsLookup"] = async () => [{ address: "140.82.121.10", family: 4 }];

    const dir = await makeTempDir("loredesk-clone-gh-");

    // 1. Full GitHub URL with tree/<ref>/<subpath>
    const subpathDb = join(dir, "gh-subpath.db");
    const subRes = await captureCli(
      [
        "clone",
        "https://github.com/loredesk/loredesk/tree/main/templates/saas-engineering",
        "--db",
        subpathDb,
        "--json",
      ],
      { env: {}, fetch: mockFetch, dnsLookup: publicDns },
    );
    expect(subRes.code).toBe(0);
    expect(requestedUrls[0]).toBe("https://codeload.github.com/loredesk/loredesk/tar.gz/main");
    const subJson = JSON.parse(subRes.stdout) as {
      source: string;
      created: number;
      concepts: string[];
      warnings: unknown[];
    };
    expect(subJson.source).toBe(
      "https://github.com/loredesk/loredesk/tree/main/templates/saas-engineering",
    );
    expect(subJson.warnings).toEqual([]);
    expect(subJson.concepts).toContain("conventions/agent-rules");
    expect(subJson.concepts).toContain("projects/billing-v2");
    expect(subJson.concepts).not.toContain("root-doc");

    const subDesk = await openDesk({ path: subpathDb });
    cleanups.push(() => subDesk.close());
    const readAgentRules = await subDesk.changes.read({ ids: ["conventions/agent-rules"] });
    const ghProv = readAgentRules.concepts[0]?.extra.provenance as Record<string, unknown>;
    expect(ghProv.source).toBe("loredesk-clone");
    expect(ghProv.source_url).toBe(
      "https://github.com/loredesk/loredesk/tree/main/templates/saas-engineering",
    );
    expect(ghProv.source_path).toBe("templates/saas-engineering/conventions/agent-rules.md");
    expect(ghProv.source_key).toBe(
      "github:loredesk/loredesk@main/templates/saas-engineering#conventions/agent-rules",
    );

    // 2. github:owner/repo shorthand (whole repo; skips LICENSE/package.json/.json)
    const rootDb = join(dir, "gh-root.db");
    const rootRes = await captureCli(
      ["clone", "github:loredesk/loredesk", "--db", rootDb, "--json"],
      {
        env: {},
        fetch: mockFetch,
        dnsLookup: publicDns,
      },
    );
    expect(rootRes.code).toBe(0);
    expect(requestedUrls[1]).toBe("https://codeload.github.com/loredesk/loredesk/tar.gz/HEAD");
    const rootJson = JSON.parse(rootRes.stdout) as { concepts: string[] };
    expect(rootJson.concepts).toContain("root-doc");

    // 3. github:owner/repo@ref/subpath with non-existent subpath fails cleanly
    const missingSubDb = join(dir, "gh-missing-sub.db");
    const missingSub = await captureCli(
      ["clone", "github:loredesk/loredesk@main/no-such-folder", "--db", missingSubDb],
      { env: {}, fetch: mockFetch, dnsLookup: publicDns },
    );
    expect(missingSub.code).toBe(1);
    expect(missingSub.stderr).toContain("contains no Markdown files");
    expect(existsSync(missingSubDb)).toBe(false);
  });

  it("blocks security hazards: escaping symlinks, tar path traversal, disallowed schemes, SSRF, unsafe redirects, and malformed GitHub specs", async () => {
    const dir = await makeTempDir("loredesk-clone-sec-");

    // 1. Escaping symlink in local directory
    const outsideFile = join(dir, "outside.md");
    await writeFile(outsideFile, "---\ntype: Concept\n---\n\nLeaked\n", "utf8");
    const symlinkBundle = join(dir, "bundle-with-symlink");
    await mkdir(symlinkBundle, { recursive: true });
    await writeFile(join(symlinkBundle, "ok.md"), "---\ntype: Concept\n---\n\nOk\n", "utf8");
    await symlink(outsideFile, join(symlinkBundle, "escape.md"));

    const symDb = join(dir, "sym.db");
    const symRes = await captureCli(["clone", symlinkBundle, "--db", symDb], { env: {} });
    expect(symRes.code).toBe(1);
    expect(symRes.stderr).toContain("Symlink escapes bundle root");
    expect(existsSync(symDb)).toBe(false);

    // 2. Archive with ../escape.md path traversal
    const evilTarPath = join(dir, "evil.tar.gz");
    await writeFile(evilTarPath, makeRawTarGzWithPath("../escape.md", "# Evil\n"));
    const evilDb = join(dir, "evil.db");
    const evilRes = await captureCli(["clone", evilTarPath, "--db", evilDb], { env: {} });
    expect(evilRes.code).toBe(1);
    expect(evilRes.stderr).toMatch(/path traversal/i);
    expect(existsSync(evilDb)).toBe(false);

    // 3. Disallowed schemes
    for (const badScheme of ["file:///etc/passwd", "javascript:alert(1)", "data:text/plain,abc"]) {
      const res = await captureCli(["clone", badScheme, "--db", join(dir, "scheme.db")], {
        env: {},
      });
      expect(res.code, `Expected failure for ${badScheme}`).toBe(1);
      expect(res.stderr).toMatch(/protocol must be http: or https:/i);
    }

    // 4. SSRF targets blocked by default without --allow-private
    const ssrfTargets = [
      "http://127.0.0.1:8080",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/p/bundle.tar.gz",
      "http://localhost:3000",
    ];
    let fetchCalled = false;
    const spyFetch: CliIo["fetch"] = async () => {
      fetchCalled = true;
      return new Response("should not be called", { status: 200 });
    };
    for (const target of ssrfTargets) {
      const res = await captureCli(["clone", target, "--db", join(dir, "ssrf.db")], {
        env: {},
        fetch: spyFetch,
      });
      expect(res.code, `Expected SSRF block for ${target}`).toBe(1);
      expect(fetchCalled).toBe(false);
    }

    // Metadata IP remains blocked even WITH --allow-private
    const metaPrivateRes = await captureCli(
      [
        "clone",
        "https://169.254.169.254/latest/meta-data",
        "--allow-private",
        "--db",
        join(dir, "meta.db"),
      ],
      { env: {}, fetch: spyFetch },
    );
    expect(metaPrivateRes.code).toBe(1);
    expect(metaPrivateRes.stderr).toMatch(/link_local/i);
    expect(fetchCalled).toBe(false);

    // 5. Redirect from public URL to private/metadata IP is rejected before following
    const fetchedHops: string[] = [];
    const redirectFetch: CliIo["fetch"] = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedHops.push(url);
      if (url === "https://public.example.com/p/bundle.tar.gz") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data" },
        });
      }
      return new Response("unexpected", { status: 200 });
    };
    const redirectDns: CliIo["dnsLookup"] = async (host) => {
      if (host === "public.example.com") return [{ address: "93.184.216.34", family: 4 }];
      throw new Error(`Unexpected DNS lookup for ${host}`);
    };
    const redirRes = await captureCli(
      ["clone", "https://public.example.com", "--db", join(dir, "redir.db")],
      { env: {}, fetch: redirectFetch, dnsLookup: redirectDns },
    );
    expect(redirRes.code).toBe(1);
    expect(redirRes.stderr).toMatch(/link_local/i);
    expect(fetchedHops).toEqual(["https://public.example.com/p/bundle.tar.gz"]);

    // 6. Malformed GitHub specs with path traversal rejected
    for (const badGh of [
      "github:owner/repo/../secret",
      "github:owner/../repo",
      "github:owner/repo@../main",
      "https://github.com/owner/repo/tree/main/../secret",
      "https://github.com/owner/repo/tree/main/%2e%2e/secret",
    ]) {
      const res = await captureCli(["clone", badGh, "--db", join(dir, "ghbad.db")], {
        env: {},
        fetch: spyFetch,
      });
      expect(res.code, `Expected invalid GitHub spec rejection for ${badGh}`).toBe(1);
      expect(fetchCalled).toBe(false);
    }
  });
});
