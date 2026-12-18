-- Loredesk schema v0.2, part 10: persistent opaque desk_id in desk_settings.
-- Never edit a migration after release; add a new numbered file instead.
-- The desk_id value is generated and inserted transactionally by MIGRATION_STEPS["016_desk_id"]
-- in migration-steps.ts so migrations stay portable to Cloudflare D1 without SQL randomness.
SELECT 1;
