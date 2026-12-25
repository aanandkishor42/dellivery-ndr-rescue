import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { buildApiHeaders } from "../../web/src/api.js";

describe("web api helper (body/content-type)", () => {
  it("omits Content-Type for body-less requests so Fastify accepts them (takeover/handback/logout)", async () => {
    const app = Fastify();
    app.post("/api/ops/conversations/:id/takeover", async () => ({ ok: true }));
    await app.ready();

    // Same shape the browser sends after the fix: POST, no body, no JSON content-type.
    const headers = buildApiHeaders({ method: "POST" });
    const res = await app.inject({
      method: "POST",
      url: "/api/ops/conversations/abc/takeover",
      headers,
      // no payload/body
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  it("sends Content-Type: application/json when there is a body", async () => {
    const headers = buildApiHeaders({ method: "POST", body: JSON.stringify({ username: "u", password: "p" }) });
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("shows the original bug: JSON content-type with no body is rejected by Fastify", async () => {
    const app = Fastify();
    app.post("/api/ops/conversations/:id/takeover", async () => ({ ok: true }));
    await app.ready();

    // Same broken shape the browser was sending before the fix.
    const res = await app.inject({
      method: "POST",
      url: "/api/ops/conversations/abc/takeover",
      headers: { "content-type": "application/json" },
      // no payload/body
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/Body cannot be empty/i);
    await app.close();
  });
});
