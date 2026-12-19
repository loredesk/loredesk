import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ANONYMOUS_ACL_ACTOR,
  createDesk,
  createFakeClock,
  ErrorEnvelopeSchema,
  extractTarGz,
  hashActorToken,
  importFiles,
  openDatabase,
  PUBLIC_BADGE_CSP,
  PUBLIC_EMBED_CSP,
  PUBLIC_PAGE_CSP,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";

const DRAFT_CANARY = "DRAFT_CANARY_ZEBRA_9182";
const DRAFT_ONLY_CANARY = "DRAFT_ONLY_CANARY_UNICORN_7364";
const SCRATCH_CANARY = "SCRATCH_CANARY_VAULT_5543";
const TASK_CANARY = "TASK_CANARY_QUEUE_3321";
const PROJECT_CANARY = "PROJECT_CANARY_INITIATIVE_6654";
const SLEEP_CANARY = "SLEEP_CANARY_DREAM_8876";

async function seedPublicPagesDesk() {
  const clock = createFakeClock("2026-12-10T09:00:00.000Z");
  const storage = await openDatabase({ path: ":memory:", clock });
  const desk = createDesk({
    storage,
    clock,
    sleep: { readsScratch: true },
  });

  const writer = await desk.actors.addActor("agent:writer", {
    name: "Writer Bot",
    withToken: true,
  });
  const owner = await desk.actors.addActor("human:owner", {
    name: "Desk Owner",
    withToken: true,
  });
  const sleeper = await desk.actors.addActor("agent:night", {
    name: "Night Sleeper",
    withToken: true,
  });
  await desk.actors.grantRole("agent:night", "sleeper");

  const writerToken = writer.token as string;
  const ownerToken = owner.token as string;
  const sleeperToken = sleeper.token as string;

  // 1. Published concept with quotes/special chars in title and links to public + draft + task
  await desk.changes.write("agent:writer", {
    id: "company/pricing",
    type: "Policy",
    title: 'Pricing & "Discount" Policy',
    description: 'Standard "discount" rules & caps.',
    body: [
      "Standard discount cap is **10%**.",
      "",
      "See [Roadmap](./roadmap.md), [Secret](../internal/secret-draft.md), and [External](https://example.com/terms).",
    ].join("\n"),
    status: "published",
    log: "publish pricing",
  });

  // 2. Published concept with a live draft revision at a later timestamp
  clock.set("2026-12-11T12:00:00.000Z");
  await desk.changes.write("agent:writer", {
    id: "company/roadmap",
    type: "Plan",
    title: "Public Roadmap Q1",
    description: "Published Q1 milestones.",
    body: "Milestone alpha ships in Q1. Links to [Pricing](./pricing.md).",
    status: "published",
    log: "publish roadmap v1",
  });

  clock.set("2026-12-15T15:30:00.000Z");
  await desk.changes.write("agent:writer", {
    id: "company/roadmap",
    type: "Plan",
    title: `Secret Roadmap ${DRAFT_CANARY}`,
    description: `Confidential ${DRAFT_CANARY} description`,
    body: `Confidential ${DRAFT_CANARY} body text.`,
    status: "draft",
    expected_version: 1,
    log: `draft roadmap ${DRAFT_CANARY}`,
  });

  // 3. Never-published draft-only concept
  await desk.changes.write("agent:writer", {
    id: "internal/secret-draft",
    type: "Note",
    title: `Draft Only ${DRAFT_ONLY_CANARY}`,
    description: `Hidden ${DRAFT_ONLY_CANARY}`,
    body: `Private ${DRAFT_ONLY_CANARY} referencing [Pricing](../company/pricing.md).`,
    status: "draft",
    log: `write ${DRAFT_ONLY_CANARY}`,
  });

  // 4. Archived concept (not a published page)
  await desk.changes.write("human:owner", {
    id: "company/legacy",
    type: "Policy",
    title: "Archived Legacy Policy",
    body: "Retired policy referencing [Pricing](./pricing.md).",
    status: "archived",
    log: "archive legacy",
  });

  // 5. Project and task
  await desk.projects.projectCreate("human:owner", {
    slug: "public-launch",
    title: `Launch ${PROJECT_CANARY}`,
    goal: `Goal ${PROJECT_CANARY} referencing [Pricing](../company/pricing.md).`,
    owner: "human:owner",
  });
  const task = await desk.tasks.taskCreate("agent:writer", {
    title: `Verify ${TASK_CANARY}`,
    body: `Task body ${TASK_CANARY} referencing [Pricing](../company/pricing.md).`,
    project: "projects/public-launch",
    assignee: "human:owner",
    priority: 1,
  });

  // 6. Scratchpad entries
  await desk.scratch.scratch("agent:writer", {
    op: "set",
    key: "private-finding",
    value: { secret: SCRATCH_CANARY },
  });
  await desk.scratch.scratch("agent:writer", {
    op: "set",
    task: task.id,
    key: "task-state",
    value: { secret: `${SCRATCH_CANARY}_TASK` },
  });

  // 7. Mixed sleep with redacted summary + promoted draft + draft dream journal
  clock.set("2026-12-16T02:00:00.000Z");
  const sleep = await desk.sleep.begin("agent:night");
  const cand = sleep.packet.scratch_candidates?.find((c) => c.key === "private-finding");
  if (!cand) throw new Error("Expected scratch candidate");
  await desk.sleep.apply("agent:night", {
    sleep_id: sleep.sleep_id,
    ops: [
      {
        op: "rewrite",
        id: "company/pricing",
        expected_version: 1,
        body: [
          "Standard discount cap is **10%** (verified).",
          "",
          "See [Roadmap](./roadmap.md), [Secret](../internal/secret-draft.md), and [External](https://example.com/terms).",
        ].join("\n"),
        why: "confirm pricing cap",
      },
      {
        op: "promote",
        scratch_ref: cand.ref,
        id: "internal/sleep-promoted",
        title: `Sleep Promoted ${SLEEP_CANARY}`,
        why: "promote private scratch note",
      },
    ],
  });
  const sleepEnd = await desk.sleep.end("agent:night", {
    sleep_id: sleep.sleep_id,
    commit: true,
    summary: `Consolidated pricing and promoted internal/sleep-promoted (${SLEEP_CANARY})`,
  });
  expect(sleepEnd.state).toBe("committed");

  const forbiddenStrings = [
    DRAFT_CANARY,
    DRAFT_ONLY_CANARY,
    SCRATCH_CANARY,
    TASK_CANARY,
    PROJECT_CANARY,
    SLEEP_CANARY,
    "internal/secret-draft",
    "internal/sleep-promoted",
    sleepEnd.report_id ?? "sleep/2026-12-16",
    "company/legacy",
    task.id,
    "projects/public-launch",
    "agent:writer",
    "human:owner",
    "agent:night",
    writerToken,
    ownerToken,
    sleeperToken,
    hashActorToken(writerToken),
    hashActorToken(ownerToken),
    hashActorToken(sleeperToken),
  ];

  return {
    desk,
    clock,
    writerToken,
    ownerToken,
    taskId: task.id,
    reportId: sleepEnd.report_id as string,
    forbiddenStrings,
  };
}

describe("public pages (/p, /p/<id>, /p/og-image.png, /sitemap.xml, /robots.txt)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("renders concept HTML, index, OG/Twitter tags, og-image, sitemap, and robots without leaks or JS", async () => {
    const { desk, writerToken, ownerToken, taskId, reportId, forbiddenStrings } =
      await seedPublicPagesDesk();
    cleanups.push(() => desk.close());

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 0,
      publicUrl: "https://docs.example.com/",
      uiDir: false,
    });

    // 1. Published concept page: 200 HTML, headers, no <script>, OG/Twitter tags, backlinks, footer
    const pricingRes = await app.request("http://internal.local:4747/p/company/pricing");
    expect(pricingRes.status).toBe(200);
    expect(pricingRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(pricingRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pricingRes.headers.get("content-security-policy")).toBe(PUBLIC_PAGE_CSP);
    expect(pricingRes.headers.get("content-security-policy")).toContain(
      "img-src 'self' http: https:",
    );
    expect(pricingRes.headers.get("content-security-policy")).not.toContain("data:");
    expect(pricingRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(pricingRes.headers.get("cache-control")).toBe("public, max-age=60");

    const pricingHtml = await pricingRes.text();
    expect(pricingHtml).toMatch(/^<!doctype html>/i);
    expect(pricingHtml.toLowerCase()).not.toContain("<script");
    expect(pricingHtml).toContain('<html lang="en">');
    expect(pricingHtml).toContain(
      "<title>Pricing &amp; &quot;Discount&quot; Policy · Loredesk</title>",
    );
    expect(pricingHtml).toContain(
      '<meta name="description" content="Standard &quot;discount&quot; rules &amp; caps.">',
    );
    expect(pricingHtml).toContain(
      '<link rel="canonical" href="https://docs.example.com/p/company/pricing">',
    );
    expect(pricingHtml).toContain('<meta property="og:type" content="article">');
    expect(pricingHtml).toContain(
      '<meta property="og:title" content="Pricing &amp; &quot;Discount&quot; Policy">',
    );
    expect(pricingHtml).toContain(
      '<meta property="og:description" content="Standard &quot;discount&quot; rules &amp; caps.">',
    );
    expect(pricingHtml).toContain(
      '<meta property="og:url" content="https://docs.example.com/p/company/pricing">',
    );
    expect(pricingHtml).toContain(
      '<meta property="og:image" content="https://docs.example.com/p/og-image.png">',
    );
    expect(pricingHtml).toContain('<meta property="og:image:width" content="512">');
    expect(pricingHtml).toContain('<meta property="og:image:height" content="512">');
    expect(pricingHtml).toContain('<meta property="og:site_name" content="Loredesk">');
    expect(pricingHtml).toContain('<meta name="twitter:card" content="summary">');
    expect(pricingHtml).toContain(
      '<meta name="twitter:title" content="Pricing &amp; &quot;Discount&quot; Policy">',
    );
    expect(pricingHtml).toContain(
      '<meta name="twitter:image" content="https://docs.example.com/p/og-image.png">',
    );
    expect(pricingHtml).toContain("<strong>10%</strong>");
    expect(pricingHtml).toContain('<a href="/p/company/roadmap">Roadmap</a>');
    expect(pricingHtml).toContain(
      '<a href="https://example.com/terms" rel="noopener noreferrer">External</a>',
    );
    expect(pricingHtml).toContain("<h2>Backlinks</h2>");
    expect(pricingHtml).toContain('<a href="/p/company/roadmap">Public Roadmap Q1</a>');
    expect(pricingHtml).toContain('<a href="/p/">Loredesk</a>');
    expect(pricingHtml).toContain("Updated <time datetime=");
    expect(pricingHtml).toContain("https://github.com/loredesk/loredesk");
    expect(pricingHtml).toContain("Powered by");

    // 2. Concept with pending draft renders published v1 fallback (never draft canary or draft date)
    const roadmapRes = await app.request("http://internal.local:4747/p/company/roadmap");
    expect(roadmapRes.status).toBe(200);
    const roadmapHtml = await roadmapRes.text();
    expect(roadmapHtml).toContain("Public Roadmap Q1");
    expect(roadmapHtml).toContain("Published Q1 milestones.");
    expect(roadmapHtml).toContain("Milestone alpha ships in Q1.");
    expect(roadmapHtml).toContain('datetime="2026-12-11T12:00:00.000Z"');
    expect(roadmapHtml).not.toContain("2026-12-15");

    // 3. Index pages (/p and /p/)
    const indexNoSlash = await app.request("http://internal.local:4747/p");
    const indexSlash = await app.request("http://internal.local:4747/p/");
    expect(indexNoSlash.status).toBe(200);
    expect(indexSlash.status).toBe(200);
    const indexHtml = await indexSlash.text();
    expect(indexHtml).toBe(await indexNoSlash.text());
    expect(indexHtml.toLowerCase()).not.toContain("<script");
    expect(indexHtml).toContain('<a href="/p/company/pricing">');
    expect(indexHtml).toContain('<a href="/p/company/roadmap">');
    expect(indexHtml).toContain("<strong>company</strong>");
    expect(indexHtml).toContain("Powered by");

    // 4. Sitemap lists /p/ and exact public pages with published fallback lastmod
    const sitemapRes = await app.request("http://internal.local:4747/sitemap.xml");
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(sitemapXml).toContain("<loc>https://docs.example.com/p/</loc>");
    expect(sitemapXml).toContain("<loc>https://docs.example.com/p/company/pricing</loc>");
    expect(sitemapXml).toContain(
      "<loc>https://docs.example.com/p/company/roadmap</loc>\n    <lastmod>2026-12-11T12:00:00.000Z</lastmod>",
    );
    expect(sitemapXml).not.toContain("2026-12-15");

    // 5. robots.txt
    const robotsRes = await app.request("http://internal.local:4747/robots.txt");
    expect(robotsRes.status).toBe(200);
    expect(robotsRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const robotsTxt = await robotsRes.text();
    expect(robotsTxt).toBe(
      [
        "User-agent: *",
        "Allow: /p/",
        "Disallow: /api/",
        "Disallow: /mcp",
        "Sitemap: https://docs.example.com/sitemap.xml",
        "",
      ].join("\n"),
    );

    // 6. og-image.png matches mcpb/icon.png bytes
    const ogRes = await app.request("http://internal.local:4747/p/og-image.png");
    expect(ogRes.status).toBe(200);
    expect(ogRes.headers.get("content-type")).toBe("image/png");
    expect(ogRes.headers.get("cache-control")).toMatch(/max-age=\d+/);
    const ogBytes = Buffer.from(await ogRes.arrayBuffer());
    const expectedIcon = await readFile(resolve(process.cwd(), "mcpb/icon.png"));
    expect(ogBytes.equals(expectedIcon)).toBe(true);

    // 7. HEAD succeeds on all routes with empty body
    for (const path of [
      "/p",
      "/p/",
      "/p/company/pricing",
      "/p/og-image.png",
      "/sitemap.xml",
      "/robots.txt",
    ]) {
      const headRes = await app.request(`http://internal.local:4747${path}`, { method: "HEAD" });
      expect(headRes.status, `HEAD ${path}`).toBe(200);
      expect(await headRes.text()).toBe("");
    }

    // 8. Hidden/draft/archived/task/project/sleep/unknown/invalid ids all return identical 404 HTML
    const notFoundPaths = [
      "/p/internal/secret-draft",
      "/p/internal/sleep-promoted",
      `/p/${reportId}`,
      "/p/company/legacy",
      `/p/${taskId}`,
      "/p/projects/public-launch",
      "/p/scratch/private-finding",
      "/p/company/does-not-exist",
      "/p/company/index",
      "/p/INVALID_UPPERCASE",
      "/p/%E0%A4%A",
    ];
    let baseline404Body: string | undefined;
    for (const path of notFoundPaths) {
      const res = await app.request(`http://internal.local:4747${path}`);
      expect(res.status, `GET ${path}`).toBe(404);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const body = await res.text();
      expect(body.toLowerCase()).not.toContain("<script");
      if (baseline404Body === undefined) {
        baseline404Body = body;
      } else {
        expect(body, `404 body shape mismatch on ${path}`).toBe(baseline404Body);
      }
      for (const secret of forbiddenStrings) {
        expect(body, `404 ${path} leaked ${secret}`).not.toContain(secret);
      }
    }

    // 9. Zero forbidden strings (canaries, actor ids, tokens, token hashes) anywhere in public output
    for (const [label, content] of [
      ["/p/", indexHtml],
      ["/p/company/pricing", pricingHtml],
      ["/p/company/roadmap", roadmapHtml],
      ["/sitemap.xml", sitemapXml],
      ["/robots.txt", robotsTxt],
    ] as const) {
      for (const secret of forbiddenStrings) {
        expect(content, `${label} leaked '${secret}'`).not.toContain(secret);
      }
    }

    // 10. Valid Bearer token still gets the anonymous view (cache-safe, never shows drafts)
    for (const token of [writerToken, ownerToken]) {
      const authedRoadmap = await app.request("http://internal.local:4747/p/company/roadmap", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(authedRoadmap.status).toBe(200);
      const authedRoadmapHtml = await authedRoadmap.text();
      expect(authedRoadmapHtml).toBe(roadmapHtml);
      expect(authedRoadmapHtml).not.toContain(DRAFT_CANARY);

      const authedDraftOnly = await app.request(
        "http://internal.local:4747/p/internal/secret-draft",
        {
          headers: { authorization: `Bearer ${token}` },
        },
      );
      expect(authedDraftOnly.status).toBe(404);
      expect(await authedDraftOnly.text()).toBe(baseline404Body);
    }
  });

  it("falls back to request origin when --public-url is not set", async () => {
    const { desk } = await seedPublicPagesDesk();
    cleanups.push(() => desk.close());

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 0,
      uiDir: false,
    });

    const pageRes = await app.request("https://custom-host.example:8443/p/company/pricing");
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain(
      '<link rel="canonical" href="https://custom-host.example:8443/p/company/pricing">',
    );
    expect(html).toContain(
      '<meta property="og:image" content="https://custom-host.example:8443/p/og-image.png">',
    );

    const sitemapXml = await (
      await app.request("https://custom-host.example:8443/sitemap.xml")
    ).text();
    expect(sitemapXml).toContain("<loc>https://custom-host.example:8443/p/</loc>");
    expect(sitemapXml).toContain("<loc>https://custom-host.example:8443/p/company/pricing</loc>");

    const robotsTxt = await (
      await app.request("https://custom-host.example:8443/robots.txt")
    ).text();
    expect(robotsTxt).toContain("Sitemap: https://custom-host.example:8443/sitemap.xml");
  });

  it("leaves local and token modes completely unaffected (with and without static UI)", async () => {
    const { desk } = await seedPublicPagesDesk();
    cleanups.push(() => desk.close());

    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-pages-ui-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await writeFile(join(uiDir, "index.html"), "<!doctype html><html><body>SPA</body></html>");

    for (const authMode of ["local", "token"] as const) {
      for (const uiOption of [false, uiDir] as const) {
        const app = createApp({ desk, authMode, uiDir: uiOption });
        const headers = authMode === "local" ? { host: "127.0.0.1:4747" } : {};

        // Compare extensionless routes against a route that never existed
        const baselineRoute = await app.request("http://127.0.0.1:4747/never-existed-route", {
          headers,
        });
        const baselineRouteBody = await baselineRoute.text();
        for (const path of ["/p", "/p/", "/p/company/pricing"]) {
          const res = await app.request(`http://127.0.0.1:4747${path}`, { headers });
          expect(res.status, `${authMode} ui=${String(uiOption)} ${path}`).toBe(
            baselineRoute.status,
          );
          expect(await res.text(), `${authMode} ui=${String(uiOption)} ${path}`).toBe(
            baselineRouteBody,
          );
        }

        // Compare file-extension routes against a nonexistent asset file
        const baselineFile = await app.request("http://127.0.0.1:4747/never-existed.xml", {
          headers,
        });
        const baselineFileBody = await baselineFile.text();
        for (const path of ["/p/og-image.png", "/sitemap.xml", "/robots.txt"]) {
          const res = await app.request(`http://127.0.0.1:4747${path}`, { headers });
          expect(res.status, `${authMode} ui=${String(uiOption)} ${path}`).toBe(
            baselineFile.status,
          );
          expect(await res.text(), `${authMode} ui=${String(uiOption)} ${path}`).toBe(
            baselineFileBody,
          );
        }
      }
    }
  });

  it("rate-limits /p/*, /sitemap.xml, and /robots.txt for anonymous visitors while bypassing Bearer tokens", async () => {
    const { desk, writerToken } = await seedPublicPagesDesk();
    cleanups.push(() => desk.close());

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 4,
      uiDir: false,
    });

    // 4 anonymous hits across public-page routes consume the bucket
    expect((await app.request("/p")).status).toBe(200);
    expect((await app.request("/p/company/pricing")).status).toBe(200);
    expect((await app.request("/sitemap.xml")).status).toBe(200);
    expect((await app.request("/robots.txt")).status).toBe(200);

    // 5th anonymous request on any of these routes returns 429 RATE_LIMITED with Retry-After
    for (const path of [
      "/p/",
      "/p/company/pricing",
      "/p/og-image.png",
      "/sitemap.xml",
      "/robots.txt",
    ]) {
      const limited = await app.request(path);
      expect(limited.status, `${path} should be 429`).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(ErrorEnvelopeSchema.parse(await limited.json()).error.code).toBe("RATE_LIMITED");
    }

    // Valid Bearer token bypasses the rate limit and still gets anonymous view
    const authedRes = await app.request("/p/company/roadmap", {
      headers: { authorization: `Bearer ${writerToken}` },
    });
    expect(authedRes.status).toBe(200);
    const html = await authedRes.text();
    expect(html).toContain("Public Roadmap Q1");
    expect(html).not.toContain(DRAFT_CANARY);
  });

  it("takes precedence over static UI SPA fallback in public-read mode", async () => {
    const { desk } = await seedPublicPagesDesk();
    cleanups.push(() => desk.close());

    const uiDir = await mkdtemp(join(tmpdir(), "loredesk-pages-spa-"));
    cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
    await writeFile(join(uiDir, "index.html"), "<!doctype html><html><body>SPA_UI</body></html>");

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 0,
      uiDir,
    });

    // Root still serves the SPA UI
    expect(await (await app.request("/")).text()).toContain("SPA_UI");

    // Public page routes are served by the public pages handler, never shadowed by SPA fallback
    const pageRes = await app.request("/p/company/pricing");
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Pricing &amp; &quot;Discount&quot; Policy");
    expect(pageHtml).not.toContain("SPA_UI");

    const notFoundRes = await app.request("/p/internal/secret-draft");
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.text()).not.toContain("SPA_UI");
  });

  it("serves /p/badge.svg, /p/embed, /p/embed/<id>, and /p/bundle.tar.gz with strict headers, zero leaks, 404 parity, and clean round-trip import", async () => {
    const { desk, clock, writerToken, taskId, reportId, forbiddenStrings } =
      await seedPublicPagesDesk();
    cleanups.push(() => desk.close());

    // Also add an ACL-hidden published concept for agent:anonymous
    await desk.acl.set(ANONYMOUS_ACL_ACTOR, "restricted/", "none");
    await desk.changes.write("agent:writer", {
      id: "restricted/secret-plan",
      type: "Plan",
      title: "ACL_SECRET_TITLE_4411",
      body: "ACL_SECRET_BODY_4411",
      status: "published",
    });

    const allForbidden = [
      ...forbiddenStrings,
      "ACL_SECRET_TITLE_4411",
      "ACL_SECRET_BODY_4411",
      "restricted/secret-plan",
    ];

    const app = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 0,
      publicUrl: "https://docs.example.com/",
      uiDir: false,
    });

    // 1. /p/ and /p/<id> include share/embed/clone box while keeping PUBLIC_PAGE_CSP (frame-ancestors 'none')
    const indexRes = await app.request("http://internal.local:4747/p/");
    expect(indexRes.headers.get("content-security-policy")).toBe(PUBLIC_PAGE_CSP);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain('<details class="share-box" id="share">');
    expect(indexHtml).toContain('src="/p/badge.svg"');
    expect(indexHtml).toContain('href="/p/bundle.tar.gz"');
    expect(indexHtml).toContain("npx loredesk clone https://docs.example.com");

    // 2. /p/badge.svg (light default & dark variant)
    const badgeLightRes = await app.request("http://internal.local:4747/p/badge.svg");
    expect(badgeLightRes.status).toBe(200);
    expect(badgeLightRes.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(badgeLightRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(badgeLightRes.headers.get("content-security-policy")).toBe(PUBLIC_BADGE_CSP);
    expect(badgeLightRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(badgeLightRes.headers.get("cache-control")).toBe("public, max-age=86400");
    const badgeLightSvg = await badgeLightRes.text();
    expect(badgeLightSvg).toContain("<title>Knowledge by Loredesk</title>");
    expect(badgeLightSvg.toLowerCase()).not.toContain("<script");
    expect(badgeLightSvg.toLowerCase()).not.toContain("<style");

    const badgeDarkRes = await app.request("http://internal.local:4747/p/badge.svg?theme=dark");
    expect(badgeDarkRes.status).toBe(200);
    const badgeDarkSvg = await badgeDarkRes.text();
    expect(badgeDarkSvg).toContain("<title>Knowledge by Loredesk</title>");
    expect(badgeDarkSvg).not.toBe(badgeLightSvg);

    // 3. /p/embed and /p/embed/
    const embedNoSlash = await app.request("http://internal.local:4747/p/embed");
    const embedSlash = await app.request("http://internal.local:4747/p/embed/?theme=dark");
    expect(embedNoSlash.status).toBe(200);
    expect(embedSlash.status).toBe(200);
    expect(embedSlash.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(embedSlash.headers.get("content-security-policy")).toBe(PUBLIC_EMBED_CSP);
    expect(embedSlash.headers.get("x-content-type-options")).toBe("nosniff");
    expect(embedSlash.headers.get("referrer-policy")).toBe("no-referrer");
    expect(embedSlash.headers.get("cache-control")).toBe("public, max-age=60");
    const embedIndexHtml = await embedSlash.text();
    expect(embedIndexHtml.toLowerCase()).not.toContain("<script");
    expect(embedIndexHtml).toContain('href="/p/embed/company/pricing?theme=dark"');
    expect(embedIndexHtml).toContain('href="/p/" target="_blank" rel="noopener noreferrer"');
    expect(embedIndexHtml).toContain("Knowledge by Loredesk");

    // 4. /p/embed/<id> (including published fallback on roadmap)
    const embedPricingRes = await app.request(
      "http://internal.local:4747/p/embed/company/pricing?theme=light",
    );
    expect(embedPricingRes.status).toBe(200);
    expect(embedPricingRes.headers.get("content-security-policy")).toBe(PUBLIC_EMBED_CSP);
    const embedPricingHtml = await embedPricingRes.text();
    expect(embedPricingHtml).toContain('href="/p/embed/company/roadmap?theme=light"');
    expect(embedPricingHtml).toContain(
      '<a href="https://example.com/terms" target="_blank" rel="noopener noreferrer">External</a>',
    );
    expect(embedPricingHtml).toContain(
      'href="/p/company/pricing" target="_blank" rel="noopener noreferrer"',
    );

    const embedRoadmapRes = await app.request("http://internal.local:4747/p/embed/company/roadmap");
    expect(embedRoadmapRes.status).toBe(200);
    const embedRoadmapHtml = await embedRoadmapRes.text();
    expect(embedRoadmapHtml).toContain("Public Roadmap Q1");

    // 5. /p/embed/* 404 parity across hidden/draft/ACL/archived/task/project/sleep/unknown/invalid ids
    const embed404Paths = [
      "/p/embed/internal/secret-draft",
      "/p/embed/internal/sleep-promoted",
      `/p/embed/${reportId}`,
      "/p/embed/restricted/secret-plan",
      "/p/embed/company/legacy",
      `/p/embed/${taskId}`,
      "/p/embed/projects/public-launch",
      "/p/embed/company/does-not-exist",
      "/p/embed/INVALID_ID",
    ];
    let baselineEmbed404: string | undefined;
    for (const path of embed404Paths) {
      const res = await app.request(`http://internal.local:4747${path}`);
      expect(res.status, `GET ${path}`).toBe(404);
      expect(res.headers.get("content-security-policy")).toBe(PUBLIC_EMBED_CSP);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const body = await res.text();
      if (baselineEmbed404 === undefined) {
        baselineEmbed404 = body;
      } else {
        expect(body, `404 parity mismatch on ${path}`).toBe(baselineEmbed404);
      }
      for (const secret of allForbidden) {
        expect(body, `404 ${path} leaked ${secret}`).not.toContain(secret);
      }
    }

    // 6. /p/bundle.tar.gz (redacted OKF archive + round-trip import into a new desk)
    const bundleRes = await app.request("http://internal.local:4747/p/bundle.tar.gz");
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("content-type")).toBe("application/gzip");
    expect(bundleRes.headers.get("content-disposition")).toBe(
      'attachment; filename="loredesk-public-bundle.tar.gz"',
    );
    expect(bundleRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bundleRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(bundleRes.headers.get("cache-control")).toBe("public, max-age=60");

    const archiveBytes = new Uint8Array(await bundleRes.arrayBuffer());
    const extracted = extractTarGz(archiveBytes);
    expect(extracted.map((f) => f.path)).toEqual([
      "company/pricing.md",
      "company/roadmap.md",
      "index.md",
      "log.md",
    ]);
    const bundleText = extracted.map((f) => `${f.path}\n${f.content}`).join("\n---\n");
    for (const secret of allForbidden) {
      expect(bundleText, `/p/bundle.tar.gz leaked '${secret}'`).not.toContain(secret);
    }
    expect(extracted.find((f) => f.path === "log.md")?.content).toBe(
      "# Change Log\n\nNo events recorded.\n",
    );

    // Round-trip import extracted files into a brand new desk
    const freshStorage = await openDatabase({ path: ":memory:", clock });
    const freshDesk = createDesk({ storage: freshStorage, clock });
    cleanups.push(() => freshDesk.close());
    const imported = await importFiles(freshDesk.changes, "human:cloner", extracted);
    expect(imported.concepts).toEqual(["company/pricing", "company/roadmap"]);
    const clonedRoadmap = await freshDesk.changes.read({ ids: ["company/roadmap"] });
    expect(clonedRoadmap.concepts[0]?.title).toBe("Public Roadmap Q1");

    // 7. Zero forbidden strings across embed views too
    for (const [label, content] of [
      ["/p/embed/", embedIndexHtml],
      ["/p/embed/company/pricing", embedPricingHtml],
      ["/p/embed/company/roadmap", embedRoadmapHtml],
    ] as const) {
      for (const secret of allForbidden) {
        expect(content, `${label} leaked '${secret}'`).not.toContain(secret);
      }
    }

    // 8. HEAD works on all new routes
    for (const path of [
      "/p/badge.svg",
      "/p/embed",
      "/p/embed/",
      "/p/embed/company/pricing",
      "/p/bundle.tar.gz",
    ]) {
      const headRes = await app.request(`http://internal.local:4747${path}`, { method: "HEAD" });
      expect(headRes.status, `HEAD ${path}`).toBe(200);
      expect(await headRes.text()).toBe("");
    }

    // 9. Anonymous GET /api/v1/export STILL returns 403 PUBLIC_READ_ONLY
    const anonExport = await app.request("http://internal.local:4747/api/v1/export");
    expect(anonExport.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await anonExport.json()).error.code).toBe("PUBLIC_READ_ONLY");

    // 10. Rate-limiting applies to new /p/* routes while Bearer tokens bypass
    const limitedApp = createApp({
      desk,
      authMode: "public-read",
      publicRateLimit: 2,
      uiDir: false,
    });
    expect((await limitedApp.request("/p/badge.svg")).status).toBe(200);
    expect((await limitedApp.request("/p/embed")).status).toBe(200);
    for (const path of [
      "/p/badge.svg",
      "/p/embed",
      "/p/embed/company/pricing",
      "/p/bundle.tar.gz",
    ]) {
      expect((await limitedApp.request(path)).status, `${path} should be 429`).toBe(429);
    }
    const authedBundle = await limitedApp.request("/p/bundle.tar.gz", {
      headers: { authorization: `Bearer ${writerToken}` },
    });
    expect(authedBundle.status).toBe(200);

    // 11. Local and token modes do NOT register these routes
    for (const authMode of ["local", "token"] as const) {
      const nonPublicApp = createApp({ desk, authMode, uiDir: false });
      const headers = authMode === "local" ? { host: "127.0.0.1:4747" } : {};
      for (const path of [
        "/p/badge.svg",
        "/p/embed",
        "/p/embed/company/pricing",
        "/p/bundle.tar.gz",
      ]) {
        const res = await nonPublicApp.request(`http://127.0.0.1:4747${path}`, { headers });
        expect(res.status, `${authMode} ${path}`).toBe(404);
      }
    }
  });
});
