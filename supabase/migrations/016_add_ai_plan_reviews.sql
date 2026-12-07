-- =============================================================================
-- 016_add_ai_plan_reviews.sql
-- "AI rà soát giáo án" — Gemini reads an athlete's recent training log and
-- proposes discrete changes to the CURRENT meso (sets, reps, RIR, swap / add /
-- remove an exercise). The coach ticks the changes to apply; every applied
-- change keeps the data needed to undo it, so "Hoàn tác" restores the plan.
--
-- One row per review:
--   proposal  — what the AI proposed (already validated + resolved to real ids)
--   applied   — the change ids the coach applied
--   undo      — per applied change, what to put back on "Hoàn tác"
--   declined  — proposed changes the coach did not apply; fed back to the next
--               review so it does not propose them again without new evidence
--
-- Security: RLS on, no policies → only the server (service-role key) reads or
-- writes this table. The API routes check that the caller coaches the athlete
-- and may edit the block before touching anything.
--
-- Run this ONCE in the Supabase SQL editor.
-- =============================================================================

CREATE TABLE IF NOT EXISTS ai_plan_reviews (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  athlete_id  UUID NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  block_id    UUID REFERENCES training_blocks (id) ON DELETE SET NULL,
  phase_id    UUID REFERENCES phases (id) ON DELETE SET NULL,
  created_by  UUID REFERENCES profiles (id) ON DELETE SET NULL,
  status      TEXT NOT NULL DEFAULT 'proposed'
                CHECK (status IN ('proposed', 'applied', 'reverted', 'dismissed')),
  proposal    JSONB NOT NULL,
  applied     TEXT[] NOT NULL DEFAULT '{}',
  undo        JSONB,
  declined    JSONB NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at  TIMESTAMPTZ,
  reverted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ai_plan_reviews_athlete_idx
  ON ai_plan_reviews (athlete_id, created_at DESC);

ALTER TABLE ai_plan_reviews ENABLE ROW LEVEL SECURITY;
-- (No policies on purpose — service-role access only.)
