import { describe, expect, it, vi } from "vitest";
import { OfficialPlatformMetricsClient } from "../src/infrastructure/platforms/officialPlatformClients.js";
import { VaultEnvSecretReader } from "../src/infrastructure/secrets/vaultEnvSecretReader.js";

const VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Official Social Platform Clients (zero scraping)", () => {
  it("fetches YouTube Data API v3 metrics and records explicit shares/reach officialApiGapNote", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        items: [{ id: "yt123", statistics: { viewCount: "4200", likeCount: "310", commentCount: "45" } }],
      }),
    );
    const client = new OfficialPlatformMetricsClient(
      new VaultEnvSecretReader({
        YOUTUBE_OAUTH_TOKEN: "yt-token-123",
        YOUTUBE_CHANNEL_ID: "UC_DEN_EV",
      }),
      fetchMock,
    );

    const out = await client.fetchOfficialMetrics({
      platform: "youtube",
      platformPostId: "yt123",
      traceparent: VALID_TRACEPARENT,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe("https://www.googleapis.com/youtube/v3/videos?part=statistics&id=yt123");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer yt-token-123");
    expect(out.metrics).toEqual({
      views: 4200,
      likes: 310,
      comments: 45,
      shares: null,
      reach: null,
    });
    expect(out.officialApiGapNote).toContain("YouTube Data API v3");
    expect(out.sourceApi).toBe("YouTube Data API v3");
  });

  it("fetches X API v2 metrics with token bundle/raw bearer parsing and handles non-public/free-tier/error paths", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            id: "189001",
            public_metrics: {
              impression_count: 8500,
              like_count: 240,
              reply_count: 19,
              retweet_count: 41,
              quote_count: 7,
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            id: "189002",
            public_metrics: {
              like_count: 12,
              reply_count: 1,
              retweet_count: 2,
              quote_count: 0,
            },
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: "rate_limited" }, 429))
      .mockResolvedValueOnce(jsonResponse({}, 200));

    const client = new OfficialPlatformMetricsClient(
      new VaultEnvSecretReader({
        TWITTER_OAUTH2_TOKEN_BUNDLE: JSON.stringify({ accessToken: "x-oauth-bearer" }),
      }),
      fetchMock,
    );

    const out = await client.fetchOfficialMetrics({
      platform: "x",
      platformPostId: "189001",
      traceparent: VALID_TRACEPARENT,
    });
    expect(out.metrics).toEqual({
      views: 8500,
      likes: 240,
      comments: 19,
      shares: 48,
      reach: null,
    });

    const freeTierOut = await client.fetchOfficialMetrics({
      platform: "x",
      platformPostId: "189002",
      traceparent: VALID_TRACEPARENT,
    });
    expect(freeTierOut.metrics.views).toBeNull();
    expect(freeTierOut.officialApiGapNote).toBeTruthy();

    await expect(
      client.fetchOfficialMetrics({ platform: "x", platformPostId: "189003", traceparent: VALID_TRACEPARENT }),
    ).rejects.toMatchObject({ statusCode: 502, code: "upstream_official_api_error" });

    await expect(
      client.fetchOfficialMetrics({ platform: "x", platformPostId: "189004", traceparent: VALID_TRACEPARENT }),
    ).rejects.toMatchObject({ statusCode: 404, code: "upstream_post_not_found" });

    const rawTokenClient = new OfficialPlatformMetricsClient(
      new VaultEnvSecretReader({ TWITTER_OAUTH2_TOKEN_BUNDLE: "plain-raw-token" }),
      vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ data: { id: "tw9", public_metrics: {} } })),
    );
    const emptyMetrics = await rawTokenClient.fetchOfficialMetrics({
      platform: "x",
      platformPostId: "tw9",
      traceparent: VALID_TRACEPARENT,
    });
    expect(emptyMetrics.metrics).toEqual({ views: null, likes: null, comments: null, shares: null, reach: null });
  });

  it("fetches TikTok API v2 metrics via POST /v2/video/query/ and sets explicit reach gap note", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        data: {
          videos: [
            {
              id: "tt_9988",
              view_count: 12300,
              like_count: 910,
              comment_count: 64,
              share_count: 133,
            },
          ],
        },
      }),
    );

    const client = new OfficialPlatformMetricsClient(
      new VaultEnvSecretReader({
        TIKTOK_ACCESS_TOKEN: "tt-token",
        TIKTOK_OPEN_ID: "open_ev_tr",
      }),
      fetchMock,
    );

    const out = await client.fetchOfficialMetrics({
      platform: "tiktok",
      platformPostId: "tt_9988",
      traceparent: VALID_TRACEPARENT,
    });

    expect(fetchMock.mock.calls[0]![1]?.method).toBe("POST");
    expect(out.metrics).toEqual({
      views: 12300,
      likes: 910,
      comments: 64,
      shares: 133,
      reach: null,
    });
    expect(out.officialApiGapNote).toContain("Display API v2");
  });

  it("fetches Instagram Graph API v21.0 full insights, partial insights, invalid payload, and permission-denied degradation", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: "ig_555", like_count: 410, comments_count: 33 }))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            { name: "views", values: [{ value: 6400 }] },
            { name: "reach", values: [{ value: 5100 }] },
            { name: "shares", values: [{ value: 78 }] },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: "ig_556", like_count: 55, comments_count: 4 }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: "Permission denied" } }, 403))
      .mockResolvedValueOnce(jsonResponse({ invalid: true }, 200));

    const client = new OfficialPlatformMetricsClient(
      new VaultEnvSecretReader({
        INSTAGRAM_ACCESS_TOKEN: "ig-token",
        INSTAGRAM_ACCOUNT_ID: "17841400001",
      }),
      fetchMock,
    );

    const fullOut = await client.fetchOfficialMetrics({
      platform: "instagram",
      platformPostId: "ig_555",
      traceparent: VALID_TRACEPARENT,
    });
    expect(fullOut.metrics).toEqual({
      views: 6400,
      likes: 410,
      comments: 33,
      shares: 78,
      reach: 5100,
    });
    expect(fullOut.officialApiGapNote).toBeNull();

    const partialOut = await client.fetchOfficialMetrics({
      platform: "instagram",
      platformPostId: "ig_556",
      traceparent: VALID_TRACEPARENT,
    });
    expect(partialOut.metrics).toEqual({
      views: null,
      likes: 55,
      comments: 4,
      shares: null,
      reach: null,
    });
    expect(partialOut.officialApiGapNote).toContain("instagram_manage_insights");

    await expect(
      client.fetchOfficialMetrics({
        platform: "instagram",
        platformPostId: "ig_bad",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 502, code: "upstream_official_api_error" });
  });

  it("rejects unsafe post IDs, missing secrets, 404 upstream payloads, and 5xx upstream errors", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "rate_limited" }, 429))
      .mockResolvedValueOnce(jsonResponse({ items: [] }, 200))
      .mockResolvedValueOnce(jsonResponse({ error: "bad_gateway" }, 502))
      .mockResolvedValueOnce(jsonResponse({ data: { videos: [] } }, 200))
      .mockResolvedValueOnce(jsonResponse({ error: "ig_down" }, 500));

    const emptyClient = new OfficialPlatformMetricsClient(new VaultEnvSecretReader({}), fetchMock);
    await expect(
      emptyClient.fetchOfficialMetrics({ platform: "youtube", platformPostId: "yt1", traceparent: VALID_TRACEPARENT }),
    ).rejects.toMatchObject({ statusCode: 409, code: "channel_credentials_missing" });
    await expect(
      emptyClient.fetchOfficialMetrics({ platform: "tiktok", platformPostId: "tt1", traceparent: VALID_TRACEPARENT }),
    ).rejects.toMatchObject({ statusCode: 409, code: "channel_credentials_missing" });
    await expect(
      emptyClient.fetchOfficialMetrics({ platform: "instagram", platformPostId: "ig1", traceparent: VALID_TRACEPARENT }),
    ).rejects.toMatchObject({ statusCode: 409, code: "channel_credentials_missing" });

    const client = new OfficialPlatformMetricsClient(
      new VaultEnvSecretReader({
        YOUTUBE_OAUTH_TOKEN: "yt",
        YOUTUBE_CHANNEL_ID: "ch",
        TWITTER_OAUTH2_TOKEN_BUNDLE: JSON.stringify({ not_access: "oops" }),
        TIKTOK_ACCESS_TOKEN: "tt",
        TIKTOK_OPEN_ID: "open",
        INSTAGRAM_ACCESS_TOKEN: "ig",
        INSTAGRAM_ACCOUNT_ID: "acc",
      }),
      fetchMock,
    );

    await expect(
      client.fetchOfficialMetrics({
        platform: "youtube",
        platformPostId: "../evil?x=1",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_platform_post_id" });

    await expect(
      client.fetchOfficialMetrics({
        platform: "x",
        platformPostId: "tweet1",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "channel_credentials_missing" });

    await expect(
      client.fetchOfficialMetrics({
        platform: "youtube",
        platformPostId: "yt1",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 502, code: "upstream_official_api_error" });

    await expect(
      client.fetchOfficialMetrics({
        platform: "youtube",
        platformPostId: "yt_missing",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "upstream_post_not_found" });

    await expect(
      client.fetchOfficialMetrics({
        platform: "tiktok",
        platformPostId: "tt_err",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 502, code: "upstream_official_api_error" });

    await expect(
      client.fetchOfficialMetrics({
        platform: "tiktok",
        platformPostId: "tt_missing",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "upstream_post_not_found" });

    await expect(
      client.fetchOfficialMetrics({
        platform: "instagram",
        platformPostId: "ig_err",
        traceparent: VALID_TRACEPARENT,
      }),
    ).rejects.toMatchObject({ statusCode: 502, code: "upstream_official_api_error" });
  });
});
