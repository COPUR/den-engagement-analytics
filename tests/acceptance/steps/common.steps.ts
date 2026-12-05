import assert from "node:assert/strict";
import { Given, Then } from "@cucumber/cucumber";
import { W3C_TRACEPARENT_REGEX, type DenAcceptanceWorld } from "../support/world.js";

const OUTCOME_STATUS_CODES: Record<string, readonly number[]> = {
  accepted: [200, 201, 202],
  forbidden: [403],
  unauthenticated: [401],
  "rejected as a conflict": [409],
  "rejected as invalid": [400, 422],
};

async function assertDenStackRunning(world: DenAcceptanceWorld, family: string): Promise<void> {
  assert.equal(family, "DEN", `Expected DEN acceptance stack, got ${family}`);
  const res = await world.requestJson("GET", "/ready");
  assert.equal(res.status, 200);
  const body = res.body as { status: string; storageBackend: string };
  assert.equal(body.status, "ready");
  assert.equal(body.storageBackend, "postgres");
}

Given(
  "the {string} acceptance stack is running",
  async function (this: DenAcceptanceWorld, family: string) {
    await assertDenStackRunning(this, family);
  },
);

// legacy v1.0 alias
Given(
  "the {string} acceptance stack is running in Testcontainers",
  async function (this: DenAcceptanceWorld, family: string) {
    await assertDenStackRunning(this, family);
  },
);

Then(
  /^the request is (accepted|forbidden|unauthenticated|rejected as a conflict|rejected as invalid)$/,
  async function (this: DenAcceptanceWorld, outcome: string) {
    const expected = OUTCOME_STATUS_CODES[outcome];
    assert.ok(expected, `Unsupported outcome '${outcome}'`);
    assert.ok(
      this.lastResponseStatus !== null && expected.includes(this.lastResponseStatus),
      `Expected outcome '${outcome}' (${expected.join("/")}), got HTTP ${String(this.lastResponseStatus)} (${JSON.stringify(this.lastResponseBody)})`,
    );
  },
);

// legacy v1.0 alias
Then(
  "the response status is {int}",
  async function (this: DenAcceptanceWorld, expectedStatus: number) {
    assert.equal(
      this.lastResponseStatus,
      expectedStatus,
      `Expected HTTP ${expectedStatus}, got ${this.lastResponseStatus} (${JSON.stringify(this.lastResponseBody)})`,
    );
  },
);

async function assertEventPublished(world: DenAcceptanceWorld, topic: string): Promise<void> {
  const dbResult = await world.pool.query<{
    event_id: string;
    topic: string;
    headers_json: Record<string, unknown>;
  }>(
    `SELECT event_id, topic, headers_json
       FROM analytics_outbox_events
      WHERE topic = $1
      ORDER BY created_at ASC`,
    [topic],
  );

  assert.ok(
    dbResult.rows.length > 0,
    `Expected at least one analytics_outbox_events row for topic '${topic}'.`,
  );

  for (const row of dbResult.rows) {
    const headers = row.headers_json;
    assert.equal(typeof headers.ce_id, "string");
    assert.ok(String(headers.ce_id).length > 0, "Missing CloudEvents ce_id header");
    assert.equal(headers.ce_type, topic);
    assert.equal(headers.ce_specversion, "1.0");
    assert.equal(headers.ce_source, "/den/den-engagement-analytics");
    assert.equal(typeof headers.ce_time, "string");
    assert.ok(
      typeof headers.traceparent === "string" && W3C_TRACEPARENT_REGEX.test(headers.traceparent),
      `Invalid non-zero W3C traceparent header: ${String(headers.traceparent)}`,
    );
    assert.ok(
      typeof headers.mandateid === "string" && headers.mandateid.trim().length > 0,
      "Missing CloudEvents mandateid header",
    );
  }
}

Then(
  "an event {string} is emitted",
  async function (this: DenAcceptanceWorld, topic: string) {
    await assertEventPublished(this, topic);
  },
);

// legacy v1.0 alias
Then(
  "an event {string} is published",
  async function (this: DenAcceptanceWorld, topic: string) {
    await assertEventPublished(this, topic);
  },
);
