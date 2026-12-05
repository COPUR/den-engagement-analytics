import {
  METRIC_NAMES,
  PLATFORMS,
  type CohortGroupBy,
  type CohortSummaryItem,
  type EngagementMetrics,
  type EngagementSnapshot,
  type MissingMetricCounts,
  type Platform,
  type PlatformSummaryItem,
  type PublicationEngagementReport,
} from "./types.js";

function latestSnapshotsByJob(snapshots: readonly EngagementSnapshot[]): EngagementSnapshot[] {
  const latestMap = new Map<string, EngagementSnapshot>();
  for (const snapshot of snapshots) {
    const existing = latestMap.get(snapshot.jobId);
    if (!existing || snapshot.collectedAt.localeCompare(existing.collectedAt) >= 0) {
      latestMap.set(snapshot.jobId, snapshot);
    }
  }
  return [...latestMap.values()];
}

function emptyTotals(): EngagementMetrics {
  return { views: 0, likes: 0, comments: 0, shares: 0, reach: 0 };
}

function addMetrics(target: EngagementMetrics, metrics: EngagementMetrics): void {
  for (const name of METRIC_NAMES) {
    const val = metrics[name];
    if (val !== null) {
      target[name] = (target[name] ?? 0) + val;
    }
  }
}

export function calculateEngagementRate(metrics: EngagementMetrics): number {
  const views = metrics.views ?? 0;
  if (views <= 0) return 0;
  const interactions = (metrics.likes ?? 0) + (metrics.comments ?? 0) + (metrics.shares ?? 0);
  return Number((interactions / views).toFixed(4));
}

export function buildPlatformSummary(
  snapshots: readonly EngagementSnapshot[],
  filterPlatform?: Platform,
): PlatformSummaryItem[] {
  const targetPlatforms = filterPlatform ? [filterPlatform] : [...PLATFORMS];
  const latest = latestSnapshotsByJob(snapshots);

  return targetPlatforms.map((platform) => {
    const platformAll = snapshots.filter((s) => s.platform === platform);
    const platformLatest = latest.filter((s) => s.platform === platform);
    const totals = emptyTotals();
    const missingCounts: MissingMetricCounts = { views: 0, likes: 0, comments: 0, shares: 0, reach: 0 };
    const pubIds = new Set<string>();
    let gapNoteCount = 0;

    for (const snap of platformLatest) {
      pubIds.add(snap.publicationId);
      addMetrics(totals, snap.metrics);
      if (snap.officialApiGapNote) gapNoteCount += 1;
      for (const name of METRIC_NAMES) {
        if (snap.metrics[name] === null) {
          missingCounts[name] += 1;
        }
      }
    }

    return {
      platform,
      publicationCount: pubIds.size,
      snapshotCount: platformAll.length,
      dryRunSnapshotCount: platformAll.filter((s) => s.mode === "dry_run").length,
      liveSnapshotCount: platformAll.filter((s) => s.mode === "live").length,
      totals,
      engagementRate: calculateEngagementRate(totals),
      gapNoteCount,
      missingMetricCounts: missingCounts,
    };
  });
}

function resolveCohortKey(snapshot: EngagementSnapshot, groupBy: CohortGroupBy): string {
  switch (groupBy) {
    case "week":
      return snapshot.cohortWeek;
    case "contentType":
      return snapshot.contentType;
    case "locale":
      return snapshot.locale;
    case "topicKey":
      return snapshot.topicKey;
  }
}

export function buildCohortSummary(
  snapshots: readonly EngagementSnapshot[],
  groupBy: CohortGroupBy,
): CohortSummaryItem[] {
  const byCohort = new Map<string, EngagementSnapshot[]>();
  for (const snapshot of snapshots) {
    const key = resolveCohortKey(snapshot, groupBy);
    const bucket = byCohort.get(key);
    if (bucket) bucket.push(snapshot);
    else byCohort.set(key, [snapshot]);
  }

  const items: CohortSummaryItem[] = [];
  for (const [cohortKey, groupSnapshots] of byCohort.entries()) {
    const byJob = new Map<string, EngagementSnapshot[]>();
    const pubIds = new Set<string>();
    const platforms = new Set<Platform>();

    for (const snap of groupSnapshots) {
      pubIds.add(snap.publicationId);
      platforms.add(snap.platform);
      const jobSnaps = byJob.get(snap.jobId);
      if (jobSnaps) jobSnaps.push(snap);
      else byJob.set(snap.jobId, [snap]);
    }

    const totals = emptyTotals();
    const baselineTotals = emptyTotals();
    let baselineViews = 0;

    for (const jobSnaps of byJob.values()) {
      const sorted = [...jobSnaps].sort((a, b) => a.collectedAt.localeCompare(b.collectedAt));
      const first = sorted[0];
      const latest = sorted[sorted.length - 1];
      if (!first || !latest) continue;
      addMetrics(totals, latest.metrics);
      addMetrics(baselineTotals, first.metrics);
      baselineViews += first.metrics.views ?? 0;
    }

    const viewsDelta = (totals.views ?? 0) - (baselineTotals.views ?? 0);
    const viewsGrowthPct =
      baselineViews > 0 ? Number(((viewsDelta / baselineViews) * 100).toFixed(2)) : null;

    items.push({
      cohortKey,
      groupBy,
      publicationCount: pubIds.size,
      snapshotCount: groupSnapshots.length,
      platforms: [...platforms].sort(),
      totals,
      engagementRate: calculateEngagementRate(totals),
      viewsDelta,
      viewsGrowthPct,
      likesDelta: (totals.likes ?? 0) - (baselineTotals.likes ?? 0),
      commentsDelta: (totals.comments ?? 0) - (baselineTotals.comments ?? 0),
      sharesDelta: (totals.shares ?? 0) - (baselineTotals.shares ?? 0),
      reachDelta: (totals.reach ?? 0) - (baselineTotals.reach ?? 0),
    });
  }

  return items.sort((a, b) => a.cohortKey.localeCompare(b.cohortKey));
}

export function buildPublicationReport(
  publicationId: string,
  snapshots: readonly EngagementSnapshot[],
): PublicationEngagementReport {
  const orderedHistory = [...snapshots].sort((a, b) => a.collectedAt.localeCompare(b.collectedAt));
  const latestPerPlatform = latestSnapshotsByJob(orderedHistory).sort((a, b) =>
    a.platform.localeCompare(b.platform),
  );
  const totals = emptyTotals();
  const officialApiGapNotes: Array<{ platform: Platform; note: string }> = [];

  for (const snap of latestPerPlatform) {
    addMetrics(totals, snap.metrics);
    if (snap.officialApiGapNote) {
      officialApiGapNotes.push({ platform: snap.platform, note: snap.officialApiGapNote });
    }
  }

  return {
    publicationId,
    platforms: latestPerPlatform,
    totals,
    engagementRate: calculateEngagementRate(totals),
    snapshotCount: orderedHistory.length,
    officialApiGapNotes,
    history: orderedHistory,
  };
}
