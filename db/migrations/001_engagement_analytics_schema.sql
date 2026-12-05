-- DEN-68 / NEWS-18..19: Official-API Engagement & Cohort Analytics Store
-- Authoritative PostgreSQL 18.5 + TimescaleDB-ready DDL inside DEN bounded context (t65u).

CREATE TABLE IF NOT EXISTS analytics_channel_switches (
  platform        TEXT PRIMARY KEY CHECK (platform IN ('youtube', 'x', 'tiktok', 'instagram')),
  enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  dry_run         BOOLEAN NOT NULL DEFAULT TRUE,
  account_label   TEXT,
  updated_by      TEXT,
  mandate_id      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fail-closed defaults: every official platform channel starts OFF and dry_run=true.
INSERT INTO analytics_channel_switches (platform, enabled, dry_run)
VALUES
  ('youtube', FALSE, TRUE),
  ('x', FALSE, TRUE),
  ('tiktok', FALSE, TRUE),
  ('instagram', FALSE, TRUE)
ON CONFLICT (platform) DO NOTHING;

-- One idempotent collection job per (publication_id, platform).
CREATE TABLE IF NOT EXISTS collection_jobs (
  job_id              TEXT PRIMARY KEY,
  publication_id      TEXT NOT NULL,
  platform            TEXT NOT NULL CHECK (platform IN ('youtube', 'x', 'tiktok', 'instagram')),
  platform_post_id    TEXT NOT NULL,
  content_type        TEXT NOT NULL CHECK (content_type IN ('weekly_video', 'short', 'article', 'newsletter')),
  locale              TEXT NOT NULL CHECK (locale IN ('tr', 'global')),
  topic_key           TEXT NOT NULL,
  cohort_week         TEXT NOT NULL CHECK (cohort_week ~ '^[0-9]{4}-W[0-9]{2}$'),
  published_at        TIMESTAMPTZ NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('dry_run_recorded', 'collected', 'partial_metrics')),
  attempt_count       INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  last_collected_at   TIMESTAMPTZ NOT NULL,
  last_gap_note       TEXT,
  mandate_id          TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_collection_jobs_publication_platform UNIQUE (publication_id, platform)
);

CREATE INDEX IF NOT EXISTS idx_collection_jobs_cohort_platform
  ON collection_jobs (cohort_week, platform, locale);

-- Append-only time-series snapshots (TimescaleDB hypertable-ready on collected_at).
CREATE TABLE IF NOT EXISTS engagement_snapshots (
  snapshot_id           TEXT NOT NULL,
  job_id                TEXT NOT NULL REFERENCES collection_jobs (job_id) ON DELETE RESTRICT,
  publication_id        TEXT NOT NULL,
  platform              TEXT NOT NULL CHECK (platform IN ('youtube', 'x', 'tiktok', 'instagram')),
  platform_post_id      TEXT NOT NULL,
  cohort_week           TEXT NOT NULL CHECK (cohort_week ~ '^[0-9]{4}-W[0-9]{2}$'),
  content_type          TEXT NOT NULL CHECK (content_type IN ('weekly_video', 'short', 'article', 'newsletter')),
  locale                TEXT NOT NULL CHECK (locale IN ('tr', 'global')),
  topic_key             TEXT NOT NULL,
  mode                  TEXT NOT NULL CHECK (mode IN ('dry_run', 'live')),
  views                 BIGINT CHECK (views IS NULL OR views >= 0),
  likes                 BIGINT CHECK (likes IS NULL OR likes >= 0),
  comments              BIGINT CHECK (comments IS NULL OR comments >= 0),
  shares                BIGINT CHECK (shares IS NULL OR shares >= 0),
  reach                 BIGINT CHECK (reach IS NULL OR reach >= 0),
  official_api_gap_note TEXT,
  source_api            TEXT NOT NULL,
  external_api_called   BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key       TEXT NOT NULL,
  mandate_id            TEXT NOT NULL,
  traceparent           TEXT NOT NULL CHECK (traceparent ~ '^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$'),
  collected_at          TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (snapshot_id, collected_at),
  CONSTRAINT chk_missing_metric_has_gap_note CHECK (
    (views IS NOT NULL AND likes IS NOT NULL AND comments IS NOT NULL AND shares IS NOT NULL AND reach IS NOT NULL)
    OR (official_api_gap_note IS NOT NULL AND LENGTH(BTRIM(official_api_gap_note)) > 0)
  )
);

-- Covering index for publication time-series reads without heap lookups where possible.
CREATE INDEX IF NOT EXISTS idx_snapshots_pub_platform_time
  ON engagement_snapshots (publication_id, platform, collected_at DESC)
  INCLUDE (views, likes, comments, shares, reach, mode, official_api_gap_note);

-- Cohort aggregation index and compact BRIN index over append-only timestamp.
CREATE INDEX IF NOT EXISTS idx_snapshots_cohort_platform_time
  ON engagement_snapshots (cohort_week, platform, locale, collected_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshots_collected_at_brin
  ON engagement_snapshots USING brin (collected_at);

-- Optional TimescaleDB hypertable activation when the extension is installed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb;
    PERFORM create_hypertable('engagement_snapshots', 'collected_at', if_not_exists => TRUE);
  END IF;
END $$;

-- 24h Idempotency-Key receipt cache.
CREATE TABLE IF NOT EXISTS analytics_idempotency_records (
  scope             TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  request_hash      TEXT NOT NULL,
  status_code       INTEGER NOT NULL,
  response_json     JSONB NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_analytics_idempotency_expires
  ON analytics_idempotency_records (expires_at);

-- Transactional outbox with CloudEvents 1.0 headers and retry/dead-letter state.
CREATE TABLE IF NOT EXISTS analytics_outbox_events (
  event_id          TEXT PRIMARY KEY,
  topic             TEXT NOT NULL,
  event_key         TEXT NOT NULL,
  aggregate_id      TEXT NOT NULL,
  payload_json      JSONB NOT NULL,
  headers_json      JSONB NOT NULL,
  idempotency_key   TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'DISPATCHED', 'FAILED', 'DEAD_LETTER')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at     TIMESTAMPTZ,
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_analytics_outbox_topic_idem UNIQUE (topic, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_analytics_outbox_pending
  ON analytics_outbox_events (next_attempt_at ASC, created_at ASC)
  WHERE status IN ('PENDING', 'FAILED');

-- Latest snapshot per (publication_id, platform) for fast NEWS-19 cohort & growth views.
CREATE OR REPLACE VIEW latest_publication_platform_snapshots AS
SELECT DISTINCT ON (publication_id, platform)
  snapshot_id,
  job_id,
  publication_id,
  platform,
  platform_post_id,
  cohort_week,
  content_type,
  locale,
  topic_key,
  mode,
  views,
  likes,
  comments,
  shares,
  reach,
  official_api_gap_note,
  source_api,
  collected_at
FROM engagement_snapshots
ORDER BY publication_id, platform, collected_at DESC;
