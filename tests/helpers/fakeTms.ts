import http from "node:http";
import type { AddressInfo } from "node:net";

type Shipment = {
  awb: string;
  status: string;
  payment_mode: string;
  cod_amount?: number;
  address?: { line1?: string; landmark?: string; city?: string; pincode?: string };
  next_attempt?: { date: string; slot: string } | null;
  opted_out: boolean;
  payment_link?: string | null;
  timeline: Array<{ at: string; event: string; detail?: string }>;
};

type NdrEvent = {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: string;
  attempted_at?: string;
  customer?: { name?: string; phone?: string; preferred_language?: string | null };
  address?: { line1?: string; landmark?: string; city?: string; pincode?: string };
  status?: string;
};

export type FakeTmsFault = {
  status400?: boolean;
  status500?: boolean;
  status429?: boolean;
  retryAfterSeconds?: number;
  delayMs?: number;
  // Apply the write, then drop the connection without responding.
  dropAfterWrite?: boolean;
};

export type FakeTmsOptions = {
  faults?: Partial<Record<string, FakeTmsFault>>; // key: "METHOD /path"
  random500Rate?: number; // 0..1
  random?: () => number;
};

function key(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

export class FakeTmsServer {
  readonly shipments = new Map<string, Shipment>();
  readonly ndrEvents = new Map<string, NdrEvent>(); // keyed by AWB
  readonly calls: Array<{ method: string; url: string; idempotencyKey?: string; body?: unknown }> = [];
  readonly appliedWrites: Array<{ method: string; url: string; idempotencyKey?: string; body?: unknown }> = [];
  validApiKey?: string;

  private server?: http.Server;
  private options: FakeTmsOptions;
  private random: () => number;

  constructor(options: FakeTmsOptions = {}) {
    this.options = options;
    this.random = options.random ?? Math.random;
  }

  seedShipment(shipment: Partial<Shipment> & { awb: string }): void {
    this.shipments.set(shipment.awb, {
      awb: shipment.awb,
      status: shipment.status ?? "NDR",
      payment_mode: shipment.payment_mode ?? "COD",
      cod_amount: shipment.cod_amount,
      address: shipment.address ?? { line1: "x", city: "City", pincode: "110001" },
      next_attempt: shipment.next_attempt ?? null,
      opted_out: shipment.opted_out ?? false,
      payment_link: shipment.payment_link ?? null,
      timeline: shipment.timeline ?? [],
    });
  }

  seedNdr(ndr: NdrEvent): void {
    this.ndrEvents.set(ndr.awb, ndr);
    this.seedShipment({ awb: ndr.awb });
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        if (!res.headersSent && !res.writableEnded) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { code: "INTERNAL", message: String(err) } }));
        }
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) =>
      this.server!.close((err) => (err ? reject(err) : resolve())),
    );
  }

  setFault(method: string, url: string, fault: FakeTmsFault): void {
    this.options.faults = this.options.faults ?? {};
    this.options.faults[key(method, url)] = fault;
  }

  clearFault(method: string, url: string): void {
    if (this.options.faults) delete this.options.faults[key(method, url)];
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const idempotencyKey = header(req, "idempotency-key");
    const body = await readJsonBody(req);
    this.calls.push({ method, url, idempotencyKey, body });

    // Sandbox tenant creation is unauthenticated (like real TMS).
    if (!(method.toUpperCase() === 'POST' && url === '/v1/sandbox/tenants')) {
      if (this.validApiKey && header(req, "authorization") !== `Bearer ${this.validApiKey}`) {
        return json(res, 401, { error: { code: "UNAUTHORIZED", message: "Missing or invalid API key" } });
      }
    }

    if (method.toUpperCase() === 'POST' && url === '/v1/sandbox/tenants') {
      // Create a throwaway tenant; return api_key used by tests.
      const apiKey = this.validApiKey ?? 'tms_test_key_1';
      return json(res, 200, { tenant_id: 'sandbox-tenant', api_key: apiKey, ndr_events: this.ndrEvents.size });
    }
    const fault = this.options.faults?.[key(method, url)];
    const random500 = (this.options.random500Rate ?? 0) > 0 && this.random() < (this.options.random500Rate ?? 0);

    if (fault?.delayMs) await sleep(fault.delayMs);

    if (fault?.status429) {
      res.statusCode = 429;
      res.setHeader("content-type", "application/json");
      res.setHeader("retry-after", String(fault.retryAfterSeconds ?? 1));
      res.end(JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } }));
      return;
    }
    if (fault?.status400) {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { code: "BAD_DATE", message: "Date not allowed" } }));
      return;
    }
    if (fault?.status500 || random500) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { code: "INTERNAL", message: "Upstream timeout" } }));
      return;
    }

    // Route
    const parsed = new URL(url, "http://fake-tms.local");

    if (method === "GET" && parsed.pathname.startsWith("/v1/shipments/")) {
      const awb = decodeURIComponent(parsed.pathname.split("/").pop()!);
      const shipment = this.shipments.get(awb);
      if (!shipment) return json(res, 404, { error: { code: "NOT_FOUND", message: "No such shipment" } });
      return json(res, 200, shipment);
    }

    if (method === "GET" && parsed.pathname.startsWith("/v1/pincodes/")) {
      const pincode = decodeURIComponent(parsed.pathname.split("/").pop()!);
      const valid = /^\d{6}$/.test(pincode);
      const serviceable = valid && pincode !== "999999";
      return json(res, 200, { pincode, valid, serviceable });
    }

    if (method === "GET" && parsed.pathname === "/v1/ndr") {
      const awb = parsed.searchParams.get("awb");
      const data = awb ? [this.ndrEvents.get(awb)].filter(Boolean) : [...this.ndrEvents.values()];
      return json(res, 200, {
        data,
        page: 1,
        per_page: 50,
        total: data.length,
        next_page: null,
      });
    }

    // Writes
    const m = parsed.pathname.match(/^\/v1\/shipments\/([^/]+)\/(reattempt|address|payment-mode|rto|opt-out)$/);
    if (method === "POST" && m) {
      const awb = decodeURIComponent(m[1]);
      const action = m[2];
      const shipment = this.shipments.get(awb);
      if (!shipment) return json(res, 404, { error: { code: "NOT_FOUND", message: "No such shipment" } });

      // Require idempotency key like real TMS expects (server dedupe behavior is up to caller;
      // but this fake enforces presence to catch bugs).
      if (!idempotencyKey) {
        return json(res, 400, { error: { code: "MISSING_IDEMPOTENCY_KEY", message: "Idempotency-Key header required" } });
      }

      // Apply write (idempotent by key in this fake: same key+same awb+same action = no-op apply)
      const already = this.appliedWrites.find(
        (w) => w.idempotencyKey === idempotencyKey && w.method === method && w.url === url,
      );
      if (!already) {
        this.applyWrite(shipment, action, body);
        this.appliedWrites.push({ method, url, idempotencyKey, body });
      }

      if (fault?.dropAfterWrite) {
        // Response is lost after successful write.
        req.socket.destroy();
        return;
      }

      return json(res, 200, { ...shipment });
    }

    return json(res, 404, { error: { code: "NOT_FOUND", message: "No such route" } });
  }

  private applyWrite(shipment: Shipment, action: string, body: unknown): void {
    const at = new Date().toISOString();
    const b = (body ?? {}) as Record<string, unknown>;
    if (action === "reattempt") {
      shipment.status = "REATTEMPT_SCHEDULED";
      shipment.next_attempt = { date: String(b.date), slot: String(b.slot) };
      shipment.timeline.push({ at, event: "REATTEMPT_SCHEDULED", detail: `${b.date} ${b.slot}: ${b.note ?? ""}`.trim() });
    } else if (action === "address") {
      shipment.address = {
        line1: String(b.line1 ?? ""),
        landmark: String(b.landmark ?? ""),
        city: String(b.city ?? ""),
        pincode: String(b.pincode ?? ""),
      };
      shipment.timeline.push({ at, event: "ADDRESS_UPDATED", detail: String(b.pincode ?? "") });
    } else if (action === "payment-mode") {
      shipment.payment_mode = "PREPAID_PENDING";
      shipment.payment_link = `https://pay.dellivery.example/${shipment.awb}`;
      shipment.timeline.push({ at, event: "PAYMENT_MODE_CHANGED", detail: "prepaid" });
    } else if (action === "rto") {
      shipment.status = "RTO_CONFIRMED";
      shipment.timeline.push({ at, event: "RTO_CONFIRMED", detail: String(b.reason ?? "") });
    } else if (action === "opt-out") {
      shipment.opted_out = true;
      shipment.timeline.push({ at, event: "CUSTOMER_OPTED_OUT", detail: "" });
    }
  }
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return v;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
