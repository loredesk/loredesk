/// <reference path="./sql.d.ts" />
import pgSql001Init from "./migrations/postgres/001_init.sql";
import pgSql002RevisionStorage from "./migrations/postgres/002_revision_storage.sql";
import pgSql003SearchTrigram from "./migrations/postgres/003_search_trigram.sql";
import pgSql004TaskDeps from "./migrations/postgres/004_task_deps.sql";
import pgSql005Scratch from "./migrations/postgres/005_scratch.sql";
import pgSql006EventLeaseOwner from "./migrations/postgres/006_event_lease_owner.sql";
import pgSql007Stats from "./migrations/postgres/007_stats.sql";
import pgSql008Sleep from "./migrations/postgres/008_sleep.sql";
import pgSql009SleepMeta from "./migrations/postgres/009_sleep_meta.sql";
import pgSql010ContentAuthor from "./migrations/postgres/010_content_author.sql";
import pgSql011Scheduler from "./migrations/postgres/011_scheduler.sql";
import pgSql012SleepScratch from "./migrations/postgres/012_sleep_scratch.sql";
import pgSql013ScratchPromotionVersion from "./migrations/postgres/013_scratch_promotion_version.sql";
import pgSql014Webhooks from "./migrations/postgres/014_webhooks.sql";
import pgSql015Acl from "./migrations/postgres/015_acl.sql";
import pgSql016DeskId from "./migrations/postgres/016_desk_id.sql";
import pgSql017RetentionIndexes from "./migrations/postgres/017_retention_indexes.sql";
import pgSql018OAuth from "./migrations/postgres/018_oauth.sql";
import pgSql019ConceptVectors from "./migrations/postgres/019_concept_vectors.sql";
import pgSql020WebhookChannels from "./migrations/postgres/020_webhook_channels.sql";
import pgSql021TaskSchedule from "./migrations/postgres/021_task_schedule.sql";
import pgSql022TaskSortOrder from "./migrations/postgres/022_task_sort_order.sql";
import pgSql023NotificationChannels from "./migrations/postgres/023_notification_channels.sql";
import pgSql024GitSync from "./migrations/postgres/024_git_sync.sql";
import pgSql025SleepProposalOrigins from "./migrations/postgres/025_sleep_proposal_origins.sql";
import sql001Init from "./migrations/sqlite/001_init.sql";
import sql002RevisionStorage from "./migrations/sqlite/002_revision_storage.sql";
import sql003SearchTrigram from "./migrations/sqlite/003_search_trigram.sql";
import sql004TaskDeps from "./migrations/sqlite/004_task_deps.sql";
import sql005Scratch from "./migrations/sqlite/005_scratch.sql";
import sql006EventLeaseOwner from "./migrations/sqlite/006_event_lease_owner.sql";
import sql007Stats from "./migrations/sqlite/007_stats.sql";
import sql008Sleep from "./migrations/sqlite/008_sleep.sql";
import sql009SleepMeta from "./migrations/sqlite/009_sleep_meta.sql";
import sql010ContentAuthor from "./migrations/sqlite/010_content_author.sql";
import sql011Scheduler from "./migrations/sqlite/011_scheduler.sql";
import sql012SleepScratch from "./migrations/sqlite/012_sleep_scratch.sql";
import sql013ScratchPromotionVersion from "./migrations/sqlite/013_scratch_promotion_version.sql";
import sql014Webhooks from "./migrations/sqlite/014_webhooks.sql";
import sql015Acl from "./migrations/sqlite/015_acl.sql";
import sql016DeskId from "./migrations/sqlite/016_desk_id.sql";
import sql017RetentionIndexes from "./migrations/sqlite/017_retention_indexes.sql";
import sql018OAuth from "./migrations/sqlite/018_oauth.sql";
import sql019ConceptVectors from "./migrations/sqlite/019_concept_vectors.sql";
import sql020WebhookChannels from "./migrations/sqlite/020_webhook_channels.sql";
import sql021TaskSchedule from "./migrations/sqlite/021_task_schedule.sql";
import sql022TaskSortOrder from "./migrations/sqlite/022_task_sort_order.sql";
import sql023NotificationChannels from "./migrations/sqlite/023_notification_channels.sql";
import sql024GitSync from "./migrations/sqlite/024_git_sync.sql";
import sql025SleepProposalOrigins from "./migrations/sqlite/025_sleep_proposal_origins.sql";

export interface BundledSqlMigration {
  readonly id: string;
  readonly sql: string;
}

/**
 * Static ES text imports for all bundled SQLite SQL migrations in lexicographical order.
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
  { id: "018_oauth", sql: sql018OAuth },
  { id: "019_concept_vectors", sql: sql019ConceptVectors },
  { id: "020_webhook_channels", sql: sql020WebhookChannels },
  { id: "021_task_schedule", sql: sql021TaskSchedule },
  { id: "022_task_sort_order", sql: sql022TaskSortOrder },
  { id: "023_notification_channels", sql: sql023NotificationChannels },
  { id: "024_git_sync", sql: sql024GitSync },
  { id: "025_sleep_proposal_origins", sql: sql025SleepProposalOrigins },
];

/**
 * Static ES text imports for all bundled PostgreSQL SQL migrations in lexicographical order.
 * Uses the exact same migration ids and order as `BUNDLED_SQL_MIGRATIONS`.
 */
export const BUNDLED_POSTGRES_SQL_MIGRATIONS: readonly BundledSqlMigration[] = [
  { id: "001_init", sql: pgSql001Init },
  { id: "002_revision_storage", sql: pgSql002RevisionStorage },
  { id: "003_search_trigram", sql: pgSql003SearchTrigram },
  { id: "004_task_deps", sql: pgSql004TaskDeps },
  { id: "005_scratch", sql: pgSql005Scratch },
  { id: "006_event_lease_owner", sql: pgSql006EventLeaseOwner },
  { id: "007_stats", sql: pgSql007Stats },
  { id: "008_sleep", sql: pgSql008Sleep },
  { id: "009_sleep_meta", sql: pgSql009SleepMeta },
  { id: "010_content_author", sql: pgSql010ContentAuthor },
  { id: "011_scheduler", sql: pgSql011Scheduler },
  { id: "012_sleep_scratch", sql: pgSql012SleepScratch },
  { id: "013_scratch_promotion_version", sql: pgSql013ScratchPromotionVersion },
  { id: "014_webhooks", sql: pgSql014Webhooks },
  { id: "015_acl", sql: pgSql015Acl },
  { id: "016_desk_id", sql: pgSql016DeskId },
  { id: "017_retention_indexes", sql: pgSql017RetentionIndexes },
  { id: "018_oauth", sql: pgSql018OAuth },
  { id: "019_concept_vectors", sql: pgSql019ConceptVectors },
  { id: "020_webhook_channels", sql: pgSql020WebhookChannels },
  { id: "021_task_schedule", sql: pgSql021TaskSchedule },
  { id: "022_task_sort_order", sql: pgSql022TaskSortOrder },
  { id: "023_notification_channels", sql: pgSql023NotificationChannels },
  { id: "024_git_sync", sql: pgSql024GitSync },
  { id: "025_sleep_proposal_origins", sql: pgSql025SleepProposalOrigins },
];
