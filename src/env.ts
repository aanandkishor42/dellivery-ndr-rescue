import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  TMS_BASE_URL: z.string().url().default("https://d2fx6o52qv8n2b.cloudfront.net"),
  TMS_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(30),
  TMS_KEY_ENCRYPTION_SECRET: z
    .string()
    .min(32, "TMS_KEY_ENCRYPTION_SECRET must be at least 32 characters"),
  // HMAC key for one-way customer hashing in the durable opt-out registry.
  OPT_OUT_HASH_SECRET: z
    .string()
    .min(32, "OPT_OUT_HASH_SECRET must be at least 32 characters"),
  EVAL_HOOKS_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  LLM_PROVIDER: z.string().default("gemini"),
  LLM_MODEL: z.string().min(1).optional(),
  LLM_FALLBACK_MODEL: z.string().min(1).optional(),
  GEMINI_API_KEY: z.string().optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  REMINDER_DELAY_MINUTES_DEFAULT: z.coerce.number().int().positive().default(30),
  REMINDER_DELAY_SECONDS_OVERRIDE: z.coerce.number().int().positive().optional(),
  // P4 ingestion (optional): polling uses this tenant's TMS API key; never log it.
  NDR_POLL_TENANT_API_KEY: z.string().min(1).optional(),
  NDR_POLL_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  // Webhook auth: shared secret header (x-ndr-webhook-secret). Endpoint refuses when unset.
  NDR_WEBHOOK_SECRET: z.string().min(1).optional(),

  // P6 ops console (optional): all three must be set to enable /ops and /api/ops/*.
  OPS_USERNAME: z.string().min(1).optional(),
  OPS_PASSWORD: z.string().min(1).optional(),
  OPS_SESSION_SECRET: z.string().min(32).optional(),

  // P6 metrics pricing (optional, INR per million tokens).
  LLM_PRICE_INPUT_PER_M: z.coerce.number().nonnegative().optional(),
  LLM_PRICE_OUTPUT_PER_M: z.coerce.number().nonnegative().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    // Do not print env values, only validation issue paths/messages.
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

export function opsEnabled(env: Env): boolean {
  return Boolean(env.OPS_USERNAME && env.OPS_PASSWORD && env.OPS_SESSION_SECRET);
}
