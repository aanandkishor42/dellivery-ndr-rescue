import Fastify, { type FastifyInstance } from "fastify";
import type { Env } from "./env.js";
import { PgRepo } from "./db/pgRepo.js";
import type { ConversationRepo, HealthChecker } from "./db/repo.js";
import { TmsClientRegistry } from "./tms/registry.js";
import { registerEvalRoutes } from "./eval/routes.js";
import { maskSecretsInError } from "./lib/crypto.js";
import { createAgentDeps } from "./agent/factory.js";
import type { AgentDeps } from "./agent/stateMachine.js";

export type BuildAppOptions = {
  env: Env;
  repo?: ConversationRepo & HealthChecker;
  tmsRegistry?: TmsClientRegistry;
  agentDeps?: AgentDeps;
  logger?: boolean;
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
        // CallerId/tenant scoping is handled by the per-key limiter; we do not log keys.
        app.log.info({ tms: log }, "tms call");
      },
    });

  app.setErrorHandler((err, _request, reply) => {
    // Never leak stack traces, keys, ciphertext, or the encryption secret.
    const safeMessage = maskSecretsInError(
      err instanceof Error ? err.message : "unknown",
      env.TMS_KEY_ENCRYPTION_SECRET,
    );
    app.log.error({ err: { message: safeMessage } }, "request failed");
    reply.code(500).send({ error: { code: "INTERNAL", message: "Internal server error" } });
  });

  app.get("/healthz", async (_request, reply) => {
    try {
      await repo.checkDb();
      return { ok: true, db: "ok", service: "dellivery-ndr-rescue" };
    } catch {
      return reply.code(503).send({ ok: false, db: "down", service: "dellivery-ndr-rescue" });
    }
  });

  const agentDeps = options.agentDeps ?? createAgentDeps(env, app.log);
  registerEvalRoutes(app, { tmsRegistry, repo, env, agentDeps });

  app.addHook("onClose", async () => {
    if (repo instanceof PgRepo) await repo.close();
  });

  return app;
}
