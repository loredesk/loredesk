/**
 * Repeatable CPU and wall-time benchmark for Cloudflare Workers operational sizing on PostgreSQL 17.
 *
 * Measures:
 *   1. Single-transaction `sleep` commit at 20, 50, and 100 ops (mixing `rewrite`, `merge` with
 *      inbound Markdown/wikilink rewiring, `promote` from scratch, `link`, and `archive`) on a
 *      200-concept / 400-link desk.
 *   2. Full `001`–`018` PostgreSQL migration on an empty schema, plus `010_content_author`
 *      (SQL + TypeScript `afterSql` revert-chain backfill) and `011`–`018` on a pre-010 desk
 *      with 500 concepts and 1,500 revisions (including `c-<n>` and `<id>@<v>` revert chains).
 *
 * Environment variables:
 *   LOREDESK_TEST_POSTGRES_URL (or DATABASE_URL) - PostgreSQL 17 connection URI
 *
 * Run via:
 *   LOREDESK_TEST_POSTGRES_URL="postgres://..." \
 *   ./packages/cli/node_modules/.bin/esbuild scripts/bench-worker-cpu.ts --bundle --platform=node \
 *     --format=esm --loader:.sql=text --external:pg-native \
 *     --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
 *     | node --no-warnings --input-type=module
 */

import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { deflateRawSync, gzipSync } from "node:zlib";
import { computeEdit, encodeMeta } from "../packages/core/src/concepts/revisions.js";
import {
  type ConceptState,
  createDesk,
  createFakeClock,
  encodeScratchRef,
  getBundledPostgresMigrations,
  hashScratchValue,
  migrate,
  openPostgresStorage,
  type SleepOp,
  type Storage,
} from "../packages/core/src/index.js";

interface TimingMetrics {
  wallMs: number;
  userCpuMs: number;
  systemCpuMs: number;
  totalCpuMs: number;
}

interface SleepBenchResult extends TimingMetrics {
  ops: number;
  breakdown: {
    rewrite: number;
    merge: number;
    promote: number;
    link: number;
    archive: number;
  };
  applied: number;
  conflicts: number;
  seedConcepts: number;
  seedLinks: number;
}

interface MigrationBenchResult {
  emptyFull001To018: TimingMetrics & { applied: number };
  pre010Seed: {
    concepts: number;
    revisions: number;
    changeReverts: number;
    versionReverts: number;
  };
  step010ContentAuthor: TimingMetrics & { applied: number; resolvedHumanReverts: number };
  step011To018: TimingMetrics & { applied: number };
}

function roundMs(ms: number): number {
  return Number(ms.toFixed(2));
}

async function measureCpu<T>(fn: () => Promise<T>): Promise<{ value: T; metrics: TimingMetrics }> {
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  const value = await fn();
  const wallMs = performance.now() - wallStart;
  const cpuDelta = process.cpuUsage(cpuStart);
  const userCpuMs = cpuDelta.user / 1000;
  const systemCpuMs = cpuDelta.system / 1000;
  return {
    value,
    metrics: {
      wallMs: roundMs(wallMs),
      userCpuMs: roundMs(userCpuMs),
      systemCpuMs: roundMs(systemCpuMs),
      totalCpuMs: roundMs(userCpuMs + systemCpuMs),
    },
  };
}

function conceptId(index: number): string {
  const section = index % 10;
  return `section-${section}/c-${String(index).padStart(3, "0")}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makePre010State(body: string, title: string): ConceptState {
  return {
    type: "Note",
    title,
    tags: ["ops", "bench"],
    extra: {},
    status: "published",
    body,
  };
}

async function createIsolatedSchema(
  admin: Storage,
  createdSchemas: string[],
  prefix: string,
): Promise<string> {
  const schema = `${prefix}_${randomBytes(4).toString("hex")}`;
  await admin.exec(`CREATE SCHEMA "${schema}"`);
  createdSchemas.push(schema);
  return schema;
}

async function benchmarkSleepScale(
  connectionString: string,
  admin: Storage,
  createdSchemas: string[],
  scale: {
    ops: number;
    rewrite: number;
    merge: number;
    promote: number;
    link: number;
    archive: number;
  },
): Promise<SleepBenchResult> {
  const schema = await createIsolatedSchema(admin, createdSchemas, `ld_bench_sleep_${scale.ops}`);
  const migrations = getBundledPostgresMigrations();
  const clock = createFakeClock("2026-12-18T12:00:00.000Z");

  const migStorage = openPostgresStorage({
    connectionString,
    schema,
    max: 1,
    idleTimeoutMillis: 0,
    tenantId: null,
  });
  try {
    await migrate(migStorage, migrations, () => clock.now());
  } finally {
    await migStorage.close();
  }

  const storage = openPostgresStorage({
    connectionString,
    schema,
    max: 2,
    tenantId: "bench-tenant",
  });
  const desk = createDesk({
    storage,
    clock,
    sleep: {
      maxOps: 200,
      protect: "none",
      readsScratch: true,
    },
  });

  try {
    await desk.actors.addActor("agent:seeder", { name: "Bench Seeder" });
    await desk.actors.addActor("agent:sleeper", { name: "Bench Sleeper" });
    await desk.actors.grantRole("agent:sleeper", "sleeper");

    await desk.projects.projectCreate("agent:seeder", {
      slug: "alpha",
      title: "Alpha Benchmark Project",
      goal: "Seed project metadata",
      owner: "agent:seeder",
    });
    await desk.projects.projectCreate("agent:seeder", {
      slug: "beta",
      title: "Beta Benchmark Project",
      goal: "Second seed project metadata",
      owner: "agent:seeder",
    });

    // Seed 200 concepts with 2 outgoing links each (400 links total).
    // Concepts 100..199 link directly into merge sources (30..44) so every merge triggers
    // real mdast Markdown and wikilink rewiring across inbound concepts.
    const conceptCount = 200;
    const tagPool = ["ops", "billing", "auth", "search", "infra", "support"];
    const batchSize = 50;
    for (let offset = 0; offset < conceptCount; offset += batchSize) {
      const batch = Array.from({ length: Math.min(batchSize, conceptCount - offset) }, (_, j) => {
        const i = offset + j;
        const id = conceptId(i);
        const primaryTarget = i >= 100 ? conceptId(30 + (i % 15)) : conceptId((i + 1) % 200);
        const secondaryTarget = conceptId((i + 7) % 200);
        const tagA = tagPool[i % tagPool.length] ?? "ops";
        const tagB = tagPool[(i + 2) % tagPool.length] ?? "infra";
        return {
          id,
          type: i % 3 === 0 ? "Policy" : i % 3 === 1 ? "Guide" : "Note",
          title: `Operational Concept ${i}`,
          description: `Benchmark concept ${i} covering ${tagA} and ${tagB}.`,
          tags: [tagA, tagB],
          status: "published" as const,
          body: [
            `# Concept ${i}`,
            "",
            `Detailed runbook notes for ${tagA} and ${tagB} workflows.`,
            `Primary reference: [Primary](../${primaryTarget}.md) and [Secondary](../${secondaryTarget}.md).`,
          ].join("\n"),
        };
      });
      await desk.changes.writeBatch("agent:seeder", batch);
    }

    const linkCountRow = await storage.get<{ n: number }>("SELECT COUNT(*) AS n FROM links");
    const seedLinks = linkCountRow?.n ?? 0;

    // Seed scratch notes for `promote` ops (creates new concepts during sleep commit).
    const promoteRefs: string[] = [];
    for (let i = 0; i < scale.promote; i++) {
      const key = `bench-promote-${i}`;
      const value = {
        finding: `Synthesized observation ${i} for consolidation.`,
        source: conceptId(i),
      };
      await desk.scratch.scratch("agent:seeder", {
        op: "set",
        key,
        value,
      });
      promoteRefs.push(
        encodeScratchRef({
          actor: "agent:seeder",
          scope: "agent",
          task_id: "",
          key,
          value_hash: hashScratchValue(JSON.stringify(value)),
        }),
      );
    }

    // Build non-overlapping sleep ops:
    // - rewrite: concepts 0 .. rewrite-1 (max 30)
    // - merge:   from 30 .. 30+merge-1 -> into 45 .. 45+merge-1 (max 15 each)
    // - archive: concepts 60 .. 60+archive-1 (max 15)
    // - link:    concepts 75 .. 75+link-1 -> (i + 1) % 200 (all live, non-archived/non-merged)
    // - promote: brand-new concepts promoted/item-00..
    const ops: SleepOp[] = [];

    for (let i = 0; i < scale.rewrite; i++) {
      ops.push({
        op: "rewrite",
        id: conceptId(i),
        expected_version: 1,
        title: `Consolidated Concept ${i}`,
        body: `Consolidated runbook body for concept ${i}. See [[${conceptId((i + 1) % 200)}]].`,
        why: `Consolidate wording for concept ${i}`,
      });
    }

    for (let i = 0; i < scale.merge; i++) {
      const fromId = conceptId(30 + i);
      const intoId = conceptId(45 + i);
      ops.push({
        op: "merge",
        from: fromId,
        into: intoId,
        body: `Merged guidance from ${fromId} into ${intoId}, preserving operational references.`,
        why: `Deduplicate ${fromId} into ${intoId}`,
      });
    }

    for (let i = 0; i < scale.promote; i++) {
      const scratchRef = promoteRefs[i];
      if (scratchRef === undefined) {
        throw new Error(`Missing scratch ref for promote op ${i}`);
      }
      ops.push({
        op: "promote",
        scratch_ref: scratchRef,
        id: `promoted/item-${String(i).padStart(2, "0")}`,
        type: "Note",
        title: `Promoted Insight ${i}`,
        tags: ["consolidated"],
        body: `Promoted scratchpad insight ${i} linking to [[${conceptId(75 + i)}]].`,
        why: `Promote recurring scratch observation ${i}`,
      });
    }

    for (let i = 0; i < scale.link; i++) {
      const srcIdx = 75 + i;
      ops.push({
        op: "link",
        src: conceptId(srcIdx),
        dst: conceptId(srcIdx + 1),
        weight: 0.85,
        kind: "related",
        why: `Strengthen operational link ${i}`,
      });
    }

    for (let i = 0; i < scale.archive; i++) {
      ops.push({
        op: "archive",
        id: conceptId(60 + i),
        why: `Archive superseded concept ${60 + i}`,
      });
    }

    if (ops.length !== scale.ops) {
      throw new Error(`Expected ${scale.ops} ops, constructed ${ops.length}`);
    }

    const begin = await desk.sleep.begin("agent:sleeper", {});
    const staged = await desk.sleep.apply("agent:sleeper", {
      sleep_id: begin.sleep_id,
      ops,
    });
    if (staged.rejected.length > 0 || staged.staged !== ops.length) {
      throw new Error(
        `Unexpected sleep_apply rejections for ${scale.ops} ops: ${JSON.stringify(staged.rejected)}`,
      );
    }

    const { value: commitResult, metrics } = await measureCpu(() =>
      desk.sleep.end("agent:sleeper", {
        sleep_id: begin.sleep_id,
        commit: true,
        summary: `Benchmark commit with ${scale.ops} mixed sleep ops.`,
      }),
    );

    if (
      commitResult.state !== "committed" ||
      commitResult.applied !== scale.ops ||
      commitResult.conflicts.length > 0
    ) {
      throw new Error(
        `Unexpected sleep_end result for ${scale.ops} ops: ${JSON.stringify(commitResult)}`,
      );
    }

    return {
      ops: scale.ops,
      breakdown: {
        rewrite: scale.rewrite,
        merge: scale.merge,
        promote: scale.promote,
        link: scale.link,
        archive: scale.archive,
      },
      applied: commitResult.applied,
      conflicts: commitResult.conflicts.length,
      seedConcepts: conceptCount,
      seedLinks,
      ...metrics,
    };
  } finally {
    await desk.close();
  }
}

async function benchmarkMigrations(
  connectionString: string,
  admin: Storage,
  createdSchemas: string[],
): Promise<MigrationBenchResult> {
  const allMigrations = getBundledPostgresMigrations();
  const clock = createFakeClock("2026-12-18T14:00:00.000Z");

  // 1. Full 001..018 migration on an empty schema.
  const emptySchema = await createIsolatedSchema(admin, createdSchemas, "ld_bench_mig_empty");
  const emptyStorage = openPostgresStorage({
    connectionString,
    schema: emptySchema,
    max: 1,
    idleTimeoutMillis: 0,
    tenantId: null,
  });
  let emptyFull001To018: TimingMetrics & { applied: number };
  try {
    const { value: applied, metrics } = await measureCpu(() =>
      migrate(emptyStorage, allMigrations, () => clock.now()),
    );
    emptyFull001To018 = { ...metrics, applied: applied.length };
  } finally {
    await emptyStorage.close();
  }

  // 2. Seed a large pre-010 desk (500 concepts, 1,500 revisions including human revisions
  //    and both c-<n> and <id>@<v> revert chains), then time 010_content_author and 011..018.
  const pre010Schema = await createIsolatedSchema(admin, createdSchemas, "ld_bench_mig_010");
  const pre010Storage = openPostgresStorage({
    connectionString,
    schema: pre010Schema,
    max: 1,
    idleTimeoutMillis: 0,
    tenantId: null,
  });

  try {
    const migs001To009 = allMigrations.slice(0, 9);
    const mig010 = allMigrations.slice(9, 10);
    const migs011To018 = allMigrations.slice(10);

    if (mig010[0]?.id !== "010_content_author") {
      throw new Error(`Expected migration index 9 to be 010_content_author, got ${mig010[0]?.id}`);
    }

    await migrate(pre010Storage, migs001To009, () => clock.now());

    const conceptCount = 500;
    const changeRevertCount = 200;
    const versionRevertCount = 150;
    const at = clock.now();

    await pre010Storage.transaction(async (tx) => {
      await tx.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
        "human:alice",
        "human",
        "Alice",
        at,
      ]);
      await tx.run("INSERT INTO actors (id, kind, name, created_at) VALUES (?, ?, ?, ?)", [
        "agent:bot",
        "agent",
        "Bot",
        at,
      ]);

      const insertedBlobs = new Set<string>();
      for (let i = 0; i < conceptCount; i++) {
        const id = `kb-${i % 10}/doc-${String(i).padStart(4, "0")}`;
        const v1Body = `Initial human-authored policy ${i} covering compliance and escalation.`;
        const v2Body = `Agent-edited draft ${i} expanding on compliance, escalation, and SLA targets.`;
        const v1State = makePre010State(v1Body, `Policy ${i}`);
        const v2State = makePre010State(v2Body, `Policy ${i} (v2)`);
        const v1Meta = encodeMeta(v1State);
        const v2Meta = encodeMeta(v2State);
        const v1Hash = sha256(v1Body);

        if (!insertedBlobs.has(v1Hash)) {
          await tx.run("INSERT INTO blobs (hash, data) VALUES (?, ?)", [
            v1Hash,
            gzipSync(Buffer.from(v1Body, "utf8")),
          ]);
          insertedBlobs.add(v1Hash);
        }

        const c1 = (
          await tx.run(
            "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
            [at, "human:alice", "write", `create ${id}`, null],
          )
        ).lastInsertRowid;

        await tx.run(
          `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
           VALUES (?, 1, ?, ?, ?, NULL)`,
          [id, c1, v1Meta, v1Hash],
        );

        const c2 = (
          await tx.run(
            "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
            [at, "agent:bot", "write", `update ${id}`, null],
          )
        ).lastInsertRowid;

        const delta12 = deflateRawSync(Buffer.from(JSON.stringify(computeEdit(v1Body, v2Body))));
        await tx.run(
          `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
           VALUES (?, 2, ?, ?, NULL, ?)`,
          [id, c2, v2Meta, delta12],
        );

        let finalState: ConceptState;
        let finalAuthor: string;

        if (i < changeRevertCount) {
          // c-<n> revert restoring v1 (human:alice)
          const c3 = (
            await tx.run(
              "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
              [at, "agent:bot", "revert", `revert c-${c2}`, c2],
            )
          ).lastInsertRowid;
          await tx.run(
            `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
             VALUES (?, 3, ?, ?, ?, NULL)`,
            [id, c3, v1Meta, v1Hash],
          );
          finalState = v1State;
          finalAuthor = "agent:bot";
        } else if (i < changeRevertCount + versionRevertCount) {
          // <id>@1 revert (forces full revision state reconstruction in afterSql)
          const c3 = (
            await tx.run(
              "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
              [at, "agent:bot", "revert", `revert ${id}@1`, null],
            )
          ).lastInsertRowid;
          await tx.run(
            `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
             VALUES (?, 3, ?, ?, ?, NULL)`,
            [id, c3, v1Meta, v1Hash],
          );
          finalState = v1State;
          finalAuthor = "agent:bot";
        } else {
          // Regular v3 agent edit
          const v3Body = `Agent-edited final ${i} with updated verification checklist.`;
          const v3State = makePre010State(v3Body, `Policy ${i} (v3)`);
          const v3Meta = encodeMeta(v3State);
          const delta23 = deflateRawSync(Buffer.from(JSON.stringify(computeEdit(v2Body, v3Body))));
          const c3 = (
            await tx.run(
              "INSERT INTO changes (at, actor, kind, message, reverts) VALUES (?, ?, ?, ?, ?)",
              [at, "agent:bot", "write", `refine ${id}`, null],
            )
          ).lastInsertRowid;
          await tx.run(
            `INSERT INTO concept_revisions (concept_id, version, change_id, snapshot, body_hash, body_delta)
             VALUES (?, 3, ?, ?, NULL, ?)`,
            [id, c3, v3Meta, delta23],
          );
          finalState = v3State;
          finalAuthor = "agent:bot";
        }

        await tx.run(
          `INSERT INTO concepts (id, type, title, description, resource, tags, timestamp, extra, body,
             status, author, version, created_at, updated_at)
           VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?, ?, ?, ?, 3, ?, ?)`,
          [
            id,
            finalState.type,
            finalState.title ?? null,
            JSON.stringify(finalState.tags),
            JSON.stringify(finalState.extra),
            finalState.body,
            finalState.status,
            finalAuthor,
            at,
            at,
          ],
        );
      }
    });

    const { value: applied010, metrics: metrics010 } = await measureCpu(() =>
      migrate(pre010Storage, mig010, () => clock.now()),
    );

    const resolvedRow = await pre010Storage.get<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM concept_revisions
       WHERE version = 3 AND content_author = 'human:alice'`,
    );
    const resolvedHumanReverts = resolvedRow?.n ?? 0;
    const expectedHumanReverts = changeRevertCount + versionRevertCount;
    if (resolvedHumanReverts !== expectedHumanReverts) {
      throw new Error(
        `Expected ${expectedHumanReverts} resolved human reverts, got ${resolvedHumanReverts}`,
      );
    }

    const { value: appliedRest, metrics: metricsRest } = await measureCpu(() =>
      migrate(pre010Storage, migs011To018, () => clock.now()),
    );

    return {
      emptyFull001To018,
      pre010Seed: {
        concepts: conceptCount,
        revisions: conceptCount * 3,
        changeReverts: changeRevertCount,
        versionReverts: versionRevertCount,
      },
      step010ContentAuthor: {
        ...metrics010,
        applied: applied010.length,
        resolvedHumanReverts,
      },
      step011To018: {
        ...metricsRest,
        applied: appliedRest.length,
      },
    };
  } finally {
    await pre010Storage.close();
  }
}

async function main(): Promise<void> {
  const connectionString = (
    process.env.LOREDESK_TEST_POSTGRES_URL ?? process.env.DATABASE_URL
  )?.trim();
  if (!connectionString) {
    console.error("Missing LOREDESK_TEST_POSTGRES_URL (or DATABASE_URL) environment variable.");
    process.exitCode = 1;
    return;
  }

  const admin = openPostgresStorage({
    connectionString,
    max: 2,
    tenantId: null,
  });
  const createdSchemas: string[] = [];

  try {
    const sleepScales = [
      { ops: 20, rewrite: 6, merge: 3, promote: 3, link: 5, archive: 3 },
      { ops: 50, rewrite: 15, merge: 8, promote: 7, link: 12, archive: 8 },
      { ops: 100, rewrite: 30, merge: 15, promote: 15, link: 25, archive: 15 },
    ];

    const sleepCommits: SleepBenchResult[] = [];
    for (const scale of sleepScales) {
      sleepCommits.push(await benchmarkSleepScale(connectionString, admin, createdSchemas, scale));
    }

    const migrations = await benchmarkMigrations(connectionString, admin, createdSchemas);

    console.log("=== Cloudflare Worker CPU Benchmark (PostgreSQL 17) ===");
    console.log(
      "Workload                          | Ops/Revs | Wall (ms) | User CPU (ms) | Sys CPU (ms) | Total CPU (ms)",
    );
    console.log(
      "----------------------------------|----------|-----------|---------------|--------------|---------------",
    );
    for (const s of sleepCommits) {
      const label = `sleep commit (${s.ops} ops)`.padEnd(33);
      console.log(
        `${label} | ${String(s.ops).padStart(8)} | ${String(s.wallMs).padStart(9)} | ${String(s.userCpuMs).padStart(13)} | ${String(s.systemCpuMs).padStart(12)} | ${String(s.totalCpuMs).padStart(14)}`,
      );
    }
    const emptyLabel = "migrate 001..018 (empty schema)".padEnd(33);
    console.log(
      `${emptyLabel} | ${String(migrations.emptyFull001To018.applied).padStart(8)} | ${String(migrations.emptyFull001To018.wallMs).padStart(9)} | ${String(migrations.emptyFull001To018.userCpuMs).padStart(13)} | ${String(migrations.emptyFull001To018.systemCpuMs).padStart(12)} | ${String(migrations.emptyFull001To018.totalCpuMs).padStart(14)}`,
    );
    const mig010Label = "migrate 010_content_author (500c)".padEnd(33);
    console.log(
      `${mig010Label} | ${String(migrations.pre010Seed.revisions).padStart(8)} | ${String(migrations.step010ContentAuthor.wallMs).padStart(9)} | ${String(migrations.step010ContentAuthor.userCpuMs).padStart(13)} | ${String(migrations.step010ContentAuthor.systemCpuMs).padStart(12)} | ${String(migrations.step010ContentAuthor.totalCpuMs).padStart(14)}`,
    );
    const migRestLabel = "migrate 011..018 (500c desk)".padEnd(33);
    console.log(
      `${migRestLabel} | ${String(migrations.step011To018.applied).padStart(8)} | ${String(migrations.step011To018.wallMs).padStart(9)} | ${String(migrations.step011To018.userCpuMs).padStart(13)} | ${String(migrations.step011To018.systemCpuMs).padStart(12)} | ${String(migrations.step011To018.totalCpuMs).padStart(14)}`,
    );

    console.log("");
    console.log(
      JSON.stringify(
        {
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          sleepCommits,
          migrations,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const schema of createdSchemas.splice(0)) {
      await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    }
    await admin.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
