-- 0119 - campaigns.sync and campaign_slot_content.sync_own.
--
-- WHY
-- Campaign Sync writes a post once and uses it on more days.
--   campaigns.sync                 which channels repeat their post:
--                                  {"mode":"off"|"channels"|"all","channelIds":[]}
--   campaign_slot_content.sync_own a day taken out of the sync ("Edit only
--                                  Day 3"): edits elsewhere do not reach it
-- Every day keeps its own content row, so launch, publishing and analytics
-- read exactly what they read before.
--
-- SAFETY
-- Additive, IF NOT EXISTS, constant defaults: existing campaigns read as
-- "off". The old web and worker never name these columns, so they keep
-- working during the deploy.
--
-- LOCKS AND COST
-- Catalog-only changes under a brief ACCESS EXCLUSIVE. lock_timeout makes a
-- blocked deploy fail fast and roll back; retry it.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- A code revert needs nothing here. To drop them, a NEW migration drops both
-- columns, shipped with code that no longer reads them.

SET LOCAL lock_timeout = '10s';

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS sync jsonb NOT NULL
  DEFAULT '{"mode":"off","channelIds":[]}'::jsonb;

ALTER TABLE campaign_slot_content
  ADD COLUMN IF NOT EXISTS sync_own boolean NOT NULL DEFAULT false;
