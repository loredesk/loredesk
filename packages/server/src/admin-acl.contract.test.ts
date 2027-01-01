import {
  createDesk,
  createFakeClock,
  createTarGz,
  type Desk,
  type EmbeddingProvider,
  ErrorEnvelopeSchema,
  encodeAclRuleId,
  openDatabase,
  PUBLIC_READ_ONLY_MESSAGE,
} from "@loredesk/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";

function createCountingEmbeddingProvider(): {
  provider: EmbeddingProvider;
  getCallCount: () => number;
} {
  let calls = 0;
  return {
    provider: {
      model: "fake-admin-acl-embed-v1",
      dimensions: 3,
      async embed(inputs) {
        calls += 1;
        return inputs.map((_, i) => [0.25, i + 1, 0.75]);
      },
    },
    getCallCount: () => calls,
  };
}

function buildImportArchive(id: string, title: string, timestamp: string): Uint8Array {
  return new Uint8Array(
    createTarGz(
      new Map([[`${id}.md`, `---\ntype: Note\ntitle: ${title}\n---\nImported body for ${id}.\n`]]),
      timestamp,
    ),
  );
}

interface AdminCallSpec {
  readonly label: string;
  readonly method: string;
  readonly path: string;
  readonly buildInit: (headers: Record<string, string>) => RequestInit;
}

function buildAdminAttackRequests(opts: {
  targetAdminId: string;
  removableActorId: string;
  ruleIdToDelete: string;
  newActorId: string;
  aclTargetActor: string;
  importConceptId: string;
  timestamp: string;
}): readonly AdminCallSpec[] {
  const archive = buildImportArchive(opts.importConceptId, "Unauthorized Import", opts.timestamp);
  return [
    {
      label: "POST /api/v1/actors",
      method: "POST",
      path: "/api/v1/actors",
      buildInit: (headers) => ({
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ id: opts.newActorId, issue_token: true }),
      }),
    },
    {
      label: "POST /api/v1/actors/:id/tokens",
      method: "POST",
      path: `/api/v1/actors/${encodeURIComponent(opts.targetAdminId)}/tokens`,
      buildInit: (headers) => ({
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ rotate: true }),
      }),
    },
    {
      label: "DELETE /api/v1/actors/:id/tokens",
      method: "DELETE",
      path: `/api/v1/actors/${encodeURIComponent(opts.targetAdminId)}/tokens`,
      buildInit: (headers) => ({
        method: "DELETE",
        headers,
      }),
    },
    {
      label: "DELETE /api/v1/actors/:id",
      method: "DELETE",
      path: `/api/v1/actors/${encodeURIComponent(opts.removableActorId)}`,
      buildInit: (headers) => ({
        method: "DELETE",
        headers,
      }),
    },
    {
      label: "POST /api/v1/acl",
      method: "POST",
      path: "/api/v1/acl",
      buildInit: (headers) => ({
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ actor: opts.aclTargetActor, prefix: "secret/", access: "write" }),
      }),
    },
    {
      label: "DELETE /api/v1/acl/:id",
      method: "DELETE",
      path: `/api/v1/acl/${opts.ruleIdToDelete}`,
      buildInit: (headers) => ({
        method: "DELETE",
        headers,
      }),
    },
    {
      label: "POST /api/v1/embed",
      method: "POST",
      path: "/api/v1/embed",
      buildInit: (headers) => ({
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      }),
    },
    {
      label: "POST /api/v1/import",
      method: "POST",
      path: "/api/v1/import?mode=merge",
      buildInit: (headers) => ({
        method: "POST",
        headers: { ...headers, "content-type": "application/gzip" },
        body: archive.slice(),
      }),
    },
  ];
}

async function exerciseAllEightAdminRoutes(opts: {
  app: ReturnType<typeof createApp>;
  desk: Desk;
  headers: Record<string, string>;
  suffix: string;
  timestamp: string;
}): Promise<void> {
  const { app, desk, headers, suffix, timestamp } = opts;
  const createdActorId = `agent:created-${suffix}`;
  const importedId = `imported/allowed-${suffix}`;

  // 1. POST /api/v1/actors -> 201
  const createActorRes = await app.request("/api/v1/actors", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ id: createdActorId, name: `Created ${suffix}`, issue_token: true }),
  });
  expect(createActorRes.status, `POST /api/v1/actors (${suffix})`).toBe(201);
  expect(createActorRes.headers.get("cache-control")).toBe("no-store");
  const createdActorBody = (await createActorRes.json()) as {
    actor: { id: string; has_token: boolean };
    token: string;
  };
  expect(createdActorBody.actor.id).toBe(createdActorId);
  expect(createdActorBody.token).toMatch(/^ld_/);

  // 2. POST /api/v1/actors/:id/tokens -> 201
  const rotateTokenRes = await app.request(
    `/api/v1/actors/${encodeURIComponent(createdActorId)}/tokens`,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ rotate: true }),
    },
  );
  expect(rotateTokenRes.status, `POST /api/v1/actors/:id/tokens (${suffix})`).toBe(201);
  expect(rotateTokenRes.headers.get("cache-control")).toBe("no-store");
  const rotatedBody = (await rotateTokenRes.json()) as { token: string; rotated: boolean };
  expect(rotatedBody.rotated).toBe(true);
  expect(rotatedBody.token).not.toBe(createdActorBody.token);

  // 3. DELETE /api/v1/actors/:id/tokens -> 200
  const revokeTokenRes = await app.request(
    `/api/v1/actors/${encodeURIComponent(createdActorId)}/tokens`,
    {
      method: "DELETE",
      headers,
    },
  );
  expect(revokeTokenRes.status, `DELETE /api/v1/actors/:id/tokens (${suffix})`).toBe(200);
  expect(revokeTokenRes.headers.get("cache-control")).toBe("no-store");

  // 4. POST /api/v1/acl -> 201
  const aclPrefix = `sandbox-${suffix}/`;
  const createAclRes = await app.request("/api/v1/acl", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ actor: createdActorId, prefix: aclPrefix, access: "read" }),
  });
  expect(createAclRes.status, `POST /api/v1/acl (${suffix})`).toBe(201);
  expect(createAclRes.headers.get("cache-control")).toBe("no-store");
  const aclBody = (await createAclRes.json()) as { id: string };
  expect(aclBody.id).toBe(encodeAclRuleId(createdActorId, aclPrefix));

  // 5. DELETE /api/v1/acl/:id -> 200
  const deleteAclRes = await app.request(`/api/v1/acl/${aclBody.id}`, {
    method: "DELETE",
    headers,
  });
  expect(deleteAclRes.status, `DELETE /api/v1/acl/:id (${suffix})`).toBe(200);
  expect(deleteAclRes.headers.get("cache-control")).toBe("no-store");

  // 6. DELETE /api/v1/actors/:id -> 200
  const deleteActorRes = await app.request(`/api/v1/actors/${encodeURIComponent(createdActorId)}`, {
    method: "DELETE",
    headers,
  });
  expect(deleteActorRes.status, `DELETE /api/v1/actors/:id (${suffix})`).toBe(200);
  expect(deleteActorRes.headers.get("cache-control")).toBe("no-store");
  expect(await desk.actors.getActor(createdActorId)).toBeUndefined();

  // 7. POST /api/v1/embed -> 200
  const embedRes = await app.request("/api/v1/embed", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ force: true }),
  });
  expect(embedRes.status, `POST /api/v1/embed (${suffix})`).toBe(200);
  expect(embedRes.headers.get("cache-control")).toBe("no-store");
  const embedBody = (await embedRes.json()) as { enabled: boolean; embedded: number };
  expect(embedBody.enabled).toBe(true);
  expect(embedBody.embedded).toBeGreaterThanOrEqual(1);

  // 8. POST /api/v1/import -> 200
  const archive = buildImportArchive(importedId, `Allowed ${suffix}`, timestamp);
  const importRes = await app.request("/api/v1/import?mode=merge", {
    method: "POST",
    headers: { ...headers, "content-type": "application/gzip" },
    body: archive,
  });
  expect(importRes.status, `POST /api/v1/import (${suffix})`).toBe(200);
  expect(importRes.headers.get("cache-control")).toBe("no-store");
  const importBody = (await importRes.json()) as { created: number; concepts: string[] };
  expect(importBody.created).toBe(1);
  expect(importBody.concepts).toContain(importedId);
}

describe("Admin REST ACL security regression contract tests (P0 #006)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("blocks ACL-restricted human:* actors (both 'none' and 'read' rules) with 403 FORBIDDEN on all 8 admin routes without any side effects", async () => {
    const clock = createFakeClock("2027-01-01T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const embedding = createCountingEmbeddingProvider();
    const desk = createDesk({
      storage,
      clock,
      embeddings: { provider: embedding.provider, autoSync: false },
    });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    const limitedNone = await desk.actors.addActor("human:limited-none", { withToken: true });
    const limitedRead = await desk.actors.addActor("human:limited-read", { withToken: true });
    const removable = await desk.actors.addActor("agent:removable", { withToken: true });

    const adminToken = admin.token as string;
    const limitedNoneToken = limitedNone.token as string;
    const limitedReadToken = limitedRead.token as string;

    await desk.acl.set("human:limited-none", "secret/", "none");
    await desk.acl.set("human:limited-read", "docs/", "read");

    await desk.changes.write("human:admin", {
      id: "docs/baseline",
      type: "Note",
      title: "Baseline",
      body: "Initial document for embedding and import side-effect assertions.",
    });

    const aclBefore = await desk.acl.list();
    const conceptsBefore = (await desk.changes.listConcepts()).map((c) => c.id);

    const apps = [
      {
        mode: "token",
        app: createApp({ desk, authMode: "token", headless: true }),
        extraHeaders: {},
      },
      {
        mode: "public-read",
        app: createApp({ desk, authMode: "public-read", headless: true, publicRateLimit: 0 }),
        extraHeaders: {},
      },
      {
        mode: "local+token",
        app: createApp({ desk, authMode: "local", headless: true }),
        extraHeaders: { host: "127.0.0.1" },
      },
    ] as const;

    const restrictedCallers = [
      {
        label: "human with 'none' ACL rule",
        actor: "human:limited-none",
        token: limitedNoneToken,
        ownRuleId: encodeAclRuleId("human:limited-none", "secret/"),
      },
      {
        label: "human with 'read' ACL rule",
        actor: "human:limited-read",
        token: limitedReadToken,
        ownRuleId: encodeAclRuleId("human:limited-read", "docs/"),
      },
    ] as const;

    for (const { mode, app, extraHeaders } of apps) {
      for (const caller of restrictedCallers) {
        const calls = buildAdminAttackRequests({
          targetAdminId: "human:admin",
          removableActorId: removable.id,
          ruleIdToDelete: caller.ownRuleId,
          newActorId: "agent:sneaky",
          aclTargetActor: caller.actor,
          importConceptId: "imported/sneaky",
          timestamp: clock.now(),
        });

        for (const call of calls) {
          const res = await app.request(
            call.path,
            call.buildInit({ ...extraHeaders, authorization: `Bearer ${caller.token}` }),
          );
          expect(res.status, `${mode} ${caller.label} ${call.label}`).toBe(403);
          expect(res.headers.get("cache-control")).toBe("no-store");
          const body = ErrorEnvelopeSchema.parse(await res.json());
          expect(body.error.code).toBe("FORBIDDEN");
          expect(body.error.message).toContain("unrestricted full-desk ACL");
        }
      }
    }

    // Verify ZERO side effects across every admin resource:
    // 1. Target admin token was NOT rotated or revoked and still authenticates.
    const tokenApp = apps[0].app;
    const adminOrientRes = await tokenApp.request("/api/v1/orient", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminOrientRes.status).toBe(200);

    // 2. No new actor was created and the removable actor still exists.
    expect(await desk.actors.getActor("agent:sneaky")).toBeUndefined();
    expect(await desk.actors.getActor(removable.id)).toBeDefined();

    // 3. ACL rules were neither modified nor deleted.
    expect(await desk.acl.list()).toEqual(aclBefore);

    // 4. Embedding reindex was never triggered.
    expect(embedding.getCallCount()).toBe(0);

    // 5. No concept was imported or modified.
    const conceptsAfter = (await desk.changes.listConcepts()).map((c) => c.id);
    expect(conceptsAfter).toEqual(conceptsBefore);
    expect(conceptsAfter).not.toContain("imported/sneaky");
  });

  it("blocks agent:* actors with 403 FORBIDDEN on all 8 admin routes without side effects, and preserves 401/403 anonymous semantics", async () => {
    const clock = createFakeClock("2027-01-01T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const embedding = createCountingEmbeddingProvider();
    const desk = createDesk({
      storage,
      clock,
      embeddings: { provider: embedding.provider, autoSync: false },
    });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    const agent = await desk.actors.addActor("agent:worker", { withToken: true });
    const removable = await desk.actors.addActor("agent:removable", { withToken: true });
    await desk.acl.set("agent:worker", "secret/", "none");

    await desk.changes.write("human:admin", {
      id: "docs/baseline",
      type: "Note",
      title: "Baseline",
      body: "Initial note.",
    });

    const aclBefore = await desk.acl.list();
    const conceptsBefore = (await desk.changes.listConcepts()).map((c) => c.id);

    const tokenApp = createApp({ desk, authMode: "token", headless: true });
    const publicReadApp = createApp({
      desk,
      authMode: "public-read",
      headless: true,
      publicRateLimit: 0,
    });
    const localApp = createApp({ desk, authMode: "local", headless: true });

    const calls = buildAdminAttackRequests({
      targetAdminId: "human:admin",
      removableActorId: removable.id,
      ruleIdToDelete: encodeAclRuleId("agent:worker", "secret/"),
      newActorId: "agent:from-agent",
      aclTargetActor: "agent:worker",
      importConceptId: "imported/from-agent",
      timestamp: clock.now(),
    });

    for (const call of calls) {
      // Authenticated agent:* in token mode -> 403 FORBIDDEN
      const agentRes = await tokenApp.request(
        call.path,
        call.buildInit({ authorization: `Bearer ${agent.token}` }),
      );
      expect(agentRes.status, `agent token ${call.label}`).toBe(403);
      expect(agentRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await agentRes.json()).error.code).toBe("FORBIDDEN");

      // Local mode with X-Loredesk-Actor: agent:* -> 403 FORBIDDEN
      const localAgentRes = await localApp.request(
        call.path,
        call.buildInit({ host: "127.0.0.1", "x-loredesk-actor": "agent:worker" }),
      );
      expect(localAgentRes.status, `local agent header ${call.label}`).toBe(403);
      expect(localAgentRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await localAgentRes.json()).error.code).toBe("FORBIDDEN");

      // Unauthenticated in token mode -> 401 UNAUTHORIZED
      const unauthRes = await tokenApp.request(call.path, call.buildInit({}));
      expect(unauthRes.status, `token unauth ${call.label}`).toBe(401);
      expect(unauthRes.headers.get("cache-control")).toBe("no-store");
      expect(ErrorEnvelopeSchema.parse(await unauthRes.json()).error.code).toBe("UNAUTHORIZED");

      // Anonymous in public-read mode -> 403 PUBLIC_READ_ONLY
      const anonRes = await publicReadApp.request(call.path, call.buildInit({}));
      expect(anonRes.status, `public-read anon ${call.label}`).toBe(403);
      expect(anonRes.headers.get("cache-control")).toBe("no-store");
      const anonBody = ErrorEnvelopeSchema.parse(await anonRes.json());
      expect(anonBody.error.code).toBe("PUBLIC_READ_ONLY");
      expect(anonBody.error.message).toBe(PUBLIC_READ_ONLY_MESSAGE);
    }

    // Zero side effects
    const adminOrient = await tokenApp.request("/api/v1/orient", {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(adminOrient.status).toBe(200);
    expect(await desk.actors.getActor("agent:from-agent")).toBeUndefined();
    expect(await desk.actors.getActor(removable.id)).toBeDefined();
    expect(await desk.acl.list()).toEqual(aclBefore);
    expect(embedding.getCallCount()).toBe(0);
    expect((await desk.changes.listConcepts()).map((c) => c.id)).toEqual(conceptsBefore);
  });

  it("allows unrestricted human:* actors (no ACL rules or only 'write' rules) and local mode without token on all 8 admin routes", async () => {
    const clock = createFakeClock("2027-01-01T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const embedding = createCountingEmbeddingProvider();
    const desk = createDesk({
      storage,
      clock,
      embeddings: { provider: embedding.provider, autoSync: false },
    });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    const writeOnlyHuman = await desk.actors.addActor("human:writer-admin", { withToken: true });
    await desk.actors.addActor("human:local", { withToken: false });

    // A 'write' ACL rule does not restrict read or write access.
    await desk.acl.set("human:writer-admin", "docs/", "write");
    // Even if human:local has a restrictive rule in DB, local mode without a token bypasses ACL for the desk host.
    await desk.acl.set("human:local", "secret/", "none");

    await desk.changes.write("human:admin", {
      id: "docs/seed",
      type: "Note",
      title: "Seed",
      body: "Seed note for embedding reindex.",
    });

    const tokenApp = createApp({ desk, authMode: "token", headless: true });
    const localApp = createApp({ desk, authMode: "local", headless: true });

    // 1. Unrestricted human:* with no ACL rules
    await exerciseAllEightAdminRoutes({
      app: tokenApp,
      desk,
      headers: { authorization: `Bearer ${admin.token}` },
      suffix: "unrestricted",
      timestamp: clock.now(),
    });

    // 2. human:* with only 'write' ACL rules (non-restrictive)
    await exerciseAllEightAdminRoutes({
      app: tokenApp,
      desk,
      headers: { authorization: `Bearer ${writeOnlyHuman.token}` },
      suffix: "write-only",
      timestamp: clock.now(),
    });

    // 3. Local mode without Bearer token (desk host bypasses ACL)
    await exerciseAllEightAdminRoutes({
      app: localApp,
      desk,
      headers: { host: "127.0.0.1" },
      suffix: "local-host",
      timestamp: clock.now(),
    });

    expect(embedding.getCallCount()).toBe(3);
  });

  it("documents unrestricted human admin requirement in OpenAPI 3.1.0 and preserves webhook and git-sync error messages", async () => {
    const clock = createFakeClock("2027-01-01T12:00:00.000Z");
    const storage = await openDatabase({ path: ":memory:", clock });
    const desk = createDesk({ storage, clock });
    cleanups.push(() => desk.close());

    const admin = await desk.actors.addActor("human:admin", { withToken: true });
    const limited = await desk.actors.addActor("human:limited", { withToken: true });
    await desk.acl.set("human:limited", "secret/", "none");

    const app = createApp({ desk, authMode: "token", headless: true });

    const openApiRes = await app.request("/api/v1/openapi.json", {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(openApiRes.status).toBe(200);
    const spec = (await openApiRes.json()) as {
      paths: Record<string, Record<string, { summary?: string }>>;
    };

    const checkedOperations: [string, string][] = [
      ["/api/v1/actors", "post"],
      ["/api/v1/actors/{id}", "delete"],
      ["/api/v1/actors/{id}/tokens", "post"],
      ["/api/v1/actors/{id}/tokens", "delete"],
      ["/api/v1/acl", "post"],
      ["/api/v1/acl/{id}", "delete"],
      ["/api/v1/embed", "post"],
      ["/api/v1/import", "post"],
    ];
    for (const [path, method] of checkedOperations) {
      expect(spec.paths[path]?.[method]?.summary, `${method.toUpperCase()} ${path}`).toContain(
        "unrestricted human admin only",
      );
    }

    // Existing webhook and git-sync error messages stay unchanged.
    const whRes = await app.request("/api/v1/webhooks", {
      headers: { authorization: `Bearer ${limited.token}` },
    });
    expect(whRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await whRes.json()).error.message).toBe(
      "Managing webhooks requires unrestricted full-desk ACL access.",
    );

    const gsRes = await app.request("/api/v1/git-sync", {
      headers: { authorization: `Bearer ${limited.token}` },
    });
    expect(gsRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await gsRes.json()).error.message).toBe(
      "Managing Git sync requires unrestricted full-desk ACL access.",
    );
  });
});
