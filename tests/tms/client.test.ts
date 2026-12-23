import { afterEach, describe, expect, it } from "vitest";
import { TmsClient } from "../../src/tms/client.js";
import { TokenBucketRateLimiter } from "../../src/tms/rateLimiter.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";
import { addDays, isSunday, istDateString } from "../../src/lib/time.js";

function makeLimiter() {
  return new TokenBucketRateLimiter({ maxPerMinute: 1000 }); // fast tests
}

describe("TmsClient", () => {
  const servers: FakeTmsServer[] = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()!.stop();
    }
  });

  it("refuses to send a write without an Idempotency-Key", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A1" });
    const baseUrl = await fake.start();
    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {},
    });

    const date = [0, 1, 2, 3].map((d) => addDays(istDateString(), d)!).find((d) => !isSunday(d))!;
    await expect(client.reattempt("A1", { date, slot: "morning" }, "")).rejects.toThrow(
      /Idempotency-Key/i,
    );
    expect(fake.appliedWrites.length).toBe(0);
  });

  it("does not retry on 4xx validation errors", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A2" });
    const baseUrl = await fake.start();
    // Force a 400 for this write
    fake.setFault("POST", "/v1/shipments/A2/address", { status500: false });
    // We'll simulate 400 by using a server route override via custom fault: easier to use direct fetch wrapper.
    // Instead, create a client that hits an endpoint the fake marks as bad by making fake return 400 through a special path.
    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {},
      maxRetries: 3,
    });

    // Fake returns 400 when missing idempotency key; but client prevents that.
    // Use a direct bad request by calling a non-existent shipment (404).
    await expect(
      client.confirmRto("MISSING", { reason: "customer_refused" }, "idem-1"),
    ).rejects.toMatchObject({ status: 404 });
    const rtoCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/rto"));
    expect(rtoCalls.length).toBe(1);
  });

  it("retries on 5xx and eventually succeeds (GET)", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A3", status: "NDR" });
    const baseUrl = await fake.start();
    // Fail first two GETs with 500, then succeed.
    let gets = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/shipments/A3") && (init?.method ?? "GET") === "GET") {
        gets++;
        if (gets <= 2) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Upstream timeout" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return fetch(input, init);
    };

    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {},
      fetchFn: flakyFetch,
      maxRetries: 3,
    });

    const shipment = await client.getShipment("A3");
    expect(shipment.awb).toBe("A3");
    expect(gets).toBe(3);
  });

  it("honours Retry-After on 429", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A4" });
    const baseUrl = await fake.start();

    let calls = 0;
    const sleeps: number[] = [];
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/shipments/A4")) {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "2" },
          });
        }
      }
      return fetch(input, init);
    };

    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchFn: flakyFetch,
      maxRetries: 2,
    });

    await client.getShipment("A4");
    expect(calls).toBe(2);
    expect(sleeps).toContain(2000);
  });

  it("does read-after-write on lost response and does NOT double reschedule", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A5", status: "NDR" });
    const baseUrl = await fake.start();
    fake.setFault("POST", "/v1/shipments/A5/reattempt", { dropAfterWrite: true });

    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {},
      maxRetries: 2,
      // fixed "now" so IST validation passes for the chosen date
      now: () => new Date("2026-12-22T00:30:00Z"),
    });

    const result = await client.reattempt(
      "A5",
      { date: "2026-12-23", slot: "morning", note: "test" },
      "idem-reattempt-a5",
    );

    expect(result.status).toBe("REATTEMPT_SCHEDULED");
    expect(result.next_attempt).toMatchObject({ date: "2026-12-23", slot: "morning" });

    const reattemptPosts = fake.calls.filter(
      (c) => c.method === "POST" && c.url === "/v1/shipments/A5/reattempt",
    );
    // Only one POST was attempted; client verified via GET instead of retrying blindly.
    expect(reattemptPosts.length).toBe(1);
    // The fake applied the write exactly once.
    expect(fake.appliedWrites.filter((w) => w.url === "/v1/shipments/A5/reattempt").length).toBe(1);

    const shipment = fake.shipments.get("A5")!;
    expect(shipment.timeline.filter((t) => t.event === "REATTEMPT_SCHEDULED").length).toBe(1);
  });

  it("on 500 write response, verifies before retry and avoids double apply when already landed", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A6", status: "NDR" });
    const baseUrl = await fake.start();

    let postCount = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/v1/shipments/A6/reattempt") && method === "POST") {
        postCount++;
        // Forward to real fake server so it applies the write...
        const real = await fetch(input, init);
        // ...but lie to the client as a 500 (simulates lost/ambiguous response after server applied it).
        if (postCount === 1) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Upstream timeout" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return real;
      }
      return fetch(input, init);
    };

    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {},
      fetchFn: flakyFetch,
      maxRetries: 2,
      now: () => new Date("2026-12-22T00:30:00Z"),
    });

    const result = await client.reattempt(
      "A6",
      { date: "2026-12-23", slot: "afternoon" },
      "idem-reattempt-a6",
    );

    expect(result.next_attempt).toMatchObject({ date: "2026-12-23", slot: "afternoon" });
    // Client may have made only 1 POST before verifying; fake must show 1 applied write.
    expect(fake.appliedWrites.filter((w) => w.url === "/v1/shipments/A6/reattempt").length).toBe(1);
    expect(fake.shipments.get("A6")!.timeline.filter((t) => t.event === "REATTEMPT_SCHEDULED").length).toBe(1);
  });

  it("rejects invalid reattempt date locally (IST rule) without calling TMS", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A8", status: "NDR" });
    const baseUrl = await fake.start();

    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {},
      now: () => new Date("2026-12-22T00:30:00Z"), // IST today = 2026-12-22
    });

    await expect(
      client.reattempt("A8", { date: "2026-12-26", slot: "morning" }, "idem-bad-date"),
    ).rejects.toThrow(/date must be between/);
    expect(fake.calls.length).toBe(0);
  });

  it("retries same write with same idempotency key when 500 and write did NOT land", async () => {
    const fake = new FakeTmsServer();
    servers.push(fake);
    fake.seedShipment({ awb: "A7", status: "NDR" });
    const baseUrl = await fake.start();
    fake.setFault("POST", "/v1/shipments/A7/reattempt", { status500: true });

    const client = new TmsClient({
      baseUrl,
      apiKey: "test-key",
      rateLimiter: makeLimiter(),
      sleep: async () => {
        // Clear fault before the retry attempt happens.
        fake.clearFault("POST", "/v1/shipments/A7/reattempt");
      },
      maxRetries: 2,
      now: () => new Date("2026-12-22T00:30:00Z"),
    });

    const result = await client.reattempt(
      "A7",
      { date: "2026-12-24", slot: "evening" },
      "idem-reattempt-a7",
    );

    expect(result.next_attempt).toMatchObject({ date: "2026-12-24", slot: "evening" });
    const posts = fake.calls.filter((c) => c.method === "POST" && c.url === "/v1/shipments/A7/reattempt");
    expect(posts.length).toBe(2);
    // Same idempotency key reused on retry.
    expect(posts[0].idempotencyKey).toBe("idem-reattempt-a7");
    expect(posts[1].idempotencyKey).toBe("idem-reattempt-a7");
    // Fake applied once.
    expect(fake.appliedWrites.filter((w) => w.url === "/v1/shipments/A7/reattempt").length).toBe(1);
  });
});
