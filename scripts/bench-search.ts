/**
 * Non-CI micro-benchmark measuring salience-aware search vs boost-disabled lexical search
 * on a 2000-concept desk.
 *
 * Run via:
 *   ./packages/cli/node_modules/.bin/esbuild scripts/bench-search.ts --bundle --platform=node \
 *     --format=esm --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
 *     | node --no-warnings --input-type=module
 */

import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  createDesk,
  createFakeClock,
  type Migration,
  migrate,
  openSqliteStorage,
} from "../packages/core/src/index.js";

const CONCEPT_COUNT = 2000;
const ITERATIONS = 30;
const QUERIES = [
  "pricing",
  "discount approval",
  "invoice reconciliation",
  "onboarding checklist",
  "approvel",
];

async function loadWorkspaceMigrations(): Promise<Migration[]> {
  const dir = resolve(process.cwd(), "packages/core/src/storage/migrations/sqlite");
  const names = (await readdir(dir)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  return Promise.all(
    names.map(async (name) => ({
      id: name.slice(0, -".sql".length),
      sql: await readFile(resolve(dir, name), "utf8"),
    })),
  );
}

function stats(samples: number[]): { meanMs: number; p50Ms: number; p95Ms: number; maxMs: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  return {
    meanMs: Number((sum / sorted.length).toFixed(2)),
    p50Ms: Number(p50.toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
    maxMs: Number(max.toFixed(2)),
  };
}

async function main(): Promise<void> {
  const clock = createFakeClock("2026-12-17T00:00:00.000Z");
  const storage = openSqliteStorage({ path: ":memory:" });
  await migrate(storage, await loadWorkspaceMigrations(), clock.now);
  const desk = createDesk({ storage, clock });
  try {
    const topics = [
      "pricing",
      "discount",
      "approval",
      "invoice",
      "reconciliation",
      "onboarding",
      "checklist",
      "contract",
      "deployment",
      "support",
    ];
    const seedStart = performance.now();
    const batchSize = 200;
    for (let offset = 0; offset < CONCEPT_COUNT; offset += batchSize) {
      const batch = Array.from({ length: Math.min(batchSize, CONCEPT_COUNT - offset) }, (_, j) => {
        const i = offset + j;
        const primary = topics[i % topics.length] ?? "pricing";
        const secondary = topics[(i * 7 + 3) % topics.length] ?? "approval";
        return {
          id: `section-${i % 20}/concept-${String(i).padStart(4, "0")}`,
          type: i % 3 === 0 ? "Policy" : i % 3 === 1 ? "Guide" : "Note",
          title: `${primary} ${secondary} guide ${i}`,
          description: `Operational notes covering ${primary} and ${secondary} workflow.`,
          tags: [primary, secondary],
          body: `Concept ${i} documents ${primary} procedures, ${secondary} checkpoints, and escalation rules for team ${i % 10}.`,
        };
      });
      await desk.changes.writeBatch("agent:bench", batch);
    }

    // Populate varied salience and read counts across concepts
    await desk.storage.transaction(async (tx) => {
      for (let i = 0; i < CONCEPT_COUNT; i++) {
        const id = `section-${i % 20}/concept-${String(i).padStart(4, "0")}`;
        const salience = Number(((i % 11) / 10).toFixed(1));
        const reads = (i * 13) % 80;
        const lastReadAt =
          reads > 0
            ? new Date(Date.parse(clock.now()) - (i % 90) * 86_400_000).toISOString()
            : null;
        await tx.run(
          "UPDATE concept_stats SET salience = ?, reads = ?, last_read_at = ? WHERE concept_id = ?",
          [salience, reads, lastReadAt, id],
        );
      }
    });
    const seedMs = Number((performance.now() - seedStart).toFixed(1));

    // Warm up
    for (const query of QUERIES) {
      await desk.search.search({ query, limit: 10 });
    }

    const boostedSamples: number[] = [];
    const lexicalSamples: number[] = [];
    for (let iter = 0; iter < ITERATIONS; iter++) {
      for (const query of QUERIES) {
        const t0 = performance.now();
        await desk.search.search({ query, limit: 10 });
        boostedSamples.push(performance.now() - t0);

        const t1 = performance.now();
        await desk.search.search({ query, limit: 10 }, { applyRankingBoost: false });
        lexicalSamples.push(performance.now() - t1);
      }
    }

    console.log(
      JSON.stringify(
        {
          concepts: CONCEPT_COUNT,
          queriesPerMode: boostedSamples.length,
          seedMs,
          boosted: stats(boostedSamples),
          lexicalOnly: stats(lexicalSamples),
        },
        null,
        2,
      ),
    );
  } finally {
    await desk.close();
  }
}

await main();
