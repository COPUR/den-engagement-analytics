import {
  METRIC_NAMES,
  PLATFORMS,
  type EngagementMetrics,
  type OfficialApiCapabilitySpec,
  type Platform,
} from "./types.js";

const OFFICIAL_API_MATRIX: Record<Platform, OfficialApiCapabilitySpec> = {
  youtube: {
    platform: "youtube",
    officialApiName: "YouTube Data API v3",
    officialApiBaseUrl: "https://www.googleapis.com/youtube/v3",
    requiredVaultEnvKeys: ["YOUTUBE_OAUTH_TOKEN", "YOUTUBE_CHANNEL_ID"],
    supportedMetrics: ["views", "likes", "comments"],
    defaultOfficialApiGapNote:
      "YouTube Data API v3 (/videos?part=statistics) exposes viewCount, likeCount, and commentCount; shares and unique reach are omitted by /videos and require YouTube Analytics API v2 (yt-analytics.readonly scope).",
  },
  x: {
    platform: "x",
    officialApiName: "X API v2",
    officialApiBaseUrl: "https://api.x.com/2",
    requiredVaultEnvKeys: ["TWITTER_OAUTH2_TOKEN_BUNDLE"],
    supportedMetrics: ["views", "likes", "comments", "shares"],
    defaultOfficialApiGapNote:
      "X API v2 public_metrics exposes impression_count (views), like_count, reply_count, and retweet_count+quote_count (shares); deduplicated unique reach is not exposed by X API v2, and non_public_metrics require OAuth 2.0 user-context Basic+ access (DEN-63).",
  },
  tiktok: {
    platform: "tiktok",
    officialApiName: "TikTok API v2",
    officialApiBaseUrl: "https://open.tiktokapis.com/v2",
    requiredVaultEnvKeys: ["TIKTOK_ACCESS_TOKEN", "TIKTOK_OPEN_ID"],
    supportedMetrics: ["views", "likes", "comments", "shares"],
    defaultOfficialApiGapNote:
      "TikTok Display API v2 (/v2/video/query/) exposes view_count, like_count, comment_count, and share_count; unique reach is omitted from Display API v2 and requires TikTok Business / Creator Insights permissions.",
  },
  instagram: {
    platform: "instagram",
    officialApiName: "Instagram Graph API v21.0",
    officialApiBaseUrl: "https://graph.facebook.com/v21.0",
    requiredVaultEnvKeys: ["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_ACCOUNT_ID"],
    supportedMetrics: ["views", "likes", "comments", "shares", "reach"],
    defaultOfficialApiGapNote:
      "Instagram Graph API v21.0 provides views, reach, likes, comments, and shares for Business/Creator accounts with instagram_manage_insights permission; restricted metrics are reported as null with an official API gap note.",
  },
};

export function isPlatform(raw: unknown): raw is Platform {
  return typeof raw === "string" && PLATFORMS.includes(raw as Platform);
}

export function getOfficialApiSpec(platform: Platform): OfficialApiCapabilitySpec {
  return OFFICIAL_API_MATRIX[platform];
}

export function listOfficialApiSpecs(): OfficialApiCapabilitySpec[] {
  return PLATFORMS.map((platform) => OFFICIAL_API_MATRIX[platform]);
}

export function channelEnableConfirmationPhrase(platform: Platform, accountLabel: string): string {
  return `ENABLE_CHANNEL|${platform.toUpperCase()}|${accountLabel.trim()}`;
}

export function missingMetricsForSnapshot(metrics: EngagementMetrics): Array<(typeof METRIC_NAMES)[number]> {
  return METRIC_NAMES.filter((name) => metrics[name] === null);
}

export function ensureGapNoteCompleteness(
  platform: Platform,
  metrics: EngagementMetrics,
  candidateGapNote: string | null,
): string | null {
  const missing = missingMetricsForSnapshot(metrics);
  const trimmed = candidateGapNote?.trim() || null;
  if (missing.length === 0) {
    return trimmed;
  }
  const spec = getOfficialApiSpec(platform);
  if (trimmed) {
    return trimmed;
  }
  return `${spec.officialApiName} omitted [${missing.join(", ")}]: ${spec.defaultOfficialApiGapNote ?? "Metric unavailable on official endpoint."}`;
}

export function computeIsoWeekCohort(isoDateTime: string): string {
  const parsed = new Date(isoDateTime);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid publishedAt timestamp for cohort week: ${isoDateTime}`);
  }
  const utc = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}
