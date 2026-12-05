import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { AnalyticsError } from "../application/errors.js";

export type AnalyticsScope = "den:analytics:read" | "den:analytics:write" | "den:analytics:admin";

export type AuthPrincipal = {
  subject: string;
  scopes: AnalyticsScope[];
};

export type TokenRegistryEntry = {
  token: string;
  subject: string;
  scopes: readonly AnalyticsScope[];
};

export type AuthenticatedRequest = Request & {
  principal?: AuthPrincipal;
};

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function timingSafeHexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function loadTokenEntriesFromEnv(rawJson = process.env.DEN_ANALYTICS_API_TOKENS_JSON): TokenRegistryEntry[] {
  if (!rawJson || !rawJson.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const entries: TokenRegistryEntry[] = [];
  for (const [token, meta] of Object.entries(parsed as Record<string, unknown>)) {
    if (!token.trim() || !meta || typeof meta !== "object") continue;
    const record = meta as Record<string, unknown>;
    const subject = typeof record.subject === "string" && record.subject.trim() ? record.subject.trim() : "den-operator";
    const scopes = Array.isArray(record.scopes)
      ? record.scopes.filter((s): s is AnalyticsScope => typeof s === "string")
      : [];
    entries.push({ token: token.trim(), subject, scopes });
  }
  return entries;
}

export function createBearerAuthMiddleware(entriesProvider: () => readonly TokenRegistryEntry[]) {
  return function requireAuth(requiredScope: AnalyticsScope) {
    return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const authHeader = req.header("authorization") || req.header("Authorization") || "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match || !match[1]) {
        const err = new AnalyticsError("Missing or invalid Bearer token.", 401, "unauthorized");
        res.status(err.statusCode).json({
          error: "Unauthorized",
          code: err.code,
          message: err.message,
          status: err.statusCode,
        });
        return;
      }

      const presentedHash = sha256Hex(match[1].trim());
      const entries = entriesProvider();
      const matched = entries.find((entry) => timingSafeHexEquals(sha256Hex(entry.token), presentedHash));
      if (!matched) {
        const err = new AnalyticsError("Bearer token could not be verified.", 401, "unauthorized");
        res.status(err.statusCode).json({
          error: "Unauthorized",
          code: err.code,
          message: err.message,
          status: err.statusCode,
        });
        return;
      }

      if (!matched.scopes.includes(requiredScope)) {
        const err = new AnalyticsError(
          `Missing required scope '${requiredScope}'.`,
          403,
          "insufficient_scope",
        );
        res.status(err.statusCode).json({
          error: "Forbidden",
          code: err.code,
          message: err.message,
          status: err.statusCode,
        });
        return;
      }

      req.principal = {
        subject: matched.subject,
        scopes: [...matched.scopes],
      };
      next();
    };
  };
}
