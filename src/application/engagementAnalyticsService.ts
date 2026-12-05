import crypto from "node:crypto";
import {
  buildCohortSummary,
  buildPlatformSummary,
  buildPublicationReport,
} from "../domain/cohortCalculator.js";
import {
  channelEnableConfirmationPhrase,
  computeIsoWeekCohort,
  ensureGapNoteCompleteness,
  getOfficialApiSpec,
  isPlatform,
  missingMetricsForSnapshot,
} from "../domain/officialApiMatrix.js";
import { normalizeOrGenerateTraceparent } from "../domain/traceparent.js";
import {
  COHORT_GROUP_BYS,
  CONTENT_TYPES,
  NEWS_LOCALES,
  PLATFORMS,
  type ChannelSwitchState,
  type CohortGroupBy,
  type CohortSummaryItem,
  type CollectionExecutionResult,
  type CollectionJob,
  type ContentType,
  type EngagementMetrics,
  type EngagementSnapshot,
  type NewsLocale,
  type Platform,
  type PlatformSummaryItem,
  type PublicationEngagementReport,
  type StoredChannelSwitch,
} from "../domain/types.js";
import { buildSnapshotRecordedOutboxEvent } from "../infrastructure/eventing/outboxAdapter.js";
import { AnalyticsError } from "./errors.js";
import type {
  ClockPort,
  EngagementRepositoryPort,
  EngagementRepositoryTx,
  OutboxPublisherPort,
  PlatformMetricsClientPort,
  VaultSecretReaderPort,
} from "./ports.js";

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{8,128}$/;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function stableHash(value: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function requireNonEmpty(raw: unknown, field: string, code: string, minLen = 1, maxLen = 256): string {
  if (typeof raw !== "string") {
    throw new AnalyticsError(`${field} must be a non-empty string.`, 400, code);
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new AnalyticsError(
      `${field} length must be between ${minLen} and ${maxLen} characters.`,
      400,
      code,
    );
  }
  return trimmed;
}

function requireIdempotencyKey(raw: unknown): string {
  if (typeof raw !== "string" || !IDEMPOTENCY_KEY_REGEX.test(raw.trim())) {
    throw new AnalyticsError(
      "Idempotency-Key header is required and must match ^[A-Za-z0-9._:-]{8,128}$.",
      400,
      "invalid_idempotency_key",
    );
  }
  return raw.trim();
}

function requirePlatform(raw: unknown): Platform {
  if (typeof raw !== "string" || !isPlatform(raw.trim().toLowerCase())) {
    throw new AnalyticsError(
      `Unsupported platform. Expected one of: ${PLATFORMS.join(", ")}.`,
      400,
      "invalid_platform",
    );
  }
  return raw.trim().toLowerCase() as Platform;
}

function requireContentType(raw: unknown): ContentType {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!CONTENT_TYPES.includes(val as ContentType)) {
    throw new AnalyticsError(
      `Invalid contentType. Expected one of: ${CONTENT_TYPES.join(", ")}.`,
      400,
      "invalid_content_type",
    );
  }
  return val as ContentType;
}

function requireLocale(raw: unknown): NewsLocale {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!NEWS_LOCALES.includes(val as NewsLocale)) {
    throw new AnalyticsError(
      `Invalid locale. Expected one of: ${NEWS_LOCALES.join(", ")}.`,
      400,
      "invalid_locale",
    );
  }
  return val as NewsLocale;
}

function requireIsoTimestamp(raw: unknown, field: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || Number.isNaN(Date.parse(raw))) {
    throw new AnalyticsError(`${field} must be a valid ISO-8601 timestamp.`, 400, "invalid_timestamp");
  }
  return new Date(raw).toISOString();
}

function parseTraceparent(raw: unknown): string {
  try {
    return normalizeOrGenerateTraceparent(raw);
  } catch {
    throw new AnalyticsError(
      "traceparent header must be valid non-zero W3C traceparent format.",
      400,
      "invalid_traceparent",
    );
  }
}

export class EngagementAnalyticsService {
  private readonly clock: ClockPort;

  constructor(
    private readonly repository: EngagementRepositoryPort,
    private readonly platformClient: PlatformMetricsClientPort,
    private readonly secretReader: VaultSecretReaderPort,
    private readonly outboxPublisher: OutboxPublisherPort,
    clock?: ClockPort,
  ) {
    this.clock = clock ?? { now: () => new Date() };
  }

  private async checkIdempotency<T>(
    repo: EngagementRepositoryTx,
    scope: "switch_channel" | "collect_engagement" | "relay_outbox",
    idempotencyKey: string,
    requestHash: string,
  ): Promise<T | null> {
    const existing = await repo.findIdempotencyReceipt(scope, idempotencyKey);
    if (!existing) return null;
    if (Date.parse(existing.expiresAt) <= this.clock.now().getTime()) {
      return null;
    }
    if (existing.requestHash !== requestHash) {
      throw new AnalyticsError(
        "Idempotency-Key was already used with a different request payload.",
        409,
        "idempotency_conflict",
      );
    }
    return existing.response as T;
  }

  private async hasAllPlatformSecrets(platform: Platform): Promise<{
    connected: boolean;
    missingKeys: string[];
    accountLabel: string | null;
  }> {
    const spec = getOfficialApiSpec(platform);
    const values = await Promise.all(
      spec.requiredVaultEnvKeys.map(async (key) => ({ key, value: await this.secretReader.readSecret(key) })),
    );
    const missingKeys = values.filter((entry) => !entry.value).map((entry) => entry.key);
    const nonTokenAccount =
      values.find(
        (entry) =>
          entry.value &&
          (entry.key.endsWith("_ID") || entry.key.endsWith("_ACCOUNT_ID") || entry.key.endsWith("_OPEN_ID")),
      )?.value ?? null;
    return {
      connected: missingKeys.length === 0,
      missingKeys,
      accountLabel: missingKeys.length === 0 ? nonTokenAccount ?? `${platform}-vault-connected` : null,
    };
  }

  private async buildChannelState(stored: StoredChannelSwitch): Promise<ChannelSwitchState> {
    const spec = getOfficialApiSpec(stored.platform);
    const creds = await this.hasAllPlatformSecrets(stored.platform);
    return {
      ...stored,
      officialApiName: spec.officialApiName,
      officialApiBaseUrl: spec.officialApiBaseUrl,
      accountConnected: creds.connected,
      accountLabel: stored.accountLabel ?? creds.accountLabel,
      requiredVaultEnvKeys: spec.requiredVaultEnvKeys,
      supportedMetrics: spec.supportedMetrics,
      defaultOfficialApiGapNote: spec.defaultOfficialApiGapNote,
    };
  }

  async listChannels(): Promise<{ defaults: { enabled: false; dryRun: true }; items: ChannelSwitchState[] }> {
    const switches = await this.repository.listChannelSwitches();
    const byPlatform = new Map(switches.map((s) => [s.platform, s]));
    const ordered = await Promise.all(
      PLATFORMS.map((platform) => {
        const stored = byPlatform.get(platform) ?? {
          platform,
          enabled: false,
          dryRun: true,
          accountLabel: null,
          updatedBy: null,
          mandateId: null,
          updatedAt: this.clock.now().toISOString(),
        };
        return this.buildChannelState(stored);
      }),
    );
    return {
      defaults: { enabled: false, dryRun: true },
      items: ordered,
    };
  }

  async switchChannel(input: {
    platform: unknown;
    enabled: unknown;
    dryRun: unknown;
    accountLabel?: unknown;
    confirmation?: unknown;
    mandateId: unknown;
    idempotencyKey: unknown;
    actor: string;
  }): Promise<{ channel: ChannelSwitchState; idempotentReplay: boolean }> {
    const platform = requirePlatform(input.platform);
    if (typeof input.enabled !== "boolean" || typeof input.dryRun !== "boolean") {
      throw new AnalyticsError("enabled and dryRun booleans are required.", 400, "invalid_channel_switch");
    }
    const mandateId = requireNonEmpty(input.mandateId, "mandateId", "invalid_mandate_id", 3, 128);
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const requestedLabel =
      typeof input.accountLabel === "string" && input.accountLabel.trim().length > 0
        ? input.accountLabel.trim()
        : null;
    const confirmation =
      typeof input.confirmation === "string" && input.confirmation.trim().length > 0
        ? input.confirmation.trim()
        : null;

    const requestHash = stableHash({
      platform,
      enabled: input.enabled,
      dryRun: input.dryRun,
      accountLabel: requestedLabel,
      confirmation,
      mandateId,
    });

    const replayed = await this.checkIdempotency<{ channel: ChannelSwitchState }>(
      this.repository,
      "switch_channel",
      idempotencyKey,
      requestHash,
    );
    if (replayed) {
      return { ...replayed, idempotentReplay: true };
    }

    const creds = await this.hasAllPlatformSecrets(platform);
    const resolvedLabel = requestedLabel ?? creds.accountLabel;

    if (input.enabled || !input.dryRun) {
      if (!creds.connected) {
        throw new AnalyticsError(
          `Cannot enable ${platform} official API channel before vault/env credentials (${creds.missingKeys.join(", ")}) are connected.`,
          409,
          "channel_credentials_missing",
        );
      }
      const expectedConfirmation = channelEnableConfirmationPhrase(platform, resolvedLabel ?? "");
      if (confirmation !== expectedConfirmation) {
        throw new AnalyticsError(
          `Explicit confirmation phrase matching ${expectedConfirmation} is required to enable live ${platform} access.`,
          400,
          "confirmation_required",
        );
      }
    }

    const nowIso = this.clock.now().toISOString();
    const channelState = await this.repository.runInTransaction(async (tx) => {
      const insideReplay = await this.checkIdempotency<{ channel: ChannelSwitchState }>(
        tx,
        "switch_channel",
        idempotencyKey,
        requestHash,
      );
      if (insideReplay) {
        return insideReplay.channel;
      }

      const saved = await tx.upsertChannelSwitch({
        platform,
        enabled: input.enabled as boolean,
        dryRun: input.dryRun as boolean,
        accountLabel: resolvedLabel,
        updatedBy: input.actor,
        mandateId,
        updatedAt: nowIso,
      });
      const built = await this.buildChannelState(saved);
      await tx.saveIdempotencyReceipt({
        scope: "switch_channel",
        idempotencyKey,
        requestHash,
        statusCode: 200,
        response: { channel: built },
        createdAt: nowIso,
        expiresAt: new Date(Date.parse(nowIso) + IDEMPOTENCY_TTL_MS).toISOString(),
      });
      return built;
    });

    return { channel: channelState, idempotentReplay: false };
  }

  async collectEngagement(input: {
    publicationId: unknown;
    platform: unknown;
    platformPostId: unknown;
    contentType: unknown;
    locale: unknown;
    topicKey: unknown;
    publishedAt: unknown;
    mandateId: unknown;
    dryRun?: unknown;
    idempotencyKey: unknown;
    traceparent?: unknown;
  }): Promise<CollectionExecutionResult> {
    const publicationId = requireNonEmpty(input.publicationId, "publicationId", "invalid_publication_id", 3, 128);
    const platform = requirePlatform(input.platform);
    const platformPostId = requireNonEmpty(input.platformPostId, "platformPostId", "invalid_platform_post_id", 1, 256);
    const contentType = requireContentType(input.contentType);
    const locale = requireLocale(input.locale);
    const topicKey = requireNonEmpty(input.topicKey, "topicKey", "invalid_topic_key", 1, 128);
    const publishedAt = requireIsoTimestamp(input.publishedAt, "publishedAt");
    const mandateId = requireNonEmpty(input.mandateId, "mandateId", "invalid_mandate_id", 3, 128);
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const traceparent = parseTraceparent(input.traceparent);

    if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") {
      throw new AnalyticsError("dryRun must be a boolean when supplied.", 400, "invalid_dry_run");
    }
    const dryRun = input.dryRun ?? true;

    const requestHash = stableHash({
      publicationId,
      platform,
      platformPostId,
      contentType,
      locale,
      topicKey,
      publishedAt,
      mandateId,
      dryRun,
    });

    const cached = await this.checkIdempotency<Omit<CollectionExecutionResult, "idempotentReplay">>(
      this.repository,
      "collect_engagement",
      idempotencyKey,
      requestHash,
    );
    if (cached) {
      return { ...cached, idempotentReplay: true };
    }

    const existingJob = await this.repository.findCollectionJobByKey(publicationId, platform);
    if (existingJob && existingJob.platformPostId !== platformPostId) {
      throw new AnalyticsError(
        `Collection job for (${publicationId}, ${platform}) is already bound to platformPostId '${existingJob.platformPostId}'.`,
        409,
        "platform_post_mismatch",
      );
    }

    const channel = await this.repository.getChannelSwitch(platform);
    const spec = getOfficialApiSpec(platform);
    const creds = await this.hasAllPlatformSecrets(platform);

    if (!dryRun) {
      if (!channel.enabled) {
        throw new AnalyticsError(
          `Channel '${platform}' is OFF. Connect vault credentials and enable the channel before live collection.`,
          403,
          "channel_disabled",
        );
      }
      if (channel.dryRun) {
        throw new AnalyticsError(
          `Channel '${platform}' is gated to dryRun=true. Switch dryRun=false before live official API polling.`,
          403,
          "channel_dry_run_only",
        );
      }
      if (!creds.connected) {
        throw new AnalyticsError(
          `Missing vault/env OAuth credentials for ${platform}: ${creds.missingKeys.join(", ")}.`,
          409,
          "channel_credentials_missing",
        );
      }
    }

    let metrics: EngagementMetrics;
    let rawGapNote: string | null;
    let sourceApi: string;
    let externalApiCalled = false;

    if (dryRun) {
      metrics = {
        views: spec.supportedMetrics.includes("views") ? 0 : null,
        likes: spec.supportedMetrics.includes("likes") ? 0 : null,
        comments: spec.supportedMetrics.includes("comments") ? 0 : null,
        shares: spec.supportedMetrics.includes("shares") ? 0 : null,
        reach: spec.supportedMetrics.includes("reach") ? 0 : null,
      };
      rawGapNote = `Dry-run mode (channel OFF / zero external API calls). ${spec.defaultOfficialApiGapNote ?? ""}`.trim();
      sourceApi = `${spec.officialApiName} (dry-run)`;
    } else {
      const fetched = await this.platformClient.fetchOfficialMetrics({
        platform,
        platformPostId,
        traceparent,
      });
      metrics = fetched.metrics;
      rawGapNote = fetched.officialApiGapNote;
      sourceApi = fetched.sourceApi;
      externalApiCalled = true;
    }

    const officialApiGapNote = ensureGapNoteCompleteness(platform, metrics, rawGapNote);
    const mode = dryRun ? "dry_run" : "live";
    const missingMetrics = missingMetricsForSnapshot(metrics);
    const jobStatus =
      mode === "dry_run"
        ? "dry_run_recorded"
        : missingMetrics.length > 0
          ? "partial_metrics"
          : "collected";
    const cohortWeek = computeIsoWeekCohort(publishedAt);
    const nowIso = this.clock.now().toISOString();

    const executed = await this.repository.runInTransaction(async (tx) => {
      const insideReplay = await this.checkIdempotency<Omit<CollectionExecutionResult, "idempotentReplay">>(
        tx,
        "collect_engagement",
        idempotencyKey,
        requestHash,
      );
      if (insideReplay) {
        return { result: insideReplay, replay: true };
      }

      const currentJob = await tx.findCollectionJobByKey(publicationId, platform);
      if (currentJob && currentJob.platformPostId !== platformPostId) {
        throw new AnalyticsError(
          `Collection job for (${publicationId}, ${platform}) is already bound to platformPostId '${currentJob.platformPostId}'.`,
          409,
          "platform_post_mismatch",
        );
      }

      const job: CollectionJob = {
        jobId: currentJob?.jobId ?? `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        publicationId,
        platform,
        platformPostId,
        contentType,
        locale,
        topicKey,
        cohortWeek,
        publishedAt,
        status: jobStatus,
        attemptCount: (currentJob?.attemptCount ?? 0) + 1,
        lastCollectedAt: nowIso,
        lastGapNote: officialApiGapNote,
        mandateId,
        createdAt: currentJob?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const savedJob = await tx.upsertCollectionJob(job);

      const snapshot: EngagementSnapshot = {
        snapshotId: `snap_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        jobId: savedJob.jobId,
        publicationId,
        platform,
        platformPostId,
        cohortWeek,
        contentType,
        locale,
        topicKey,
        mode,
        metrics,
        officialApiGapNote,
        sourceApi,
        externalApiCalled,
        idempotencyKey,
        mandateId,
        traceparent,
        collectedAt: nowIso,
      };

      const savedSnapshot = await tx.insertSnapshot(snapshot);
      const outboxEvent = buildSnapshotRecordedOutboxEvent({
        snapshot: savedSnapshot,
        createdAt: nowIso,
        outboxIdempotencyKey: `snapshot:${publicationId}:${platform}:att-${savedJob.attemptCount}:${idempotencyKey}`,
      });
      await tx.insertOutboxEvent(outboxEvent);

      const payload: Omit<CollectionExecutionResult, "idempotentReplay"> = {
        job: savedJob,
        snapshot: savedSnapshot,
        externalApiCalled,
      };

      await tx.saveIdempotencyReceipt({
        scope: "collect_engagement",
        idempotencyKey,
        requestHash,
        statusCode: 201,
        response: payload,
        createdAt: nowIso,
        expiresAt: new Date(Date.parse(nowIso) + IDEMPOTENCY_TTL_MS).toISOString(),
      });

      return { result: payload, replay: false };
    });

    return {
      ...executed.result,
      idempotentReplay: executed.replay,
    };
  }

  async listCollectionJobs(query: {
    publicationId?: unknown;
    platform?: unknown;
    cohortWeek?: unknown;
    limit?: unknown;
    offset?: unknown;
  }): Promise<{ items: CollectionJob[]; total: number; limit: number; offset: number; hasMore: boolean }> {
    const platform =
      query.platform !== undefined && String(query.platform).trim() !== ""
        ? requirePlatform(query.platform)
        : undefined;
    const publicationId =
      typeof query.publicationId === "string" && query.publicationId.trim() !== ""
        ? query.publicationId.trim()
        : undefined;
    const cohortWeek =
      typeof query.cohortWeek === "string" && query.cohortWeek.trim() !== ""
        ? query.cohortWeek.trim()
        : undefined;
    if (cohortWeek && !/^[0-9]{4}-W[0-9]{2}$/.test(cohortWeek)) {
      throw new AnalyticsError("cohortWeek must match YYYY-Www.", 400, "invalid_cohort_week");
    }

    const limitRaw = Number(query.limit ?? 50);
    const offsetRaw = Number(query.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

    const { items, total } = await this.repository.listCollectionJobs({
      publicationId,
      platform,
      cohortWeek,
      limit,
      offset,
    });
    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }

  async getCollectionJobById(jobIdRaw: unknown): Promise<{
    job: CollectionJob;
    latestSnapshot: EngagementSnapshot;
  }> {
    const jobId = requireNonEmpty(jobIdRaw, "jobId", "invalid_job_id", 6, 128);
    const job = await this.repository.findCollectionJobById(jobId);
    if (!job) {
      throw new AnalyticsError(`Collection job '${jobId}' not found.`, 404, "job_not_found");
    }
    const latestSnapshot = await this.repository.findLatestSnapshotByJobId(jobId);
    if (!latestSnapshot) {
      throw new AnalyticsError(`Snapshot for job '${jobId}' not found.`, 404, "snapshot_not_found");
    }
    return { job, latestSnapshot };
  }

  async getPublicationEngagement(publicationIdRaw: unknown): Promise<PublicationEngagementReport> {
    const publicationId = requireNonEmpty(publicationIdRaw, "publicationId", "invalid_publication_id", 3, 128);
    const snapshots = await this.repository.listSnapshots({ publicationId });
    if (snapshots.length === 0) {
      throw new AnalyticsError(
        `No engagement metrics found for publication '${publicationId}'.`,
        404,
        "publication_not_found",
      );
    }
    return buildPublicationReport(publicationId, snapshots);
  }

  async getPlatformSummary(query: {
    platform?: unknown;
    contentType?: unknown;
    locale?: unknown;
    from?: unknown;
    to?: unknown;
  }): Promise<{ generatedAt: string; items: PlatformSummaryItem[] }> {
    const platform =
      query.platform !== undefined && String(query.platform).trim() !== ""
        ? requirePlatform(query.platform)
        : undefined;
    const contentType =
      query.contentType !== undefined && String(query.contentType).trim() !== ""
        ? requireContentType(query.contentType)
        : undefined;
    const locale =
      query.locale !== undefined && String(query.locale).trim() !== ""
        ? requireLocale(query.locale)
        : undefined;
    const from =
      query.from !== undefined && String(query.from).trim() !== ""
        ? requireIsoTimestamp(query.from, "from")
        : undefined;
    const to =
      query.to !== undefined && String(query.to).trim() !== ""
        ? requireIsoTimestamp(query.to, "to")
        : undefined;

    const snapshots = await this.repository.listSnapshots({ platform, contentType, locale, from, to });
    return {
      generatedAt: this.clock.now().toISOString(),
      items: buildPlatformSummary(snapshots, platform),
    };
  }

  async getCohortSummary(query: {
    groupBy?: unknown;
    platform?: unknown;
    from?: unknown;
    to?: unknown;
  }): Promise<{ groupBy: CohortGroupBy; generatedAt: string; items: CohortSummaryItem[] }> {
    const groupByRaw =
      query.groupBy !== undefined && String(query.groupBy).trim() !== ""
        ? String(query.groupBy).trim()
        : "week";
    if (!COHORT_GROUP_BYS.includes(groupByRaw as CohortGroupBy)) {
      throw new AnalyticsError(
        `Invalid groupBy. Expected one of: ${COHORT_GROUP_BYS.join(", ")}.`,
        400,
        "invalid_group_by",
      );
    }
    const groupBy = groupByRaw as CohortGroupBy;
    const platform =
      query.platform !== undefined && String(query.platform).trim() !== ""
        ? requirePlatform(query.platform)
        : undefined;
    const from =
      query.from !== undefined && String(query.from).trim() !== ""
        ? requireIsoTimestamp(query.from, "from")
        : undefined;
    const to =
      query.to !== undefined && String(query.to).trim() !== ""
        ? requireIsoTimestamp(query.to, "to")
        : undefined;

    const snapshots = await this.repository.listSnapshots({ platform, from, to });
    return {
      groupBy,
      generatedAt: this.clock.now().toISOString(),
      items: buildCohortSummary(snapshots, groupBy),
    };
  }

  async relayOutbox(input: { idempotencyKey: unknown; limit?: number }): Promise<{
    claimed: number;
    dispatched: number;
    failed: number;
    deadLettered: number;
    idempotentReplay: boolean;
  }> {
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const limit = Math.max(1, Math.min(100, input.limit ?? 25));
    const requestHash = stableHash({ action: "relay_outbox", limit });

    const cached = await this.checkIdempotency<{
      claimed: number;
      dispatched: number;
      failed: number;
      deadLettered: number;
    }>(this.repository, "relay_outbox", idempotencyKey, requestHash);
    if (cached) {
      return { ...cached, idempotentReplay: true };
    }

    const nowMs = this.clock.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const leaseUntilIso = new Date(nowMs + 60_000).toISOString();
    const events = await this.repository.claimPendingOutboxEvents(limit, nowIso, leaseUntilIso);

    let dispatched = 0;
    let failed = 0;
    let deadLettered = 0;

    for (const event of events) {
      try {
        await this.outboxPublisher.publish(event);
        await this.repository.markOutboxDispatched(event.eventId, this.clock.now().toISOString());
        dispatched += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const backoffMs = Math.min(60_000, 1_000 * 2 ** Math.min(event.attempts, 5));
        const nextAttempt = new Date(this.clock.now().getTime() + backoffMs).toISOString();
        const nextStatus = await this.repository.markOutboxFailed(event.eventId, message, nextAttempt);
        if (nextStatus === "DEAD_LETTER") {
          deadLettered += 1;
        } else {
          failed += 1;
        }
      }
    }

    const summary = {
      claimed: events.length,
      dispatched,
      failed,
      deadLettered,
    };

    await this.repository.saveIdempotencyReceipt({
      scope: "relay_outbox",
      idempotencyKey,
      requestHash,
      statusCode: 200,
      response: summary,
      createdAt: this.clock.now().toISOString(),
      expiresAt: new Date(this.clock.now().getTime() + IDEMPOTENCY_TTL_MS).toISOString(),
    });

    return { ...summary, idempotentReplay: false };
  }
}
