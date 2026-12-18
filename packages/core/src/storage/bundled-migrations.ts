/// <reference path="./sql.d.ts" />
import sql001Init from "./migrations/001_init.sql";
import sql002RevisionStorage from "./migrations/002_revision_storage.sql";
import sql003SearchTrigram from "./migrations/003_search_trigram.sql";
import sql004TaskDeps from "./migrations/004_task_deps.sql";
import sql005Scratch from "./migrations/005_scratch.sql";
import sql006EventLeaseOwner from "./migrations/006_event_lease_owner.sql";
import sql007Stats from "./migrations/007_stats.sql";
import sql008Sleep from "./migrations/008_sleep.sql";
import sql009SleepMeta from "./migrations/009_sleep_meta.sql";
import sql010ContentAuthor from "./migrations/010_content_author.sql";
import sql011Scheduler from "./migrations/011_scheduler.sql";
import sql012SleepScratch from "./migrations/012_sleep_scratch.sql";
import sql013ScratchPromotionVersion from "./migrations/013_scratch_promotion_version.sql";
import sql014Webhooks from "./migrations/014_webhooks.sql";
import sql015Acl from "./migrations/015_acl.sql";
import sql016DeskId from "./migrations/016_desk_id.sql";
import sql017RetentionIndexes from "./migrations/017_retention_indexes.sql";

export interface BundledSqlMigration {
  readonly id: string;
  readonly sql: string;
}

/**
 * Static ES text imports for all bundled SQL migrations in lexicographical order.
 * Bundlers (esbuild, Vite/Vitest) inline these `.sql` modules directly so
 * `migrate.ts` has zero `node:fs` dependency.
 */
export const BUNDLED_SQL_MIGRATIONS: readonly BundledSqlMigration[] = [
  { id: "001_init", sql: sql001Init },
  { id: "002_revision_storage", sql: sql002RevisionStorage },
  { id: "003_search_trigram", sql: sql003SearchTrigram },
  { id: "004_task_deps", sql: sql004TaskDeps },
  { id: "005_scratch", sql: sql005Scratch },
  { id: "006_event_lease_owner", sql: sql006EventLeaseOwner },
  { id: "007_stats", sql: sql007Stats },
  { id: "008_sleep", sql: sql008Sleep },
  { id: "009_sleep_meta", sql: sql009SleepMeta },
  { id: "010_content_author", sql: sql010ContentAuthor },
  { id: "011_scheduler", sql: sql011Scheduler },
  { id: "012_sleep_scratch", sql: sql012SleepScratch },
  { id: "013_scratch_promotion_version", sql: sql013ScratchPromotionVersion },
  { id: "014_webhooks", sql: sql014Webhooks },
  { id: "015_acl", sql: sql015Acl },
  { id: "016_desk_id", sql: sql016DeskId },
  { id: "017_retention_indexes", sql: sql017RetentionIndexes },
];
