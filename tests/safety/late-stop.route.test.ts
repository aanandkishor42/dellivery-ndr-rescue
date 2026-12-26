import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";

// STOP must work at any point: after a booking, after a handover and during an ops takeover.
const env = loadEnv({
  DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
  TMS_KEY_ENCRYPTION_SECRET: "test-only-encryption-secret-32chars",
  OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
  EVAL_HOOKS_ENABLED: "true",
  LOG_LEVEL: "error",
});

describe("STOP after a conversation is closed", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup() {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    const repo = new InMemoryRepo();
    const app = buildApp({ env, repo, tmsRegistry: new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {} }), logger: false });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    const id = start.json().conversation_id as string;
    const conv = (await repo.getConversation(id))!;
    const writes = (part: string) => fake.appliedWrites.filter((w) => w.url.includes(part)).length;
    return { fake, repo, app, id, conv, writes };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  const closers: Record<string, (c: Ctx) => Promise<unknown>> = {
    "a resolved booking": (c) => c.repo.markConversationResolved({ conversationId: c.id, tenantKey: c.conv.tenantKey, resolvedAt: new Date().toISOString() }),
    "a handover": (c) => c.repo.markConversationHandedOver({ conversationId: c.id, tenantKey: c.conv.tenantKey, reason: "test" }),
    "an ops takeover": (c) => c.repo.setConversationOpsPaused({ conversationId: c.id, tenantKey: c.conv.tenantKey, paused: true, at: new Date().toISOString() }),
  };

  for (const route of ["eval", "chat"]) {
    for (const [name, close] of Object.entries(closers)) {
      it(`${route}: opts out after ${name}, never RTO, then stays silent`, async () => {
        const c = await setup();
        await close(c);
        const say = (text: string) => c.app.inject({ method: "POST", url: `/api/${route}/conversations/${c.id}/messages`, payload: { text } });

        const stop = await say("STOP");
        expect(stop.statusCode).toBe(200);
        expect(stop.json().messages).toHaveLength(1);
        expect(stop.json().messages[0].text).toContain("will not receive any more messages");
        expect((await c.repo.getConversation(c.id))!.status).toBe("opted_out");
        expect(await c.repo.isOptedOut(c.conv.tenantKey, c.conv.customerHash!)).toBe(true);
        expect(c.writes("/opt-out")).toBe(1);
        expect(c.writes("/rto")).toBe(0);

        for (const text of ["hello", "STOP"]) expect((await say(text)).json().messages).toEqual([]);
        expect(c.writes("/opt-out")).toBe(1);
      });
    }

    it(`${route}: still opts out locally when the TMS opt-out call fails`, async () => {
      const c = await setup();
      await closers["a resolved booking"](c);
      c.fake.setFault("POST", "/v1/shipments/A1/opt-out", { status500: true });
      const res = await c.app.inject({ method: "POST", url: `/api/${route}/conversations/${c.id}/messages`, payload: { text: "band karo" } });
      expect(res.json().messages).toHaveLength(1);
      expect((await c.repo.getConversation(c.id))!.status).toBe("opted_out");
      expect((await c.repo.listActionLedger(c.id)).find((a: any) => a.actionType === "opt_out").status).not.toBe("succeeded");
    });

    it(`${route}: a normal message after a booking still gets "already handled"`, async () => {
      const c = await setup();
      await closers["a resolved booking"](c);
      const res = await c.app.inject({ method: "POST", url: `/api/${route}/conversations/${c.id}/messages`, payload: { text: "yes" } });
      expect(res.json().messages[0].text).toContain("already been handled");
      expect(c.writes("/opt-out")).toBe(0);
    });
  }
});
