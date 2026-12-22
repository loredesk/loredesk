import { gzipSync } from "node:zlib";
import {
  createDesk,
  createFakeClock,
  createTarGz,
  ErrorEnvelopeSchema,
  type EventItem,
  type generateOpenApiSpec,
  openDatabase,
} from "@loredesk/core";
import { createLoredeskClient, LoredeskClientError } from "@loredesk/core/client";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { startNodeServer } from "./node-server.js";

const TEN_MIB = 10 * 1024 * 1024;

function buildRawTarHeader(name: string, size: number): Uint8Array {
  const header = new Uint8Array(512);
  const writeStr = (offset: number, len: number, val: string) => {
    const bytes = Buffer.from(val, "utf8");
    header.set(bytes.subarray(0, Math.min(bytes.length, len)), offset);
  };
  const writeOctal = (offset: number, len: number, val: number) => {
    writeStr(offset, len - 1, val.toString(8).padStart(len - 1, "0"));
    header[offset + len - 1] = 0;
  };
  writeStr(0, 100, name);
  writeOctal(100, 8, 0o644);
  writeOctal(108, 8, 0);
  writeOctal(116, 8, 0);
  writeOctal(124, 12, size);
  writeOctal(136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  writeStr(257, 6, "ustar\0");
  writeStr(263, 2, "00");
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
  writeStr(148, 6, checksum.toString(8).padStart(6, "0"));
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildCraftedTarGz(path: string, content: string): Uint8Array {
  const data = Buffer.from(content, "utf8");
  const header = buildRawTarHeader(path, data.byteLength);
  const padLen = data.byteLength % 512 === 0 ? 0 : 512 - (data.byteLength % 512);
  const tar = Buffer.concat([header, data, new Uint8Array(padLen), new Uint8Array(1024)]);
  return gzipSync(tar);
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  expect(predicate()).toBe(true);
}

function hasDollarSchemaKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasDollarSchemaKey);
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "$schema" || hasDollarSchemaKey(v)) return true;
    }
  }
  return false;
}

describe("Issue #143 Stage 2 contract tests (OpenAPI, client, import, SSE)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("1. GET /api/v1/openapi.json", () => {
    it("generates a valid OpenAPI 3.1.0 document covering all REST paths and enforces auth mode", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      const admin = await desk.actors.addActor("human:admin", { withToken: true });
      const adminToken = admin.token as string;

      await desk.changes.write("human:admin", {
        id: "secret/private-doc",
        type: "Note",
        title: "TOP_SECRET_TITLE_XYZ",
        body: "TOP_SECRET_BODY_XYZ",
        status: "draft",
      });

      // Token mode + headless + no-mcp: 401 without token, 200 with token
      const tokenApp = createApp({
        desk,
        authMode: "token",
        headless: true,
        mcp: false,
        version: "0.7.1-test",
      });

      const unauthRes = await tokenApp.request("/api/v1/openapi.json");
      expect(unauthRes.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await unauthRes.json()).error.code).toBe("UNAUTHORIZED");

      const authedRes = await tokenApp.request("/api/v1/openapi.json", {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(authedRes.status).toBe(200);
      expect(authedRes.headers.get("content-type")).toContain("application/json");
      const rawText = await authedRes.text();
      expect(rawText).not.toContain("TOP_SECRET_TITLE_XYZ");
      expect(rawText).not.toContain("TOP_SECRET_BODY_XYZ");

      const spec = JSON.parse(rawText) as ReturnType<typeof generateOpenApiSpec>;
      expect(spec.openapi).toBe("3.1.0");
      expect(spec.info.version).toBe("0.7.1-test");
      expect(spec.components.securitySchemes.bearerAuth).toMatchObject({
        type: "http",
        scheme: "bearer",
      });
      expect(spec.components.schemas.ErrorEnvelope).toBeDefined();
      expect(spec.components.schemas.Concept).toBeDefined();
      expect(spec.components.schemas.ImportResult).toBeDefined();
      expect(hasDollarSchemaKey(spec.components.schemas)).toBe(false);

      const expectedMethods: Record<string, string[]> = {
        "/api/v1/health": ["get"],
        "/api/v1/openapi.json": ["get"],
        "/api/v1/orient": ["get"],
        "/api/v1/search": ["get"],
        "/api/v1/concepts": ["get"],
        "/api/v1/concepts/{id}": ["get", "put"],
        "/api/v1/concepts/{id}/history": ["get"],
        "/api/v1/concepts/{id}/diff": ["get"],
        "/api/v1/projects": ["get", "post"],
        "/api/v1/tasks": ["get", "post"],
        "/api/v1/tasks/claim": ["post"],
        "/api/v1/tasks/{id}": ["patch"],
        "/api/v1/inbox": ["get"],
        "/api/v1/scratch": ["post"],
        "/api/v1/changes": ["get"],
        "/api/v1/changes/{target}/revert": ["post"],
        "/api/v1/tags": ["post"],
        "/api/v1/events": ["get"],
        "/api/v1/events/stream": ["get"],
        "/api/v1/actors": ["get", "post"],
        "/api/v1/actors/{id}": ["delete"],
        "/api/v1/actors/{id}/tokens": ["post", "delete"],
        "/api/v1/acl": ["get", "post"],
        "/api/v1/acl/{id}": ["delete"],
        "/api/v1/embed": ["post"],
        "/api/v1/graph": ["get"],
        "/api/v1/graph/last-night": ["get"],
        "/api/v1/graph/health": ["get"],
        "/api/v1/graph/health/fix": ["post"],
        "/api/v1/graph/agent-view": ["get"],
        "/api/v1/graph/heat": ["get"],
        "/api/v1/sleeps": ["post"],
        "/api/v1/sleeps/{id}": ["patch"],
        "/api/v1/webhooks": ["get", "post"],
        "/api/v1/webhooks/{id}": ["patch", "delete"],
        "/api/v1/export": ["get"],
        "/api/v1/import": ["post"],
      };
      for (const [path, methods] of Object.entries(expectedMethods)) {
        const pathItem = spec.paths[path];
        expect(pathItem, `OpenAPI spec missing path ${path}`).toBeDefined();
        for (const method of methods) {
          expect(
            pathItem?.[method],
            `OpenAPI spec missing ${method.toUpperCase()} ${path}`,
          ).toBeDefined();
        }
      }

      // Public-read mode: anonymously readable without exposing desk data
      const publicApp = createApp({
        desk,
        authMode: "public-read",
        headless: true,
        publicRateLimit: 0,
      });
      const publicRes = await publicApp.request("/api/v1/openapi.json");
      expect(publicRes.status).toBe(200);
      const publicText = await publicRes.text();
      expect(publicText).not.toContain("TOP_SECRET_TITLE_XYZ");
      expect((JSON.parse(publicText) as { openapi: string }).openapi).toBe("3.1.0");

      // Local mode: readable with loopback Host
      const localApp = createApp({ desk, authMode: "local" });
      const localRes = await localApp.request("http://127.0.0.1:8787/api/v1/openapi.json", {
        headers: { host: "127.0.0.1:8787" },
      });
      expect(localRes.status).toBe(200);
      expect(((await localRes.json()) as { openapi: string }).openapi).toBe("3.1.0");
    });
  });

  describe("2. createLoredeskClient end-to-end against headless token server", () => {
    it("exercises the full sidecar client workflow and maps errors into LoredeskClientError", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      const admin = await desk.actors.addActor("human:admin", { withToken: true });
      const adminToken = admin.token as string;

      const server = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        headless: true,
        mcp: false,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => server.close());

      // Trailing slash normalization
      const adminClient = createLoredeskClient({
        baseUrl: `${server.url}///`,
        token: adminToken,
      });
      const unauthClient = createLoredeskClient({ baseUrl: server.url });

      // health & openapi
      const health = await unauthClient.health();
      expect(health.ok).toBe(true);
      expect(health.auth).toBe("token");

      await expect(unauthClient.openapi()).rejects.toMatchObject({
        name: "LoredeskClientError",
        status: 401,
        code: "UNAUTHORIZED",
      });

      const spec = await adminClient.openapi();
      expect(spec.openapi).toBe("3.1.0");

      // actors lifecycle: create -> list -> issueToken -> revokeTokens -> delete
      const createdAgent = await adminClient.actors.create({
        id: "agent:bot",
        name: "Worker Bot",
        issue_token: true,
      });
      expect(createdAgent.actor.id).toBe("agent:bot");
      expect(createdAgent.token).toMatch(/^ld_/);

      const rotated = await adminClient.actors.issueToken("agent:bot", { rotate: true });
      expect(rotated.rotated).toBe(true);
      expect(rotated.token).not.toBe(createdAgent.token);

      const agentClient = createLoredeskClient({
        baseUrl: server.url,
        token: rotated.token,
      });

      const actorList = await adminClient.actors.list();
      expect(actorList.actors.map((a) => a.id)).toContain("agent:bot");

      // 403 FORBIDDEN when agent attempts admin route
      await expect(
        agentClient.actors.create({ id: "agent:other", issue_token: false }),
      ).rejects.toMatchObject({
        name: "LoredeskClientError",
        status: 403,
        code: "FORBIDDEN",
      });

      // ACL CRUD
      const createdRule = await adminClient.acl.create({
        actor: "agent:bot",
        prefix: "private/",
        access: "none",
      });
      expect(createdRule.id).toBeTruthy();
      expect(createdRule.access).toBe("none");
      const aclList = await adminClient.acl.list();
      expect(aclList.rules).toContainEqual({
        actor: "agent:bot",
        prefix: "private/",
        access: "none",
      });
      const deletedRule = await adminClient.acl.delete(createdRule.id);
      expect(deletedRule.removed).toBe(true);

      // Concepts: write, get, list, history, diff, 404, 409
      const w1 = await adminClient.concepts.write("docs/guide", {
        type: "Guide",
        title: "Sidecar Guide",
        tags: ["api"],
        body: "First paragraph about sidecar setup.",
      });
      expect(w1).toMatchObject({ id: "docs/guide", version: 1, status: "published" });

      const w2 = await adminClient.concepts.write(
        "docs/guide",
        {
          type: "Guide",
          title: "Sidecar Guide v2",
          tags: ["api"],
          body: "Updated paragraph about sidecar setup.",
        },
        { ifMatch: 1 },
      );
      expect(w2.version).toBe(2);

      // Stale ifMatch -> 409 VERSION_CONFLICT
      await expect(
        adminClient.concepts.write("docs/guide", { type: "Guide", body: "stale" }, { ifMatch: 1 }),
      ).rejects.toMatchObject({
        name: "LoredeskClientError",
        status: 409,
        code: "VERSION_CONFLICT",
      });

      // Missing concept -> 404 NOT_FOUND
      await expect(adminClient.concepts.get("docs/missing")).rejects.toMatchObject({
        name: "LoredeskClientError",
        status: 404,
        code: "NOT_FOUND",
      });

      const fetched = await adminClient.concepts.get("docs/guide", { with_backlinks: true });
      expect(fetched.version).toBe(2);
      expect(fetched.title).toBe("Sidecar Guide v2");

      const conceptList = await adminClient.concepts.list({ under: "docs" });
      expect(conceptList.concepts.map((c) => c.id)).toContain("docs/guide");

      const history = await adminClient.concepts.history("docs/guide");
      expect(history.revisions).toHaveLength(2);

      const diff = await adminClient.concepts.diff("docs/guide", { from: 1, to: 2 });
      expect(diff.from).toBe(1);
      expect(diff.to).toBe(2);
      expect(diff.patch).toContain("Updated paragraph");

      // Orient & Search
      const orient = await adminClient.orient();
      expect(orient.actor).toBe("human:admin");

      const search = await adminClient.search({ query: "sidecar" });
      expect(search.hits.some((h) => h.id === "docs/guide")).toBe(true);

      // Projects & Tasks (create -> list -> claim -> update)
      const proj = await adminClient.projects.create({
        slug: "alpha",
        title: "Alpha Project",
        goal: "Ship stage 2",
      });
      expect(proj.id).toBe("projects/alpha");

      const projList = await adminClient.projects.list();
      expect(projList.projects.some((p) => p.id === "projects/alpha")).toBe(true);

      const task = await adminClient.tasks.create({
        title: "Verify client",
        body: "Test all task methods",
        project: "projects/alpha",
        assignee: "agent:bot",
      });
      expect(task.state).toBe("open");

      const taskList = await agentClient.tasks.list({ project: "projects/alpha" });
      expect(taskList.tasks.some((t) => t.id === task.id)).toBe(true);

      const claimed = await agentClient.tasks.claim({ id: task.id });
      expect(claimed.task.id).toBe(task.id);
      expect(claimed.task.task.state).toBe("claimed");

      const updated = await agentClient.tasks.update(task.id, {
        state: "done",
        result: "Verified end-to-end",
      });
      expect(updated.state).toBe("done");

      const inbox = await agentClient.inbox({ since: 0 });
      expect(Array.isArray(inbox.events)).toBe(true);

      // Embed unconfigured -> 503 EMBEDDINGS_NOT_CONFIGURED
      try {
        await adminClient.embed();
        expect.fail("expected embed() to throw LoredeskClientError");
      } catch (err) {
        expect(err).toBeInstanceOf(LoredeskClientError);
        const clientErr = err as LoredeskClientError;
        expect(clientErr.status).toBe(503);
        expect(clientErr.code).toBe("EMBEDDINGS_NOT_CONFIGURED");
      }

      // Events list + SSE stream via client
      const eventsList = await adminClient.events.list({ limit: 10 });
      expect(eventsList.events.length).toBeGreaterThan(0);

      const streamAbort = new AbortController();
      const received: EventItem[] = [];
      const streamPromise = (async () => {
        for await (const ev of adminClient.events.stream({
          types: ["concept.written"],
          signal: streamAbort.signal,
        })) {
          received.push(ev);
          if (received.length >= 1) {
            streamAbort.abort();
            break;
          }
        }
      })();

      await waitForCondition(() => desk.changes.eventListenerCount === 1);
      await adminClient.concepts.write("docs/stream-check", {
        type: "Note",
        body: "Trigger SSE event",
      });
      await streamPromise;
      expect(received).toHaveLength(1);
      expect(received[0]?.kind).toBe("concept.written");
      expect(received[0]?.concept_id).toBe("docs/stream-check");

      // Export & Import round-trip into a fresh server
      const exportedArchive = await adminClient.export();
      expect(exportedArchive.byteLength).toBeGreaterThan(0);

      const storage2 = await openDatabase({ path: ":memory:", clock });
      const desk2 = createDesk({ storage: storage2, clock });
      cleanups.push(() => desk2.close());
      const admin2 = await desk2.actors.addActor("human:admin", { withToken: true });
      const server2 = await startNodeServer({
        desk: desk2,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        headless: true,
        mcp: false,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => server2.close());

      const client2 = createLoredeskClient({
        baseUrl: server2.url,
        token: admin2.token as string,
      });
      const importRes = await client2.import(exportedArchive, { onExisting: "update" });
      expect(importRes.created).toBeGreaterThanOrEqual(2);
      const importedDoc = await client2.concepts.get("docs/guide");
      expect(importedDoc.title).toBe("Sidecar Guide v2");

      // Revoke tokens & delete actor
      const revoked = await adminClient.actors.revokeTokens("agent:bot");
      expect(revoked.revoked).toBe(true);
      await expect(agentClient.orient()).rejects.toMatchObject({
        status: 401,
        code: "UNAUTHORIZED",
      });

      const deletedActor = await adminClient.actors.delete("agent:bot");
      expect(deletedActor.id).toBe("agent:bot");
      expect(deletedActor.deleted || deletedActor.deactivated).toBe(true);
    });
  });

  describe("3. POST /api/v1/import", () => {
    it("supports export->import round-trip, onExisting strategies, RBAC, security checks, and 10 MiB streaming limit", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const srcStorage = await openDatabase({ path: ":memory:", clock });
      const srcDesk = createDesk({ storage: srcStorage, clock });
      cleanups.push(() => srcDesk.close());
      const srcAdmin = await srcDesk.actors.addActor("human:admin", { withToken: true });
      await srcDesk.changes.write("human:admin", {
        id: "company/pricing",
        type: "Policy",
        title: "Pricing v1",
        body: "Original pricing body.",
      });

      const srcApp = createApp({ desk: srcDesk, authMode: "token", headless: true });
      const exportRes = await srcApp.request("/api/v1/export", {
        headers: { authorization: `Bearer ${srcAdmin.token as string}` },
      });
      expect(exportRes.status).toBe(200);
      const archiveBytes = new Uint8Array(await exportRes.arrayBuffer());

      // Fresh target desk
      const dstStorage = await openDatabase({ path: ":memory:", clock });
      const dstDesk = createDesk({ storage: dstStorage, clock });
      cleanups.push(() => dstDesk.close());
      const dstAdmin = await dstDesk.actors.addActor("human:admin", { withToken: true });
      const dstAgent = await dstDesk.actors.addActor("agent:worker", { withToken: true });
      const adminToken = dstAdmin.token as string;
      const agentToken = dstAgent.token as string;

      const tokenApp = createApp({ desk: dstDesk, authMode: "token", headless: true });
      const publicApp = createApp({
        desk: dstDesk,
        authMode: "public-read",
        headless: true,
        publicRateLimit: 0,
      });

      // RBAC: 401 unauth in token mode
      const unauthRes = await tokenApp.request("/api/v1/import", {
        method: "POST",
        headers: { "content-type": "application/gzip" },
        body: archiveBytes,
      });
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await unauthRes.json()).error.code).toBe("UNAUTHORIZED");

      // RBAC: 403 FORBIDDEN for agent:*
      const agentRes = await tokenApp.request("/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/gzip",
        },
        body: archiveBytes,
      });
      expect(agentRes.status).toBe(403);
      expect(agentRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await agentRes.json()).error.code).toBe("FORBIDDEN");

      // RBAC: 403 PUBLIC_READ_ONLY anonymously in public-read mode
      const anonPublicRes = await publicApp.request("/api/v1/import", {
        method: "POST",
        headers: { "content-type": "application/gzip" },
        body: archiveBytes,
      });
      expect(anonPublicRes.status).toBe(403);
      expect(anonPublicRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await anonPublicRes.json()).error.code).toBe(
        "PUBLIC_READ_ONLY",
      );

      // Content-Type: 415 INVALID_INPUT on text/plain and application/json
      for (const badType of ["text/plain", "application/json"]) {
        const res = await tokenApp.request("/api/v1/import", {
          method: "POST",
          headers: {
            authorization: `Bearer ${adminToken}`,
            "content-type": badType,
          },
          body: archiveBytes,
        });
        expect(res.status).toBe(415);
        expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("INVALID_INPUT");
      }

      // Invalid mode query param -> 400 INVALID_INPUT
      const badModeRes = await tokenApp.request("/api/v1/import?mode=overwrite", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: archiveBytes,
      });
      expect(badModeRes.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badModeRes.json()).error.code).toBe("INVALID_INPUT");

      // Invalid onExisting query param -> 400 INVALID_INPUT
      const badStrategyRes = await tokenApp.request("/api/v1/import?onExisting=overwrite", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: archiveBytes,
      });
      expect(badStrategyRes.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badStrategyRes.json()).error.code).toBe(
        "INVALID_INPUT",
      );

      // Empty body -> 400 INVALID_INPUT
      const emptyRes = await tokenApp.request("/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: new Uint8Array(0),
      });
      expect(emptyRes.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await emptyRes.json()).error.code).toBe("INVALID_INPUT");

      // Invalid gzip -> 400 INVALID_INPUT
      const badGzipRes = await tokenApp.request("/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/octet-stream",
        },
        body: Buffer.from("not a valid gzip stream"),
      });
      expect(badGzipRes.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badGzipRes.json()).error.code).toBe("INVALID_INPUT");

      // Path traversal (../evil.md) -> 400 INVALID_INPUT
      const traversalArchive = buildCraftedTarGz("../evil.md", "---\ntype: Note\n---\nevil\n");
      const traversalRes = await tokenApp.request("/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/x-gzip",
        },
        body: new Uint8Array(traversalArchive),
      });
      expect(traversalRes.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await traversalRes.json()).error.code).toBe("INVALID_INPUT");

      // First valid import succeeds (200 + Cache-Control: no-store)
      const firstImportRes = await tokenApp.request("/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: archiveBytes,
      });
      expect(firstImportRes.status).toBe(200);
      expect(firstImportRes.headers.get("cache-control")).toBe("no-store");
      const firstBody = (await firstImportRes.json()) as {
        created: number;
        concepts: string[];
      };
      expect(firstBody.created).toBe(1);
      expect(firstBody.concepts).toContain("company/pricing");

      // Prepare updated archive for onExisting tests
      const v2Archive = createTarGz(
        new Map([
          [
            "company/pricing.md",
            "---\ntype: Policy\ntitle: Pricing v2\n---\nUpdated pricing body.\n",
          ],
        ]),
        clock.now(),
      );

      // onExisting=skip keeps v1
      const skipRes = await tokenApp.request("/api/v1/import?onExisting=skip", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: new Uint8Array(v2Archive),
      });
      expect(skipRes.status).toBe(200);
      const skipJson = (await skipRes.json()) as {
        updated: number;
        skipped: string[];
      };
      expect(skipJson.updated).toBe(0);
      expect(skipJson.skipped).toContain("company/pricing.md");
      expect((await dstDesk.changes.read({ ids: ["company/pricing"] })).concepts[0]?.title).toBe(
        "Pricing v1",
      );

      // onExisting=error -> 409 VERSION_CONFLICT
      const conflictRes = await tokenApp.request("/api/v1/import?onExisting=error", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: new Uint8Array(v2Archive),
      });
      expect(conflictRes.status).toBe(409);
      expect(ErrorEnvelopeSchema.parse(await conflictRes.json()).error.code).toBe(
        "VERSION_CONFLICT",
      );

      // onExisting=update updates to v2
      const updateRes = await tokenApp.request("/api/v1/import?onExisting=update", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: new Uint8Array(v2Archive),
      });
      expect(updateRes.status).toBe(200);
      const updateJson = (await updateRes.json()) as { updated: number; deleted?: number };
      expect(updateJson.updated).toBe(1);
      expect(updateJson.deleted).toBeUndefined();
      expect((await dstDesk.changes.read({ ids: ["company/pricing"] })).concepts[0]?.title).toBe(
        "Pricing v2",
      );

      // mode=replace tombstones existing concepts absent from the archive in one revertible change
      await dstDesk.changes.write("human:admin", {
        id: "stale/remove-me",
        type: "Note",
        title: "Stale Remote Note",
        body: "Will be deleted by replace import.",
      });
      const replaceArchive = createTarGz(
        new Map([
          [
            "company/pricing.md",
            "---\ntype: Policy\ntitle: Pricing v3\n---\nReplaced pricing body.\n",
          ],
          ["fresh/page.md", "---\ntype: Concept\ntitle: Fresh Page\n---\nFresh content.\n"],
        ]),
        clock.now(),
      );
      const replaceRes = await tokenApp.request("/api/v1/import?onExisting=update&mode=replace", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: new Uint8Array(replaceArchive),
      });
      expect(replaceRes.status).toBe(200);
      expect(replaceRes.headers.get("cache-control")).toBe("no-store");
      const replaceJson = (await replaceRes.json()) as {
        change?: string;
        created: number;
        updated: number;
        deleted?: number;
        concepts: string[];
      };
      expect(replaceJson.change).toBeDefined();
      expect(replaceJson.created).toBe(1);
      expect(replaceJson.updated).toBe(1);
      expect(replaceJson.deleted).toBe(1);
      expect(replaceJson.concepts).toEqual(["company/pricing", "fresh/page"]);
      const remaining = await dstDesk.changes.listConcepts({ include_archived: true, limit: 100 });
      expect(remaining.map((c) => c.id).sort()).toEqual(["company/pricing", "fresh/page"]);

      // OpenAPI spec advertises `mode` query param on POST /api/v1/import and `deleted` on ImportResult
      const openApiImport = (await (
        await tokenApp.request("/api/v1/openapi.json", {
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).json()) as ReturnType<typeof generateOpenApiSpec>;
      const importParams = (
        openApiImport.paths["/api/v1/import"]?.post as {
          parameters?: Array<{ name: string; schema?: { enum?: string[]; default?: string } }>;
        }
      )?.parameters;
      expect(importParams).toContainEqual(
        expect.objectContaining({
          name: "mode",
          schema: expect.objectContaining({ enum: ["merge", "replace"], default: "merge" }),
        }),
      );
      const importResultProps = (
        openApiImport.components.schemas.ImportResult as { properties?: Record<string, unknown> }
      )?.properties;
      expect(importResultProps?.deleted).toBeDefined();

      // 10 MiB limit #1: upfront Content-Length > 10 MiB -> 413 PAYLOAD_TOO_LARGE without reading stream
      let headerLimitPulled = 0;
      const neverReadStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            headerLimitPulled++;
            controller.enqueue(new Uint8Array(1024));
          },
        },
        { highWaterMark: 0 },
      );
      const contentLengthReq = new Request("http://127.0.0.1/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
          "content-length": String(TEN_MIB + 1),
        },
        body: neverReadStream,
        duplex: "half",
      } as RequestInit);
      const contentLengthRes = await tokenApp.request(contentLengthReq);
      expect(contentLengthRes.status).toBe(413);
      expect(contentLengthRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await contentLengthRes.json()).error.code).toBe(
        "PAYLOAD_TOO_LARGE",
      );
      expect(headerLimitPulled).toBe(0);

      // 10 MiB limit #2: chunked ReadableStream WITHOUT Content-Length exceeding 10 MiB -> cancels early + 413 PAYLOAD_TOO_LARGE
      const oneMiBChunk = new Uint8Array(1024 * 1024);
      let chunksPulled = 0;
      let streamCancelled = false;
      const chunkedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++;
          if (chunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(oneMiBChunk);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      const chunkedReq = new Request("http://127.0.0.1/api/v1/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/gzip",
        },
        body: chunkedStream,
        duplex: "half",
      } as RequestInit);
      const chunkedRes = await tokenApp.request(chunkedReq);
      expect(chunkedRes.status).toBe(413);
      expect(chunkedRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await chunkedRes.json()).error.code).toBe(
        "PAYLOAD_TOO_LARGE",
      );
      expect(streamCancelled).toBe(true);
      expect(chunksPulled).toBeLessThan(20);
    });
  });

  describe("4. GET /api/v1/events/stream (SSE)", () => {
    it("streams live post-commit events with ?types= filtering, auth, ACL, public-read redaction, and clean zero-leak teardown", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      const admin = await desk.actors.addActor("human:admin", { withToken: true });
      const limitedAgent = await desk.actors.addActor("agent:limited", { withToken: true });
      const adminToken = admin.token as string;
      const limitedToken = limitedAgent.token as string;

      await desk.acl.set("agent:limited", "secret/", "none");

      const tokenServer = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        headless: true,
        mcp: false,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => tokenServer.close());

      // Auth: 401 without token in token mode
      const unauthRes = await fetch(`${tokenServer.url}/api/v1/events/stream`);
      expect(unauthRes.status).toBe(401);
      expect(ErrorEnvelopeSchema.parse(await unauthRes.json()).error.code).toBe("UNAUTHORIZED");

      // Invalid ?types= -> 400 INVALID_INPUT
      const badTypesRes = await fetch(`${tokenServer.url}/api/v1/events/stream?types=bad!type`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(badTypesRes.status).toBe(400);
      expect(ErrorEnvelopeSchema.parse(await badTypesRes.json()).error.code).toBe("INVALID_INPUT");

      // Verify SSE headers + initial ": connected" comment + live concept.written & task.* filtering
      const rawAbort = new AbortController();
      const rawSseRes = await fetch(`${tokenServer.url}/api/v1/events/stream?types=task.*`, {
        headers: { authorization: `Bearer ${adminToken}` },
        signal: rawAbort.signal,
      });
      expect(rawSseRes.status).toBe(200);
      expect(rawSseRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      expect(rawSseRes.headers.get("cache-control")).toBe("no-store");
      expect(rawSseRes.headers.get("x-accel-buffering")).toBe("no");

      const reader = rawSseRes.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();
      const firstChunk = await reader?.read();
      expect(decoder.decode(firstChunk?.value)).toContain(": connected\n\n");

      // Open a second stream via createLoredeskClient filtered to concept.written for ACL-restricted agent
      const limitedClient = createLoredeskClient({
        baseUrl: tokenServer.url,
        token: limitedToken,
      });
      const limitedAbort = new AbortController();
      const limitedEvents: EventItem[] = [];
      const limitedStreamDone = (async () => {
        for await (const ev of limitedClient.events.stream({
          types: ["concept.written"],
          signal: limitedAbort.signal,
        })) {
          limitedEvents.push(ev);
          if (ev.concept_id === "public/visible") {
            limitedAbort.abort();
            break;
          }
        }
      })();

      await waitForCondition(() => desk.changes.eventListenerCount === 2);

      // Write a hidden concept (agent:limited must NOT see it) and a visible concept (agent:limited MUST see it)
      await desk.changes.write("human:admin", {
        id: "secret/classified",
        type: "Note",
        body: "Hidden from limited agent",
      });
      // Trigger a failed transaction (VERSION_CONFLICT) to confirm no phantom event is emitted
      await expect(
        desk.changes.write("human:admin", {
          id: "secret/classified",
          type: "Note",
          body: "Should fail",
          expected_version: 99,
        }),
      ).rejects.toThrow();

      // Create a task (rawSseRes with ?types=task.* MUST receive task.created, NOT concept.written)
      const createdTask = await desk.tasks.taskCreate("human:admin", {
        title: "Streamed Task",
        body: "Check task.* filter",
      });

      await desk.changes.write("human:admin", {
        id: "public/visible",
        type: "Note",
        body: "Visible to limited agent",
      });

      await limitedStreamDone;
      expect(limitedEvents.some((e) => e.concept_id === "secret/classified")).toBe(false);
      expect(limitedEvents.some((e) => e.concept_id === "public/visible")).toBe(true);

      // Read from rawSseRes (?types=task.*) and verify SSE wire format & no concept.written leaked
      let sseBuffer = "";
      while (!sseBuffer.includes("event: task.created")) {
        const next = await reader?.read();
        if (!next || next.done) break;
        sseBuffer += decoder.decode(next.value, { stream: true });
      }
      expect(sseBuffer).toContain("event: task.created\n");
      expect(sseBuffer).toContain(`"concept_id":"${createdTask.id}"`);
      expect(sseBuffer).not.toContain("event: concept.written");

      // Abort raw SSE connection and verify ZERO leaked listeners!
      rawAbort.abort();
      await reader?.cancel().catch(() => undefined);
      await waitForCondition(() => desk.changes.eventListenerCount === 0);
      expect(desk.changes.eventListenerCount).toBe(0);

      // Anonymous public-read SSE: excludes drafts and task.commented, delivers published concept.written
      const publicServer = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        publicRead: true,
        publicRateLimit: 0,
        headless: true,
        mcp: false,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => publicServer.close());

      const anonClient = createLoredeskClient({ baseUrl: publicServer.url });
      const anonAbort = new AbortController();
      const anonEvents: EventItem[] = [];
      const anonStreamDone = (async () => {
        for await (const ev of anonClient.events.stream({ signal: anonAbort.signal })) {
          anonEvents.push(ev);
          if (ev.concept_id === "public/announced") {
            anonAbort.abort();
            break;
          }
        }
      })();

      await waitForCondition(() => desk.changes.eventListenerCount === 1);

      // Emit a draft concept write and a task comment (both must be filtered out anonymously)
      await desk.changes.write("human:admin", {
        id: "drafts/internal-note",
        type: "Note",
        body: "Secret draft body",
        status: "draft",
      });
      await desk.tasks.taskUpdate("human:admin", {
        id: createdTask.id,
        comment: "Private inbox chatter",
      });
      // Emit a published concept write (must arrive anonymously)
      await desk.changes.write("human:admin", {
        id: "public/announced",
        type: "Note",
        body: "Public announcement",
        status: "published",
      });

      await anonStreamDone;
      expect(anonEvents.some((e) => e.concept_id === "drafts/internal-note")).toBe(false);
      expect(anonEvents.some((e) => e.kind === "task.commented")).toBe(false);
      expect(
        anonEvents.some((e) => e.kind === "concept.written" && e.concept_id === "public/announced"),
      ).toBe(true);

      await waitForCondition(() => desk.changes.eventListenerCount === 0);
      expect(desk.changes.eventListenerCount).toBe(0);
    });
  });
});
