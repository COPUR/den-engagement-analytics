import { AnalyticsError } from "../../application/errors.js";
import type {
  EngagementRepositoryPort,
  EngagementRepositoryTx,
  JobFilter,
  SnapshotFilter,
} from "../../application/ports.js";
import { PLATFORMS } from "../../domain/types.js";
import type {
  CollectionJob,
  EngagementSnapshot,
  IdempotencyReceipt,
  IdempotencyScope,
  OutboxEventRecord,
  Platform,
  StoredChannelSwitch,
} from "../../domain/types.js";

type StoreState = {
  channels: Map<Platform, StoredChannelSwitch>;
  jobsById: Map<string, CollectionJob>;
  jobsByPubPlatform: Map<string, string>;
  snapshots: EngagementSnapshot[];
  idempotency: Map<string, IdempotencyReceipt>;
  outbox: Map<string, OutboxEventRecord>;
  outboxTopicIdem: Set<string>;
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function createInitialChannels(nowIso: string): Map<Platform, StoredChannelSwitch> {
  const map = new Map<Platform, StoredChannelSwitch>();
  for (const platform of PLATFORMS) {
    map.set(platform, {
      platform,
      enabled: false,
      dryRun: true,
      accountLabel: null,
      updatedBy: null,
      mandateId: null,
      updatedAt: nowIso,
    });
  }
  return map;
}

class MemoryTx implements EngagementRepositoryTx {
  constructor(private readonly state: StoreState) {}

  async getChannelSwitch(platform: Platform): Promise<StoredChannelSwitch> {
    const found = this.state.channels.get(platform);
    if (!found) {
      throw new Error(`Channel switch missing for platform '${platform}'.`);
    }
    return clone(found);
  }

  async listChannelSwitches(): Promise<StoredChannelSwitch[]> {
    return PLATFORMS.map((platform) => clone(this.state.channels.get(platform)!));
  }

  async upsertChannelSwitch(record: StoredChannelSwitch): Promise<StoredChannelSwitch> {
    this.state.channels.set(record.platform, clone(record));
    return clone(record);
  }

  async findCollectionJobByKey(publicationId: string, platform: Platform): Promise<CollectionJob | null> {
    const jobId = this.state.jobsByPubPlatform.get(`${publicationId}:${platform}`);
    if (!jobId) return null;
    const found = this.state.jobsById.get(jobId);
    return found ? clone(found) : null;
  }

  async findCollectionJobById(jobId: string): Promise<CollectionJob | null> {
    const found = this.state.jobsById.get(jobId);
    return found ? clone(found) : null;
  }

  async listCollectionJobs(filter: JobFilter): Promise<{ items: CollectionJob[]; total: number }> {
    let rows = [...this.state.jobsById.values()];
    if (filter.publicationId) {
      rows = rows.filter((r) => r.publicationId === filter.publicationId);
    }
    if (filter.platform) {
      rows = rows.filter((r) => r.platform === filter.platform);
    }
    if (filter.cohortWeek) {
      rows = rows.filter((r) => r.cohortWeek === filter.cohortWeek);
    }
    rows.sort((a, b) => b.lastCollectedAt.localeCompare(a.lastCollectedAt));
    const total = rows.length;
    const paged = rows.slice(filter.offset, filter.offset + filter.limit).map(clone);
    return { items: paged, total };
  }

  async upsertCollectionJob(job: CollectionJob): Promise<CollectionJob> {
    const compositeKey = `${job.publicationId}:${job.platform}`;
    const existingId = this.state.jobsByPubPlatform.get(compositeKey);
    if (existingId) {
      const existingJob = this.state.jobsById.get(existingId);
      if (existingJob && existingJob.platformPostId !== job.platformPostId) {
        throw new AnalyticsError(
          `Collection job for (${job.publicationId}, ${job.platform}) is already bound to platformPostId '${existingJob.platformPostId}'.`,
          409,
          "platform_post_mismatch",
        );
      }
      if (existingId !== job.jobId) {
        throw new Error(`Unique constraint violation on (publicationId, platform): ${compositeKey}`);
      }
    }
    this.state.jobsByPubPlatform.set(compositeKey, job.jobId);
    this.state.jobsById.set(job.jobId, clone(job));
    return clone(job);
  }

  async insertSnapshot(snapshot: EngagementSnapshot): Promise<EngagementSnapshot> {
    this.state.snapshots.push(clone(snapshot));
    return clone(snapshot);
  }

  async findLatestSnapshotByJobId(jobId: string): Promise<EngagementSnapshot | null> {
    const matching = this.state.snapshots
      .filter((s) => s.jobId === jobId)
      .sort((a, b) => b.collectedAt.localeCompare(a.collectedAt));
    return matching[0] ? clone(matching[0]) : null;
  }

  async listSnapshots(filter: SnapshotFilter): Promise<EngagementSnapshot[]> {
    let rows = this.state.snapshots;
    if (filter.publicationId) {
      rows = rows.filter((s) => s.publicationId === filter.publicationId);
    }
    if (filter.platform) {
      rows = rows.filter((s) => s.platform === filter.platform);
    }
    if (filter.contentType) {
      rows = rows.filter((s) => s.contentType === filter.contentType);
    }
    if (filter.locale) {
      rows = rows.filter((s) => s.locale === filter.locale);
    }
    if (filter.from) {
      rows = rows.filter((s) => s.collectedAt >= filter.from!);
    }
    if (filter.to) {
      rows = rows.filter((s) => s.collectedAt <= filter.to!);
    }
    return rows.map(clone);
  }

  async findIdempotencyReceipt(
    scope: IdempotencyScope,
    idempotencyKey: string,
  ): Promise<IdempotencyReceipt | null> {
    const found = this.state.idempotency.get(`${scope}:${idempotencyKey}`);
    return found ? clone(found) : null;
  }

  async saveIdempotencyReceipt(receipt: IdempotencyReceipt): Promise<void> {
    this.state.idempotency.set(`${receipt.scope}:${receipt.idempotencyKey}`, clone(receipt));
  }

  async insertOutboxEvent(event: OutboxEventRecord): Promise<void> {
    const topicKey = `${event.topic}:${event.idempotencyKey}`;
    if (this.state.outboxTopicIdem.has(topicKey)) {
      throw new Error(`Duplicate outbox event for ${topicKey}`);
    }
    this.state.outboxTopicIdem.add(topicKey);
    this.state.outbox.set(event.eventId, clone(event));
  }
}

export class InMemoryEngagementRepository implements EngagementRepositoryPort {
  readonly backendName = "memory" as const;
  private state: StoreState;

  constructor(nowIso = new Date().toISOString()) {
    this.state = {
      channels: createInitialChannels(nowIso),
      jobsById: new Map(),
      jobsByPubPlatform: new Map(),
      snapshots: [],
      idempotency: new Map(),
      outbox: new Map(),
      outboxTopicIdem: new Set(),
    };
  }

  async runInTransaction<T>(fn: (tx: EngagementRepositoryTx) => Promise<T>): Promise<T> {
    const backup: StoreState = {
      channels: clone(this.state.channels),
      jobsById: clone(this.state.jobsById),
      jobsByPubPlatform: clone(this.state.jobsByPubPlatform),
      snapshots: clone(this.state.snapshots),
      idempotency: clone(this.state.idempotency),
      outbox: clone(this.state.outbox),
      outboxTopicIdem: clone(this.state.outboxTopicIdem),
    };
    try {
      const tx = new MemoryTx(this.state);
      return await fn(tx);
    } catch (error) {
      this.state = backup;
      throw error;
    }
  }

  async getChannelSwitch(platform: Platform): Promise<StoredChannelSwitch> {
    return new MemoryTx(this.state).getChannelSwitch(platform);
  }
  async listChannelSwitches(): Promise<StoredChannelSwitch[]> {
    return new MemoryTx(this.state).listChannelSwitches();
  }
  async upsertChannelSwitch(record: StoredChannelSwitch): Promise<StoredChannelSwitch> {
    return new MemoryTx(this.state).upsertChannelSwitch(record);
  }
  async findCollectionJobByKey(publicationId: string, platform: Platform): Promise<CollectionJob | null> {
    return new MemoryTx(this.state).findCollectionJobByKey(publicationId, platform);
  }
  async findCollectionJobById(jobId: string): Promise<CollectionJob | null> {
    return new MemoryTx(this.state).findCollectionJobById(jobId);
  }
  async listCollectionJobs(filter: JobFilter): Promise<{ items: CollectionJob[]; total: number }> {
    return new MemoryTx(this.state).listCollectionJobs(filter);
  }
  async upsertCollectionJob(job: CollectionJob): Promise<CollectionJob> {
    return new MemoryTx(this.state).upsertCollectionJob(job);
  }
  async insertSnapshot(snapshot: EngagementSnapshot): Promise<EngagementSnapshot> {
    return new MemoryTx(this.state).insertSnapshot(snapshot);
  }
  async findLatestSnapshotByJobId(jobId: string): Promise<EngagementSnapshot | null> {
    return new MemoryTx(this.state).findLatestSnapshotByJobId(jobId);
  }
  async listSnapshots(filter: SnapshotFilter): Promise<EngagementSnapshot[]> {
    return new MemoryTx(this.state).listSnapshots(filter);
  }
  async findIdempotencyReceipt(scope: IdempotencyScope, idempotencyKey: string): Promise<IdempotencyReceipt | null> {
    return new MemoryTx(this.state).findIdempotencyReceipt(scope, idempotencyKey);
  }
  async saveIdempotencyReceipt(receipt: IdempotencyReceipt): Promise<void> {
    return new MemoryTx(this.state).saveIdempotencyReceipt(receipt);
  }
  async insertOutboxEvent(event: OutboxEventRecord): Promise<void> {
    return new MemoryTx(this.state).insertOutboxEvent(event);
  }

  async claimPendingOutboxEvents(
    limit: number,
    nowIso: string,
    leaseUntilIso?: string,
  ): Promise<OutboxEventRecord[]> {
    const leaseUntil = leaseUntilIso ?? new Date(Date.parse(nowIso) + 60_000).toISOString();
    const due = [...this.state.outbox.values()]
      .filter((e) => (e.status === "PENDING" || e.status === "FAILED") && e.nextAttemptAt <= nowIso)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
    for (const item of due) {
      item.nextAttemptAt = leaseUntil;
    }
    return due.map(clone);
  }

  async markOutboxDispatched(eventId: string, dispatchedAtIso: string): Promise<void> {
    const existing = this.state.outbox.get(eventId);
    if (!existing || (existing.status !== "PENDING" && existing.status !== "FAILED")) return;
    existing.status = "DISPATCHED";
    existing.dispatchedAt = dispatchedAtIso;
    existing.attempts += 1;
    existing.lastError = null;
  }

  async markOutboxFailed(
    eventId: string,
    errorMessage: string,
    nextAttemptAtIso: string,
  ): Promise<"FAILED" | "DEAD_LETTER"> {
    const existing = this.state.outbox.get(eventId);
    if (!existing) return "DEAD_LETTER";
    if (existing.status !== "PENDING" && existing.status !== "FAILED") {
      return existing.status === "DEAD_LETTER" ? "DEAD_LETTER" : "FAILED";
    }
    existing.attempts += 1;
    existing.lastError = errorMessage;
    existing.nextAttemptAt = nextAttemptAtIso;
    existing.status = existing.attempts >= existing.maxAttempts ? "DEAD_LETTER" : "FAILED";
    return existing.status;
  }

  async listOutboxEvents(): Promise<OutboxEventRecord[]> {
    return [...this.state.outbox.values()].map(clone);
  }

  async checkHealth(): Promise<boolean> {
    return true;
  }
}
