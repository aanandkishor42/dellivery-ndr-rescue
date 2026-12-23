import { describe, expect, it } from "vitest";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { ingestNdrItems } from "../../src/ingestion/ndr.js";

describe("P4 NDR ingestion", () => {
  it("dedupes by tenant + NDR event id", async () => {
    const repo = new InMemoryRepo();
    const items = [
      { ndr_id: "N1", awb: "A1", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
      { ndr_id: "N1", awb: "A1", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
      { ndr_id: "N2", awb: "A2", brand: "Plum", reason_code: "COD_NOT_READY" },
    ] as any;
    const r1 = await ingestNdrItems(repo, "tenant-key-1", items, "webhook");
    expect(r1).toEqual({ inserted: 2, deduped: 1 });
    const r2 = await ingestNdrItems(repo, "tenant-key-1", [items[0]], "poll");
    expect(r2).toEqual({ inserted: 0, deduped: 1 });
  });
});
