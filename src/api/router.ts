import express, { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { AnalyticsError } from "../application/errors.js";
import type { EngagementAnalyticsService } from "../application/engagementAnalyticsService.js";
import type { EngagementRepositoryPort } from "../application/ports.js";
import {
  createBearerAuthMiddleware,
  loadTokenEntriesFromEnv,
  type AuthenticatedRequest,
  type TokenRegistryEntry,
} from "./authMiddleware.js";

const SwitchChannelBodySchema = z.strictObject({
  enabled: z.boolean(),
  dryRun: z.boolean(),
  accountLabel: z.string().nullable().optional(),
  confirmation: z.string().nullable().optional(),
  mandateId: z.string().min(3).max(128),
});

const CollectEngagementBodySchema = z.strictObject({
  publicationId: z.string().min(3).max(128),
  platform: z.enum(["youtube", "x", "tiktok", "instagram"]),
  platformPostId: z.string().min(1).max(256),
  contentType: z.enum(["weekly_video", "short", "article", "newsletter"]),
  locale: z.enum(["tr", "global"]),
  topicKey: z.string().min(1).max(128),
  publishedAt: z.string().min(1),
  mandateId: z.string().min(3).max(128),
  dryRun: z.boolean().optional(),
});

function statusLabel(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 409:
      return "Conflict";
    case 502:
      return "Bad Gateway";
    default:
      return "Internal Server Error";
  }
}

function sendErrorResponse(res: Response, error: unknown): void {
  if (error instanceof AnalyticsError) {
    res.status(error.statusCode).json({
      error: statusLabel(error.statusCode),
      code: error.code,
      message: error.message,
      status: error.statusCode,
    });
    return;
  }
  const message = error instanceof Error ? error.message : "Unexpected internal error.";
  res.status(500).json({
    error: "Internal Server Error",
    code: "internal_error",
    message,
    status: 500,
  });
}

function validateBody<T>(schema: z.ZodType<T>, rawBody: unknown): T {
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AnalyticsError(
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request payload.",
      400,
      "validation_error",
    );
  }
  return parsed.data;
}

export type RouterDependencies = {
  service: EngagementAnalyticsService;
  repository: EngagementRepositoryPort;
  tokenEntriesProvider?: () => readonly TokenRegistryEntry[];
};

export function createAnalyticsRouter(deps: RouterDependencies): Router {
  const router = Router();
  const requireAuth = createBearerAuthMiddleware(
    deps.tokenEntriesProvider ?? (() => loadTokenEntriesFromEnv()),
  );

  router.use(express.json({ limit: "256kb" }));
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === "object" && "type" in err && err.type === "entity.parse.failed") {
      sendErrorResponse(res, new AnalyticsError("Malformed JSON request body.", 400, "invalid_json"));
      return;
    }
    next(err);
  });

  router.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "den-engagement-analytics",
    });
  });

  router.get("/ready", async (_req, res) => {
    const healthy = await deps.repository.checkHealth();
    res.status(healthy ? 200 : 503).json({
      status: healthy ? "ready" : "not_ready",
      storageBackend: deps.repository.backendName,
    });
  });

  router.get("/v1/channels", requireAuth("den:analytics:read"), async (_req, res) => {
    try {
      const result = await deps.service.listChannels();
      res.status(200).json(result);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  router.post(
    "/v1/channels/:platform/switch",
    requireAuth("den:analytics:admin"),
    async (req: AuthenticatedRequest, res) => {
      try {
        const body = validateBody(SwitchChannelBodySchema, req.body);
        const result = await deps.service.switchChannel({
          platform: req.params.platform,
          enabled: body.enabled,
          dryRun: body.dryRun,
          accountLabel: body.accountLabel,
          confirmation: body.confirmation,
          mandateId: body.mandateId,
          idempotencyKey: req.header("Idempotency-Key"),
          actor: req.principal?.subject ?? "unknown",
        });
        res.status(200).json(result);
      } catch (error) {
        sendErrorResponse(res, error);
      }
    },
  );

  router.post("/v1/collection-jobs", requireAuth("den:analytics:write"), async (req, res) => {
    try {
      const body = validateBody(CollectEngagementBodySchema, req.body);
      const result = await deps.service.collectEngagement({
        ...body,
        idempotencyKey: req.header("Idempotency-Key"),
        traceparent: req.header("traceparent"),
      });
      res.setHeader("traceparent", result.snapshot.traceparent);
      res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  router.get("/v1/collection-jobs", requireAuth("den:analytics:read"), async (req, res) => {
    try {
      const result = await deps.service.listCollectionJobs({
        publicationId: req.query.publicationId,
        platform: req.query.platform,
        cohortWeek: req.query.cohortWeek,
        limit: req.query.limit,
        offset: req.query.offset,
      });
      res.status(200).json(result);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  router.get("/v1/collection-jobs/:jobId", requireAuth("den:analytics:read"), async (req, res) => {
    try {
      const result = await deps.service.getCollectionJobById(req.params.jobId);
      res.status(200).json(result);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  router.get(
    "/v1/publications/:publicationId/engagement",
    requireAuth("den:analytics:read"),
    async (req, res) => {
      try {
        const report = await deps.service.getPublicationEngagement(req.params.publicationId);
        res.status(200).json(report);
      } catch (error) {
        sendErrorResponse(res, error);
      }
    },
  );

  router.get("/v1/platforms/summary", requireAuth("den:analytics:read"), async (req, res) => {
    try {
      const summary = await deps.service.getPlatformSummary({
        platform: req.query.platform,
        contentType: req.query.contentType,
        locale: req.query.locale,
        from: req.query.from,
        to: req.query.to,
      });
      res.status(200).json(summary);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  router.get("/v1/cohorts/summary", requireAuth("den:analytics:read"), async (req, res) => {
    try {
      const summary = await deps.service.getCohortSummary({
        groupBy: req.query.groupBy,
        platform: req.query.platform,
        from: req.query.from,
        to: req.query.to,
      });
      res.status(200).json(summary);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  router.post("/v1/outbox/relay", requireAuth("den:analytics:admin"), async (req, res) => {
    try {
      const result = await deps.service.relayOutbox({
        idempotencyKey: req.header("Idempotency-Key"),
      });
      res.status(200).json(result);
    } catch (error) {
      sendErrorResponse(res, error);
    }
  });

  return router;
}
