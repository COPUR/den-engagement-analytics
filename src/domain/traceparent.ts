import crypto from "node:crypto";

export const TRACEPARENT_REGEX = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;

export function isValidTraceparent(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  return TRACEPARENT_REGEX.test(raw.trim().toLowerCase());
}

export function normalizeOrGenerateTraceparent(raw: unknown): string {
  if (typeof raw === "string" && raw.trim().length > 0) {
    const normalized = raw.trim().toLowerCase();
    if (!TRACEPARENT_REGEX.test(normalized)) {
      throw new Error("Invalid W3C traceparent header.");
    }
    return normalized;
  }
  return generateTraceparent();
}

export function generateTraceparent(): string {
  const traceId = nonZeroHex(16);
  const parentId = nonZeroHex(8);
  return `00-${traceId}-${parentId}-01`;
}

function nonZeroHex(bytes: number): string {
  let hex = crypto.randomBytes(bytes).toString("hex");
  if (/^0+$/.test(hex)) {
    hex = `${hex.slice(0, -1)}1`;
  }
  return hex;
}
