import crypto from "node:crypto";
import type {
  CloudEventHeaders,
  EngagementSnapshot,
  OutboxEventRecord,
  SnapshotRecordedEventPayload,
} from "../../domain/types.js";

export const ANALYTICS_SNAPSHOT_TOPIC = "den.analytics.snapshot.recorded.v1" as const;
export const ANALYTICS_EVENT_SOURCE = "/den/den-engagement-analytics" as const;

export function buildSnapshotRecordedOutboxEvent(input: {
  snapshot: EngagementSnapshot;
  createdAt: string;
  outboxIdempotencyKey: string;
}): OutboxEventRecord {
  const eventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const payload: SnapshotRecordedEventPayload = {
    snapshotId: input.snapshot.snapshotId,
    jobId: input.snapshot.jobId,
    publicationId: input.snapshot.publicationId,
    platform: input.snapshot.platform,
    platformPostId: input.snapshot.platformPostId,
    contentType: input.snapshot.contentType,
    locale: input.snapshot.locale,
    topicKey: input.snapshot.topicKey,
    cohortWeek: input.snapshot.cohortWeek,
    mode: input.snapshot.mode,
    metrics: input.snapshot.metrics,
    officialApiGapNote: input.snapshot.officialApiGapNote,
    sourceApi: input.snapshot.sourceApi,
    externalApiCalled: input.snapshot.externalApiCalled,
    mandateId: input.snapshot.mandateId,
    collectedAt: input.snapshot.collectedAt,
  };

  const headers: CloudEventHeaders = {
    ce_id: eventId,
    ce_type: ANALYTICS_SNAPSHOT_TOPIC,
    ce_specversion: "1.0",
    ce_source: ANALYTICS_EVENT_SOURCE,
    ce_time: input.snapshot.collectedAt,
    traceparent: input.snapshot.traceparent,
    mandateid: input.snapshot.mandateId,
  };

  return {
    eventId,
    topic: ANALYTICS_SNAPSHOT_TOPIC,
    eventKey: input.snapshot.publicationId,
    aggregateId: input.snapshot.jobId,
    payload,
    headers,
    idempotencyKey: input.outboxIdempotencyKey,
    status: "PENDING",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: input.createdAt,
    dispatchedAt: null,
    lastError: null,
    createdAt: input.createdAt,
  };
}
