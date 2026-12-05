import { describe, expect, it, vi } from "vitest";
import { EngagementAnalyticsService } from "../src/application/engagementAnalyticsService.js";
import type { OutboxPublisherPort, PlatformMetricsClientPort } from "../src/application/ports.js";
import { RecordingOutboxPublisher } from "../src/infrastructure/eventing/inMemoryOutboxPublisher.js";
import { InMemoryEngagementRepository } from "../src/infrastructure/postgres/inMemoryEngagementRepository.js";
import { VaultEnvSecretReader } from "../src/infrastructure/secrets/vaultEnvSecretReader.js";
import { assertMatchesAsyncApiSnapshotEvent } from "./contractsParity.test.js";

const VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

function createTestHarness(secrets: Record<string, string | undefined> = {}) {
  let nowMs = Date.parse("2026-12-05T10:00:00.000Z");
  const clock = { now: () => new Date(nowMs) };
  const repository = new InMemoryEngagementRepository(clock.now().toISOString());
  const secretReader = new VaultEnvSecretReader(secrets);
  const platformClient: PlatformMetricsClientPort = {
    fetchOfficialMetrics: vi.fn(async ({ platform }) => {
      if (platform === "youtube") {
        return {
          metrics: { views: 2000, likes: 180, comments: 22, shares: null, reach: null },
          officialApiGapNote: "YouTube Data API v3 omits shares and reach.",
          sourceApi: "YouTube Data API v3",
        };
      }
      return {
        metrics: { views: 5000, likes: 300, comments: 40, shares: 60, reach: 4200 },
        officialApiGapNote: null,
        sourceApi: "Instagram Graph API v21.0",
      };
    }),
  };
  const outboxPublisher = new RecordingOutboxPublisher();
  const service = new EngagementAnalyticsService(
    repository,
    platformClient,
    secretReader,
    outboxPublisher,
    clock,
  );
  return {
    service,
    repository,
    platformClient,
    outboxPublisher,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("EngagementAnalyticsService (1-job-per-pub-platform, fail-closed, outbox, replay)", () => {
  it("defaults all 4 channels to OFF + dryRun=true and rejects live collection fail-closed", async () => {
    const { service } = createTestHarness();
    const channels = await service.listChannels();
    expect(channels.defaults).toEqual({ enabled: false, dryRun: true });
    expect(channels.items.every((c) => c.enabled === false && c.dryRun === true)).toBe(true);

    await expect(
      service.collectEngagement({
        publicationId: "pub_ev_weekly_01",
        platform: "youtube",
        platformPostId: "yt_abc",
        contentType: "weekly_video",
        locale: "global",
        topicKey: "solid-state",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        dryRun: false,
        idempotencyKey: "idem-live-blocked-1",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "channel_disabled" });
  });

  it("executes dry-run collection idempotently across TTL expiry, validates queries, and emits AsyncAPI CloudEvents", async () => {
    const { service, repository, outboxPublisher, advanceMs } = createTestHarness();

    const first = await service.collectEngagement({
      publicationId: "pub_ev_weekly_01",
      platform: "youtube",
      platformPostId: "yt_abc",
      contentType: "weekly_video",
      locale: "global",
      topicKey: "solid-state",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-dryrun-0001",
      traceparent: VALID_TRACEPARENT,
    });

    expect(first.idempotentReplay).toBe(false);
    expect(first.externalApiCalled).toBe(false);
    expect(first.job.attemptCount).toBe(1);
    expect(first.job.status).toBe("dry_run_recorded");

    const replay = await service.collectEngagement({
      publicationId: "pub_ev_weekly_01",
      platform: "youtube",
      platformPostId: "yt_abc",
      contentType: "weekly_video",
      locale: "global",
      topicKey: "solid-state",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-dryrun-0001",
      traceparent: VALID_TRACEPARENT,
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.snapshot.snapshotId).toBe(first.snapshot.snapshotId);

    await expect(
      service.collectEngagement({
        publicationId: "pub_ev_weekly_01",
        platform: "youtube",
        platformPostId: "yt_different_body",
        contentType: "weekly_video",
        locale: "global",
        topicKey: "solid-state",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-dryrun-0001",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "idempotency_conflict" });

    // Second collection with NEW Idempotency-Key and mismatched platformPostId fails 409.
    await expect(
      service.collectEngagement({
        publicationId: "pub_ev_weekly_01",
        platform: "youtube",
        platformPostId: "yt_wrong_post",
        contentType: "weekly_video",
        locale: "global",
        topicKey: "solid-state",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-dryrun-0002",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "platform_post_mismatch" });

    // Advance past 24h TTL: reusing old Idempotency-Key now re-executes cleanly.
    advanceMs(25 * 60 * 60 * 1000);
    const second = await service.collectEngagement({
      publicationId: "pub_ev_weekly_01",
      platform: "youtube",
      platformPostId: "yt_abc",
      contentType: "weekly_video",
      locale: "global",
      topicKey: "solid-state",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-dryrun-0001",
    });
    expect(second.idempotentReplay).toBe(false);
    expect(second.job.jobId).toBe(first.job.jobId);
    expect(second.job.attemptCount).toBe(2);

    const jobs = await service.listCollectionJobs({
      publicationId: "pub_ev_weekly_01",
      platform: "youtube",
      cohortWeek: "2026-W49",
      limit: 10,
      offset: 0,
    });
    expect(jobs.total).toBe(1);
    expect(jobs.hasMore).toBe(false);

    await expect(service.listCollectionJobs({ cohortWeek: "bad-week" })).rejects.toMatchObject({
      statusCode: 400,
      code: "invalid_cohort_week",
    });

    const filteredPlatform = await service.getPlatformSummary({
      platform: "youtube",
      contentType: "weekly_video",
      locale: "global",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(filteredPlatform.items).toHaveLength(1);

    const filteredCohorts = await service.getCohortSummary({
      groupBy: "topicKey",
      platform: "youtube",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(filteredCohorts.items[0]?.cohortKey).toBe("solid-state");

    await expect(service.getCohortSummary({ groupBy: "invalid" })).rejects.toMatchObject({
      statusCode: 400,
      code: "invalid_group_by",
    });

    const outbox = await repository.listOutboxEvents();
    expect(outbox).toHaveLength(2);

    const relay = await service.relayOutbox({ idempotencyKey: "idem-relay-0001" });
    expect(relay).toEqual({
      claimed: 2,
      dispatched: 2,
      failed: 0,
      deadLettered: 0,
      idempotentReplay: false,
    });
    expect(outboxPublisher.published).toHaveLength(2);
    for (const evt of outboxPublisher.published) {
      assertMatchesAsyncApiSnapshotEvent(evt.payload, evt.headers);
    }

    const relayReplay = await service.relayOutbox({ idempotencyKey: "idem-relay-0001" });
    expect(relayReplay.idempotentReplay).toBe(true);
    expect(outboxPublisher.published).toHaveLength(2);
  });

  it("enforces vault secrets + confirmation phrase on channel switch and supports full live 5-metric & partial-metric flows", async () => {
    const noSecrets = createTestHarness({});
    await expect(
      noSecrets.service.switchChannel({
        platform: "youtube",
        enabled: true,
        dryRun: false,
        mandateId: "mandate-den68",
        idempotencyKey: "idem-sw-missing",
        actor: "ali",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "channel_credentials_missing" });

    await expect(
      noSecrets.service.switchChannel({
        platform: "youtube",
        enabled: "yes",
        dryRun: true,
        mandateId: "mandate-den68",
        idempotencyKey: "idem-sw-badbool",
        actor: "ali",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_channel_switch" });

    // Disabling channel back to OFF works cleanly without confirmation phrase
    const turnOff = await noSecrets.service.switchChannel({
      platform: "youtube",
      enabled: false,
      dryRun: true,
      mandateId: "mandate-den68",
      idempotencyKey: "idem-sw-off-1",
      actor: "ali",
    });
    expect(turnOff.channel.enabled).toBe(false);
    const turnOffReplay = await noSecrets.service.switchChannel({
      platform: "youtube",
      enabled: false,
      dryRun: true,
      mandateId: "mandate-den68",
      idempotencyKey: "idem-sw-off-1",
      actor: "ali",
    });
    expect(turnOffReplay.idempotentReplay).toBe(true);

    const { service, platformClient } = createTestHarness({
      YOUTUBE_OAUTH_TOKEN: "yt-live-secret",
      YOUTUBE_CHANNEL_ID: "UC_LIVE_EV",
      INSTAGRAM_ACCESS_TOKEN: "ig-live-secret",
      INSTAGRAM_ACCOUNT_ID: "IG_ACCT_1",
    });

    await expect(
      service.switchChannel({
        platform: "youtube",
        enabled: true,
        dryRun: true,
        confirmation: "WRONG_CONFIRMATION",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-sw-badconf",
        actor: "ali",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "confirmation_required" });

    // Enable with dryRun=true first -> live still blocked (403 channel_dry_run_only).
    await service.switchChannel({
      platform: "youtube",
      enabled: true,
      dryRun: true,
      confirmation: "ENABLE_CHANNEL|YOUTUBE|UC_LIVE_EV",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-sw-dryonly",
      actor: "ali",
    });
    await expect(
      service.collectEngagement({
        publicationId: "pub_live_1",
        platform: "youtube",
        platformPostId: "yt_live_9",
        contentType: "weekly_video",
        locale: "tr",
        topicKey: "epdk-tariffs",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        dryRun: false,
        idempotencyKey: "idem-live-dryonly",
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: "channel_dry_run_only" });

    await service.switchChannel({
      platform: "youtube",
      enabled: true,
      dryRun: false,
      confirmation: "ENABLE_CHANNEL|YOUTUBE|UC_LIVE_EV",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-sw-live",
      actor: "ali",
    });

    const ytLive = await service.collectEngagement({
      publicationId: "pub_live_1",
      platform: "youtube",
      platformPostId: "yt_live_9",
      contentType: "weekly_video",
      locale: "tr",
      topicKey: "epdk-tariffs",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
      dryRun: false,
      idempotencyKey: "idem-live-yt",
    });
    expect(ytLive.externalApiCalled).toBe(true);
    expect(ytLive.job.status).toBe("partial_metrics");

    // Enable Instagram (returns full 5 metrics -> job status 'collected')
    await service.switchChannel({
      platform: "instagram",
      enabled: true,
      dryRun: false,
      accountLabel: "IG_ACCT_1",
      confirmation: "ENABLE_CHANNEL|INSTAGRAM|IG_ACCT_1",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-sw-ig-live",
      actor: "ali",
    });
    const igLive = await service.collectEngagement({
      publicationId: "pub_live_2",
      platform: "instagram",
      platformPostId: "ig_live_9",
      contentType: "short",
      locale: "global",
      topicKey: "tesla-fsd",
      publishedAt: "2026-12-05T09:30:00.000Z",
      mandateId: "mandate-den68",
      dryRun: false,
      idempotencyKey: "idem-live-ig",
    });
    expect(igLive.job.status).toBe("collected");
    expect(igLive.snapshot.officialApiGapNote).toBeNull();
    expect(platformClient.fetchOfficialMetrics).toHaveBeenCalledTimes(2);
  });

  it("validates parameter boundaries and simulates mid-transaction rollback & outbox DLQ", async () => {
    const repository = new InMemoryEngagementRepository("2026-12-05T10:00:00.000Z");
    const origRun = repository.runInTransaction.bind(repository);
    const spy = vi.spyOn(repository, "runInTransaction").mockImplementationOnce(async (fn) => {
      return origRun(async (tx) => {
        return fn({
          ...tx,
          insertOutboxEvent: async () => {
            throw new Error("simulated outbox constraint failure");
          },
          getChannelSwitch: tx.getChannelSwitch.bind(tx),
          listChannelSwitches: tx.listChannelSwitches.bind(tx),
          upsertChannelSwitch: tx.upsertChannelSwitch.bind(tx),
          findCollectionJobByKey: tx.findCollectionJobByKey.bind(tx),
          findCollectionJobById: tx.findCollectionJobById.bind(tx),
          listCollectionJobs: tx.listCollectionJobs.bind(tx),
          upsertCollectionJob: tx.upsertCollectionJob.bind(tx),
          insertSnapshot: tx.insertSnapshot.bind(tx),
          findLatestSnapshotByJobId: tx.findLatestSnapshotByJobId.bind(tx),
          listSnapshots: tx.listSnapshots.bind(tx),
          findIdempotencyReceipt: tx.findIdempotencyReceipt.bind(tx),
          saveIdempotencyReceipt: tx.saveIdempotencyReceipt.bind(tx),
        });
      });
    });

    let nowMs = Date.parse("2026-12-05T10:00:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    const failingPublisher: OutboxPublisherPort = {
      publish: vi.fn(async () => {
        throw new Error("broker down");
      }),
    };
    const svc = new EngagementAnalyticsService(
      repository,
      { fetchOfficialMetrics: vi.fn() },
      new VaultEnvSecretReader({}),
      failingPublisher,
      clock,
    );

    await expect(
      svc.collectEngagement({
        publicationId: "pub_tx_rollback",
        platform: "tiktok",
        platformPostId: "tt_1",
        contentType: "short",
        locale: "tr",
        topicKey: "charging",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-tx-rollback",
      }),
    ).rejects.toThrow("simulated outbox constraint failure");
    spy.mockRestore();

    expect(await repository.findCollectionJobByKey("pub_tx_rollback", "tiktok")).toBeNull();

    await svc.collectEngagement({
      publicationId: "pub_tx_rollback",
      platform: "tiktok",
      platformPostId: "tt_1",
      contentType: "short",
      locale: "tr",
      topicKey: "charging",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-tx-ok",
    });

    for (let i = 1; i <= 5; i += 1) {
      const relay = await svc.relayOutbox({ idempotencyKey: `idem-fail-${i}` });
      if (i < 5) {
        expect(relay.failed).toBe(1);
      } else {
        expect(relay.deadLettered).toBe(1);
      }
      nowMs += 120_000;
    }

    const outboxAfter = await repository.listOutboxEvents();
    expect(outboxAfter[0]?.status).toBe("DEAD_LETTER");

    await expect(
      svc.collectEngagement({
        publicationId: 123 as any,
        platform: "tiktok",
        platformPostId: "tt_1",
        contentType: "short",
        locale: "tr",
        topicKey: "charging",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-bad-pub",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_publication_id" });

    await expect(
      svc.collectEngagement({
        publicationId: "pub_1",
        platform: "tiktok",
        platformPostId: "tt_1",
        contentType: "podcast" as any,
        locale: "tr",
        topicKey: "charging",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-bad-ct",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_content_type" });

    await expect(
      svc.collectEngagement({
        publicationId: "pub_1",
        platform: "tiktok",
        platformPostId: "tt_1",
        contentType: "short",
        locale: "fr" as any,
        topicKey: "charging",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-bad-loc",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_locale" });

    await expect(
      svc.collectEngagement({
        publicationId: "pub_1",
        platform: "tiktok",
        platformPostId: "tt_1",
        contentType: "short",
        locale: "tr",
        topicKey: "charging",
        publishedAt: "bad-ts",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-bad-ts",
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_timestamp" });
  });

  it("excludes concurrent outbox relay workers via lease advance and catches READ COMMITTED platform_post_mismatch", async () => {
    const repository = new InMemoryEngagementRepository("2026-12-05T10:00:00.000Z");
    const clock = { now: () => new Date("2026-12-05T10:00:00.000Z") };
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const slowPublisher: OutboxPublisherPort = {
      publish: vi.fn(async () => {
        await publishGate;
      }),
    };
    const svc = new EngagementAnalyticsService(
      repository,
      { fetchOfficialMetrics: vi.fn() },
      new VaultEnvSecretReader({}),
      slowPublisher,
      clock,
    );

    await svc.collectEngagement({
      publicationId: "pub_concurrent",
      platform: "youtube",
      platformPostId: "yt_race_1",
      contentType: "weekly_video",
      locale: "global",
      topicKey: "ev",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
      idempotencyKey: "idem-concurrent-init",
    });

    // Worker 1 starts relaying and pauses mid-publish; worker 2 runs concurrently before lease expires
    const worker1Promise = svc.relayOutbox({ idempotencyKey: "idem-relay-w1" });
    await vi.waitFor(() => {
      expect(slowPublisher.publish).toHaveBeenCalledTimes(1);
    });
    const worker2Result = await svc.relayOutbox({ idempotencyKey: "idem-relay-w2" });
    expect(worker2Result).toMatchObject({ claimed: 0, dispatched: 0, failed: 0, deadLettered: 0 });

    releasePublish();
    const worker1Result = await worker1Promise;
    expect(worker1Result).toMatchObject({ claimed: 1, dispatched: 1, failed: 0, deadLettered: 0 });
    expect((await repository.listOutboxEvents())[0]?.status).toBe("DISPATCHED");

    // Simulate READ COMMITTED race bypassing pre-check findCollectionJobByKey
    const origRun = repository.runInTransaction.bind(repository);
    const raceSpy = vi.spyOn(repository, "runInTransaction").mockImplementationOnce(async (fn) => {
      return origRun(async (tx) =>
        fn({
          ...tx,
          findCollectionJobByKey: async () => null,
          getChannelSwitch: tx.getChannelSwitch.bind(tx),
          listChannelSwitches: tx.listChannelSwitches.bind(tx),
          upsertChannelSwitch: tx.upsertChannelSwitch.bind(tx),
          findCollectionJobById: tx.findCollectionJobById.bind(tx),
          listCollectionJobs: tx.listCollectionJobs.bind(tx),
          upsertCollectionJob: tx.upsertCollectionJob.bind(tx),
          insertSnapshot: tx.insertSnapshot.bind(tx),
          findLatestSnapshotByJobId: tx.findLatestSnapshotByJobId.bind(tx),
          listSnapshots: tx.listSnapshots.bind(tx),
          findIdempotencyReceipt: tx.findIdempotencyReceipt.bind(tx),
          saveIdempotencyReceipt: tx.saveIdempotencyReceipt.bind(tx),
          insertOutboxEvent: tx.insertOutboxEvent.bind(tx),
        }),
      );
    });
    await expect(
      svc.collectEngagement({
        publicationId: "pub_concurrent",
        platform: "youtube",
        platformPostId: "yt_race_conflicting",
        contentType: "weekly_video",
        locale: "global",
        topicKey: "ev",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        idempotencyKey: "idem-concurrent-conflict",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "platform_post_mismatch" });
    raceSpy.mockRestore();
  });
});
