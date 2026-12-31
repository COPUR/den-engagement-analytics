# den-engagement-analytics

Self-hosted open-source official-API engagement & cohort analytics store inside the **`DEN`** (Daily EV News) bounded context (`DEN-68` / `NEWS-18`, `NEWS-19`, `DEC-9`).

## 1. Point of View and value pitch

- **Point of view:** This repository is the authoritative self-owned engagement and cohort analytics warehouse for `DEN` (`NEWS-18`, `NEWS-19`). It replaces third-party analytics SaaS (`DEN-63` / `DEC-9`) and operates strictly inside the `DEN` bounded context (`t65u`) with zero runtime or database dependencies on `OPF`, `CBDC`, `LEND`, `EVPNC`, or `MSF`.
- **Business value:** After each daily/weekly video, vertical Short, article, or newsletter publication, `DEN` ingests standardized engagement (`views`, `likes`, `comments`, `shares`, `reach`) exclusively through official social platform APIs (`YouTube Data API v3`, `X API v2`, `TikTok API v2`, `Instagram Graph API v21.0`) — never scraping — and powers weekly/topic/locale cohort growth reporting (`NEWS-19`).
- **Product value:** Downstream editorial optimization and self-hosted BI (`Grafana` / `PostgreSQL + TimescaleDB`) gain deterministic **one-job-per-publication-per-platform** idempotency, fail-closed `OFF` / `dry-run` safety until the owner connects OAuth tokens in vault/env, explicit `officialApiGapNote` transparency when a platform API omits a metric, and CloudEvents `1.0` auditability (`den.analytics.snapshot.recorded.v1`).

## 2. Exposed services and contracts

Contracts are authored **contract-first** in [`contracts/openapi.yaml`](contracts/openapi.yaml) (`OpenAPI 3.1.0`, Draft `2020-12`, zero `nullable: true`) and [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) (`AsyncAPI 3.0.0`) matching [`api-manifest.yaml`](api-manifest.yaml).

| Capability | Protocol / Method | Path / Topic | Security & Controls | Spec |
|---|---|---|---|---|
| Liveness & DB readiness | REST `GET` | `/health`, `/ready` | Status-only unauthenticated probes | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| List channel switches | REST `GET` | `/v1/channels` | Bearer + `den:analytics:read` (`OFF` + `dryRun=true` defaults) | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| Toggle channel ON/dry-run | REST `POST` | `/v1/channels/{platform}/switch` | Bearer + `den:analytics:admin` + `Idempotency-Key` + vault creds + confirmation phrase | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| Execute collection job | REST `POST` | `/v1/collection-jobs` | Bearer + `den:analytics:write` + `Idempotency-Key` + W3C `traceparent` | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| Query jobs & engagement | REST `GET` | `/v1/collection-jobs`, `/v1/collection-jobs/{jobId}`, `/v1/publications/{publicationId}/engagement` | Bearer + `den:analytics:read` | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| Platform & cohort KPIs | REST `GET` | `/v1/platforms/summary`, `/v1/cohorts/summary` | Bearer + `den:analytics:read` (`week`, `contentType`, `locale`, `topicKey`) | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| Relay outbox events | REST `POST` | `/v1/outbox/relay` | Bearer + `den:analytics:admin` + `Idempotency-Key` | [`contracts/openapi.yaml`](contracts/openapi.yaml) |
| Snapshot recorded event | Event (`AsyncAPI 3.0`) | `den.analytics.snapshot.recorded.v1` | `ce_id`, `ce_type`, `ce_specversion`, `ce_source`, `ce_time`, `traceparent`, `mandateid` | [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) |

## 3. ASP registration (Api-Souq-Plus)

- **Manifest:** [`api-manifest.yaml`](api-manifest.yaml) (`serviceId: den-engagement-analytics`, `boundedContext: DEN`, `isolationRule: t65u`).
- **Registration status:** Declarative in-repo manifest (`registeredExternally: false`, `autoPush: false`). No automated push to `COPUR/Api-Souq-Plus` is executed from this PR; central ASP ingestion reads [`api-manifest.yaml`](api-manifest.yaml), [`contracts/openapi.yaml`](contracts/openapi.yaml), and [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) upon release promotion.

## 4. Architecture Vision (BDAT)

```mermaid
flowchart LR
    Caller["DEN Scheduler / Publish Pipeline"] -->|"Bearer + Idempotency-Key + traceparent"| API["Express 5 Router & Zod Validator"]
    API -->|"Authorizes & Validates"| App["EngagementAnalyticsService (src/application)"]
    App -->|"Fail-Closed Gate & Gap Matrix"| Dom["OfficialApiMatrix & CohortCalculator (src/domain)"]
    App -->|"Vault/Env Secrets Only"| Vault["VaultEnvSecretReader"]
    App -->|"Official APIs (when enabled & dryRun=false)"| Clients["YouTube v3 / X v2 / TikTok v2 / Instagram Graph"]
    App -->|"Atomic SQL Transaction"| Repo["PgEngagementRepository (PostgreSQL + TimescaleDB)"]
    Repo -->|"collection_jobs + engagement_snapshots + outbox"| DB[("PostgreSQL 18.4 / Timescale Hypertable")]
    App -->|"CloudEvents 1.0 + W3C traceparent"| Outbox["Kafka Topic: den.analytics.snapshot.recorded.v1"]
```

### 4.1 Business

- **Current state:** Enforces one logical collection job per `(publicationId, platform)` across `youtube`, `x`, `tiktok`, and `instagram`, capturing `views`, `likes`, `comments`, `shares`, and `reach` with fail-closed `enabled=false` (`OFF`) and `dryRun=true` defaults until the owner connects OAuth tokens via vault/env and explicitly flips a channel switch.
- **Target vision:** Closed-loop `DEN-J5` / `DEN-J6` engagement warehouse feeding automated A/B experiment scoring (`DEN-61`) and self-hosted Grafana dashboards (`NEWS-19`) with zero paid third-party SaaS lock-in (`DEN-63`).
- **Gaps:** Self-hosted UTM shortlink redirector (`NEWS-19` click attribution) and scheduled cron/worker runner deployments sit in subsequent delivery cards once the owner connects live social accounts.

### 4.2 Data

- **Current state:** PostgreSQL 18.5 + TimescaleDB-ready schema in [`db/migrations/001_engagement_analytics_schema.sql`](db/migrations/001_engagement_analytics_schema.sql):
  - `analytics_channel_switches` initialized fail-closed (`enabled=FALSE, dry_run=TRUE`).
  - `collection_jobs` enforcing `UNIQUE (publication_id, platform)` so each `(publicationId, platform)` maintains one canonical job record (`attempt_count`, `status`, `last_gap_note`).
  - `engagement_snapshots` append-only time-series fact table (TimescaleDB `create_hypertable` enabled when extension is installed; covering B-tree `INCLUDE (views, likes, comments, shares, reach, mode, official_api_gap_note)` + `BRIN (collected_at)` + SQL `CHECK` constraint `chk_missing_metric_has_gap_note` guaranteeing every `NULL` metric carries a non-empty `official_api_gap_note`).
  - `analytics_idempotency_records` (24-hour TTL keyed by `(scope, idempotency_key)`) and `analytics_outbox_events` (`UNIQUE (topic, idempotency_key)`, partial pending index, `FOR UPDATE SKIP LOCKED` relay).
- **Target vision:** Automated Timescale compression/retention policies (e.g., compress chunks >30 days, continuous aggregates for `daily_platform_cohort_kpis`).
- **Gaps:** Database migration runner integration against live Timescale cluster is staged for `docker-compose` / Kubernetes rollout; current test suite verifies DDL constraints and transactional SQL via `PgEngagementRepository` tests.

### 4.3 Application

- **Current state:** Clean Hexagonal architecture separating [`src/domain/`](src/domain) (pure types, W3C non-zero `traceparent`, official API capability & gap-note matrix, cohort growth calculator), [`src/application/`](src/application) (`EngagementAnalyticsService` + repository/client/vault/outbox ports), [`src/infrastructure/`](src/infrastructure) (`PgEngagementRepository`, `InMemoryEngagementRepository`, `OfficialPlatformMetricsClient`, `VaultEnvSecretReader`, `outboxAdapter`), and [`src/api/`](src/api) (Bearer token + scope auth middleware and Express 5 strict Zod router).
- **Official API gap rules (`officialApiGapNote`):**
  - `YouTube Data API v3` (`/videos?part=statistics`): exposes `viewCount`, `likeCount`, `commentCount`; omits `shares` and unique `reach` (`null` + explicit `officialApiGapNote` referencing YouTube Analytics API v2).
  - `X API v2` (`/2/tweets/{id}?tweet.fields=public_metrics,non_public_metrics,organic_metrics`): exposes `impression_count` (mapped to `views` on eligible tiers), `like_count`, `reply_count`, `retweet_count+quote_count`; omits deduplicated unique `reach` (`null` + explicit `officialApiGapNote`).
  - `TikTok API v2` (`POST /v2/video/query/`): exposes `view_count`, `like_count`, `comment_count`, `share_count`; omits `reach` (`null` + explicit `officialApiGapNote`).
  - `Instagram Graph API v21.0` (`/{mediaId}` + `/{mediaId}/insights?metric=views,reach,shares`): exposes all 5 metrics when `instagram_manage_insights` is granted; degrades gracefully to `views/shares/reach: null` with explicit `officialApiGapNote` when insights access is restricted.

### 4.4 Technology

- **Current state:** Node.js `>=24` / TypeScript `7.0.2` (strict mode), Express `5.3.0`, `pg` `8.23.1`, Zod `4.6.7`, Vitest `5.1.2` + `@vitest/coverage-v8` (`>=85%` threshold enforced on lines, statements, functions, and branches), pinned container images in [`Dockerfile`](Dockerfile) (`node:24.22.1-bookworm-slim@sha256:...`) and [`docker-compose.yml`](docker-compose.yml) (`postgres:18.5-alpine`, `grafana/grafana:13.0.2`), zero `npm audit --audit-level=high` vulnerabilities, `gitleaks` clean, and `cvedetector-scan` passing (`0` CRITICAL/KEV).
- **Target vision:** Full Kubernetes deployment alongside `daily-ev-news-agent` inside the `DEN` namespace with OTel collector sidecar and Grafana dashboards provisioned over `latest_publication_platform_snapshots`.

## 5. Domain position, rules, KPIs and compliance

- **Domain position:** `DEN` / `EV News Agency` / `den-engagement-analytics` (`t65u` bounded context; zero cross-family dependencies or Redis Pub/Sub).
- **Key business rules:**
  - `DEN-68-AC1`: Strictly one logical collection job per `(publicationId, platform)` (`409 platform_post_mismatch` if conflicting external ID is passed).
  - `DEN-68-AC2`: Only official APIs (`YouTube Data API v3`, `X API v2`, `TikTok API v2`, `Instagram Graph API v21.0`); zero scraping, zero paid sign-ups.
  - `DEN-68-AC3`: Captures `{ views, likes, comments, shares, reach }` with mandatory non-empty `officialApiGapNote` whenever any metric is `null`.
  - `DEN-68-AC4`: Channels default fail-closed to `enabled=false` (`OFF`) and `dryRun=true` (`403` when live collection attempted prematurely).
  - `DEN-68-AC5`: Mandatory `Idempotency-Key` 24h replay (`200`) / payload mismatch conflict (`409`) and atomic transactional CloudEvents `1.0` outbox emission (`den.analytics.snapshot.recorded.v1`) with non-zero W3C `traceparent`.
- **KPIs:** Snapshot ingest latency `p95 < 250ms` (excluding external official API wait), `>85%` unit/contract/API line/branch/function/statement coverage, `100%` idempotency conflict accuracy, `0` hardcoded secrets.
- **Compliance:** Zero PII persisted in engagement snapshots (`publicationId`, `platformPostId`, aggregate counts only), vault/env-only OAuth credentials, and `LICENSE` / ToS-compliant official REST endpoints.

## Local Run & Verification

```bash
npm install --no-audit --no-fund
npm run verify              # tsc strict build + Vitest with >=85% coverage gate
npm audit --audit-level=high
```
