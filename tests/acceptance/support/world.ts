import assert from "node:assert/strict";
import fs from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { AfterAll, Before, BeforeAll, setDefaultTimeout, setWorldConstructor, World, type IWorldOptions } from "@cucumber/cucumber";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { buildApp } from "../../../src/api/app.js";
import type { TokenRegistryEntry } from "../../../src/api/authMiddleware.js";
import type { VaultSecretReaderPort } from "../../../src/application/ports.js";
import type { Platform } from "../../../src/domain/types.js";
import { RecordingOutboxPublisher } from "../../../src/infrastructure/eventing/inMemoryOutboxPublisher.js";
import { OfficialPlatformMetricsClient } from "../../../src/infrastructure/platforms/officialPlatformClients.js";
import { PgEngagementRepository } from "../../../src/infrastructure/postgres/pgEngagementRepository.js";

setDefaultTimeout(60_000);

export const OWNER_TOKEN = "den-owner-token-accept-001";
export const AGENT_TOKEN = "den-agent-token-accept-002";
export const VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
export const W3C_TRACEPARENT_REGEX = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;

const TOKENS: readonly TokenRegistryEntry[] = [
  {
    token: OWNER_TOKEN,
    subject: "ali-owner",
    scopes: ["den:analytics:read", "den:analytics:write", "den:analytics:admin"],
  },
  {
    token: AGENT_TOKEN,
    subject: "den-editorial-agent",
    scopes: ["den:analytics:read", "den:analytics:write"],
  },
];

let pgContainer: StartedPostgreSqlContainer | null = null;
let sharedPool: Pool | null = null;
let sharedServer: http.Server | null = null;
let sharedBaseUrl = "";
let sharedOutboxPublisher: RecordingOutboxPublisher | null = null;
const platformStatusOverrides = new Map<Platform, number>();
const vaultOverrides = new Map<string, string>();

const dynamicSecretReader: VaultSecretReaderPort = {
  async readSecret(key: string): Promise<string | null> {
    return vaultOverrides.get(key) ?? null;
  },
};

const stubbableFetch: typeof fetch = async (input) => {
  const url = String(input);
  let targetPlatform: Platform | null = null;
  if (url.includes("googleapis.com/youtube")) targetPlatform = "youtube";
  else if (url.includes("api.x.com")) targetPlatform = "x";
  else if (url.includes("open.tiktokapis.com")) targetPlatform = "tiktok";
  else if (url.includes("graph.facebook.com")) targetPlatform = "instagram";

  const statusOverride = targetPlatform ? platformStatusOverrides.get(targetPlatform) : undefined;
  if (statusOverride !== undefined) {
    return new Response(JSON.stringify({ error: `upstream_http_${statusOverride}` }), {
      status: statusOverride,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ error: "unexpected_external_network_call" }), {
    status: 500,
    headers: { "Content-Type": "application/json" },
  });
};

BeforeAll({ timeout: 120_000 }, async () => {
  fs.mkdirSync(path.resolve(process.cwd(), "reports"), { recursive: true });
  pgContainer = await new PostgreSqlContainer("postgres:17.11-alpine")
    .withDatabase("den_analytics")
    .withUsername("den_analytics")
    .withPassword("den_analytics_test")
    .start();

  sharedPool = new Pool({ connectionString: pgContainer.getConnectionUri() });
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), "db/migrations/001_engagement_analytics_schema.sql"),
    "utf-8",
  );
  await sharedPool.query(migrationSql);

  const repository = new PgEngagementRepository(sharedPool);
  sharedOutboxPublisher = new RecordingOutboxPublisher();
  const platformClient = new OfficialPlatformMetricsClient(dynamicSecretReader, stubbableFetch);
  const { app } = buildApp({
    repository,
    outboxPublisher: sharedOutboxPublisher,
    secretReader: dynamicSecretReader,
    platformClient,
    tokenEntriesProvider: () => TOKENS,
  });

  await new Promise<void>((resolve) => {
    sharedServer = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = sharedServer!.address() as AddressInfo;
  sharedBaseUrl = `http://127.0.0.1:${addr.port}`;
});

AfterAll({ timeout: 60_000 }, async () => {
  if (sharedServer) {
    await new Promise<void>((resolve, reject) => {
      sharedServer!.close((err) => (err ? reject(err) : resolve()));
    });
    sharedServer = null;
  }
  if (sharedPool) {
    await sharedPool.end();
    sharedPool = null;
  }
  if (pgContainer) {
    await pgContainer.stop();
    pgContainer = null;
  }
});

export class DenAcceptanceWorld extends World {
  baseUrl = "";
  lastResponseStatus: number | null = null;
  lastResponseBody: unknown = null;
  lastCollectionResults: Array<{ platform: Platform; status: number; body: unknown }> = [];
  publicationPlatforms = new Map<string, Platform[]>();
  stubbedHttpPlatforms = new Set<Platform>();

  constructor(options: IWorldOptions) {
    super(options);
  }

  get pool(): Pool {
    assert(sharedPool, "PostgreSQL Testcontainers pool is not initialized.");
    return sharedPool;
  }

  get outboxPublisher(): RecordingOutboxPublisher {
    assert(sharedOutboxPublisher, "Outbox publisher is not initialized.");
    return sharedOutboxPublisher;
  }

  setPlatformStubStatus(platform: Platform, status: number): void {
    platformStatusOverrides.set(platform, status);
    this.stubbedHttpPlatforms.add(platform);
  }

  setVaultSecret(key: string, value: string): void {
    vaultOverrides.set(key, value);
  }

  async requestJson(
    method: "GET" | "POST",
    route: string,
    options: {
      token?: string;
      body?: unknown;
      idempotencyKey?: string;
      traceparent?: string;
    } = {},
  ): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    if (options.traceparent) headers.traceparent = options.traceparent;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    const json = text ? (JSON.parse(text) as unknown) : null;
    this.lastResponseStatus = response.status;
    this.lastResponseBody = json;
    return { status: response.status, body: json };
  }
}

setWorldConstructor(DenAcceptanceWorld);

const FROZEN_SKIP_TAGS = new Set([
  "@adm-prelim",
  "@adm-a",
  "@adm-b",
  "@adm-c",
  "@adm-d",
  "@adm-e",
  "@adm-h",
  "@gap",
]);

Before(async function (this: DenAcceptanceWorld, { pickle }) {
  const scenarioTags = new Set(pickle.tags.map((tag) => tag.name));
  if ([...FROZEN_SKIP_TAGS].some((frozenTag) => scenarioTags.has(frozenTag))) {
    return "skipped";
  }

  assert(sharedPool && sharedBaseUrl, "Testcontainers acceptance stack not initialized.");
  this.baseUrl = sharedBaseUrl;
  this.lastResponseStatus = null;
  this.lastResponseBody = null;
  this.lastCollectionResults = [];
  this.publicationPlatforms.clear();
  this.stubbedHttpPlatforms.clear();
  platformStatusOverrides.clear();
  vaultOverrides.clear();
  if (sharedOutboxPublisher) {
    sharedOutboxPublisher.published.length = 0;
  }

  await sharedPool.query(`
    TRUNCATE TABLE
      analytics_idempotency_records,
      analytics_outbox_events,
      engagement_snapshots,
      collection_jobs
    RESTART IDENTITY CASCADE;
  `);
  await sharedPool.query("DELETE FROM analytics_channel_switches;");
  await sharedPool.query(`
    INSERT INTO analytics_channel_switches (platform, enabled, dry_run)
    VALUES
      ('youtube', FALSE, TRUE),
      ('x', FALSE, TRUE),
      ('tiktok', FALSE, TRUE),
      ('instagram', FALSE, TRUE);
  `);
});
