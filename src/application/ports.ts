import type {
  CollectionJob,
  ContentType,
  EngagementMetrics,
  EngagementSnapshot,
  IdempotencyReceipt,
  IdempotencyScope,
  NewsLocale,
  OutboxEventRecord,
  Platform,
  StoredChannelSwitch,
} from "../domain/types.js";

export type JobFilter = {
  publicationId?: string;
  platform?: Platform;
  cohortWeek?: string;
  limit: number;
  offset: number;
};

export type SnapshotFilter = {
  publicationId?: string;
  platform?: Platform;
  contentType?: ContentType;
  locale?: NewsLocale;
  from?: string;
  to?: string;
};

export interface EngagementRepositoryTx {
  getChannelSwitch(platform: Platform): Promise<StoredChannelSwitch>;
  listChannelSwitches(): Promise<StoredChannelSwitch[]>;
  upsertChannelSwitch(record: StoredChannelSwitch): Promise<StoredChannelSwitch>;

  findCollectionJobByKey(publicationId: string, platform: Platform): Promise<CollectionJob | null>;
  findCollectionJobById(jobId: string): Promise<CollectionJob | null>;
  listCollectionJobs(filter: JobFilter): Promise<{ items: CollectionJob[]; total: number }>;
  upsertCollectionJob(job: CollectionJob): Promise<CollectionJob>;

  insertSnapshot(snapshot: EngagementSnapshot): Promise<EngagementSnapshot>;
  findLatestSnapshotByJobId(jobId: string): Promise<EngagementSnapshot | null>;
  listSnapshots(filter: SnapshotFilter): Promise<EngagementSnapshot[]>;

  findIdempotencyReceipt(scope: IdempotencyScope, idempotencyKey: string): Promise<IdempotencyReceipt | null>;
  saveIdempotencyReceipt(receipt: IdempotencyReceipt): Promise<void>;

  insertOutboxEvent(event: OutboxEventRecord): Promise<void>;
}

export interface EngagementRepositoryPort extends EngagementRepositoryTx {
  readonly backendName: "postgres" | "memory";
  runInTransaction<T>(fn: (tx: EngagementRepositoryTx) => Promise<T>): Promise<T>;
  claimPendingOutboxEvents(
    limit: number,
    nowIso: string,
    leaseUntilIso?: string,
  ): Promise<OutboxEventRecord[]>;
  markOutboxDispatched(eventId: string, dispatchedAtIso: string): Promise<void>;
  markOutboxFailed(
    eventId: string,
    errorMessage: string,
    nextAttemptAtIso: string,
  ): Promise<"FAILED" | "DEAD_LETTER">;
  listOutboxEvents(): Promise<OutboxEventRecord[]>;
  checkHealth(): Promise<boolean>;
}

export type OfficialMetricsFetchInput = {
  platform: Platform;
  platformPostId: string;
  traceparent: string;
};

export type OfficialMetricsFetchOutput = {
  metrics: EngagementMetrics;
  officialApiGapNote: string | null;
  sourceApi: string;
};

export interface PlatformMetricsClientPort {
  fetchOfficialMetrics(input: OfficialMetricsFetchInput): Promise<OfficialMetricsFetchOutput>;
}

export interface VaultSecretReaderPort {
  readSecret(key: string): Promise<string | null>;
}

export interface OutboxPublisherPort {
  publish(event: OutboxEventRecord): Promise<void>;
}

export interface ClockPort {
  now(): Date;
}
