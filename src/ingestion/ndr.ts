import type { ConversationRepo } from "../db/repo.js";
import type { TmsClientRegistry } from "../tms/registry.js";
import { tenantKeyFromApiKey } from "../lib/tenant.js";
import { customerHashFromNdrItem, sanitizeNdrPayload } from "../lib/optOut.js";
import type { TmsNdrItem } from "../tms/types.js";

export type NdrPollerDeps = {
  repo: ConversationRepo;
  tmsRegistry: TmsClientRegistry;
  tenantApiKey: string; // env-configured; never log
  optOutHashSecret?: string;
  intervalMs?: number;
  now?: () => Date;
  logger?: { info: (obj: unknown, msg: string) => void; error: (obj: unknown, msg: string) => void };
};

export type IngestOptions = {
  optOutHashSecret?: string;
};

export async function ingestNdrItems(
  repo: ConversationRepo,
  tenantApiKey: string,
  items: TmsNdrItem[],
  source: "poll" | "webhook",
  options?: IngestOptions,
): Promise<{ inserted: number; deduped: number }> {
  const tenantKey = tenantKeyFromApiKey(tenantApiKey);
  let inserted = 0;
  let deduped = 0;
  for (const item of items) {
    if (!item.ndr_id || !item.awb) continue;
    const customerHash = options?.optOutHashSecret
      ? customerHashFromNdrItem(item, options.optOutHashSecret)
      : null;
    // Poller and webhook must never process NDRs for opted-out customers.
    if (customerHash && (await repo.isOptedOut(tenantKey, customerHash))) {
      deduped++;
      continue;
    }
    if (item.opted_out === true) {
      if (customerHash) {
        await repo.registerOptOut({
          tenantKey,
          customerHash,
          awb: item.awb,
          sourceConversationId: null,
          source: "tms_opted_out",
        });
      }
      deduped++;
      continue;
    }
    const res = await repo.ingestNdrEvent({
      tenantKey,
      ndrId: item.ndr_id,
      awb: item.awb,
      brand: item.brand ?? null,
      reasonCode: String(item.reason_code ?? "CUSTOMER_NOT_REACHABLE"),
      attemptedAt: item.attempted_at ?? null,
      customerHash,
      payload: sanitizeNdrPayload(item as unknown as Record<string, unknown>),
      source,
    });
    if (res.inserted) inserted++;
    else deduped++;
  }
  return { inserted, deduped };
}

export function startNdrPoller(deps: NdrPollerDeps): { stop: () => void } {
  const intervalMs = deps.intervalMs ?? 60_000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const tms = deps.tmsRegistry.forApiKey(deps.tenantApiKey);
      let page = 1;
      for (;;) {
        const res = await tms.listNdr({ page, per_page: 50 });
        await ingestNdrItems(deps.repo, deps.tenantApiKey, res.data ?? [], "poll", {
          optOutHashSecret: deps.optOutHashSecret,
        });
        if (!res.next_page) break;
        page = res.next_page;
        if (page > 20) break; // safety cap
      }
    } catch (err) {
      deps.logger?.error({ err }, "ndr poll failed");
    }
  };

  timer = setInterval(() => { void tick(); }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  // initial poll best-effort
  void tick();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
