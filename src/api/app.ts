import express, { type Express } from "express";
import { Pool } from "pg";
import { EngagementAnalyticsService } from "../application/engagementAnalyticsService.js";
import type {
  ClockPort,
  EngagementRepositoryPort,
  OutboxPublisherPort,
  PlatformMetricsClientPort,
  VaultSecretReaderPort,
} from "../application/ports.js";
import { RecordingOutboxPublisher } from "../infrastructure/eventing/inMemoryOutboxPublisher.js";
import { OfficialPlatformMetricsClient } from "../infrastructure/platforms/officialPlatformClients.js";
import { InMemoryEngagementRepository } from "../infrastructure/postgres/inMemoryEngagementRepository.js";
import { PgEngagementRepository } from "../infrastructure/postgres/pgEngagementRepository.js";
import { VaultEnvSecretReader } from "../infrastructure/secrets/vaultEnvSecretReader.js";
import type { TokenRegistryEntry } from "./authMiddleware.js";
import { createAnalyticsRouter } from "./router.js";

export type AppBuildOptions = {
  repository?: EngagementRepositoryPort;
  secretReader?: VaultSecretReaderPort;
  platformClient?: PlatformMetricsClientPort;
  outboxPublisher?: OutboxPublisherPort;
  clock?: ClockPort;
  tokenEntriesProvider?: () => readonly TokenRegistryEntry[];
};

export function buildApp(options: AppBuildOptions = {}): {
  app: Express;
  service: EngagementAnalyticsService;
  repository: EngagementRepositoryPort;
  outboxPublisher: OutboxPublisherPort;
} {
  let repository = options.repository;
  if (!repository) {
    const backend = (process.env.STORAGE_BACKEND || "memory").trim().toLowerCase();
    if (backend === "postgres") {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new Error("DATABASE_URL is required when STORAGE_BACKEND=postgres.");
      }
      repository = new PgEngagementRepository(new Pool({ connectionString }));
    } else {
      repository = new InMemoryEngagementRepository();
    }
  }

  const secretReader = options.secretReader ?? new VaultEnvSecretReader();
  const platformClient = options.platformClient ?? new OfficialPlatformMetricsClient(secretReader);
  const outboxPublisher = options.outboxPublisher ?? new RecordingOutboxPublisher();
  const service = new EngagementAnalyticsService(
    repository,
    platformClient,
    secretReader,
    outboxPublisher,
    options.clock,
  );

  const app = express();
  app.disable("x-powered-by");
  app.use(
    createAnalyticsRouter({
      service,
      repository,
      tokenEntriesProvider: options.tokenEntriesProvider,
    }),
  );

  return { app, service, repository, outboxPublisher };
}
