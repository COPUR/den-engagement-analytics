import { z } from "zod";
import { AnalyticsError } from "../../application/errors.js";
import type {
  OfficialMetricsFetchInput,
  OfficialMetricsFetchOutput,
  PlatformMetricsClientPort,
  VaultSecretReaderPort,
} from "../../application/ports.js";
import { ensureGapNoteCompleteness, getOfficialApiSpec } from "../../domain/officialApiMatrix.js";
import type { EngagementMetrics } from "../../domain/types.js";
import { extractBearerFromTokenBundle } from "../secrets/vaultEnvSecretReader.js";

const SAFE_EXTERNAL_POST_ID = /^[A-Za-z0-9._:-]{1,256}$/;

const NonNegativeIntCoerce = z
  .union([z.number(), z.string()])
  .transform((val) => Number(val))
  .refine((val) => Number.isInteger(val) && val >= 0, "Expected non-negative integer");

const YouTubeVideosResponseSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        statistics: z
          .object({
            viewCount: NonNegativeIntCoerce.optional(),
            likeCount: NonNegativeIntCoerce.optional(),
            commentCount: NonNegativeIntCoerce.optional(),
          })
          .optional(),
      }),
    )
    .default([]),
});

const XMetricGroupSchema = z
  .object({
    impression_count: NonNegativeIntCoerce.optional(),
    like_count: NonNegativeIntCoerce.optional(),
    reply_count: NonNegativeIntCoerce.optional(),
    retweet_count: NonNegativeIntCoerce.optional(),
    quote_count: NonNegativeIntCoerce.optional(),
  })
  .optional();

const XTweetResponseSchema = z.object({
  data: z
    .object({
      id: z.string(),
      public_metrics: XMetricGroupSchema,
      non_public_metrics: XMetricGroupSchema,
      organic_metrics: XMetricGroupSchema,
    })
    .optional(),
});

const TikTokVideoQueryResponseSchema = z.object({
  data: z
    .object({
      videos: z
        .array(
          z.object({
            id: z.string(),
            view_count: NonNegativeIntCoerce.optional(),
            like_count: NonNegativeIntCoerce.optional(),
            comment_count: NonNegativeIntCoerce.optional(),
            share_count: NonNegativeIntCoerce.optional(),
          }),
        )
        .default([]),
    })
    .optional(),
});

const InstagramMediaResponseSchema = z.object({
  id: z.string(),
  like_count: NonNegativeIntCoerce.optional(),
  comments_count: NonNegativeIntCoerce.optional(),
});

const InstagramInsightsResponseSchema = z.object({
  data: z
    .array(
      z.object({
        name: z.string(),
        values: z
          .array(
            z.object({
              value: NonNegativeIntCoerce.optional(),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});

export class OfficialPlatformMetricsClient implements PlatformMetricsClientPort {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly secretReader: VaultSecretReaderPort,
    fetchImpl?: typeof fetch,
  ) {
    this.fetchImpl = fetchImpl ?? fetch;
  }

  async fetchOfficialMetrics(input: OfficialMetricsFetchInput): Promise<OfficialMetricsFetchOutput> {
    if (!SAFE_EXTERNAL_POST_ID.test(input.platformPostId)) {
      throw new AnalyticsError(
        "platformPostId contains unsafe characters for official API path lookup.",
        400,
        "invalid_platform_post_id",
      );
    }

    switch (input.platform) {
      case "youtube":
        return this.fetchYouTubeDataV3(input.platformPostId, input.traceparent);
      case "x":
        return this.fetchXApiV2(input.platformPostId, input.traceparent);
      case "tiktok":
        return this.fetchTikTokApiV2(input.platformPostId, input.traceparent);
      case "instagram":
        return this.fetchInstagramGraph(input.platformPostId, input.traceparent);
    }
  }

  private async requireSecret(key: string): Promise<string> {
    const val = await this.secretReader.readSecret(key);
    if (!val) {
      throw new AnalyticsError(
        `Missing required vault/env secret '${key}'.`,
        409,
        "channel_credentials_missing",
      );
    }
    return val;
  }

  private async fetchJson(
    url: string,
    options: {
      method: "GET" | "POST";
      bearerToken: string;
      traceparent: string;
      body?: Record<string, unknown>;
      platformLabel: string;
    },
  ): Promise<{ ok: boolean; status: number; json: unknown }> {
    const response = await this.fetchImpl(url, {
      method: options.method,
      headers: {
        Authorization: `Bearer ${options.bearerToken}`,
        Accept: "application/json",
        traceparent: options.traceparent,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });

    const json = await response.json().catch(() => null);
    if (!response.ok) {
      return { ok: false, status: response.status, json };
    }
    return { ok: true, status: response.status, json };
  }

  private async fetchYouTubeDataV3(
    platformPostId: string,
    traceparent: string,
  ): Promise<OfficialMetricsFetchOutput> {
    const [token] = await Promise.all([
      this.requireSecret("YOUTUBE_OAUTH_TOKEN"),
      this.requireSecret("YOUTUBE_CHANNEL_ID"),
    ]);
    const spec = getOfficialApiSpec("youtube");
    const url = `${spec.officialApiBaseUrl}/videos?part=statistics&id=${encodeURIComponent(platformPostId)}`;
    const res = await this.fetchJson(url, {
      method: "GET",
      bearerToken: token,
      traceparent,
      platformLabel: spec.officialApiName,
    });
    if (!res.ok) {
      throw new AnalyticsError(
        `YouTube Data API v3 returned HTTP ${res.status}.`,
        502,
        "upstream_official_api_error",
      );
    }

    const parsed = YouTubeVideosResponseSchema.safeParse(res.json);
    const stats = parsed.success ? parsed.data.items[0]?.statistics : undefined;
    if (!stats) {
      throw new AnalyticsError(
        `YouTube Data API v3 returned no video statistics for id '${platformPostId}'.`,
        404,
        "upstream_post_not_found",
      );
    }

    const metrics: EngagementMetrics = {
      views: stats.viewCount ?? null,
      likes: stats.likeCount ?? null,
      comments: stats.commentCount ?? null,
      shares: null,
      reach: null,
    };

    return {
      metrics,
      officialApiGapNote: ensureGapNoteCompleteness("youtube", metrics, spec.defaultOfficialApiGapNote),
      sourceApi: spec.officialApiName,
    };
  }

  private async fetchXApiV2(platformPostId: string, traceparent: string): Promise<OfficialMetricsFetchOutput> {
    const rawBundle = await this.requireSecret("TWITTER_OAUTH2_TOKEN_BUNDLE");
    let token: string;
    try {
      token = extractBearerFromTokenBundle(rawBundle);
    } catch {
      throw new AnalyticsError(
        "TWITTER_OAUTH2_TOKEN_BUNDLE JSON is missing access_token.",
        409,
        "channel_credentials_missing",
      );
    }

    const spec = getOfficialApiSpec("x");
    const url = `${spec.officialApiBaseUrl}/tweets/${encodeURIComponent(platformPostId)}?tweet.fields=public_metrics,non_public_metrics,organic_metrics`;
    const res = await this.fetchJson(url, {
      method: "GET",
      bearerToken: token,
      traceparent,
      platformLabel: spec.officialApiName,
    });
    if (!res.ok) {
      throw new AnalyticsError(
        `X API v2 returned HTTP ${res.status}.`,
        502,
        "upstream_official_api_error",
      );
    }

    const parsed = XTweetResponseSchema.safeParse(res.json);
    const tweet = parsed.success ? parsed.data.data : undefined;
    if (!tweet) {
      throw new AnalyticsError(
        `X API v2 returned no tweet metrics for id '${platformPostId}'.`,
        404,
        "upstream_post_not_found",
      );
    }

    const pub = tweet.public_metrics;
    const nonPub = tweet.non_public_metrics;
    const organic = tweet.organic_metrics;

    const views =
      nonPub?.impression_count ?? organic?.impression_count ?? pub?.impression_count ?? null;
    const likes = organic?.like_count ?? pub?.like_count ?? null;
    const comments = organic?.reply_count ?? pub?.reply_count ?? null;
    const retweetCount = organic?.retweet_count ?? pub?.retweet_count;
    const quoteCount = pub?.quote_count ?? 0;
    const shares = retweetCount !== undefined ? retweetCount + quoteCount : null;

    const metrics: EngagementMetrics = {
      views,
      likes,
      comments,
      shares,
      reach: null,
    };

    return {
      metrics,
      officialApiGapNote: ensureGapNoteCompleteness("x", metrics, spec.defaultOfficialApiGapNote),
      sourceApi: spec.officialApiName,
    };
  }

  private async fetchTikTokApiV2(
    platformPostId: string,
    traceparent: string,
  ): Promise<OfficialMetricsFetchOutput> {
    const [token] = await Promise.all([
      this.requireSecret("TIKTOK_ACCESS_TOKEN"),
      this.requireSecret("TIKTOK_OPEN_ID"),
    ]);
    const spec = getOfficialApiSpec("tiktok");
    const url = `${spec.officialApiBaseUrl}/video/query/?fields=id,view_count,like_count,comment_count,share_count`;
    const res = await this.fetchJson(url, {
      method: "POST",
      bearerToken: token,
      traceparent,
      body: { filters: { video_ids: [platformPostId] } },
      platformLabel: spec.officialApiName,
    });
    if (!res.ok) {
      throw new AnalyticsError(
        `TikTok API v2 returned HTTP ${res.status}.`,
        502,
        "upstream_official_api_error",
      );
    }

    const parsed = TikTokVideoQueryResponseSchema.safeParse(res.json);
    const video = parsed.success ? parsed.data.data?.videos[0] : undefined;
    if (!video) {
      throw new AnalyticsError(
        `TikTok API v2 returned no video metrics for id '${platformPostId}'.`,
        404,
        "upstream_post_not_found",
      );
    }

    const metrics: EngagementMetrics = {
      views: video.view_count ?? null,
      likes: video.like_count ?? null,
      comments: video.comment_count ?? null,
      shares: video.share_count ?? null,
      reach: null,
    };

    return {
      metrics,
      officialApiGapNote: ensureGapNoteCompleteness("tiktok", metrics, spec.defaultOfficialApiGapNote),
      sourceApi: spec.officialApiName,
    };
  }

  private async fetchInstagramGraph(
    platformPostId: string,
    traceparent: string,
  ): Promise<OfficialMetricsFetchOutput> {
    const [token] = await Promise.all([
      this.requireSecret("INSTAGRAM_ACCESS_TOKEN"),
      this.requireSecret("INSTAGRAM_ACCOUNT_ID"),
    ]);
    const spec = getOfficialApiSpec("instagram");
    const mediaUrl = `${spec.officialApiBaseUrl}/${encodeURIComponent(platformPostId)}?fields=id,like_count,comments_count`;
    const mediaRes = await this.fetchJson(mediaUrl, {
      method: "GET",
      bearerToken: token,
      traceparent,
      platformLabel: spec.officialApiName,
    });
    if (!mediaRes.ok) {
      throw new AnalyticsError(
        `Instagram Graph API v21.0 returned HTTP ${mediaRes.status}.`,
        502,
        "upstream_official_api_error",
      );
    }

    const mediaParsed = InstagramMediaResponseSchema.safeParse(mediaRes.json);
    if (!mediaParsed.success) {
      throw new AnalyticsError(
        `Instagram Graph API v21.0 returned invalid media payload for id '${platformPostId}'.`,
        502,
        "upstream_official_api_error",
      );
    }

    const insightsUrl = `${spec.officialApiBaseUrl}/${encodeURIComponent(platformPostId)}/insights?metric=views,reach,shares`;
    const insightsRes = await this.fetchJson(insightsUrl, {
      method: "GET",
      bearerToken: token,
      traceparent,
      platformLabel: spec.officialApiName,
    });

    let views: number | null = null;
    let reach: number | null = null;
    let shares: number | null = null;
    let insightsGapNote: string | null = null;

    if (insightsRes.ok) {
      const insightsParsed = InstagramInsightsResponseSchema.safeParse(insightsRes.json);
      if (insightsParsed.success) {
        for (const metricEntry of insightsParsed.data.data) {
          const val = metricEntry.values[0]?.value ?? null;
          if (metricEntry.name === "views") views = val;
          if (metricEntry.name === "reach") reach = val;
          if (metricEntry.name === "shares") shares = val;
        }
      }
    } else {
      insightsGapNote = `Instagram Graph API v21.0 /insights returned HTTP ${insightsRes.status}; views, reach, and shares require a Business/Creator account with instagram_manage_insights permission.`;
    }

    const metrics: EngagementMetrics = {
      views,
      likes: mediaParsed.data.like_count ?? null,
      comments: mediaParsed.data.comments_count ?? null,
      shares,
      reach,
    };

    return {
      metrics,
      officialApiGapNote: ensureGapNoteCompleteness("instagram", metrics, insightsGapNote),
      sourceApi: spec.officialApiName,
    };
  }
}
