/**
 * Out-of-band PostgreSQL migration runner for Loredesk Cloud deployments (deploy/CI).
 * Never run schema migrations inside a Cloudflare Worker request handler.
 *
 * Environment variables:
 *   LOREDESK_DATABASE_URL (or DATABASE_URL) - Direct PostgreSQL connection string (migration role)
 *   LOREDESK_POSTGRES_SCHEMA                - Optional target schema (defaults to connection search_path)
 *
 * Run via:
 *   LOREDESK_DATABASE_URL="postgres://..." \
 *   ./packages/cli/node_modules/.bin/esbuild scripts/migrate-cloud-postgres.ts --bundle --platform=node \
 *     --format=esm --loader:.sql=text --external:pg-native \
 *     --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
 *     | node --no-warnings --input-type=module
 */

import { migrateCloudPostgres } from "../packages/server/src/cloud/migrate.js";

async function main(): Promise<void> {
  const connectionString = (process.env.LOREDESK_DATABASE_URL ?? process.env.DATABASE_URL)?.trim();
  if (!connectionString) {
    console.error("Missing LOREDESK_DATABASE_URL (or DATABASE_URL) environment variable.");
    process.exitCode = 1;
    return;
  }

  const schema = process.env.LOREDESK_POSTGRES_SCHEMA?.trim() || undefined;
  const result = await migrateCloudPostgres({
    connectionString,
    ...(schema !== undefined ? { schema } : {}),
  });

  console.log(
    JSON.stringify({
      ok: true,
      applied: result.applied,
      total: result.total,
    }),
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Migration failed: ${message}`);
  process.exitCode = 1;
});
