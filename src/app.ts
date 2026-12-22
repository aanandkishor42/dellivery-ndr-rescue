import Fastify, { type FastifyInstance } from "fastify";
import type { Env } from "./env.js";

export type BuildAppOptions = {
  env: Env;
};

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: {
      level: options.env.LOG_LEVEL,
    },
  });

  app.get("/healthz", async () => {
    return { ok: true, service: "dellivery-ndr-rescue" };
  });

  return app;
}
