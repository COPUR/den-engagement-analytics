import assert from "node:assert/strict";
import { Given, Then } from "@cucumber/cucumber";
import { W3C_TRACEPARENT_REGEX, type DenAcceptanceWorld } from "../support/world.js";

Given(
  "the {string} acceptance stack is running in Testcontainers",
  async function (this: DenAcceptanceWorld, family: string) {
    assert.equal(family, "DEN", `Expected DEN acceptance stack, got ${family}`);
    const res = await this.requestJson("GET", "/ready");
    assert.equal(res.status, 200);
    const body = res.body as { status: string; storageBackend: string };
    assert.equal(body.status, "ready");
    assert.equal(body.storageBackend, "postgres");
  },
);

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

Then(
  "an event {string} is published",
  async function (this: DenAcceptanceWorld, topic: string) {
    const dbResult = await this.pool.query<{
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
  },
);
