import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/api/app.js";
import { loadTokenEntriesFromEnv, type TokenRegistryEntry } from "../src/api/authMiddleware.js";
import { InMemoryEngagementRepository } from "../src/infrastructure/postgres/inMemoryEngagementRepository.js";
import { assertValueMatchesJsonSchema, loadOpenApiSpec } from "./contractsParity.test.js";

const READ_TOKEN = "den-read-token-1111";
const WRITE_TOKEN = "den-write-token-2222";
const ADMIN_TOKEN = "den-admin-token-3333";

const TOKENS: TokenRegistryEntry[] = [
  { token: READ_TOKEN, subject: "den-reader", scopes: ["den:analytics:read"] },
  { token: WRITE_TOKEN, subject: "den-collector", scopes: ["den:analytics:read", "den:analytics:write"] },
  {
    token: ADMIN_TOKEN,
    subject: "den-lead",
    scopes: ["den:analytics:read", "den:analytics:write", "den:analytics:admin"],
  },
];

const VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

describe("HTTP API Auth, Negative 401/403/400/404/409 & OpenAPI 3.1 Parity", () => {
  it("loads token configuration cleanly from DEN_ANALYTICS_API_TOKENS_JSON and validates app bootstrap", () => {
    expect(loadTokenEntriesFromEnv("")).toEqual([]);
    expect(loadTokenEntriesFromEnv("{not-json")).toEqual([]);
    expect(loadTokenEntriesFromEnv("[]")).toEqual([]);
    expect(
      loadTokenEntriesFromEnv(
        JSON.stringify({
          "tok-abc": { subject: "svc", scopes: ["den:analytics:read", 123] },
          "  ": { scopes: [] },
        }),
      ),
    ).toEqual([{ token: "tok-abc", subject: "svc", scopes: ["den:analytics:read"] }]);

    const prevBackend = process.env.STORAGE_BACKEND;
    const prevDb = process.env.DATABASE_URL;
    process.env.STORAGE_BACKEND = "postgres";
    delete process.env.DATABASE_URL;
    expect(() => buildApp()).toThrow("DATABASE_URL is required");
    process.env.DATABASE_URL = "postgres://user:pass@127.0.0.1:5432/den";
    expect(buildApp().repository.backendName).toBe("postgres");
    if (prevBackend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = prevBackend;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
  });

  it("enforces Bearer auth (401) and scopes (403) alongside health/ready probes", async () => {
    const openApi = loadOpenApiSpec();
    const { app, repository } = buildApp({
      tokenEntriesProvider: () => TOKENS,
    });

    const health = await request(app).get("/health");
    expect(health.status).toBe(200);
    assertValueMatchesJsonSchema(
      openApi,
      openApi.paths["/health"].get.responses["200"].content["application/json"].schema,
      health.body,
    );

    const ready = await request(app).get("/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.storageBackend).toBe("memory");

    vi.spyOn(repository, "checkHealth").mockResolvedValueOnce(false);
    const notReady = await request(app).get("/ready");
    expect(notReady.status).toBe(503);

    const noAuth = await request(app).get("/v1/channels");
    expect(noAuth.status).toBe(401);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.ErrorResponse, noAuth.body);

    const badAuth = await request(app)
      .get("/v1/channels")
      .set("Authorization", "Bearer invalid-token");
    expect(badAuth.status).toBe(401);

    const insufficientWrite = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${READ_TOKEN}`)
      .set("Idempotency-Key", "key-00000001")
      .send({});
    expect(insufficientWrite.status).toBe(403);
    expect(insufficientWrite.body.code).toBe("insufficient_scope");
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.ErrorResponse, insufficientWrite.body);

    const insufficientAdmin = await request(app)
      .post("/v1/outbox/relay")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "key-00000002");
    expect(insufficientAdmin.status).toBe(403);
    expect(insufficientAdmin.body.code).toBe("insufficient_scope");
  });

  it("rejects malformed inputs (400), conflicts (409), missing resources (404), unexpected 500 errors, and validates OpenAPI 3.1 responses", async () => {
    const openApi = loadOpenApiSpec();
    const repository = new InMemoryEngagementRepository("2026-12-05T10:00:00.000Z");
    const { app, service } = buildApp({
      repository,
      tokenEntriesProvider: () => TOKENS,
    });

    const malformedJson = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Content-Type", "application/json")
      .send("{not-valid-json");
    expect(malformedJson.status).toBe(400);
    expect(malformedJson.body.code).toBe("invalid_json");

    const extraField = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "idem-http-val-1")
      .send({
        publicationId: "pub_http_1",
        platform: "x",
        platformPostId: "tw_1",
        contentType: "short",
        locale: "tr",
        topicKey: "byd",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        unexpectedProp: "nope",
      });
    expect(extraField.status).toBe(400);

    const zeroTraceparent = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "idem-http-val-2")
      .set("traceparent", "00-00000000000000000000000000000000-00f067aa0ba902b7-01")
      .send({
        publicationId: "pub_http_1",
        platform: "x",
        platformPostId: "tw_1",
        contentType: "short",
        locale: "tr",
        topicKey: "byd",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
      });
    expect(zeroTraceparent.status).toBe(400);
    expect(zeroTraceparent.body.code).toBe("invalid_traceparent");

    const missingIdemKey = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .send({
        publicationId: "pub_http_1",
        platform: "x",
        platformPostId: "tw_1",
        contentType: "short",
        locale: "tr",
        topicKey: "byd",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
      });
    expect(missingIdemKey.status).toBe(400);
    expect(missingIdemKey.body.code).toBe("invalid_idempotency_key");

    const liveBlocked = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "idem-http-live-off")
      .send({
        publicationId: "pub_http_1",
        platform: "x",
        platformPostId: "tw_1",
        contentType: "short",
        locale: "tr",
        topicKey: "byd",
        publishedAt: "2026-12-05T09:00:00.000Z",
        mandateId: "mandate-den68",
        dryRun: false,
      });
    expect(liveBlocked.status).toBe(403);
    expect(liveBlocked.body.code).toBe("channel_disabled");

    const createPayload = {
      publicationId: "pub_http_1",
      platform: "tiktok",
      platformPostId: "tt_http_1",
      contentType: "short",
      locale: "tr",
      topicKey: "byd",
      publishedAt: "2026-12-05T09:00:00.000Z",
      mandateId: "mandate-den68",
    };

    const created = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "idem-http-create-1")
      .set("traceparent", VALID_TRACEPARENT)
      .send(createPayload);
    expect(created.status).toBe(201);
    expect(created.headers.traceparent).toBe(VALID_TRACEPARENT);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.CollectionExecutionResult, created.body);

    const replayed = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "idem-http-create-1")
      .send(createPayload);
    expect(replayed.status).toBe(200);
    expect(replayed.body.idempotentReplay).toBe(true);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.CollectionExecutionResult, replayed.body);

    const conflict = await request(app)
      .post("/v1/collection-jobs")
      .set("Authorization", `Bearer ${WRITE_TOKEN}`)
      .set("Idempotency-Key", "idem-http-create-1")
      .send({ ...createPayload, platformPostId: "tt_other" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("idempotency_conflict");

    const jobList = await request(app)
      .get("/v1/collection-jobs?platform=tiktok&publicationId=pub_http_1")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(jobList.status).toBe(200);
    assertValueMatchesJsonSchema(
      openApi,
      openApi.paths["/v1/collection-jobs"].get.responses["200"].content["application/json"].schema,
      jobList.body,
    );

    const badJobList = await request(app)
      .get("/v1/collection-jobs?cohortWeek=bad")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(badJobList.status).toBe(400);

    const jobDetail = await request(app)
      .get(`/v1/collection-jobs/${created.body.job.jobId}`)
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(jobDetail.status).toBe(200);
    assertValueMatchesJsonSchema(
      openApi,
      openApi.paths["/v1/collection-jobs/{jobId}"].get.responses["200"].content["application/json"].schema,
      jobDetail.body,
    );

    const pubReport = await request(app)
      .get("/v1/publications/pub_http_1/engagement")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(pubReport.status).toBe(200);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.PublicationEngagementReport, pubReport.body);

    const platformSummary = await request(app)
      .get("/v1/platforms/summary")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(platformSummary.status).toBe(200);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.PlatformSummaryResponse, platformSummary.body);

    const badPlatformSummary = await request(app)
      .get("/v1/platforms/summary?platform=invalid")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(badPlatformSummary.status).toBe(400);

    const cohortSummary = await request(app)
      .get("/v1/cohorts/summary?groupBy=week")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(cohortSummary.status).toBe(200);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.CohortSummaryResponse, cohortSummary.body);

    const badCohortSummary = await request(app)
      .get("/v1/cohorts/summary?groupBy=bad")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(badCohortSummary.status).toBe(400);

    const relay = await request(app)
      .post("/v1/outbox/relay")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .set("Idempotency-Key", "idem-http-relay-1");
    expect(relay.status).toBe(200);
    assertValueMatchesJsonSchema(openApi, openApi.components.schemas.OutboxRelayResult, relay.body);

    const badRelay = await request(app)
      .post("/v1/outbox/relay")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`);
    expect(badRelay.status).toBe(400);

    const missingJob = await request(app)
      .get("/v1/collection-jobs/job_missing_999")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(missingJob.status).toBe(404);

    const missingPub = await request(app)
      .get("/v1/publications/pub_missing_999/engagement")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(missingPub.status).toBe(404);

    const channels = await request(app)
      .get("/v1/channels")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(channels.status).toBe(200);
    assertValueMatchesJsonSchema(
      openApi,
      openApi.paths["/v1/channels"].get.responses["200"].content["application/json"].schema,
      channels.body,
    );

    const switchErr = await request(app)
      .post("/v1/channels/tiktok/switch")
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .set("Idempotency-Key", "idem-http-sw-1")
      .send({
        enabled: true,
        dryRun: false,
        mandateId: "mandate-den68",
      });
    expect(switchErr.status).toBe(409);
    expect(switchErr.body.code).toBe("channel_credentials_missing");

    vi.spyOn(service, "listChannels").mockRejectedValueOnce(new Error("unexpected crash"));
    const internalErr = await request(app)
      .get("/v1/channels")
      .set("Authorization", `Bearer ${READ_TOKEN}`);
    expect(internalErr.status).toBe(500);
    expect(internalErr.body.code).toBe("internal_error");
  });
});
