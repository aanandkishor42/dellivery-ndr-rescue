import Fastify, { type FastifyInstance } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Env } from "./env.js";
import { PgRepo } from "./db/pgRepo.js";
import type { ConversationRepo, HealthChecker } from "./db/repo.js";
import { TmsClientRegistry } from "./tms/registry.js";
import { registerEvalRoutes } from "./eval/routes.js";
import { maskSecretsInError } from "./lib/crypto.js";
import { createAgentDeps } from "./agent/factory.js";
import type { AgentDeps } from "./agent/stateMachine.js";
import { startReminderWorker } from "./reminders/worker.js";
import { startNdrPoller, ingestNdrItems } from "./ingestion/ndr.js";
import type { TmsNdrItem } from "./tms/types.js";

export type BuildAppOptions = {
  env: Env;
  repo?: ConversationRepo & HealthChecker;
  tmsRegistry?: TmsClientRegistry;
  agentDeps?: AgentDeps;
  logger?: boolean;
  startWorkers?: boolean;
  now?: () => Date;
};

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { env } = options;
  const app = Fastify({
    logger: options.logger ?? true,
  });

  const repo = options.repo ?? new PgRepo({ connectionString: env.DATABASE_URL });
  const tmsRegistry =
    options.tmsRegistry ??
    new TmsClientRegistry({
      baseUrl: env.TMS_BASE_URL,
      maxPerMinute: env.TMS_RATE_LIMIT_PER_MIN,
      logger: (log) => {
        // PII-safe, key-safe call log (no request/response bodies, no API key).
        // CallerId/tenant scoping is handled by the per-conversation key lookup (P2).
        app.log.info({ tms: log });
      },
    });

  // Never leak ciphertext, secrets, or key material in error responses/logs.
  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = err as { statusCode?: number; message?: string; name?: string; stack?: string };
    const masked = maskSecretsInError(String(e?.message ?? "error"));
    const status = typeof e?.statusCode === "number" ? e.statusCode : 500;
    if (status >= 500) {
      app.log.error({ err: masked }, "request error");
    } else {
      app.log.warn({ err: masked }, "request error");
    }
    reply.code(status).send({
      error: {
        code: status >= 500 ? "INTERNAL" : "BAD_REQUEST",
        message: status >= 500 ? "Internal server error" : String(e?.message ?? "Bad request"),
      },
    });
  });

  app.get("/healthz", async (_req, reply) => {
    try {
      await repo.checkDb();
      return reply.code(200).send({ ok: true, db: "ok" });
    } catch {
      return reply.code(503).send({ ok: false, db: "down" });
    }
  });

  // P4: NDR ingestion webhook (deduped by NDR event id). Protected by shared secret header.
  app.post("/api/ndr/webhook", async (request, reply) => {
    const expected = env.NDR_WEBHOOK_SECRET;
    if (!expected) {
      return reply.code(503).send({ error: { code: "INGESTION_NOT_CONFIGURED", message: "NDR webhook secret is not configured" } });
    }
    const providedHeader = request.headers["x-ndr-webhook-secret"];
    const provided = Array.isArray(providedHeader) ? providedHeader[0] ?? "" : (providedHeader ?? "");
    const expectedHash = createHash("sha256").update(String(expected)).digest();
    const providedHash = createHash("sha256").update(String(provided)).digest();
    if (!timingSafeEqual(expectedHash, providedHash)) {
      return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid webhook secret" } });
    }

    const tenantApiKey = env.NDR_POLL_TENANT_API_KEY;
    if (!tenantApiKey) {
      return reply.code(503).send({ error: { code: "INGESTION_NOT_CONFIGURED", message: "NDR ingestion tenant key is not configured" } });
    }
    const body = request.body as any;
    const items: TmsNdrItem[] = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body)
        ? body
        : body?.ndr
          ? [body.ndr]
          : body?.ndr_id
            ? [body as TmsNdrItem]
            : [];
    const result = await ingestNdrItems(repo, tenantApiKey, items, "webhook", {
      optOutHashSecret: env.OPT_OUT_HASH_SECRET,
    });
    return reply.code(200).send({ ok: true, ...result });
  });

  const agentDeps =
    options.agentDeps ??
    createAgentDeps(env, {
      info: (obj, msg) => app.log.info(obj as object, msg),
    });

  registerEvalRoutes(app, { tmsRegistry, repo, env, agentDeps, now: options.now });

  if (options.startWorkers) {
    const reminder = startReminderWorker({
      repo,
      now: options.now,
      logger: { info: (obj, msg) => app.log.info(obj as object, msg), error: (obj, msg) => app.log.error(obj as object, msg) },
    });
    app.addHook("onClose", async () => reminder.stop());

    if (env.NDR_POLL_TENANT_API_KEY) {
      const poller = startNdrPoller({
        repo,
        tmsRegistry,
        tenantApiKey: env.NDR_POLL_TENANT_API_KEY,
        optOutHashSecret: env.OPT_OUT_HASH_SECRET,
        intervalMs: env.NDR_POLL_INTERVAL_SECONDS * 1000,
        now: options.now,
        logger: { info: (obj, msg) => app.log.info(obj as object, msg), error: (obj, msg) => app.log.error(obj as object, msg) },
      });
      app.addHook("onClose", async () => poller.stop());
    }
  }

  return app;
}
