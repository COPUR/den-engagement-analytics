import { describe, expect, it } from "vitest";
import {
  buildCohortSummary,
  buildPlatformSummary,
  buildPublicationReport,
  calculateEngagementRate,
} from "../src/domain/cohortCalculator.js";
import {
  channelEnableConfirmationPhrase,
  computeIsoWeekCohort,
  ensureGapNoteCompleteness,
  getOfficialApiSpec,
  isPlatform,
  listOfficialApiSpecs,
} from "../src/domain/officialApiMatrix.js";
import {
  generateTraceparent,
  isValidTraceparent,
  normalizeOrGenerateTraceparent,
} from "../src/domain/traceparent.js";
import type { EngagementSnapshot } from "../src/domain/types.js";

function makeSnapshot(overrides: Partial<EngagementSnapshot>): EngagementSnapshot {
  return {
    snapshotId: "snap_1",
    jobId: "job_1",
    publicationId: "pub_weekly_1",
    platform: "youtube",
    platformPostId: "yt_vid_1",
    cohortWeek: "2026-W49",
    contentType: "weekly_video",
    locale: "global",
    topicKey: "ev-batteries",
    mode: "live",
    metrics: {
      views: 1000,
      likes: 100,
      comments: 20,
      shares: null,
      reach: null,
    },
    officialApiGapNote: "YouTube Data API v3 omits shares and reach.",
    sourceApi: "YouTube Data API v3",
    externalApiCalled: true,
    idempotencyKey: "idem-key-0001",
    mandateId: "mandate-den68",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    collectedAt: "2026-12-05T10:00:00.000Z",
    ...overrides,
  };
}

describe("Domain: Traceparent, Official API Matrix & Cohort Calculations", () => {
  it("validates and generates non-zero W3C traceparent headers", () => {
    const generated = generateTraceparent();
    expect(isValidTraceparent(generated)).toBe(true);
    expect(normalizeOrGenerateTraceparent(undefined)).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(normalizeOrGenerateTraceparent("00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01")).toBe(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );

    expect(isValidTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBe(false);
    expect(isValidTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01")).toBe(false);
    expect(isValidTraceparent(null)).toBe(false);
    expect(() => normalizeOrGenerateTraceparent("invalid-traceparent")).toThrow();
  });

  it("enforces official API specs, confirmation phrases, ISO cohort weeks, and gap-note invariants", () => {
    expect(listOfficialApiSpecs().map((s) => s.platform)).toEqual(["youtube", "x", "tiktok", "instagram"]);
    expect(isPlatform("youtube")).toBe(true);
    expect(isPlatform("mastodon")).toBe(false);
    expect(getOfficialApiSpec("x").officialApiBaseUrl).toBe("https://api.x.com/2");
    expect(channelEnableConfirmationPhrase("tiktok", " den-tiktok ")).toBe("ENABLE_CHANNEL|TIKTOK|den-tiktok");
    expect(computeIsoWeekCohort("2026-12-05T10:00:00.000Z")).toBe("2026-W49");
    expect(() => computeIsoWeekCohort("not-a-date")).toThrow();

    const gapFilled = ensureGapNoteCompleteness(
      "tiktok",
      { views: 500, likes: 50, comments: 5, shares: 10, reach: null },
      null,
    );
    expect(gapFilled).toContain("reach");
    expect(gapFilled).toContain("TikTok API v2");

    expect(
      ensureGapNoteCompleteness(
        "instagram",
        { views: 500, likes: 50, comments: 5, shares: 10, reach: 420 },
        null,
      ),
    ).toBeNull();
  });

  it("computes engagement rate, per-platform summary, publication report, and cohort growth deltas", () => {
    expect(calculateEngagementRate({ views: 0, likes: 10, comments: 0, shares: 0, reach: 0 })).toBe(0);

    const snaps: EngagementSnapshot[] = [
      makeSnapshot({
        snapshotId: "snap_yt_t0",
        jobId: "job_yt_1",
        platform: "youtube",
        metrics: { views: 1000, likes: 50, comments: 10, shares: null, reach: null },
        collectedAt: "2026-12-05T08:00:00.000Z",
      }),
      makeSnapshot({
        snapshotId: "snap_yt_t1",
        jobId: "job_yt_1",
        platform: "youtube",
        metrics: { views: 1500, likes: 90, comments: 15, shares: null, reach: null },
        collectedAt: "2026-12-05T12:00:00.000Z",
      }),
      makeSnapshot({
        snapshotId: "snap_ig_t0",
        jobId: "job_ig_1",
        platform: "instagram",
        platformPostId: "ig_media_1",
        contentType: "short",
        locale: "tr",
        topicKey: "tr-tariffs",
        cohortWeek: "2026-W50",
        mode: "dry_run",
        metrics: { views: 0, likes: 0, comments: 0, shares: 0, reach: 0 },
        officialApiGapNote: "Dry-run mode.",
        sourceApi: "Instagram Graph API v21.0 (dry-run)",
        externalApiCalled: false,
        collectedAt: "2026-12-08T10:00:00.000Z",
      }),
    ];

    const platformSummary = buildPlatformSummary(snaps);
    const yt = platformSummary.find((p) => p.platform === "youtube")!;
    expect(yt.publicationCount).toBe(1);
    expect(yt.snapshotCount).toBe(2);
    expect(yt.liveSnapshotCount).toBe(2);
    expect(yt.totals.views).toBe(1500);
    expect(yt.missingMetricCounts.shares).toBe(1);
    expect(yt.missingMetricCounts.reach).toBe(1);
    expect(yt.engagementRate).toBe(0.07);

    const weeklyCohorts = buildCohortSummary(snaps, "week");
    expect(weeklyCohorts).toHaveLength(2);
    expect(weeklyCohorts[0]?.cohortKey).toBe("2026-W49");
    expect(weeklyCohorts[0]?.viewsDelta).toBe(500);
    expect(weeklyCohorts[0]?.viewsGrowthPct).toBe(50);
    expect(weeklyCohorts[0]?.likesDelta).toBe(40);
    expect(weeklyCohorts[1]?.cohortKey).toBe("2026-W50");
    expect(weeklyCohorts[1]?.viewsGrowthPct).toBeNull();

    expect(buildCohortSummary(snaps, "contentType").map((c) => c.cohortKey)).toEqual(["short", "weekly_video"]);
    expect(buildCohortSummary(snaps, "locale").map((c) => c.cohortKey)).toEqual(["global", "tr"]);
    expect(buildCohortSummary(snaps, "topicKey").map((c) => c.cohortKey)).toEqual(["ev-batteries", "tr-tariffs"]);

    const pubReport = buildPublicationReport("pub_weekly_1", snaps);
    expect(pubReport.platforms).toHaveLength(2);
    expect(pubReport.snapshotCount).toBe(3);
    expect(pubReport.officialApiGapNotes).toHaveLength(2);
  });
});
