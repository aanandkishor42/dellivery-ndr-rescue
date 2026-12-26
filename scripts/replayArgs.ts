import { parseDateString } from "../src/lib/time.js";
import type { TokenUsage } from "../src/llm/types.js";

export type ReplayArgs = {
  limit?: number;
  offset: number;
  delayMs: number;
  id?: string;
  ids?: string[];
  today?: string;
  verbose: boolean;
  quiet: boolean;
  report?: boolean;
};

export const HELP_TEXT =
  "Usage: npx tsx scripts/replay-samples.ts " +
  "[--today YYYY-MM-DD] [--id CONV001] [--ids CONV014,CONV018] " +
  "[--verbose | --quiet] [--offset N] [--limit N] [--delay-ms N] [--report]";

export function parseArgs(argv: string[], exit: (code: number) => void = (code) => process.exit(code)): ReplayArgs {
  const args: ReplayArgs = { offset: 0, delayMs: 0, verbose: false, quiet: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--today") {
      const today = argv[++i];
      if (!today || !parseDateString(today)) throw new Error("--today must be a valid YYYY-MM-DD date");
      args.today = today;
    } else if (flag === "--id") {
      const id = argv[++i];
      if (!id) throw new Error("--id requires a conversation id");
      args.id = id;
    } else if (flag === "--ids") {
      const raw = argv[++i];
      const ids = (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      if (ids.length === 0) throw new Error("--ids requires one or more comma-separated conversation ids");
      args.ids = ids;
    } else if (flag === "--offset") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error("--offset must be a non-negative integer");
      args.offset = n;
    } else if (flag === "--limit") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new Error("--limit must be a positive integer");
      args.limit = n;
    } else if (flag === "--delay-ms") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error("--delay-ms must be a non-negative integer");
      args.delayMs = n;
    } else if (flag === "--report") {
      args.report = true;
    } else if (flag === "--verbose") {
      args.verbose = true;
      args.quiet = false;
    } else if (flag === "--quiet") {
      args.quiet = true;
      args.verbose = false;
    } else if (flag === "--help" || flag === "-h") {
      console.log(HELP_TEXT);
      exit(0);
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return args;
}

// Noon IST (06:30 UTC) on the pinned date, so relative "today"/"tomorrow" in
// customer turns resolve deterministically for replay only.
export function pinnedIstNow(today: string): Date {
  return new Date(`${today}T06:30:00Z`);
}

export type SampleScore = {
  conversation_id: string;
  language: string;
  reason_code: string;
  gold: string;
  predicted: string;
  ok: boolean;
};

const RESCUED_ACTIONS = new Set(["reattempt", "address_update", "prepaid"]);

function accuracySummary(scores: SampleScore[]): string {
  const total = scores.length;
  if (total === 0) return "n/a";
  const ok = scores.filter((s) => s.ok).length;
  return `${ok}/${total} (${((ok / total) * 100).toFixed(1)}%)`;
}

export function buildEvalReportMarkdown(
  scores: SampleScore[],
  usage: TokenUsage,
  priceIn?: number,
  priceOut?: number,
  pinnedDate?: string,
): string {
  const lines: string[] = [];
  lines.push("# Eval report");
  lines.push("");
  if (pinnedDate) {
    lines.push(`Pinned IST date: ${pinnedDate}`);
    lines.push("");
  }
  lines.push(`Overall accuracy: ${accuracySummary(scores)}`);
  lines.push("");

  const langs = [...new Set(scores.map((s) => s.language))].sort();
  lines.push("## Accuracy by language");
  for (const l of langs) {
    lines.push(`- ${l}: ${accuracySummary(scores.filter((s) => s.language === l))}`);
  }
  if (langs.length === 0) lines.push("- (none)");
  lines.push("");

  const reasons = [...new Set(scores.map((s) => s.reason_code))].sort();
  lines.push("## Accuracy by reason code");
  for (const r of reasons) {
    lines.push(`- ${r}: ${accuracySummary(scores.filter((s) => s.reason_code === r))}`);
  }
  if (reasons.length === 0) lines.push("- (none)");
  lines.push("");

  const golds = [...new Set(scores.map((s) => s.gold))].sort();
  const gots = [...new Set(scores.map((s) => s.predicted))].sort();
  lines.push("## Confusion matrix (gold vs got)");
  lines.push("| gold | " + gots.join(" | "));
  lines.push("| --- | " + gots.map(() => "---").join(" | ") + " |");
  for (const g of golds) {
    lines.push(`| ${g} | ` + gots.map((x) => String(scores.filter((s) => s.gold === g && s.predicted === x).length)).join(" | ") + " |");
  }
  lines.push("");

  lines.push("## Token usage");
  lines.push(`- prompt tokens: ${usage.promptTokens}`);
  lines.push(`- completion tokens: ${usage.completionTokens}`);
  lines.push(`- total tokens: ${usage.totalTokens}`);
  lines.push("");

  const hasPricing = typeof priceIn === "number" && typeof priceOut === "number";
  const rescuedCount = scores.filter((s) => RESCUED_ACTIONS.has(s.gold)).length;
  lines.push("## INR cost");
  if (!hasPricing) {
    lines.push("price not configured");
  } else {
    const totalCostInr =
      (usage.promptTokens / 1_000_000) * (priceIn as number) +
      (usage.completionTokens / 1_000_000) * (priceOut as number);
    lines.push("Formula: totalCostInr = Σ (promptTokens/1e6 × LLM_PRICE_INPUT_PER_M + completionTokens/1e6 × LLM_PRICE_OUTPUT_PER_M)");
    if (scores.length > 0) {
      lines.push(`- INR cost per conversation: ${(totalCostInr / scores.length).toFixed(4)} (total ${totalCostInr.toFixed(4)})`);
    }
    if (rescuedCount > 0) {
      lines.push(`- INR cost per rescued shipment: ${(totalCostInr / rescuedCount).toFixed(4)} (total ${totalCostInr.toFixed(4)})`);
    } else {
      lines.push("- INR cost per rescued shipment: n/a (no rescued shipments)");
    }
  }
  lines.push("");

  lines.push("## Honest notes");
  lines.push("- The first 20 conversations were used while fixing bugs.");
  lines.push("- 280 were never used for tuning.");
  lines.push("- Scoring covers the final action only, not wording.");
  lines.push("- The replay uses clean scripted customers, so hidden tests may be harder.");
  lines.push("- sample customers use relative days; Sundays are not bookable, so results depend on the weekday of the run");
  lines.push("");
  return lines.join("\n");
}
