import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHmac, timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ConversationRepo, HealthChecker } from "../db/repo.js";
import type { Env } from "../env.js";
import { opsEnabled } from "../env.js";
import { ledgerForOps, maskDetail, maskMessageText, maskPreview, nameFromGreeting, type KnownPii } from "./mask.js";

type OpsDeps = {
  repo: ConversationRepo & HealthChecker;
  env: Env;
  now?: () => Date;
};

const COOKIE = "ops_session";

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString("base64url");
}
function unb64url(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

function sign(payload: object, secret: string): string {
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verify(token: string, secret: string): { u: string; exp: number } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(unb64url(body).toString("utf8")) as { u: string; exp: number };
    if (!payload?.u || typeof payload.exp !== "number") return null;
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function safeEq(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
}

function getCookie(req: FastifyRequest, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function maskConversationForOps(c: any) {
  return {
    ...c,
    customerHash: c.customerHash ? `hash:${String(c.customerHash).slice(0, 8)}…` : null,
    // never expose tenant key or encrypted tms key
    tenantKey: undefined,
  };
}

function maskMessageForOps(m: any, known: KnownPii = {}) {
  return { ...m, tenantKey: undefined, text: maskMessageText(String(m.text ?? ""), known) };
}

export function registerOpsRoutes(app: FastifyInstance, deps: OpsDeps): void {
  if (!opsEnabled(deps.env)) {
    // Disabled: console and its API return 404, server starts normally.
    const notFound = async (_req: any, reply: any) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
    app.get("/ops", notFound);
    app.get("/ops/*", notFound);
    app.all("/api/ops/*", notFound);
    app.all("/api/ops", notFound);
    return;
  }

  const username = deps.env.OPS_USERNAME!;
  const password = deps.env.OPS_PASSWORD!;
  const secret = deps.env.OPS_SESSION_SECRET!;

  // Login rate limiting (in-memory).
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  function checkLoginRateLimit(ip: string): boolean {
    const now = Date.now();
    const entry = loginAttempts.get(ip);
    if (!entry || now > entry.resetAt) {
      loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 }); // 10 min window
      return true;
    }
    entry.count += 1;
    return entry.count <= 10;
  }

  function requireAuth(req: FastifyRequest, reply: FastifyReply): { u: string } | null {
    const token = getCookie(req, COOKIE);
    const payload = token ? verify(token, secret) : null;
    if (!payload) {
      void reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Login required" } });
      return null;
    }
    return { u: payload.u };
  }

  app.post("/api/ops/login", async (request, reply) => {
    const ip = request.ip || "unknown";
    if (!checkLoginRateLimit(ip)) {
      return reply.code(429).send({ error: { code: "RATE_LIMITED", message: "Too many login attempts" } });
    }
    const body = z.object({ username: z.string(), password: z.string() }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_BODY", message: "username and password required" } });
    const okUser = safeEq(body.data.username, username);
    const okPass = safeEq(body.data.password, password);
    if (!okUser || !okPass) {
      return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } });
    }
    const token = sign({ u: username, exp: Date.now() + 12 * 60 * 60 * 1000 }, secret);
    reply.header("Set-Cookie", `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${12 * 60 * 60}${deps.env.NODE_ENV === "production" ? "; Secure" : ""}`);
    return reply.code(200).send({ ok: true, user: username });
  });

  app.post("/api/ops/logout", async (_request, reply) => {
    reply.header("Set-Cookie", `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
    return reply.code(200).send({ ok: true });
  });

  app.get("/api/ops/me", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    return reply.code(200).send({ ok: true, user: auth.u });
  });

  app.get("/api/ops/conversations", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const rows = await deps.repo.listConversations({
      status: q.status || undefined,
      reasonCode: q.reasonCode || undefined,
      language: q.language || undefined,
      brand: q.brand || undefined,
      dateFrom: q.dateFrom || undefined,
      dateTo: q.dateTo || undefined,
      limit: q.limit ? Number(q.limit) : 200,
    });
    return reply.code(200).send({ conversations: rows.map((r: any) => ({ ...maskConversationForOps(r), lastMessageText: maskPreview(r.lastMessageText) })) });
  });

  app.get("/api/ops/conversations/:id", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    const id = (request.params as any).id as string;
    const conv = await deps.repo.getConversation(id);
    if (!conv) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Conversation not found" } });
    const [messages, state, timeline, ledger] = await Promise.all([
      deps.repo.listMessages(id),
      deps.repo.getAgentState(id),
      deps.repo.listTimeline(conv.awb, conv.tenantKey),
      deps.repo.listActionLedger(id),
    ]);
    // Known PII for this conversation, so it can also be masked inside message text.
    const known: KnownPii = {
      name: messages.map((m: any) => nameFromGreeting(String(m.text ?? ""))).find(Boolean) ?? null,
      address: [state?.collected, ...ledger.map((a: any) => a.normalizedPayload)].flatMap((f: any) => [f?.line1, f?.landmark]),
    };
    // Mask street address fields on the server by field name (never send raw
    // line1/landmark to the browser). Keep city/pincode/date/slot unmasked.
    const collected = { ...(state?.collected ?? {}) };
    for (const k of ["line1", "landmark"] as const) {
      if (typeof collected[k] === "string" && collected[k]) collected[k] = "******";
    }
    return reply.code(200).send({
      conversation: maskConversationForOps(conv),
      messages: messages.map((m: any) => maskMessageForOps(m, known)),
      state: state ? { ...state, collected } : null,
      timeline: timeline.map((e) => ({ ...e, detail: maskDetail(e.detail, known) })),
      ledger: ledger.map(ledgerForOps),
    });
  });

  const takeoverSchema = z.object({ reason: z.string().max(500).optional() });
  app.post("/api/ops/conversations/:id/takeover", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    const id = (request.params as any).id as string;
    const conv = await deps.repo.getConversation(id);
    if (!conv) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Conversation not found" } });
    if (conv.status === "opted_out") return reply.code(409).send({ error: { code: "OPTED_OUT", message: "Conversation is opted out" } });
    const body = takeoverSchema.safeParse(request.body ?? {});
    const reason = body.success ? (body.data.reason ?? "ops_takeover") : "ops_takeover";
    const at = (deps.now?.() ?? new Date()).toISOString();
    const updated = await deps.repo.setConversationOpsPaused({ conversationId: id, tenantKey: conv.tenantKey, paused: true, at });
    await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "takeover", detail: { reason, by: auth.u, source: "ops" } });
    return reply.code(200).send({ ok: true, conversation: updated ? maskConversationForOps(updated) : null });
  });

  app.post("/api/ops/conversations/:id/handback", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    const id = (request.params as any).id as string;
    const conv = await deps.repo.getConversation(id);
    if (!conv) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Conversation not found" } });
    if (conv.status === "opted_out") return reply.code(409).send({ error: { code: "OPTED_OUT", message: "Conversation is opted out" } });
    const at = (deps.now?.() ?? new Date()).toISOString();
    const updated = await deps.repo.setConversationOpsPaused({ conversationId: id, tenantKey: conv.tenantKey, paused: false, at });
    await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "state_transition", detail: { action: "hand_back", by: auth.u, source: "ops" } });
    return reply.code(200).send({ ok: true, conversation: updated ? maskConversationForOps(updated) : null });
  });

  const humanMsgSchema = z.object({ text: z.string().min(1).max(2000) });
  app.post("/api/ops/conversations/:id/messages", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    const id = (request.params as any).id as string;
    const parsed = humanMsgSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_BODY", message: "text is required" } });
    const conv = await deps.repo.getConversation(id);
    if (!conv) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Conversation not found" } });
    // Respect opt-out: never send anything to an opted-out customer, not even as a human.
    if (conv.status === "opted_out" || (conv.customerHash && await deps.repo.isOptedOut(conv.tenantKey, conv.customerHash))) {
      return reply.code(409).send({ error: { code: "OPTED_OUT", message: "Cannot send messages to an opted-out customer" } });
    }
    const state = await deps.repo.getAgentState(id);
    if (!state?.opsPaused) {
      return reply.code(409).send({ error: { code: "NOT_TAKEN_OVER", message: "Take over the conversation before sending a human reply" } });
    }
    const at = (deps.now?.() ?? new Date()).toISOString();
    const msg = await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "human", text: parsed.data.text, language: conv.language });
    await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "agent_message", detail: { kind: "human_reply", by: auth.u } });
    return reply.code(200).send({ ok: true, message: maskMessageForOps(msg) });
  });

  app.get("/api/ops/metrics", async (request, reply) => {
    const auth = requireAuth(request, reply);
    if (!auth) return;
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const metrics = await deps.repo.getOpsMetrics({
      dateFrom: q.dateFrom || undefined,
      dateTo: q.dateTo || undefined,
      priceInputPerM: deps.env.LLM_PRICE_INPUT_PER_M,
      priceOutputPerM: deps.env.LLM_PRICE_OUTPUT_PER_M,
    });
    return reply.code(200).send({ metrics });
  });
}
