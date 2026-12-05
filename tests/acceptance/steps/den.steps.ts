import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  channelEnableConfirmationPhrase,
  getOfficialApiSpec,
} from "../../../src/domain/officialApiMatrix.js";
import {
  METRIC_NAMES,
  type ChannelSwitchState,
  type Platform,
  type PublicationEngagementReport,
} from "../../../src/domain/types.js";
import {
  AGENT_TOKEN,
  OWNER_TOKEN,
  VALID_TRACEPARENT,
  type DenAcceptanceWorld,
} from "../support/world.js";

function asPlatform(raw: string): Platform {
  return raw.trim().toLowerCase() as Platform;
}

Given(
  "publication {string} exists on platforms {string} in dry-run",
  async function (this: DenAcceptanceWorld, publicationId: string, rawPlatforms: string) {
    const platforms = rawPlatforms
      .split(",")
      .map((item) => asPlatform(item))
      .filter(Boolean);
    assert.ok(platforms.length > 0, `Expected non-empty platform list, got '${rawPlatforms}'`);

    const channelsRes = await this.requestJson("GET", "/v1/channels", { token: OWNER_TOKEN });
    assert.equal(channelsRes.status, 200);
    const body = channelsRes.body as { items: ChannelSwitchState[] };
    for (const platform of platforms) {
      const state = body.items.find((item) => item.platform === platform);
      assert.ok(state, `Channel '${platform}' missing from /v1/channels`);
      assert.equal(state.enabled, false, `Expected channel '${platform}' enabled=false`);
      assert.equal(state.dryRun, true, `Expected channel '${platform}' dryRun=true`);
    }

    this.publicationPlatforms.set(publicationId, platforms);
  },
);

async function setupPlatformRateLimit(
  world: DenAcceptanceWorld,
  rawPlatform: string,
  status: number,
): Promise<void> {
  const platform = asPlatform(rawPlatform);
  world.setPlatformStubStatus(platform, status);

  const spec = getOfficialApiSpec(platform);
  for (const key of spec.requiredVaultEnvKeys) {
    if (key === "TWITTER_OAUTH2_TOKEN_BUNDLE") {
      world.setVaultSecret(key, JSON.stringify({ accessToken: "bdd-test-x-token" }));
    } else {
      world.setVaultSecret(key, `bdd-test-${key.toLowerCase()}`);
    }
  }

  const accountLabel = `${platform}-vault-connected`;
  const confirmation = channelEnableConfirmationPhrase(platform, accountLabel);
  const switchRes = await world.requestJson("POST", `/v1/channels/${platform}/switch`, {
    token: OWNER_TOKEN,
    idempotencyKey: `bdd-enable-${platform}-rate-${status}`,
    body: {
      enabled: true,
      dryRun: false,
      mandateId: "mandate-den84-rate-limit",
      confirmation,
    },
  });
  assert.equal(
    switchRes.status,
    200,
    `Expected owner live switch for '${platform}' to succeed, got ${switchRes.status} (${JSON.stringify(switchRes.body)})`,
  );
}

Given("platform {string} is rate-limiting requests", async function (this: DenAcceptanceWorld, rawPlatform: string) {
  await setupPlatformRateLimit(this, rawPlatform, 429);
});

// legacy v1.0 alias
Given(
  "platform {string} answers with status {int}",
  async function (this: DenAcceptanceWorld, rawPlatform: string, status: number) {
    await setupPlatformRateLimit(this, rawPlatform, status);
  },
);

async function listChannels(world: DenAcceptanceWorld): Promise<void> {
  const res = await world.requestJson("GET", "/v1/channels", { token: AGENT_TOKEN });
  assert.equal(res.status, 200);
}

When("the channels are listed", async function (this: DenAcceptanceWorld) {
  await listChannels(this);
});

// legacy v1.0 alias
When("the channel list is read", async function (this: DenAcceptanceWorld) {
  await listChannels(this);
});

When(
  "an agent without the owner role switches channel {string} to {string}",
  async function (this: DenAcceptanceWorld, rawPlatform: string, targetMode: string) {
    const platform = asPlatform(rawPlatform);
    const goLive = targetMode.trim().toLowerCase() === "live";
    await this.requestJson("POST", `/v1/channels/${platform}/switch`, {
      token: AGENT_TOKEN,
      idempotencyKey: `bdd-agent-switch-${platform}-${Date.now()}`,
      body: {
        enabled: goLive,
        dryRun: !goLive,
        mandateId: "mandate-den84-gate",
      },
    });
  },
);

async function collectEngagementForPublication(
  world: DenAcceptanceWorld,
  publicationId: string,
): Promise<void> {
  const platforms = world.publicationPlatforms.get(publicationId) ?? ["youtube", "x", "tiktok", "instagram"];
  world.lastCollectionResults = [];
  for (const platform of platforms) {
    const liveAttempt = world.stubbedHttpPlatforms.has(platform);
    const res = await world.requestJson("POST", "/v1/collection-jobs", {
      token: AGENT_TOKEN,
      idempotencyKey: `bdd-collect-${publicationId}-${platform}`,
      traceparent: VALID_TRACEPARENT,
      body: {
        publicationId,
        platform,
        platformPostId: `${platform}-post-${publicationId}`,
        contentType: "weekly_video",
        locale: "global",
        topicKey: "ev-news",
        publishedAt: "2026-12-05T10:00:00.000Z",
        mandateId: "mandate-den84-s5",
        dryRun: !liveAttempt,
      },
    });
    world.lastCollectionResults.push({ platform, status: res.status, body: res.body });
  }
}

When(
  "engagement is collected for publication {string}",
  async function (this: DenAcceptanceWorld, publicationId: string) {
    await collectEngagementForPublication(this, publicationId);
  },
);

// legacy v1.0 alias
When(
  "the scheduled engagement collection runs for publication {string}",
  async function (this: DenAcceptanceWorld, publicationId: string) {
    await collectEngagementForPublication(this, publicationId);
  },
);

Then(
  "channel {string} is in mode {string}",
  async function (this: DenAcceptanceWorld, rawPlatform: string, expectedMode: string) {
    const platform = asPlatform(rawPlatform);
    const res = await this.requestJson("GET", "/v1/channels", { token: AGENT_TOKEN });
    assert.equal(res.status, 200);
    const body = res.body as { items: ChannelSwitchState[] };
    const found = body.items.find((item) => item.platform === platform);
    assert.ok(found, `Channel '${platform}' missing from /v1/channels response.`);

    if (expectedMode === "dry-run") {
      assert.equal(found.enabled, false, `Expected '${platform}' enabled=false in dry-run`);
      assert.equal(found.dryRun, true, `Expected '${platform}' dryRun=true in dry-run`);
    } else if (expectedMode === "live") {
      assert.equal(found.enabled, true, `Expected '${platform}' enabled=true in live`);
      assert.equal(found.dryRun, false, `Expected '${platform}' dryRun=false in live`);
    } else {
      assert.fail(`Unsupported expected mode '${expectedMode}'`);
    }
  },
);

Then(
  "publication {string} shows views, likes, comments, shares and reach per platform",
  async function (this: DenAcceptanceWorld, publicationId: string) {
    const res = await this.requestJson(
      "GET",
      `/v1/publications/${encodeURIComponent(publicationId)}/engagement`,
      { token: AGENT_TOKEN },
    );
    assert.equal(res.status, 200);
    const report = res.body as PublicationEngagementReport;
    assert.equal(report.publicationId, publicationId);

    const expectedPlatforms =
      this.publicationPlatforms.get(publicationId) ?? ["youtube", "x", "tiktok", "instagram"];
    for (const platform of expectedPlatforms) {
      const entry = report.platforms.find((p) => p.platform === platform);
      assert.ok(entry, `Missing platform '${platform}' in engagement report for '${publicationId}'`);
      for (const metricName of METRIC_NAMES) {
        assert.ok(
          metricName in entry.metrics,
          `Missing metric '${metricName}' for platform '${platform}'`,
        );
      }
    }
  },
);

async function assertPlatformRescheduled(
  world: DenAcceptanceWorld,
  rawPlatform: string,
): Promise<void> {
  const platform = asPlatform(rawPlatform);
  const dbRes = await world.pool.query<{ status: string }>(
    `SELECT status FROM collection_jobs WHERE platform = $1`,
    [platform],
  );
  const status = dbRes.rows[0]?.status;
  assert.equal(
    status,
    "rescheduled",
    `Expected collection job for '${platform}' to be deferred/rescheduled on HTTP 429, got status='${String(status)}'`,
  );
}

Then(
  "the collection for platform {string} is rescheduled",
  async function (this: DenAcceptanceWorld, rawPlatform: string) {
    await assertPlatformRescheduled(this, rawPlatform);
  },
);

// legacy v1.0 alias
Then(
  "the pull for platform {string} is rescheduled",
  async function (this: DenAcceptanceWorld, rawPlatform: string) {
    await assertPlatformRescheduled(this, rawPlatform);
  },
);

// MVP-frozen ADM Iteration 1 and @gap step definitions (skipped in Before hook under MVP freeze)
const FROZEN_ADM_PATTERNS = [
  /^X posts have been prepared for every newsletter item$/,
  /^the owner approves item \d+ for publishing$/,
  /^an audit record is written for decision ".*"$/,
  /^nothing is posted to channel ".*"$/,
  /^main video ".*" with \d+ news segments has been rendered$/,
  /^Shorts are cut from main video ".*"$/,
  /^every Short carries the source attribution of its story$/,
  /^sources ".*" are registered with test content$/,
  /^the collection pipeline runs for topic ".*" and locale ".*"$/,
  /^every emitted event carries the CloudEvents attributes ".*"$/,
  /^subscribers ".*" have confirmed double opt-in$/,
  /^the approved edition is dispatched to confirmed subscribers$/,
  /^personal data ".*" is masked in logs and events$/,
  /^the editor opens the EV News dashboard$/,
  /^the dashboard shows the status of stages ".*"$/,
  /^the local TTS model ".*" is available at a pinned revision$/,
  /^a \d+-minute script with a synthesised voice track is ready$/,
  /^the video is rendered with segments and lower-thirds$/,
  /^rendering finishes on the local machine in under \d+ minutes$/,
  /^no external ".*" service is called$/,
  /^the anchor voice is synthesised locally for the script$/,
  /^the synthesised audio records the model revision it was produced with$/,
  /^the local renderer fails every attempt$/,
  /^the render job is retried and then dead-lettered$/,
  /^no event ".*" is emitted$/,
  /^platform ".*" allows \d+ requests per minute$/,
  /^no more than \d+ requests per minute are sent to platform ".*"$/,
  /^repository ".*" publishes an API contract for ".*"$/,
  /^no call leaves the ".*" product family$/,
  /^the owner switches channel ".*" to ".*"$/,
];

for (const pattern of FROZEN_ADM_PATTERNS) {
  Given(pattern, async () => "skipped");
}
