import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapAdminFromEnv,
  createDesk,
  createFakeClock,
  DEFAULT_BOOTSTRAP_ACTOR,
  type EmbeddingProvider,
  ErrorEnvelopeSchema,
  encodeAclRuleId,
  hashActorToken,
  isLoredeskError,
  openDatabase,
  PUBLIC_READ_ONLY_MESSAGE,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { startNodeServer } from "./node-server.js";

describe("headless mode, env bootstrap, and admin REST CRUD contract tests", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("headless mode and --no-mcp", () => {
    it("disables Web UI even when a real uiDir with index.html is provided, returning JSON 404 with Cache-Control: no-store", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      const uiDir = await mkdtemp(join(tmpdir(), "loredesk-headless-ui-"));
      cleanups.push(() => rm(uiDir, { recursive: true, force: true }));
      await writeFile(join(uiDir, "index.html"), "<!doctype html><html><body>UI</body></html>");

      const app = createApp({
        desk,
        authMode: "token",
        headless: true,
        uiDir,
      });

      const rootRes = await app.request("/");
      expect(rootRes.status).toBe(404);
      expect(rootRes.headers.get("cache-control")).toBe("no-store");
      expect(rootRes.headers.get("content-type")).toContain("application/json");
      const rootText = await rootRes.text();
      expect(rootText).not.toContain("<html");
      const rootBody = ErrorEnvelopeSchema.parse(JSON.parse(rootText));
      expect(rootBody.error.code).toBe("NOT_FOUND");

      // Also verify via startNodeServer with headless: true and uiDir
      const server = await startNodeServer({
        desk,
        host: "127.0.0.1",
        port: 0,
        requireToken: true,
        headless: true,
        uiDir,
        writeDiscovery: false,
        env: {},
      });
      cleanups.push(() => server.close());

      const httpRoot = await fetch(`${server.url}/`);
      expect(httpRoot.status).toBe(404);
      expect(httpRoot.headers.get("cache-control")).toBe("no-store");
      expect(httpRoot.headers.get("content-type")).toContain("application/json");

      const healthRes = await fetch(`${server.url}/api/v1/health`);
      expect(healthRes.status).toBe(200);
    });

    it("disables /p/*, /p/badge.svg, /sitemap.xml, and /robots.txt in public-read headless mode while keeping /api/v1/health and /api/v1/orient working", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      await desk.actors.addActor("human:owner", { withToken: true });
      await desk.changes.write("human:owner", {
        id: "docs/welcome",
        type: "Note",
        title: "Welcome",
        body: "Hello headless public-read desk.",
        status: "published",
      });

      const app = createApp({
        desk,
        authMode: "public-read",
        headless: true,
        publicRateLimit: 0,
      });

      for (const path of [
        "/p/",
        "/p/docs/welcome",
        "/p/badge.svg",
        "/sitemap.xml",
        "/robots.txt",
      ]) {
        const res = await app.request(path);
        expect(res.status, `${path} should be 404 in headless mode`).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("content-type")).toContain("application/json");
        const parsed = ErrorEnvelopeSchema.parse(await res.json());
        expect(parsed.error.code).toBe("NOT_FOUND");
      }

      const healthRes = await app.request("/api/v1/health");
      expect(healthRes.status).toBe(200);
      expect((await healthRes.json()) as { ok: boolean }).toMatchObject({
        ok: true,
        auth: "public-read",
      });

      const orientRes = await app.request("/api/v1/orient");
      expect(orientRes.status).toBe(200);
      const orient = (await orientRes.json()) as { actor: string };
      expect(orient.actor).toBe("anonymous");
    });

    it("disables /mcp when mcp: false (returning JSON 404 + Cache-Control: no-store) while /api/v1/* still works", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      const admin = await desk.actors.addActor("human:admin", { withToken: true });
      const adminToken = admin.token as string;

      for (const headless of [true, false]) {
        const app = createApp({
          desk,
          authMode: "token",
          headless,
          mcp: false,
          uiDir: false,
        });

        const mcpPost = await app.request("/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${adminToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        expect(mcpPost.status).toBe(404);
        expect(mcpPost.headers.get("cache-control")).toBe("no-store");
        expect(mcpPost.headers.get("content-type")).toContain("application/json");
        const parsed = ErrorEnvelopeSchema.parse(await mcpPost.json());
        expect(parsed.error.code).toBe("NOT_FOUND");

        const apiRes = await app.request("/api/v1/orient", {
          headers: { authorization: `Bearer ${adminToken}` },
        });
        expect(apiRes.status).toBe(200);
      }
    });
  });

  describe("idempotent env bootstrap", () => {
    it("creates admin actor with SHA-256 hash only, is idempotent, rotates cleanly, and rejects invalid env without leaking token", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      // Unset / empty env -> no-op
      expect(await bootstrapAdminFromEnv(desk, {})).toEqual({ bootstrapped: false });
      expect(await bootstrapAdminFromEnv(desk, { LOREDESK_ADMIN_TOKEN: "   " })).toEqual({
        bootstrapped: false,
      });

      // Short token (< 16 chars) fails with INVALID_INPUT and never leaks the raw secret
      const shortSecret = "short-secret-12";
      let shortError: unknown;
      try {
        await bootstrapAdminFromEnv(desk, { LOREDESK_ADMIN_TOKEN: shortSecret });
      } catch (err) {
        shortError = err;
      }
      expect(isLoredeskError(shortError)).toBe(true);
      if (isLoredeskError(shortError)) {
        expect(shortError.code).toBe("INVALID_INPUT");
        expect(shortError.message).not.toContain(shortSecret);
        expect(JSON.stringify(shortError.details ?? {})).not.toContain(shortSecret);
      }

      // Non-human bootstrap actor fails with INVALID_INPUT
      const validToken1 = "ld_bootstrap_secret_token_v1_0001";
      let nonHumanError: unknown;
      try {
        await bootstrapAdminFromEnv(desk, {
          LOREDESK_ADMIN_TOKEN: validToken1,
          LOREDESK_BOOTSTRAP_ACTOR: "agent:bot",
        });
      } catch (err) {
        nonHumanError = err;
      }
      expect(isLoredeskError(nonHumanError)).toBe(true);
      if (isLoredeskError(nonHumanError)) {
        expect(nonHumanError.code).toBe("INVALID_INPUT");
        expect(nonHumanError.message).not.toContain(validToken1);
      }

      // First bootstrap with default actor human:admin
      const first = await bootstrapAdminFromEnv(desk, {
        LOREDESK_ADMIN_TOKEN: validToken1,
      });
      expect(first.bootstrapped).toBe(true);
      if (first.bootstrapped) {
        expect(first.actor.id).toBe(DEFAULT_BOOTSTRAP_ACTOR);
        expect(first.actor.kind).toBe("human");
        expect(first.actor.has_token).toBe(true);
        expect(first.created).toBe(true);
        expect(first.tokenUpdated).toBe(true);
        // Never returns raw token or hash
        const serialized = JSON.stringify(first);
        expect(serialized).not.toContain(validToken1);
        expect(serialized).not.toContain(hashActorToken(validToken1));
      }

      // Verify raw token is NOT stored in DB, only SHA-256 hash
      const dbRow = await storage.get<{ id: string; token_hash: string | null }>(
        "SELECT id, token_hash FROM actors WHERE id = ?",
        [DEFAULT_BOOTSTRAP_ACTOR],
      );
      expect(dbRow?.token_hash).toBe(hashActorToken(validToken1));
      expect(dbRow?.token_hash).not.toContain(validToken1);

      // Token authenticates Bearer requests
      const app = createApp({ desk, authMode: "token", headless: true });
      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${validToken1}` },
          })
        ).status,
      ).toBe(200);

      // Repeated bootstrap with same token is idempotent (no update)
      const second = await bootstrapAdminFromEnv(desk, {
        LOREDESK_ADMIN_TOKEN: validToken1,
      });
      expect(second).toEqual({
        bootstrapped: true,
        actor: first.bootstrapped ? first.actor : undefined,
        created: false,
        tokenUpdated: false,
      });

      // Rotated token updates hash so new token works and old token gets 401
      const validToken2 = "ld_bootstrap_secret_token_v2_0002";
      const rotated = await bootstrapAdminFromEnv(desk, {
        LOREDESK_ADMIN_TOKEN: validToken2,
      });
      expect(rotated.bootstrapped).toBe(true);
      if (rotated.bootstrapped) {
        expect(rotated.created).toBe(false);
        expect(rotated.tokenUpdated).toBe(true);
        expect(rotated.actor.created_at).toBe(first.bootstrapped ? first.actor.created_at : "");
      }

      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${validToken1}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${validToken2}` },
          })
        ).status,
      ).toBe(200);

      // Custom LOREDESK_BOOTSTRAP_ACTOR
      const customToken = "ld_custom_ops_admin_token_0003";
      const custom = await bootstrapAdminFromEnv(desk, {
        LOREDESK_ADMIN_TOKEN: customToken,
        LOREDESK_BOOTSTRAP_ACTOR: "human:ops-admin",
      });
      expect(custom.bootstrapped).toBe(true);
      if (custom.bootstrapped) {
        expect(custom.actor.id).toBe("human:ops-admin");
        expect(custom.actor.name).toBe("ops-admin");
        expect(custom.created).toBe(true);
        expect(custom.tokenUpdated).toBe(true);
      }
    });
  });

  describe("admin REST CRUD lifecycle and RBAC", () => {
    it("supports full actor, token, ACL, and embed admin lifecycle in token mode", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      const adminToken = "ld_primary_admin_bootstrap_token_12345";
      await bootstrapAdminFromEnv(desk, { LOREDESK_ADMIN_TOKEN: adminToken });

      const app = createApp({ desk, authMode: "token", headless: true });
      const adminHeaders = {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      };

      // 1. POST /api/v1/actors with issue_token: true -> 201 + Cache-Control: no-store + working token
      const createWorkerRes = await app.request("/api/v1/actors", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "agent:worker",
          name: "Worker Bot",
          issue_token: true,
        }),
      });
      expect(createWorkerRes.status).toBe(201);
      expect(createWorkerRes.headers.get("cache-control")).toBe("no-store");
      const createdWorker = (await createWorkerRes.json()) as {
        actor: { id: string; kind: string; name: string; has_token: boolean; created_at: string };
        token: string;
      };
      expect(createdWorker.actor).toMatchObject({
        id: "agent:worker",
        kind: "agent",
        name: "Worker Bot",
        has_token: true,
      });
      expect(createdWorker.token).toMatch(/^ld_/);

      // Created token works on GET /api/v1/orient
      const workerOrient = await app.request("/api/v1/orient", {
        headers: { authorization: `Bearer ${createdWorker.token}` },
      });
      expect(workerOrient.status).toBe(200);

      // Duplicate actor ID -> 409 CONFLICT + Cache-Control: no-store
      const dupRes = await app.request("/api/v1/actors", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "agent:worker" }),
      });
      expect(dupRes.status).toBe(409);
      expect(dupRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await dupRes.json()).error.code).toBe("CONFLICT");

      // 2. POST /api/v1/actors/:id/tokens: rotate: false on actor with token -> 409 CONFLICT
      const noRotateRes = await app.request("/api/v1/actors/agent%3Aworker/tokens", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ rotate: false }),
      });
      expect(noRotateRes.status).toBe(409);
      expect(noRotateRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await noRotateRes.json()).error.code).toBe("CONFLICT");

      // Rotate token (default rotate: true) -> 201, new token works, old token returns 401
      const rotateRes = await app.request("/api/v1/actors/agent:worker/tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(rotateRes.status).toBe(201);
      expect(rotateRes.headers.get("cache-control")).toBe("no-store");
      const rotatedBody = (await rotateRes.json()) as {
        actor: { id: string; has_token: boolean };
        token: string;
        rotated: boolean;
      };
      expect(rotatedBody.rotated).toBe(true);
      expect(rotatedBody.token).not.toBe(createdWorker.token);

      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${createdWorker.token}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${rotatedBody.token}` },
          })
        ).status,
      ).toBe(200);

      // Unknown actor -> 404 NOT_FOUND
      const unknownTokenRes = await app.request("/api/v1/actors/agent:missing/tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(unknownTokenRes.status).toBe(404);
      expect(unknownTokenRes.headers.get("cache-control")).toBe("no-store");

      // 3. POST /api/v1/acl & DELETE /api/v1/acl/:id live enforcement
      await desk.changes.write("human:admin", {
        id: "secret/plan",
        type: "Note",
        title: "Secret Plan",
        body: "Confidential.",
      });
      await desk.changes.write("human:admin", {
        id: "public/readme",
        type: "Note",
        title: "Public Readme",
        body: "Open.",
      });

      // Before ACL, worker sees both concepts
      const beforeAclRes = await app.request("/api/v1/concepts", {
        headers: { authorization: `Bearer ${rotatedBody.token}` },
      });
      expect(beforeAclRes.status).toBe(200);
      const beforeIds = (
        (await beforeAclRes.json()) as { concepts: { id: string }[] }
      ).concepts.map((c) => c.id);
      expect(beforeIds).toContain("secret/plan");
      expect(beforeIds).toContain("public/readme");

      // Create ACL rule hiding secret/ from agent:worker
      const createAclRes = await app.request("/api/v1/acl", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ actor: "agent:worker", prefix: "secret/", access: "none" }),
      });
      expect(createAclRes.status).toBe(201);
      expect(createAclRes.headers.get("cache-control")).toBe("no-store");
      const createdAcl = (await createAclRes.json()) as {
        id: string;
        actor: string;
        prefix: string;
        access: string;
      };
      expect(createdAcl).toEqual({
        id: encodeAclRuleId("agent:worker", "secret/"),
        actor: "agent:worker",
        prefix: "secret/",
        access: "none",
      });

      // Worker no longer sees secret/plan
      const afterAclRes = await app.request("/api/v1/concepts", {
        headers: { authorization: `Bearer ${rotatedBody.token}` },
      });
      const afterIds = ((await afterAclRes.json()) as { concepts: { id: string }[] }).concepts.map(
        (c) => c.id,
      );
      expect(afterIds).not.toContain("secret/plan");
      expect(afterIds).toContain("public/readme");

      // Delete ACL rule -> restores access
      const deleteAclRes = await app.request(`/api/v1/acl/${createdAcl.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(deleteAclRes.status).toBe(200);
      expect(deleteAclRes.headers.get("cache-control")).toBe("no-store");
      expect(await deleteAclRes.json()).toEqual({
        id: createdAcl.id,
        actor: "agent:worker",
        prefix: "secret/",
        removed: true,
      });

      const restoredRes = await app.request("/api/v1/concepts", {
        headers: { authorization: `Bearer ${rotatedBody.token}` },
      });
      const restoredIds = (
        (await restoredRes.json()) as { concepts: { id: string }[] }
      ).concepts.map((c) => c.id);
      expect(restoredIds).toContain("secret/plan");

      // Deleting unknown or malformed ACL rule id -> 404 NOT_FOUND
      const missingAclRes = await app.request(`/api/v1/acl/${createdAcl.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(missingAclRes.status).toBe(404);
      expect(missingAclRes.headers.get("cache-control")).toBe("no-store");

      const malformedAclRes = await app.request("/api/v1/acl/not-valid-base64!!!", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(malformedAclRes.status).toBe(404);
      expect(malformedAclRes.headers.get("cache-control")).toBe("no-store");

      // 4. DELETE /api/v1/actors/:id/tokens revokes token; unknown actor -> 404
      const revokeRes = await app.request("/api/v1/actors/agent:worker/tokens", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(revokeRes.status).toBe(200);
      expect(revokeRes.headers.get("cache-control")).toBe("no-store");
      expect(await revokeRes.json()).toEqual({
        id: "agent:worker",
        revoked: true,
        oauth_tokens_revoked: 0,
      });
      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${rotatedBody.token}` },
          })
        ).status,
      ).toBe(401);

      const revokeMissingRes = await app.request("/api/v1/actors/agent:ghost/tokens", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(revokeMissingRes.status).toBe(404);
      expect(revokeMissingRes.headers.get("cache-control")).toBe("no-store");

      // 5. DELETE /api/v1/actors/:id: hard-delete unreferenced actor
      const deleteUnrefRes = await app.request("/api/v1/actors/agent:worker", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(deleteUnrefRes.status).toBe(200);
      expect(deleteUnrefRes.headers.get("cache-control")).toBe("no-store");
      expect(await deleteUnrefRes.json()).toEqual({
        id: "agent:worker",
        deleted: true,
        deactivated: false,
        tokens_revoked: true,
      });
      expect(await desk.actors.getActor("agent:worker")).toBeUndefined();

      // Create an actor that authors a concept -> DELETE deactivates (keeps row, revokes token)
      const authorRes = await app.request("/api/v1/actors", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "agent:author", issue_token: true }),
      });
      const authorToken = ((await authorRes.json()) as { token: string }).token;
      const writeRes = await app.request("/api/v1/concepts/notes/by-author", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${authorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "Note", title: "Authored", body: "Content." }),
      });
      expect(writeRes.status).toBe(201);

      const deactivateRes = await app.request("/api/v1/actors/agent:author", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(deactivateRes.status).toBe(200);
      expect(deactivateRes.headers.get("cache-control")).toBe("no-store");
      expect(await deactivateRes.json()).toEqual({
        id: "agent:author",
        deleted: false,
        deactivated: true,
        tokens_revoked: true,
      });
      const deactivatedRow = await desk.actors.getActor("agent:author");
      expect(deactivatedRow).toBeDefined();
      expect(deactivatedRow?.has_token).toBe(false);
      expect(
        (
          await app.request("/api/v1/orient", {
            headers: { authorization: `Bearer ${authorToken}` },
          })
        ).status,
      ).toBe(401);

      // 6. Last active admin protection -> 409 LAST_ADMIN
      const lastAdminRes = await app.request("/api/v1/actors/human:admin", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(lastAdminRes.status).toBe(409);
      expect(lastAdminRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await lastAdminRes.json()).error.code).toBe("LAST_ADMIN");

      // Create a second active human admin -> deleting the second human admin succeeds
      const secondAdminRes = await app.request("/api/v1/actors", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: "human:admin2", issue_token: true }),
      });
      expect(secondAdminRes.status).toBe(201);
      const deleteSecondAdminRes = await app.request("/api/v1/actors/human:admin2", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(deleteSecondAdminRes.status).toBe(200);
      expect(await deleteSecondAdminRes.json()).toEqual({
        id: "human:admin2",
        deleted: true,
        deactivated: false,
        tokens_revoked: true,
      });

      // 7. POST /api/v1/embed when unconfigured -> 503 EMBEDDINGS_NOT_CONFIGURED (clean JSON, no stack trace)
      const embedDisabledRes = await app.request("/api/v1/embed", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(embedDisabledRes.status).toBe(503);
      expect(embedDisabledRes.headers.get("cache-control")).toBe("no-store");
      const embedDisabledText = await embedDisabledRes.text();
      expect(embedDisabledText).not.toContain("at ");
      expect(ErrorEnvelopeSchema.parse(JSON.parse(embedDisabledText)).error.code).toBe(
        "EMBEDDINGS_NOT_CONFIGURED",
      );
    });

    it("POST /api/v1/embed reindexes concepts and returns counts when an EmbeddingProvider is configured", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const mockProvider: EmbeddingProvider = {
        model: "mock-embed-v1",
        dimensions: 3,
        async embed(inputs) {
          return inputs.map((_, i) => [1, i + 1, 0.5]);
        },
      };
      const desk = createDesk({
        storage,
        clock,
        embeddings: { provider: mockProvider, autoSync: false },
      });
      cleanups.push(() => desk.close());

      const admin = await desk.actors.addActor("human:admin", { withToken: true });
      const adminToken = admin.token as string;
      await desk.changes.write("human:admin", {
        id: "docs/alpha",
        type: "Note",
        title: "Alpha",
        body: "First document.",
      });
      await desk.changes.write("human:admin", {
        id: "docs/beta",
        type: "Note",
        title: "Beta",
        body: "Second document.",
      });

      const app = createApp({ desk, authMode: "token", headless: true });

      const firstEmbed = await app.request("/api/v1/embed", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ limit: 10, batch_size: 8 }),
      });
      expect(firstEmbed.status).toBe(200);
      expect(firstEmbed.headers.get("cache-control")).toBe("no-store");
      expect(await firstEmbed.json()).toEqual({
        enabled: true,
        model: "mock-embed-v1",
        processed: 2,
        embedded: 2,
        skipped: 0,
        deleted: 0,
        failed: 0,
      });

      // Second run without force skips unchanged concepts
      const secondEmbed = await app.request("/api/v1/embed", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(secondEmbed.status).toBe(200);
      expect(await secondEmbed.json()).toEqual({
        enabled: true,
        model: "mock-embed-v1",
        processed: 2,
        embedded: 0,
        skipped: 2,
        deleted: 0,
        failed: 0,
      });

      // With force: true re-embeds all concepts
      const forcedEmbed = await app.request("/api/v1/embed", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ force: true }),
      });
      expect(forcedEmbed.status).toBe(200);
      expect(await forcedEmbed.json()).toEqual({
        enabled: true,
        model: "mock-embed-v1",
        processed: 2,
        embedded: 2,
        skipped: 0,
        deleted: 0,
        failed: 0,
      });
    });

    it("enforces RBAC: 403 FORBIDDEN for agent:*, 401 UNAUTHORIZED in token mode, 403 PUBLIC_READ_ONLY for anonymous in public-read mode on every admin endpoint", async () => {
      const clock = createFakeClock("2026-12-19T12:00:00.000Z");
      const storage = await openDatabase({ path: ":memory:", clock });
      const desk = createDesk({ storage, clock });
      cleanups.push(() => desk.close());

      await desk.actors.addActor("human:admin", { withToken: true });
      const worker = await desk.actors.addActor("agent:worker", { withToken: true });
      const workerToken = worker.token as string;
      const sampleRuleId = encodeAclRuleId("agent:worker", "secret/");

      const adminRequests: [string, string, unknown?][] = [
        ["POST", "/api/v1/actors", { id: "agent:new" }],
        ["DELETE", "/api/v1/actors/agent:worker"],
        ["POST", "/api/v1/actors/agent:worker/tokens", {}],
        ["DELETE", "/api/v1/actors/agent:worker/tokens"],
        ["POST", "/api/v1/acl", { actor: "agent:worker", prefix: "secret/", access: "none" }],
        ["DELETE", `/api/v1/acl/${sampleRuleId}`],
        ["POST", "/api/v1/embed", {}],
      ];

      const tokenApp = createApp({ desk, authMode: "token", headless: true });
      const publicReadApp = createApp({
        desk,
        authMode: "public-read",
        headless: true,
        publicRateLimit: 0,
      });

      for (const [method, path, body] of adminRequests) {
        const makeInit = (authHeader?: string): RequestInit => {
          const headers: Record<string, string> = {};
          if (authHeader !== undefined) headers.authorization = authHeader;
          const init: RequestInit = { method, headers };
          if (body !== undefined) {
            headers["content-type"] = "application/json";
            init.body = JSON.stringify(body);
          }
          return init;
        };

        // 1. Authenticated non-admin agent:* -> 403 FORBIDDEN + Cache-Control: no-store
        const agentRes = await tokenApp.request(path, makeInit(`Bearer ${workerToken}`));
        expect(agentRes.status, `agent:worker ${method} ${path}`).toBe(403);
        expect(agentRes.headers.get("cache-control")).toBe("no-store");
        expect(ErrorEnvelopeSchema.parse(await agentRes.json()).error.code).toBe("FORBIDDEN");

        // 2. Unauthenticated in token mode -> 401 UNAUTHORIZED + Cache-Control: no-store
        const unauthRes = await tokenApp.request(path, makeInit());
        expect(unauthRes.status, `unauth ${method} ${path}`).toBe(401);
        expect(unauthRes.headers.get("cache-control")).toBe("no-store");
        expect(ErrorEnvelopeSchema.parse(await unauthRes.json()).error.code).toBe("UNAUTHORIZED");

        // 3. Anonymous in public-read mode -> 403 PUBLIC_READ_ONLY + Cache-Control: no-store
        const anonRes = await publicReadApp.request(path, makeInit());
        expect(anonRes.status, `anon ${method} ${path}`).toBe(403);
        expect(anonRes.headers.get("cache-control")).toBe("no-store");
        const anonBody = ErrorEnvelopeSchema.parse(await anonRes.json());
        expect(anonBody.error.code).toBe("PUBLIC_READ_ONLY");
        expect(anonBody.error.message).toBe(PUBLIC_READ_ONLY_MESSAGE);
      }
    });
  });
});
