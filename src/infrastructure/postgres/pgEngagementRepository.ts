import type { Pool, PoolClient, QueryResult } from "pg";
import { AnalyticsError } from "../../application/errors.js";
import type {
  EngagementRepositoryPort,
  EngagementRepositoryTx,
  JobFilter,
  SnapshotFilter,
} from "../../application/ports.js";
import type {
  CollectionJob,
  EngagementSnapshot,
  IdempotencyReceipt,
  IdempotencyScope,
  OutboxEventRecord,
  Platform,
  StoredChannelSwitch,
} from "../../domain/types.js";

type Queryable = Pick<Pool | PoolClient, "query">;

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

function mapChannelRow(row: Record<string, unknown>): StoredChannelSwitch {
  return {
    platform: String(row.platform) as Platform,
    enabled: Boolean(row.enabled),
    dryRun: Boolean(row.dry_run),
    accountLabel: row.account_label ? String(row.account_label) : null,
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    mandateId: row.mandate_id ? String(row.mandate_id) : null,
    updatedAt: toIso(row.updated_at),
  };
}

function mapJobRow(row: Record<string, unknown>): CollectionJob {
  return {
    jobId: String(row.job_id),
    publicationId: String(row.publication_id),
    platform: String(row.platform) as Platform,
    platformPostId: String(row.platform_post_id),
    contentType: String(row.content_type) as CollectionJob["contentType"],
    locale: String(row.locale) as CollectionJob["locale"],
    topicKey: String(row.topic_key),
    cohortWeek: String(row.cohort_week),
    publishedAt: toIso(row.published_at),
    status: String(row.status) as CollectionJob["status"],
    attemptCount: Number(row.attempt_count),
    lastCollectedAt: toIso(row.last_collected_at),
    lastGapNote: row.last_gap_note ? String(row.last_gap_note) : null,
    mandateId: String(row.mandate_id),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapSnapshotRow(row: Record<string, unknown>): EngagementSnapshot {
  return {
    snapshotId: String(row.snapshot_id),
    jobId: String(row.job_id),
    publicationId: String(row.publication_id),
    platform: String(row.platform) as Platform,
    platformPostId: String(row.platform_post_id),
    cohortWeek: String(row.cohort_week),
    contentType: String(row.content_type) as EngagementSnapshot["contentType"],
    locale: String(row.locale) as EngagementSnapshot["locale"],
    topicKey: String(row.topic_key),
    mode: String(row.mode) as EngagementSnapshot["mode"],
    metrics: {
      views: toNullableInt(row.views),
      likes: toNullableInt(row.likes),
      comments: toNullableInt(row.comments),
      shares: toNullableInt(row.shares),
      reach: toNullableInt(row.reach),
    },
    officialApiGapNote: row.official_api_gap_note ? String(row.official_api_gap_note) : null,
    sourceApi: String(row.source_api),
    externalApiCalled: Boolean(row.external_api_called),
    idempotencyKey: String(row.idempotency_key),
    mandateId: String(row.mandate_id),
    traceparent: String(row.traceparent),
    collectedAt: toIso(row.collected_at),
  };
}

function mapOutboxRow(row: Record<string, unknown>): OutboxEventRecord {
  return {
    eventId: String(row.event_id),
    topic: String(row.topic) as OutboxEventRecord["topic"],
    eventKey: String(row.event_key),
    aggregateId: String(row.aggregate_id),
    payload: row.payload_json as OutboxEventRecord["payload"],
    headers: row.headers_json as OutboxEventRecord["headers"],
    idempotencyKey: String(row.idempotency_key),
    status: String(row.status) as OutboxEventRecord["status"],
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: toIso(row.next_attempt_at),
    dispatchedAt: toNullableIso(row.dispatched_at),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: toIso(row.created_at),
  };
}

class PgTx implements EngagementRepositoryTx {
  constructor(private readonly db: Queryable) {}

  async getChannelSwitch(platform: Platform): Promise<StoredChannelSwitch> {
    const res: QueryResult = await this.db.query(
      `SELECT platform, enabled, dry_run, account_label, updated_by, mandate_id, updated_at
       FROM analytics_channel_switches WHERE platform = $1`,
      [platform],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`Channel switch missing for platform '${platform}'.`);
    }
    return mapChannelRow(row);
  }

  async listChannelSwitches(): Promise<StoredChannelSwitch[]> {
    const res: QueryResult = await this.db.query(
      `SELECT platform, enabled, dry_run, account_label, updated_by, mandate_id, updated_at
       FROM analytics_channel_switches ORDER BY platform ASC`,
    );
    return (res.rows as Record<string, unknown>[]).map(mapChannelRow);
  }

  async upsertChannelSwitch(record: StoredChannelSwitch): Promise<StoredChannelSwitch> {
    const res: QueryResult = await this.db.query(
      `INSERT INTO analytics_channel_switches
         (platform, enabled, dry_run, account_label, updated_by, mandate_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (platform) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         dry_run = EXCLUDED.dry_run,
         account_label = EXCLUDED.account_label,
         updated_by = EXCLUDED.updated_by,
         mandate_id = EXCLUDED.mandate_id,
         updated_at = EXCLUDED.updated_at
       RETURNING platform, enabled, dry_run, account_label, updated_by, mandate_id, updated_at`,
      [
        record.platform,
        record.enabled,
        record.dryRun,
        record.accountLabel,
        record.updatedBy,
        record.mandateId,
        record.updatedAt,
      ],
    );
    return mapChannelRow(res.rows[0] as Record<string, unknown>);
  }

  async findCollectionJobByKey(publicationId: string, platform: Platform): Promise<CollectionJob | null> {
    const res: QueryResult = await this.db.query(
      `SELECT * FROM collection_jobs WHERE publication_id = $1 AND platform = $2`,
      [publicationId, platform],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  async findCollectionJobById(jobId: string): Promise<CollectionJob | null> {
    const res: QueryResult = await this.db.query(`SELECT * FROM collection_jobs WHERE job_id = $1`, [jobId]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  }

  async listCollectionJobs(filter: JobFilter): Promise<{ items: CollectionJob[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.publicationId) {
      params.push(filter.publicationId);
      conditions.push(`publication_id = $${params.length}`);
    }
    if (filter.platform) {
      params.push(filter.platform);
      conditions.push(`platform = $${params.length}`);
    }
    if (filter.cohortWeek) {
      params.push(filter.cohortWeek);
      conditions.push(`cohort_week = $${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRes: QueryResult = await this.db.query(
      `SELECT COUNT(*)::int AS total FROM collection_jobs ${whereClause}`,
      params,
    );
    const total = Number((countRes.rows[0] as Record<string, unknown>)?.total ?? 0);

    params.push(filter.limit, filter.offset);
    const listRes: QueryResult = await this.db.query(
      `SELECT * FROM collection_jobs ${whereClause}
       ORDER BY last_collected_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return {
      items: (listRes.rows as Record<string, unknown>[]).map(mapJobRow),
      total,
    };
  }

  async upsertCollectionJob(job: CollectionJob): Promise<CollectionJob> {
    const res: QueryResult = await this.db.query(
      `INSERT INTO collection_jobs (
         job_id, publication_id, platform, platform_post_id, content_type, locale, topic_key,
         cohort_week, published_at, status, attempt_count, last_collected_at, last_gap_note,
         mandate_id, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (publication_id, platform) DO UPDATE SET
         status = EXCLUDED.status,
         attempt_count = collection_jobs.attempt_count + 1,
         last_collected_at = EXCLUDED.last_collected_at,
         last_gap_note = EXCLUDED.last_gap_note,
         mandate_id = EXCLUDED.mandate_id,
         updated_at = EXCLUDED.updated_at
       WHERE collection_jobs.platform_post_id = EXCLUDED.platform_post_id
       RETURNING *`,
      [
        job.jobId,
        job.publicationId,
        job.platform,
        job.platformPostId,
        job.contentType,
        job.locale,
        job.topicKey,
        job.cohortWeek,
        job.publishedAt,
        job.status,
        job.attemptCount,
        job.lastCollectedAt,
        job.lastGapNote,
        job.mandateId,
        job.createdAt,
        job.updatedAt,
      ],
    );
    if (!res.rows[0]) {
      throw new AnalyticsError(
        `Collection job for (${job.publicationId}, ${job.platform}) is already bound to a different platformPostId than '${job.platformPostId}'.`,
        409,
        "platform_post_mismatch",
      );
    }
    return mapJobRow(res.rows[0] as Record<string, unknown>);
  }

  async insertSnapshot(snapshot: EngagementSnapshot): Promise<EngagementSnapshot> {
    const res: QueryResult = await this.db.query(
      `INSERT INTO engagement_snapshots (
         snapshot_id, job_id, publication_id, platform, platform_post_id, cohort_week, content_type,
         locale, topic_key, mode, views, likes, comments, shares, reach, official_api_gap_note,
         source_api, external_api_called, idempotency_key, mandate_id, traceparent, collected_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       RETURNING *`,
      [
        snapshot.snapshotId,
        snapshot.jobId,
        snapshot.publicationId,
        snapshot.platform,
        snapshot.platformPostId,
        snapshot.cohortWeek,
        snapshot.contentType,
        snapshot.locale,
        snapshot.topicKey,
        snapshot.mode,
        snapshot.metrics.views,
        snapshot.metrics.likes,
        snapshot.metrics.comments,
        snapshot.metrics.shares,
        snapshot.metrics.reach,
        snapshot.officialApiGapNote,
        snapshot.sourceApi,
        snapshot.externalApiCalled,
        snapshot.idempotencyKey,
        snapshot.mandateId,
        snapshot.traceparent,
        snapshot.collectedAt,
      ],
    );
    return mapSnapshotRow(res.rows[0] as Record<string, unknown>);
  }

  async findLatestSnapshotByJobId(jobId: string): Promise<EngagementSnapshot | null> {
    const res: QueryResult = await this.db.query(
      `SELECT * FROM engagement_snapshots WHERE job_id = $1 ORDER BY collected_at DESC LIMIT 1`,
      [jobId],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? mapSnapshotRow(row) : null;
  }

  async listSnapshots(filter: SnapshotFilter): Promise<EngagementSnapshot[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.publicationId) {
      params.push(filter.publicationId);
      conditions.push(`publication_id = $${params.length}`);
    }
    if (filter.platform) {
      params.push(filter.platform);
      conditions.push(`platform = $${params.length}`);
    }
    if (filter.contentType) {
      params.push(filter.contentType);
      conditions.push(`content_type = $${params.length}`);
    }
    if (filter.locale) {
      params.push(filter.locale);
      conditions.push(`locale = $${params.length}`);
    }
    if (filter.from) {
      params.push(filter.from);
      conditions.push(`collected_at >= $${params.length}`);
    }
    if (filter.to) {
      params.push(filter.to);
      conditions.push(`collected_at <= $${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const res: QueryResult = await this.db.query(
      `SELECT * FROM engagement_snapshots ${whereClause} ORDER BY collected_at ASC`,
      params,
    );
    return (res.rows as Record<string, unknown>[]).map(mapSnapshotRow);
  }

  async findIdempotencyReceipt(
    scope: IdempotencyScope,
    idempotencyKey: string,
  ): Promise<IdempotencyReceipt | null> {
    const res: QueryResult = await this.db.query(
      `SELECT scope, idempotency_key, request_hash, status_code, response_json, created_at, expires_at
       FROM analytics_idempotency_records
       WHERE scope = $1 AND idempotency_key = $2`,
      [scope, idempotencyKey],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      scope: String(row.scope) as IdempotencyScope,
      idempotencyKey: String(row.idempotency_key),
      requestHash: String(row.request_hash),
      statusCode: Number(row.status_code),
      response: row.response_json,
      createdAt: toIso(row.created_at),
      expiresAt: toIso(row.expires_at),
    };
  }

  async saveIdempotencyReceipt(receipt: IdempotencyReceipt): Promise<void> {
    await this.db.query(
      `INSERT INTO analytics_idempotency_records
         (scope, idempotency_key, request_hash, status_code, response_json, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       ON CONFLICT (scope, idempotency_key) DO UPDATE SET
         request_hash = EXCLUDED.request_hash,
         status_code = EXCLUDED.status_code,
         response_json = EXCLUDED.response_json,
         created_at = EXCLUDED.created_at,
         expires_at = EXCLUDED.expires_at`,
      [
        receipt.scope,
        receipt.idempotencyKey,
        receipt.requestHash,
        receipt.statusCode,
        JSON.stringify(receipt.response),
        receipt.createdAt,
        receipt.expiresAt,
      ],
    );
  }

  async insertOutboxEvent(event: OutboxEventRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO analytics_outbox_events (
         event_id, topic, event_key, aggregate_id, payload_json, headers_json,
         idempotency_key, status, attempts, max_attempts, next_attempt_at, dispatched_at, last_error, created_at
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        event.eventId,
        event.topic,
        event.eventKey,
        event.aggregateId,
        JSON.stringify(event.payload),
        JSON.stringify(event.headers),
        event.idempotencyKey,
        event.status,
        event.attempts,
        event.maxAttempts,
        event.nextAttemptAt,
        event.dispatchedAt,
        event.lastError,
        event.createdAt,
      ],
    );
  }
}

export class PgEngagementRepository implements EngagementRepositoryPort {
  readonly backendName = "postgres" as const;

  constructor(private readonly pool: Pool) {}

  async runInTransaction<T>(fn: (tx: EngagementRepositoryTx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(new PgTx(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  private get direct(): PgTx {
    return new PgTx(this.pool);
  }

  getChannelSwitch(platform: Platform) {
    return this.direct.getChannelSwitch(platform);
  }
  listChannelSwitches() {
    return this.direct.listChannelSwitches();
  }
  upsertChannelSwitch(record: StoredChannelSwitch) {
    return this.direct.upsertChannelSwitch(record);
  }
  findCollectionJobByKey(publicationId: string, platform: Platform) {
    return this.direct.findCollectionJobByKey(publicationId, platform);
  }
  findCollectionJobById(jobId: string) {
    return this.direct.findCollectionJobById(jobId);
  }
  listCollectionJobs(filter: JobFilter) {
    return this.direct.listCollectionJobs(filter);
  }
  upsertCollectionJob(job: CollectionJob) {
    return this.direct.upsertCollectionJob(job);
  }
  insertSnapshot(snapshot: EngagementSnapshot) {
    return this.direct.insertSnapshot(snapshot);
  }
  findLatestSnapshotByJobId(jobId: string) {
    return this.direct.findLatestSnapshotByJobId(jobId);
  }
  listSnapshots(filter: SnapshotFilter) {
    return this.direct.listSnapshots(filter);
  }
  findIdempotencyReceipt(scope: IdempotencyScope, idempotencyKey: string) {
    return this.direct.findIdempotencyReceipt(scope, idempotencyKey);
  }
  saveIdempotencyReceipt(receipt: IdempotencyReceipt) {
    return this.direct.saveIdempotencyReceipt(receipt);
  }
  insertOutboxEvent(event: OutboxEventRecord) {
    return this.direct.insertOutboxEvent(event);
  }

  async claimPendingOutboxEvents(
    limit: number,
    nowIso: string,
    leaseUntilIso?: string,
  ): Promise<OutboxEventRecord[]> {
    const leaseUntil = leaseUntilIso ?? new Date(Date.parse(nowIso) + 60_000).toISOString();
    const res: QueryResult = await this.pool.query(
      `WITH claimed AS (
         SELECT event_id FROM analytics_outbox_events
         WHERE status IN ('PENDING', 'FAILED') AND next_attempt_at <= $1
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE analytics_outbox_events o
       SET next_attempt_at = $3
       FROM claimed
       WHERE o.event_id = claimed.event_id
       RETURNING o.*`,
      [nowIso, limit, leaseUntil],
    );
    return (res.rows as Record<string, unknown>[])
      .map(mapOutboxRow)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async markOutboxDispatched(eventId: string, dispatchedAtIso: string): Promise<void> {
    await this.pool.query(
      `UPDATE analytics_outbox_events
       SET status = 'DISPATCHED', dispatched_at = $2, attempts = attempts + 1, last_error = NULL
       WHERE event_id = $1 AND status IN ('PENDING', 'FAILED')`,
      [eventId, dispatchedAtIso],
    );
  }

  async markOutboxFailed(
    eventId: string,
    errorMessage: string,
    nextAttemptAtIso: string,
  ): Promise<"FAILED" | "DEAD_LETTER"> {
    const res: QueryResult = await this.pool.query(
      `UPDATE analytics_outbox_events
       SET attempts = attempts + 1,
           last_error = $2,
           next_attempt_at = $3,
           status = CASE WHEN attempts + 1 >= max_attempts THEN 'DEAD_LETTER' ELSE 'FAILED' END
       WHERE event_id = $1 AND status IN ('PENDING', 'FAILED')
       RETURNING status`,
      [eventId, errorMessage, nextAttemptAtIso],
    );
    const status = String((res.rows[0] as Record<string, unknown>)?.status ?? "DEAD_LETTER");
    return status === "DEAD_LETTER" ? "DEAD_LETTER" : "FAILED";
  }

  async listOutboxEvents(): Promise<OutboxEventRecord[]> {
    const res: QueryResult = await this.pool.query(
      `SELECT * FROM analytics_outbox_events ORDER BY created_at ASC`,
    );
    return (res.rows as Record<string, unknown>[]).map(mapOutboxRow);
  }

  async checkHealth(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }
}
