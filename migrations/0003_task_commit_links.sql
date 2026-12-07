-- ==============================================================================
-- XENON — CLOUDFLARE D1 MIGRATION 0003: OPTIONAL TASK COMMIT LINKS
-- ==============================================================================

ALTER TABLE tasks ADD COLUMN commit_links TEXT;
