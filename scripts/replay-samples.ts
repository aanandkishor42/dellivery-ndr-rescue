import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/env.js";
import { createAgentDeps } from "../src/agent/factory.js";
import {
  initialAgentState,
  runAgentTurn,
  type AgentOutcomeAction,
  type AgentTurnResult,
} from "../src/agent/stateMachine.js";
import { normalizeLanguage } from "../src/conversations/opening.js";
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

type Args = { limit?: number; delayMs: number };

function parseArgs(argv: string[]): Args {
  const args: Args = { delayMs: 0 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--limit") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new Error("--limit must be a positive integer");
      args.limit = n;
    } else if (flag === "--delay-ms") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error("--delay-ms must be a non-negative integer");
      args.delayMs = n;
    } else if (flag === "--help" || flag === "-h") {
      console.log("Usage: npx tsx scripts/replay-samples.ts [--limit N] [--delay-ms N]");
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

function finalAction(results: AgentTurnResult[]): AgentOutcomeAction {
  for (let i = results.length - 1; i >= 0; i--) {
    if (results[i].outcome.action !== "none") return results[i].outcome.action;
  }
  return "none";
}

function expectedToOutcome(goldAction: string): AgentOutcomeAction | "no_reply" {
  if (goldAction === "no_reply") return "no_reply";
  return goldAction as AgentOutcomeAction;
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
  const samples = lines.map((l) => JSON.parse(l) as Sample).slice(0, args.limit);

  const agentDeps = createAgentDeps(env, {
    // Model name and usage only; no prompts, replies or keys in logs.
    info: (obj, msg) => console.log(`[llm] ${msg} ${JSON.stringify(obj)}`),
  });

  let totalUsage = emptyUsage();
  let fallbackTurns = 0;
  let takenOverTurns = 0;
  const byLanguage: Array<{ key: string; ok: boolean }> = [];
  const byReason: Array<{ key: string; ok: boolean }> = [];
  const fieldChecks: Record<string, { ok: number; total: number }> = {
    day_offset: { ok: 0, total: 0 },
    slot: { ok: 0, total: 0 },
    line1: { ok: 0, total: 0 },
    landmark: { ok: 0, total: 0 },
    pincode: { ok: 0, total: 0 },
  };
  let correct = 0;

  console.log(`Replaying ${samples.length} sample conversations (delay ${args.delayMs}ms)`);
  console.log("Primary/Fallback models come from LLM_MODEL / LLM_FALLBACK_MODEL.");

  for (const sample of samples) {
    const language = normalizeLanguage(sample.language);
    let state = initialAgentState(sample.reason_code, language);
    const results: AgentTurnResult[] = [];

    for (const text of sample.customer_turns) {
      const res = await runAgentTurn(agentDeps, {
        state,
        customerText: text,
        pincodeChecker: localPincodeChecker,
      });
      state = res.state;
      results.push(res);
      totalUsage = addUsage(totalUsage, res.usage);
      if (res.fallbackUsed) fallbackTurns++;
      if (res.state.handedOver) takenOverTurns++;
    }

    const expected = expectedToOutcome(sample.gold.action);
    const predicted = finalAction(results);
    const ok = predicted === expected;
    if (ok) correct++;
    byLanguage.push({ key: sample.language, ok });
    byReason.push({ key: sample.reason_code, ok });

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
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Replay failed: ${message}`);
  process.exit(1);
});
