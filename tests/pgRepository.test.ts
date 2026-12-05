import fs from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { InMemoryEngagementRepository } from "../src/infrastructure/postgres/inMemoryEngagementRepository.js";
import { PgEngagementRepository } from "../src/infrastructure/postgres/pgEngagementRepository.js";

const repoRoot = path.resolve(import.meta.dirname, "..");

function createMockPgPool() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let emptyMode = false;
  const clientQuery = vi.fn(async (sql: string, params: unknown[] = []) => {
    queries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
    if (emptyMode) {
      if (sql.includes("SELECT COUNT")) return { rows: [{ total: 0 }] };
      if (sql.includes("UPDATE analytics_outbox_events")) return { rows: [] };
      return { rows: [] };
    }
    if (sql.includes("FROM analytics_channel_switches")) {
      return {
        rows: [
          {
            platform: "youtube",
            enabled: false,
            dry_run: true,
            account_label: "UC_123",
            updated_by: "ali",
            mandate_id: "m1",
            updated_at: "2026-12-05T10:00:00.000Z",
          },
        ],
      };
    }
    if (sql.includes("INSERT INTO analytics_channel_switches")) {
      return {
        rows: [
          {
            platform: params[0],
            enabled: params[1],
            dry_run: params[2],
            account_label: params[3],
            updated_by: params[4],
            mandate_id: params[5],
            updated_at: new Date(String(params[6])),
          },
        ],
      };
    }
    if (sql.includes("SELECT COUNT(*)::int AS total FROM collection_jobs")) {
      return { rows: [{ total: 1 }] };
    }
    if (sql.includes("FROM collection_jobs") || sql.includes("INSERT INTO collection_jobs")) {
      return {
        rows: [
          {
            job_id: "job_pg_1",
            publication_id: "pub_pg_1",
            platform: "youtube",
            platform_post_id: "yt_pg_1",
            content_type: "weekly_video",
            locale: "global",
            topic_key: "ev",
            cohort_week: "2026-W49",
            published_at: new Date("2026-12-05T09:00:00.000Z"),
            status: "dry_run_recorded",
            attempt_count: 1,
            last_collected_at: new Date("2026-12-05T10:00:00.000Z"),
            last_gap_note: null,
            mandate_id: "mandate-den68",
            created_at: new Date("2026-12-05T10:00:00.000Z"),
            updated_at: new Date("2026-12-05T10:00:00.000Z"),
          },
        ],
      };
    }
    if (sql.includes("FROM engagement_snapshots") || sql.includes("INSERT INTO engagement_snapshots")) {
      return {
        rows: [
          {
            snapshot_id: "snap_pg_1",
            job_id: "job_pg_1",
            publication_id: "pub_pg_1",
            platform: "youtube",
            platform_post_id: "yt_pg_1",
            cohort_week: "2026-W49",
            content_type: "weekly_video",
            locale: "global",
            topic_key: "ev",
            mode: "dry_run",
            views: "10",
            likes: "2",
            comments: "1",
            shares: null,
            reach: null,
            official_api_gap_note: null,
            source_api: "YouTube Data API v3 (dry-run)",
            external_api_called: false,
            idempotency_key: "idem-pg-0001",
            mandate_id: "mandate-den68",
            traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            collected_at: new Date("2026-12-05T10:00:00.000Z"),
          },
        ],
      };
    }
    if (sql.includes("FROM analytics_idempotency_records")) {
      return {
        rows: [
          {
            scope: "collect_engagement",
            idempotency_key: "idem-pg-0001",
            request_hash: "abc",
            status_code: 201,
            response_json: { ok: true },
            created_at: new Date("2026-12-05T10:00:00.000Z"),
            expires_at: new Date("2026-12-06T10:00:00.000Z"),
          },
        ],
      };
    }
    if (sql.includes("FROM analytics_outbox_events")) {
      return {
        rows: [
          {
            event_id: "evt_pg_1",
            topic: "den.analytics.snapshot.recorded.v1",
            event_key: "pub_pg_1",
            aggregate_id: "job_pg_1",
            payload_json: { snapshotId: "snap_pg_1" },
            headers_json: { ce_id: "evt_pg_1" },
            idempotency_key: "idem-pg-0001",
            status: "PENDING",
            attempts: 0,
            max_attempts: 5,
            next_attempt_at: new Date("2026-12-05T10:00:00.000Z"),
            dispatched_at: new Date("2026-12-05T10:01:00.000Z"),
            last_error: "transient",
            created_at: new Date("2026-12-05T10:00:00.000Z"),
          },
        ],
      };
    }
    if (sql.includes("UPDATE analytics_outbox_events")) {
      return { rows: [{ status: params[0] === "evt_fail_retry" ? "FAILED" : "DEAD_LETTER" }] };
    }
    return { rows: [{ "?column?": 1 }] };
  });

  const release = vi.fn();
  const pool = {
    query: clientQuery,
    connect: vi.fn(async () => ({ query: clientQuery, release })),
  } as unknown as Pool;

  return {
    pool,
    queries,
    release,
    clientQuery,
    setEmptyMode: (val: boolean) => {
      emptyMode = val;
    },
  };
}

describe("PostgreSQL + TimescaleDB Migration, PgEngagementRepository & InMemoryRepository", () => {
  it("validates 001_engagement_analytics_schema.sql constraints, unique keys, covering/BRIN indexes, and Timescale hypertable", () => {
    const ddl = fs.readFileSync(
      path.join(repoRoot, "db/migrations/001_engagement_analytics_schema.sql"),
      "utf8",
    );
    expect(ddl).toContain("UNIQUE (publication_id, platform)");
    expect(ddl).toContain("create_hypertable('engagement_snapshots', 'collected_at'");
    expect(ddl).toContain("INCLUDE (views, likes, comments, shares, reach, mode, official_api_gap_note)");
    expect(ddl).toContain("USING brin (collected_at)");
    expect(ddl).toContain("chk_missing_metric_has_gap_note");
    expect(ddl).toContain("UNIQUE (topic, idempotency_key)");
    expect(ddl).toContain("CREATE OR REPLACE VIEW latest_publication_platform_snapshots");
  });

  it("executes direct and transactional PgEngagementRepository queries plus empty/error/ROLLBACK branches", async () => {
    const { pool, queries, release, clientQuery, setEmptyMode } = createMockPgPool();
    const repo = new PgEngagementRepository(pool);
    expect(repo.backendName).toBe("postgres");

    const sampleJob = {
      jobId: "job_pg_1",
      publicationId: "pub_pg_1",
      platform: "youtube" as const,
      platformPostId: "yt_pg_1",
      contentType: "weekly_video" as const,
      locale: "global" as const,
      topicKey: "ev",
      cohortWeek: "2026-W49",
      publishedAt: "2026-12-05T09:00:00.000Z",
      status: "dry_run_recorded" as const,
      attemptCount: 1,
      lastCollectedAt: "2026-12-05T10:00:00.000Z",
      lastGapNote: null,
      mandateId: "mandate-den68",
      createdAt: "2026-12-05T10:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z",
    };
    const sampleSnap = {
      snapshotId: "snap_pg_1",
      jobId: "job_pg_1",
      publicationId: "pub_pg_1",
      platform: "youtube" as const,
      platformPostId: "yt_pg_1",
      cohortWeek: "2026-W49",
      contentType: "weekly_video" as const,
      locale: "global" as const,
      topicKey: "ev",
      mode: "dry_run" as const,
      metrics: { views: 10, likes: 2, comments: 1, shares: null, reach: null },
      officialApiGapNote: null,
      sourceApi: "YouTube Data API v3 (dry-run)",
      externalApiCalled: false,
      idempotencyKey: "idem-pg-0001",
      mandateId: "mandate-den68",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      collectedAt: "2026-12-05T10:00:00.000Z",
    };

    // Exercise direct pool methods as well as transactional methods
    const chDirect = await repo.getChannelSwitch("youtube");
    await repo.upsertChannelSwitch(chDirect);
    await repo.findCollectionJobByKey("pub_pg_1", "youtube");
    await repo.findCollectionJobById("job_pg_1");
    await repo.listCollectionJobs({ limit: 10, offset: 0 });
    await repo.upsertCollectionJob(sampleJob);
    await repo.insertSnapshot(sampleSnap);
    await repo.findLatestSnapshotByJobId("job_pg_1");
    await repo.listSnapshots({});
    await repo.findIdempotencyReceipt("collect_engagement", "idem-pg-0001");
    await repo.saveIdempotencyReceipt({
      scope: "collect_engagement",
      idempotencyKey: "idem-pg-0001",
      requestHash: "abc",
      statusCode: 201,
      response: { ok: true },
      createdAt: "2026-12-05T10:00:00.000Z",
      expiresAt: "2026-12-06T10:00:00.000Z",
    });
    await repo.insertOutboxEvent({
      eventId: "evt_pg_1",
      topic: "den.analytics.snapshot.recorded.v1",
      eventKey: "pub_pg_1",
      aggregateId: "job_pg_1",
      payload: {} as any,
      headers: {} as any,
      idempotencyKey: "idem-pg-0001",
      status: "PENDING",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: "2026-12-05T10:00:00.000Z",
      dispatchedAt: null,
      lastError: null,
      createdAt: "2026-12-05T10:00:00.000Z",
    });

    await repo.runInTransaction(async (tx) => {
      await tx.listCollectionJobs({ publicationId: "pub_pg_1", platform: "youtube", cohortWeek: "2026-W49", limit: 10, offset: 0 });
      await tx.listSnapshots({
        publicationId: "pub_pg_1",
        platform: "youtube",
        contentType: "weekly_video",
        locale: "global",
        from: "2026-12-01T00:00:00.000Z",
        to: "2026-12-10T00:00:00.000Z",
      });
    });

    expect(queries.some((q) => q.sql === "BEGIN")).toBe(true);
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);

    await repo.listChannelSwitches();
    await repo.claimPendingOutboxEvents(10, "2026-12-05T10:00:00.000Z", "2026-12-05T10:01:00.000Z");
    await repo.markOutboxDispatched("evt_pg_1", "2026-12-05T10:00:00.000Z");
    expect(await repo.markOutboxFailed("evt_fail_retry", "boom", "2026-12-05T10:01:00.000Z")).toBe("FAILED");
    expect(await repo.markOutboxFailed("evt_pg_1", "boom", "2026-12-05T10:01:00.000Z")).toBe("DEAD_LETTER");
    await repo.listOutboxEvents();
    expect(await repo.checkHealth()).toBe(true);

    // Empty row branches
    setEmptyMode(true);
    await expect(repo.getChannelSwitch("youtube")).rejects.toThrow("Channel switch missing");
    expect(await repo.findCollectionJobByKey("none", "youtube")).toBeNull();
    expect(await repo.findCollectionJobById("none")).toBeNull();
    expect(await repo.findLatestSnapshotByJobId("none")).toBeNull();
    expect(await repo.findIdempotencyReceipt("collect_engagement", "none")).toBeNull();
    expect(await repo.markOutboxFailed("evt_none", "boom", "2026-12-05T10:01:00.000Z")).toBe("DEAD_LETTER");
    expect(await repo.listCollectionJobs({ limit: 10, offset: 0 })).toEqual({ items: [], total: 0 });
    setEmptyMode(false);

    await expect(
      repo.runInTransaction(async () => {
        throw new Error("boom inside tx");
      }),
    ).rejects.toThrow("boom inside tx");
    expect(queries.some((q) => q.sql === "ROLLBACK")).toBe(true);

    clientQuery.mockRejectedValueOnce(new Error("db down"));
    expect(await repo.checkHealth()).toBe(false);
  });

  it("exercises InMemoryEngagementRepository filters, constraints, and missing-record branches", async () => {
    const mem = new InMemoryEngagementRepository("2026-12-05T10:00:00.000Z");
    expect(await mem.checkHealth()).toBe(true);
    await expect(mem.getChannelSwitch("unknown" as any)).rejects.toThrow();
    expect(await mem.findCollectionJobById("missing")).toBeNull();
    expect(await mem.findLatestSnapshotByJobId("missing")).toBeNull();
    await mem.markOutboxDispatched("missing", "2026-12-05T10:00:00.000Z");
    expect(await mem.markOutboxFailed("missing", "err", "2026-12-05T10:00:00.000Z")).toBe("DEAD_LETTER");

    const baseJob = {
      jobId: "job_m1",
      publicationId: "pub_m1",
      platform: "x" as const,
      platformPostId: "tw_1",
      contentType: "article" as const,
      locale: "tr" as const,
      topicKey: "charging",
      cohortWeek: "2026-W49",
      publishedAt: "2026-12-05T09:00:00.000Z",
      status: "dry_run_recorded" as const,
      attemptCount: 1,
      lastCollectedAt: "2026-12-05T10:00:00.000Z",
      lastGapNote: "Dry-run",
      mandateId: "m1",
      createdAt: "2026-12-05T10:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z",
    };
    await mem.upsertCollectionJob(baseJob);
    await expect(mem.upsertCollectionJob({ ...baseJob, jobId: "job_m2" })).rejects.toThrow("Unique constraint");

    await mem.insertSnapshot({
      snapshotId: "snap_m1",
      jobId: "job_m1",
      publicationId: "pub_m1",
      platform: "x",
      platformPostId: "tw_1",
      cohortWeek: "2026-W49",
      contentType: "article",
      locale: "tr",
      topicKey: "charging",
      mode: "dry_run",
      metrics: { views: 0, likes: 0, comments: 0, shares: 0, reach: null },
      officialApiGapNote: "Dry-run",
      sourceApi: "X API v2 (dry-run)",
      externalApiCalled: false,
      idempotencyKey: "idem-m-1",
      mandateId: "m1",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      collectedAt: "2026-12-05T10:00:00.000Z",
    });

    expect(
      await mem.listCollectionJobs({
        publicationId: "pub_m1",
        platform: "x",
        cohortWeek: "2026-W49",
        limit: 10,
        offset: 0,
      }),
    ).toMatchObject({ total: 1 });
    expect(
      await mem.listSnapshots({
        publicationId: "pub_m1",
        platform: "x",
        contentType: "article",
        locale: "tr",
        from: "2026-12-05T09:00:00.000Z",
        to: "2026-12-05T11:00:00.000Z",
      }),
    ).toHaveLength(1);
    expect(await mem.findLatestSnapshotByJobId("job_m1")).not.toBeNull();

    await mem.insertOutboxEvent({
      eventId: "evt_m1",
      topic: "den.analytics.snapshot.recorded.v1",
      eventKey: "pub_m1",
      aggregateId: "job_m1",
      payload: {} as any,
      headers: {} as any,
      idempotencyKey: "idem-outbox-m1",
      status: "PENDING",
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: "2026-12-05T10:00:00.000Z",
      dispatchedAt: null,
      lastError: null,
      createdAt: "2026-12-05T10:00:00.000Z",
    });
    await expect(
      mem.insertOutboxEvent({
        eventId: "evt_m2",
        topic: "den.analytics.snapshot.recorded.v1",
        eventKey: "pub_m1",
        aggregateId: "job_m1",
        payload: {} as any,
        headers: {} as any,
        idempotencyKey: "idem-outbox-m1",
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: "2026-12-05T10:00:00.000Z",
        dispatchedAt: null,
        lastError: null,
        createdAt: "2026-12-05T10:00:00.000Z",
      }),
    ).rejects.toThrow("Duplicate outbox event");

    // Atomic lease exclusion in InMemoryEngagementRepository + DISPATCHED guard
    const worker1Claim = await mem.claimPendingOutboxEvents(
      5,
      "2026-12-05T10:00:00.000Z",
      "2026-12-05T10:01:00.000Z",
    );
    expect(worker1Claim).toHaveLength(1);
    const worker2Claim = await mem.claimPendingOutboxEvents(
      5,
      "2026-12-05T10:00:15.000Z",
      "2026-12-05T10:01:15.000Z",
    );
    expect(worker2Claim).toHaveLength(0);

    await mem.markOutboxDispatched("evt_m1", "2026-12-05T10:00:20.000Z");
    // Late stale worker failure cannot overwrite DISPATCHED
    await mem.markOutboxFailed("evt_m1", "stale timeout", "2026-12-05T10:02:00.000Z");
    expect((await mem.listOutboxEvents())[0]?.status).toBe("DISPATCHED");
  });

  it("enforces atomic CTE outbox lease exclusion, DISPATCHED guard, and concurrent upsertCollectionJob platform_post_mismatch in PgEngagementRepository", async () => {
    const outboxRows = [
      {
        event_id: "evt_lease_1",
        topic: "den.analytics.snapshot.recorded.v1",
        event_key: "pub_lease_1",
        aggregate_id: "job_lease_1",
        payload_json: { snapshotId: "snap_lease_1" },
        headers_json: { ce_id: "evt_lease_1" },
        idempotency_key: "idem-lease-1",
        status: "PENDING",
        attempts: 0,
        max_attempts: 5,
        next_attempt_at: "2026-12-05T10:00:00.000Z",
        dispatched_at: null as string | null,
        last_error: null as string | null,
        created_at: "2026-12-05T10:00:00.000Z",
      },
    ];
    const jobRows = new Map<string, Record<string, unknown>>();

    const statefulQuery = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("WITH claimed AS") && sql.includes("UPDATE analytics_outbox_events")) {
        expect(sql).toContain("SET next_attempt_at = $3");
        const nowIso = String(params[0]);
        const limit = Number(params[1]);
        const leaseUntil = String(params[2]);
        const matched = outboxRows
          .filter(
            (r) =>
              (r.status === "PENDING" || r.status === "FAILED") &&
              r.next_attempt_at <= nowIso,
          )
          .slice(0, limit);
        for (const r of matched) {
          r.next_attempt_at = leaseUntil;
        }
        return { rows: matched.map((r) => ({ ...r })) };
      }
      if (sql.includes("UPDATE analytics_outbox_events") && sql.includes("SET status = 'DISPATCHED'")) {
        expect(sql).toContain("AND status IN ('PENDING', 'FAILED')");
        const row = outboxRows.find(
          (r) => r.event_id === String(params[0]) && (r.status === "PENDING" || r.status === "FAILED"),
        );
        if (row) {
          row.status = "DISPATCHED";
          row.dispatched_at = String(params[1]);
          row.attempts += 1;
          row.last_error = null;
        }
        return { rows: [] };
      }
      if (sql.includes("UPDATE analytics_outbox_events") && sql.includes("attempts = attempts + 1")) {
        expect(sql).toContain("AND status IN ('PENDING', 'FAILED')");
        const row = outboxRows.find(
          (r) => r.event_id === String(params[0]) && (r.status === "PENDING" || r.status === "FAILED"),
        );
        if (!row) return { rows: [] };
        row.attempts += 1;
        row.last_error = String(params[1]);
        row.next_attempt_at = String(params[2]);
        row.status = row.attempts >= row.max_attempts ? "DEAD_LETTER" : "FAILED";
        return { rows: [{ status: row.status }] };
      }
      if (sql.includes("INSERT INTO collection_jobs")) {
        expect(sql).toContain("WHERE collection_jobs.platform_post_id = EXCLUDED.platform_post_id");
        const key = `${String(params[1])}:${String(params[2])}`;
        const existing = jobRows.get(key);
        if (existing) {
          if (String(existing.platform_post_id) !== String(params[3])) {
            return { rows: [] };
          }
          existing.attempt_count = Number(existing.attempt_count) + 1;
          return { rows: [{ ...existing }] };
        }
        const inserted = {
          job_id: params[0],
          publication_id: params[1],
          platform: params[2],
          platform_post_id: params[3],
          content_type: params[4],
          locale: params[5],
          topic_key: params[6],
          cohort_week: params[7],
          published_at: params[8],
          status: params[9],
          attempt_count: params[10],
          last_collected_at: params[11],
          last_gap_note: params[12],
          mandate_id: params[13],
          created_at: params[14],
          updated_at: params[15],
        };
        jobRows.set(key, inserted);
        return { rows: [{ ...inserted }] };
      }
      return { rows: [] };
    });

    const statefulPool = {
      query: statefulQuery,
      connect: vi.fn(async () => ({ query: statefulQuery, release: vi.fn() })),
    } as unknown as Pool;
    const repo = new PgEngagementRepository(statefulPool);

    // Worker 1 claims the pending outbox event and acquires the 60s lease
    const claimA = await repo.claimPendingOutboxEvents(
      5,
      "2026-12-05T10:00:00.000Z",
      "2026-12-05T10:01:00.000Z",
    );
    expect(claimA.map((e) => e.eventId)).toEqual(["evt_lease_1"]);

    // Worker 2 running before lease expiry sees 0 claimable events
    const claimB = await repo.claimPendingOutboxEvents(
      5,
      "2026-12-05T10:00:30.000Z",
      "2026-12-05T10:01:30.000Z",
    );
    expect(claimB).toEqual([]);

    // Worker 1 dispatches; racing worker 2 calling markOutboxFailed cannot overwrite DISPATCHED
    await repo.markOutboxDispatched("evt_lease_1", "2026-12-05T10:00:35.000Z");
    await repo.markOutboxFailed("evt_lease_1", "late timeout", "2026-12-05T10:02:00.000Z");
    expect(outboxRows[0]?.status).toBe("DISPATCHED");

    // Concurrent upsertCollectionJob conflict throws 409 platform_post_mismatch when 0 rows returned
    const job1 = {
      jobId: "job_race_1",
      publicationId: "pub_race_1",
      platform: "youtube" as const,
      platformPostId: "yt_original",
      contentType: "weekly_video" as const,
      locale: "global" as const,
      topicKey: "ev",
      cohortWeek: "2026-W49",
      publishedAt: "2026-12-05T09:00:00.000Z",
      status: "dry_run_recorded" as const,
      attemptCount: 1,
      lastCollectedAt: "2026-12-05T10:00:00.000Z",
      lastGapNote: null,
      mandateId: "mandate-den68",
      createdAt: "2026-12-05T10:00:00.000Z",
      updatedAt: "2026-12-05T10:00:00.000Z",
    };
    await repo.upsertCollectionJob(job1);
    await expect(
      repo.upsertCollectionJob({
        ...job1,
        jobId: "job_race_2",
        platformPostId: "yt_conflicting",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "platform_post_mismatch" });
  });
});
