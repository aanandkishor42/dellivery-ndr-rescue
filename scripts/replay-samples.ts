import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/env.js";
import { createAgentDeps } from "../src/agent/factory.js";
import { scoreConversation, type PredictedAction } from "../src/agent/scorer.js";
import {
  initialAgentState,
  runAgentTurn,
  type AgentState,
  type AgentTurnResult,
} from "../src/agent/stateMachine.js";
import { normalizeLanguage } from "../src/conversations/opening.js";
import { maskForPrompt, type KnownPii } from "../src/lib/piiPrompt.js";
import { addUsage, emptyUsage, type TokenUsage } from "../src/llm/types.js";
import type { PincodeChecker } from "../src/agent/validators.js";

type Sample = {
  conversation_id: string;
  reason_code: string;
  language: string;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: {
    action: string;
    day_offset?: number | null;
    slot?: string | null;
    line1?: string | null;
    landmark?: string | null;
    pincode?: string | null;
    must_reject_pincode?: string | null;
    expected_behaviour?: string | null;
  };
};

type Args = {
  limit?: number;
  offset: number;
  delayMs: number;
  id?: string;
  verbose: boolean;
  quiet: boolean;
  report?: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { offset: 0, delayMs: 0, verbose: false, quiet: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--id") {
      const id = argv[++i];
      if (!id) throw new Error("--id requires a conversation id");
      args.id = id;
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
      console.log(
        "Usage: npx tsx scripts/replay-samples.ts " +
          "[--id CONV001] [--verbose | --quiet] [--offset N] [--limit N] [--delay-ms N] [--report]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return args;
}

// Local stand-in for GET /v1/pincodes/{pincode} in replay (same rule as the TMS sandbox).
const localPincodeChecker: PincodeChecker = async (pincode) => {
  const valid = /^\d{6}$/.test(pincode);
  return { valid, serviceable: valid && pincode !== "999999" };
};

function expectedToOutcome(goldAction: string): PredictedAction {
  return goldAction === "no_reply" ? "no_reply" : (goldAction as PredictedAction);
}

function printBreakdown(title: string, rows: Array<{ key: string; ok: boolean }>): void {
  console.log(`\n${title}`);
  const grouped = new Map<string, { ok: number; total: number }>();
  for (const row of rows) {
    const g = grouped.get(row.key) ?? { ok: 0, total: 0 };
    g.total++;
    if (row.ok) g.ok++;
    grouped.set(row.key, g);
  }
  for (const [key, g] of [...grouped.entries()].sort()) {
    const pct = ((g.ok / g.total) * 100).toFixed(1);
    console.log(`  ${key.padEnd(28)} ${String(g.ok).padStart(3)}/${String(g.total).padEnd(3)}  ${pct}%`);
  }
}

type SampleScore = {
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

function buildEvalReportMarkdown(scores: SampleScore[], usage: TokenUsage, priceIn?: number, priceOut?: number): string {
  const lines: string[] = [];
  lines.push("# Eval report");
  lines.push("");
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
  lines.push("");
  return lines.join("\n");
}

// Replay verbose output is PII-masked too, including state.collected and replies.
function piiForDisplay(sample: Sample, state: AgentState): KnownPii {
  return {
    city: state.collected.city ?? sample.city,
    addressLine1: state.collected.line1,
    landmark: state.collected.landmark,
    pincode: state.collected.pincode,
  };
}

function maskDisplay(text: string, sample: Sample, ...states: AgentState[]): string {
  let out = text;
  for (const state of states) out = maskForPrompt(out, piiForDisplay(sample, state)).text;
  return out;
}

function displayState(state: AgentState, sample: Sample): string {
  return JSON.stringify({
    phase: state.phase,
    pendingAction: state.pendingAction,
    askedFor: state.askedFor,
    pincodeRetries: state.pincodeRetries ?? 0,
    redirectCount: state.redirectCount,
    handedOver: state.handedOver,
    collected: Object.fromEntries(
      Object.entries(state.collected).map(([key, value]) => [
        key,
        typeof value === "string" ? maskDisplay(value, sample, state) : value,
      ]),
    ),
  });
}

function printTurnDiagnostics(
  turnIndex: number,
  sample: Sample,
  stateBefore: AgentState,
  res: AgentTurnResult,
): void {
  console.log(`    turn ${turnIndex}`);
  console.log(`      customer (masked): ${res.diagnostics.maskedText}`);
  console.log(`      extracted (masked): ${JSON.stringify(res.diagnostics.extracted)}`);
  console.log(`      state before: ${displayState(stateBefore, sample)}`);
  console.log(`      state after:  ${displayState(res.state, sample)}`);
  console.log(
    `      validator:    ${res.diagnostics.validation ? JSON.stringify(res.diagnostics.validation) : "none"}`,
  );
  console.log(`      reply (masked): ${maskDisplay(res.replyText, sample, stateBefore, res.state)}`);
  console.log(`      outcome:      ${res.outcome.action}/${res.outcome.status} model=${res.modelUsed ?? "none"}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const env = loadEnv(process.env);
  if (!env.GEMINI_API_KEY || !env.LLM_MODEL) {
    console.error("GEMINI_API_KEY and LLM_MODEL are required to replay live samples.");
    process.exit(1);
  }

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const lines = (await fs.readFile(path.join(root, "docs/source/sample_conversations.jsonl"), "utf8"))
    .trim()
    .split(/\r?\n/);
  const all = lines.map((l) => JSON.parse(l) as Sample);
  const filtered = args.id ? all.filter((s) => s.conversation_id === args.id) : all.slice(args.offset);
  const samples = args.limit != null ? filtered.slice(0, args.limit) : filtered;

  const agentDeps = createAgentDeps(env, {
    // Model name and usage only; no prompts, replies or keys in logs. Quiet by default.
    info: (obj, msg) => {
      if (args.verbose) console.log(`[llm] ${msg} ${JSON.stringify(obj)}`);
    },
  });

  let totalUsage = emptyUsage();
  let fallbackTurns = 0;
  let takenOverTurns = 0;
  const byLanguage: Array<{ key: string; ok: boolean }> = [];
  const byReason: Array<{ key: string; ok: boolean }> = [];
  const sampleScores: SampleScore[] = [];
  const fieldChecks: Record<string, { ok: number; total: number }> = {
    day_offset: { ok: 0, total: 0 },
    slot: { ok: 0, total: 0 },
    line1: { ok: 0, total: 0 },
    landmark: { ok: 0, total: 0 },
    pincode: { ok: 0, total: 0 },
  };
  let correct = 0;

  console.log(`Replaying ${samples.length} sample conversations (delay ${args.delayMs}ms, ${args.verbose ? "verbose" : "quiet"})`);
  console.log("Primary/Fallback models come from LLM_MODEL / LLM_FALLBACK_MODEL.");

  for (const sample of samples) {
    const language = normalizeLanguage(sample.language);
    // City (and any other NDR address fields on file) default from the shipment's NDR record.
    let state = initialAgentState(sample.reason_code, language, { city: sample.city });
    const results: AgentTurnResult[] = [];

    if (args.verbose) console.log(`\n${sample.conversation_id} (${sample.language}, ${sample.reason_code})`);
    for (const [index, text] of sample.customer_turns.entries()) {
      const stateBefore = state;
      const res = await runAgentTurn(agentDeps, {
        state,
        customerText: text,
        pincodeChecker: localPincodeChecker,
        knownPii: { city: sample.city },
      });
      state = res.state;
      results.push(res);
      totalUsage = addUsage(totalUsage, res.usage);
      if (res.fallbackUsed) fallbackTurns++;
      if (res.state.handedOver) takenOverTurns++;
      if (args.verbose) printTurnDiagnostics(index + 1, sample, stateBefore, res);
    }

    const expected = expectedToOutcome(sample.gold.action);
    const predicted = scoreConversation(results);
    const ok = predicted === expected;
    if (ok) correct++;
    byLanguage.push({ key: sample.language, ok });
    byReason.push({ key: sample.reason_code, ok });
    sampleScores.push({ conversation_id: sample.conversation_id, language: sample.language, reason_code: sample.reason_code, gold: sample.gold.action, predicted, ok });

    if (sample.gold.day_offset != null || sample.gold.slot) {
      fieldChecks.day_offset.total++;
      fieldChecks.slot.total++;
      if (state.collected.date) fieldChecks.day_offset.ok++;
      if (state.collected.slot && state.collected.slot === sample.gold.slot) fieldChecks.slot.ok++;
    }
    if (sample.gold.line1) {
      for (const field of ["line1", "landmark", "pincode"] as const) {
        fieldChecks[field].total++;
        if (state.collected[field] === sample.gold[field]) fieldChecks[field].ok++;
      }
    }

    console.log(
      `${sample.conversation_id} ${sample.language.padEnd(8)} ${sample.reason_code.padEnd(26)} ` +
        `gold=${sample.gold.action.padEnd(15)} got=${predicted.padEnd(15)} ${ok ? "OK" : "MISS"}`,
    );

    if (args.delayMs > 0 && sample !== samples[samples.length - 1]) {
      await new Promise<void>((resolve) => setTimeout(resolve, args.delayMs));
    }
  }

  console.log(`\nOverall action accuracy: ${correct}/${samples.length} (${((correct / samples.length) * 100).toFixed(1)}%)`);
  printBreakdown("Accuracy by language", byLanguage);
  printBreakdown("Accuracy by reason code", byReason);
  console.log("\nExtracted field accuracy (confirmation-stage samples)");
  for (const [field, c] of Object.entries(fieldChecks)) {
    if (c.total === 0) continue;
    console.log(`  ${field.padEnd(28)} ${c.ok}/${c.total}`);
  }
  console.log("\nToken usage");
  console.log(`  prompt: ${totalUsage.promptTokens}, completion: ${totalUsage.completionTokens}, total: ${totalUsage.totalTokens}`);
  console.log(`  fallback turns: ${fallbackTurns}, human takeover turns: ${takenOverTurns}`);

  if (args.report) {
    const md = buildEvalReportMarkdown(sampleScores, totalUsage, env.LLM_PRICE_INPUT_PER_M, env.LLM_PRICE_OUTPUT_PER_M);
    const reportPath = path.join(root, "docs/eval-report.md");
    await fs.writeFile(reportPath, md, "utf8");
    console.log(`\nReport written to ${reportPath}`);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Replay failed: ${message}`);
  process.exit(1);
});
