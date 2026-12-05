import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

const repoRoot = path.resolve(import.meta.dirname, "..");

export function loadOpenApiSpec() {
  return YAML.parse(fs.readFileSync(path.join(repoRoot, "contracts/openapi.yaml"), "utf8"));
}

export function loadAsyncApiSpec() {
  return YAML.parse(fs.readFileSync(path.join(repoRoot, "contracts/asyncapi.yaml"), "utf8"));
}

export function loadApiManifest() {
  return YAML.parse(fs.readFileSync(path.join(repoRoot, "api-manifest.yaml"), "utf8"));
}

function collectForbiddenNullableKeys(node: unknown, trail = "$"): string[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, idx) => collectForbiddenNullableKeys(item, `${trail}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "nullable") {
      hits.push(`${trail}.nullable=${String(v)}`);
    }
    hits.push(...collectForbiddenNullableKeys(v, `${trail}.${k}`));
  }
  return hits;
}

function resolveRef(root: Record<string, any>, schema: Record<string, any>): Record<string, any> {
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
    const parts = schema.$ref.slice(2).split("/");
    let cur: any = root;
    for (const part of parts) {
      cur = cur?.[part];
    }
    if (!cur) throw new Error(`Unresolvable schema $ref: ${schema.$ref}`);
    return cur;
  }
  return schema;
}

export function assertValueMatchesJsonSchema(
  root: Record<string, any>,
  rawSchema: Record<string, any>,
  value: unknown,
  trail = "$",
): void {
  const schema = resolveRef(root, rawSchema);

  if (schema.const !== undefined) {
    expect(value, `${trail} const mismatch`).toBe(schema.const);
  }
  if (Array.isArray(schema.enum)) {
    expect(schema.enum, `${trail} enum mismatch`).toContain(value);
  }

  const allowedTypes: string[] = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === "string"
      ? [schema.type]
      : [];

  if (value === null) {
    expect(allowedTypes, `${trail} unexpected null`).toContain("null");
    return;
  }

  if (allowedTypes.includes("boolean")) {
    expect(typeof value, `${trail} boolean`).toBe("boolean");
    return;
  }
  if (allowedTypes.includes("integer")) {
    expect(Number.isInteger(value), `${trail} integer`).toBe(true);
    if (typeof schema.minimum === "number") {
      expect(value as number, `${trail} >= ${schema.minimum}`).toBeGreaterThanOrEqual(schema.minimum);
    }
    return;
  }
  if (allowedTypes.includes("number")) {
    expect(typeof value === "number" && Number.isFinite(value), `${trail} number`).toBe(true);
    return;
  }
  if (allowedTypes.includes("string")) {
    expect(typeof value, `${trail} string`).toBe("string");
    const str = value as string;
    if (typeof schema.minLength === "number") {
      expect(str.length, `${trail} minLength`).toBeGreaterThanOrEqual(schema.minLength);
    }
    if (typeof schema.pattern === "string") {
      expect(str, `${trail} pattern`).toMatch(new RegExp(schema.pattern));
    }
    if (schema.format === "date-time") {
      expect(Number.isNaN(Date.parse(str)), `${trail} ISO date-time`).toBe(false);
    }
    return;
  }
  if (allowedTypes.includes("array")) {
    expect(Array.isArray(value), `${trail} array`).toBe(true);
    if (schema.items) {
      for (const [idx, item] of (value as unknown[]).entries()) {
        assertValueMatchesJsonSchema(root, schema.items, item, `${trail}[${idx}]`);
      }
    }
    return;
  }
  if (allowedTypes.includes("object")) {
    expect(value && typeof value === "object" && !Array.isArray(value), `${trail} object`).toBe(true);
    const obj = value as Record<string, unknown>;
    const requiredFields = (schema.required ?? []) as string[];
    for (const req of requiredFields) {
      expect(obj[req], `${trail}.${req} required`).not.toBeUndefined();
    }
    const properties = (schema.properties ?? {}) as Record<string, Record<string, any>>;
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        expect(Object.hasOwn(properties, key), `${trail}.${key} disallowed additionalProperty`).toBe(true);
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (obj[key] !== undefined) {
        assertValueMatchesJsonSchema(root, propSchema, obj[key], `${trail}.${key}`);
      }
    }
  }
}

export function assertMatchesAsyncApiSnapshotEvent(payload: unknown, headers: Record<string, unknown>): void {
  const asyncApi = loadAsyncApiSpec();
  const channel = asyncApi.channels["den.analytics.snapshot.recorded.v1"];
  expect(channel).toBeDefined();

  const msg = asyncApi.components.messages.AnalyticsSnapshotRecorded;
  assertValueMatchesJsonSchema(asyncApi, msg.headers, headers, "headers");
  assertValueMatchesJsonSchema(asyncApi, msg.payload, payload, "payload");
}

describe("Contract-First Parity (OpenAPI 3.1 + AsyncAPI 3.0 + api-manifest)", () => {
  it("validates OpenAPI 3.1.0 Draft 2020-12 with zero nullable:true, AsyncAPI 3.0.0, and in-repo ASP manifest", () => {
    const openApi = loadOpenApiSpec();
    const asyncApi = loadAsyncApiSpec();
    const manifest = loadApiManifest();

    expect(openApi.openapi).toBe("3.1.0");
    expect(openApi.jsonSchemaDialect).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(collectForbiddenNullableKeys(openApi)).toEqual([]);
    expect(collectForbiddenNullableKeys(asyncApi)).toEqual([]);

    expect(Object.keys(openApi.paths)).toEqual([
      "/health",
      "/ready",
      "/v1/channels",
      "/v1/channels/{platform}/switch",
      "/v1/collection-jobs",
      "/v1/collection-jobs/{jobId}",
      "/v1/publications/{publicationId}/engagement",
      "/v1/platforms/summary",
      "/v1/cohorts/summary",
      "/v1/outbox/relay",
    ]);

    expect(asyncApi.asyncapi).toBe("3.0.0");
    expect(asyncApi.components.schemas.CloudEventHeaders).toBeDefined();
    expect(asyncApi.channels["den.analytics.snapshot.recorded.v1"]).toBeDefined();

    expect(manifest.metadata.boundedContext).toBe("DEN");
    expect(manifest.metadata.isolationRule).toBe("t65u");
    expect(manifest.metadata.externalRegistration.registeredExternally).toBe(false);
    expect(manifest.metadata.externalRegistration.autoPush).toBe(false);
    expect(manifest.spec.guardrails.dryRunDefault).toBe(true);
    expect(manifest.spec.guardrails.channelsDefaultEnabled).toBe(false);
    expect(manifest.spec.guardrails.officialApisOnly).toBe(true);
    expect(manifest.spec.guardrails.oneJobPerPublicationPerPlatform).toBe(true);
  });
});
