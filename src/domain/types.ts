export const PLATFORMS = ["youtube", "x", "tiktok", "instagram"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const CONTENT_TYPES = ["weekly_video", "short", "article", "newsletter"] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export const NEWS_LOCALES = ["tr", "global"] as const;
export type NewsLocale = (typeof NEWS_LOCALES)[number];

export const COLLECTION_MODES = ["dry_run", "live"] as const;
export type CollectionMode = (typeof COLLECTION_MODES)[number];

export const JOB_STATUSES = ["dry_run_recorded", "collected", "partial_metrics"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const COHORT_GROUP_BYS = ["week", "contentType", "locale", "topicKey"] as const;
export type CohortGroupBy = (typeof COHORT_GROUP_BYS)[number];

export const METRIC_NAMES = ["views", "likes", "comments", "shares", "reach"] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

export type EngagementMetrics = {
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  reach: number | null;
};

export type OfficialApiCapabilitySpec = {
  platform: Platform;
  officialApiName: string;
  officialApiBaseUrl: string;
  requiredVaultEnvKeys: readonly string[];
  supportedMetrics: readonly MetricName[];
  defaultOfficialApiGapNote: string | null;
};

export type StoredChannelSwitch = {
  platform: Platform;
  enabled: boolean;
  dryRun: boolean;
  accountLabel: string | null;
  updatedBy: string | null;
  mandateId: string | null;
  updatedAt: string;
};

export type ChannelSwitchState = StoredChannelSwitch & {
  officialApiName: string;
  officialApiBaseUrl: string;
  accountConnected: boolean;
  requiredVaultEnvKeys: readonly string[];
  supportedMetrics: readonly MetricName[];
  defaultOfficialApiGapNote: string | null;
};

export type CollectionJob = {
  jobId: string;
  publicationId: string;
  platform: Platform;
  platformPostId: string;
  contentType: ContentType;
  locale: NewsLocale;
  topicKey: string;
  cohortWeek: string;
  publishedAt: string;
  status: JobStatus;
  attemptCount: number;
  lastCollectedAt: string;
  lastGapNote: string | null;
  mandateId: string;
  createdAt: string;
  updatedAt: string;
};

export type EngagementSnapshot = {
  snapshotId: string;
  jobId: string;
  publicationId: string;
  platform: Platform;
  platformPostId: string;
  cohortWeek: string;
  contentType: ContentType;
  locale: NewsLocale;
  topicKey: string;
  mode: CollectionMode;
  metrics: EngagementMetrics;
  officialApiGapNote: string | null;
  sourceApi: string;
  externalApiCalled: boolean;
  idempotencyKey: string;
  mandateId: string;
  traceparent: string;
  collectedAt: string;
};

export type CollectionExecutionResult = {
  job: CollectionJob;
  snapshot: EngagementSnapshot;
  externalApiCalled: boolean;
  idempotentReplay: boolean;
};

export type IdempotencyScope = "switch_channel" | "collect_engagement" | "relay_outbox";

export type IdempotencyReceipt = {
  scope: IdempotencyScope;
  idempotencyKey: string;
  requestHash: string;
  statusCode: number;
  response: unknown;
  createdAt: string;
  expiresAt: string;
};

export type OutboxEventStatus = "PENDING" | "DISPATCHED" | "FAILED" | "DEAD_LETTER";

export type CloudEventHeaders = {
  ce_id: string;
  ce_type: "den.analytics.snapshot.recorded.v1";
  ce_specversion: "1.0";
  ce_source: "/den/den-engagement-analytics";
  ce_time: string;
  traceparent: string;
  mandateid: string;
};

export type SnapshotRecordedEventPayload = {
  snapshotId: string;
  jobId: string;
  publicationId: string;
  platform: Platform;
  platformPostId: string;
  contentType: ContentType;
  locale: NewsLocale;
  topicKey: string;
  cohortWeek: string;
  mode: CollectionMode;
  metrics: EngagementMetrics;
  officialApiGapNote: string | null;
  sourceApi: string;
  externalApiCalled: boolean;
  mandateId: string;
  collectedAt: string;
};

export type OutboxEventRecord = {
  eventId: string;
  topic: "den.analytics.snapshot.recorded.v1";
  eventKey: string;
  aggregateId: string;
  payload: SnapshotRecordedEventPayload;
  headers: CloudEventHeaders;
  idempotencyKey: string;
  status: OutboxEventStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  dispatchedAt: string | null;
  lastError: string | null;
  createdAt: string;
};

export type MissingMetricCounts = {
  views: number;
  likes: number;
  comments: number;
  shares: number;
  reach: number;
};

export type PlatformSummaryItem = {
  platform: Platform;
  publicationCount: number;
  snapshotCount: number;
  dryRunSnapshotCount: number;
  liveSnapshotCount: number;
  totals: EngagementMetrics;
  engagementRate: number;
  gapNoteCount: number;
  missingMetricCounts: MissingMetricCounts;
};

export type CohortSummaryItem = {
  cohortKey: string;
  groupBy: CohortGroupBy;
  publicationCount: number;
  snapshotCount: number;
  platforms: Platform[];
  totals: EngagementMetrics;
  engagementRate: number;
  viewsDelta: number;
  viewsGrowthPct: number | null;
  likesDelta: number;
  commentsDelta: number;
  sharesDelta: number;
  reachDelta: number;
};

export type PublicationEngagementReport = {
  publicationId: string;
  platforms: EngagementSnapshot[];
  totals: EngagementMetrics;
  engagementRate: number;
  snapshotCount: number;
  officialApiGapNotes: Array<{ platform: Platform; note: string }>;
  history: EngagementSnapshot[];
};
