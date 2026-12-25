export type ConversationStatus =
  | "open"
  | "awaiting_customer"
  | "handed_over"
  | "closed"
  | "resolved"
  | "ops_followup"
  | "opted_out";

export type ConversationRecord = {
  id: string;
  tenantKey: string;
  awb: string;
  ndrId?: string | null;
  brand?: string | null;
  reasonCode: string;
  language?: string | null;
  customerHash?: string | null; // HMAC-SHA256 of normalised phone; never a raw phone
  status: ConversationStatus;
  createdAt: string;
  attemptedAt?: string | null; // NDR attempted_at from the TMS payload
  resolvedAt?: string | null;
};

export type MessageRecord = {
  id: number;
  conversationId: string;
  role: "customer" | "agent" | "system" | "human";
  text: string;
  language?: string | null;
  createdAt: string;
};

export type ExistingAddress = {
  line1?: string | null;
  landmark?: string | null;
  city?: string | null;
  pincode?: string | null;
};

export type CreateConversationInput = {
  tenantKey: string;
  tmsKeyEncrypted: string; // ciphertext only; never plaintext
  awb: string;
  ndrId?: string | null;
  brand?: string | null;
  reasonCode: string;
  language?: string | null;
  customerHash?: string | null; // HMAC-SHA256 of normalised phone; never a raw phone
  existingAddress?: ExistingAddress | null; // NDR record on file; seeded into agent state
  attemptedAt?: string | null; // NDR attempted_at from the TMS payload
  openingText: string;
  openingLanguage?: string | null;
};

export function seedCollectedFromAddress(
  existingAddress?: ExistingAddress | null,
): Record<string, string> {
  const collected: Record<string, string> = {};
  if (!existingAddress) return collected;
  for (const key of ["line1", "landmark", "city", "pincode"] as const) {
    const value = existingAddress[key]?.trim();
    if (value) collected[key] = value;
  }
  return collected;
}

export type AppendMessageInput = {
  conversationId: string;
  tenantKey: string;
  role: "customer" | "agent" | "system" | "human";
  text: string;
  language?: string | null;
  metadata?: Record<string, unknown>;
};

export type AgentStateRecord = {
  conversationId: string;
  state: string;
  reasonCode: string;
  language?: string | null;
  collected: Record<string, unknown>;
  pendingAction: string | null;
  askedFor?: string | null;
  pincodeRetries: number;
  redirectCount: number;
  optedOut: boolean;
  handedOver: boolean;
  opsPaused?: boolean;
  outcomeAction?: string | null;
  outcomeStatus?: string | null;
  writebackStatus?: string | null;
  lastActionType?: string | null;
  lastActionIdempotencyKey?: string | null;
};

export type AgentTurnUsageRecord = {
  conversationId: string;
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  fallbackUsed: boolean;
  handedOver: boolean;
  outcomeAction: string;
};

export type ConversationListFilters = {
  status?: string;
  reasonCode?: string;
  language?: string;
  brand?: string;
  dateFrom?: string; // ISO
  dateTo?: string; // ISO
  limit?: number;
};

// Fixed allow-lists shared by both repositories so filter semantics never diverge.
export const CONVERSATION_STATUSES = new Set<string>([
  "open",
  "awaiting_customer",
  "handed_over",
  "closed",
  "resolved",
  "ops_followup",
  "opted_out",
]);

export const ACTIVE_EXCLUDED_STATUSES = new Set<string>([
  "resolved",
  "closed",
  "opted_out",
  "handed_over",
  "ops_followup",
]);

export function normalizeListLimit(raw: unknown): number {
  const n = Number(raw ?? 200);
  if (!Number.isFinite(n)) return 200;
  return Math.max(0, Math.min(Math.floor(n), 500));
}

/**
 * Normalize a DB/JS timestamp to an ISO string with millisecond precision.
 *
 * IMPORTANT: node-postgres returns `timestamp(tz)` columns as JS Date objects.
 * Do NOT do `String(date)` / `date.toString()` before parsing — JS Date#toString()
 * drops milliseconds (e.g. "03:53:45 GMT..." -> .000Z). That breaks equality and
 * makes ordering disagree with SQL. Always preserve milliseconds.
 */
export function toIsoTimestampOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? value.toISOString() : null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}

export function toIsoTimestamp(value: unknown): string {
  const out = toIsoTimestampOrNull(value);
  if (out === null) throw new Error("Invalid timestamp value");
  return out;
}

export function normalizeIso(value: string | null | undefined): string | null {
  return toIsoTimestampOrNull(value);
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 === 1
    ? sorted[(sorted.length - 1) / 2]!
    : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
}

export type ConversationListItem = ConversationRecord & {
  lastMessageAt?: string | null;
  lastMessageText?: string | null;
};

export type OpsMetrics = {
  contacted: number;
  resolved: number;
  rescuedCount: number;
  rescuedPct: number;
  optOuts: number;
  handedOver: number;
  contactRateWithin30MinPct: number;
  medianAttemptToCreateDelayMinutes: number | null;
  avgTimeToResolveMinutes: number | null;
  medianTimeToResolveMinutes: number | null;
  tokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number };
  costPerRescuedShipmentInr: number | null;
  totalCostInr: number | null;
};

export interface ConversationRepo {
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  getConversation(id: string, tenantKey?: string): Promise<ConversationRecord | null>;
  getEncryptedTmsKey(conversationId: string, tenantKey?: string): Promise<string | null>;
  appendMessage(input: AppendMessageInput): Promise<MessageRecord>;
  listMessages(conversationId: string, tenantKey?: string): Promise<MessageRecord[]>;
  getAgentState(conversationId: string): Promise<AgentStateRecord | null>;
  saveAgentTurn(state: AgentStateRecord, usage: AgentTurnUsageRecord): Promise<void>;

  // P5: durable opt-out registry (keyed by HMAC of normalised phone; no raw phones)
  isOptedOut(tenantKey: string, customerHash: string): Promise<boolean>;
  registerOptOut(input: RegisterOptOutInput): Promise<OptOutRecord>;
  markConversationOptedOut(input: { conversationId: string; tenantKey: string; at: string; source?: string }): Promise<void>;

  // P4: timeline / ledger / reminders / ingestion
  appendTimelineEvent(input: TimelineEventInput): Promise<void>;
  listTimeline(awb: string, tenantKey?: string): Promise<Array<{ eventType: string; detail: Record<string, unknown>; createdAt: string }>>;

  getActionLedger(conversationId: string, actionType: string): Promise<ActionLedgerRecord | null>;
  getActionLedgerById(id: string): Promise<ActionLedgerRecord | null>;
  insertActionLedgerPending(input: UpsertActionLedgerInput): Promise<ActionLedgerRecord>;
  updateActionLedger(input: UpsertActionLedgerInput): Promise<ActionLedgerRecord>;
  resetActionLedgerForRetry(input: UpsertActionLedgerInput): Promise<ActionLedgerRecord>;
  listActionLedger(conversationId: string): Promise<ActionLedgerRecord[]>;

  markConversationResolved(input: { conversationId: string; tenantKey: string; resolvedAt: string }): Promise<void>;
  markConversationHandedOver(input: { conversationId: string; tenantKey: string; reason: string }): Promise<void>;
  markConversationOpsFollowup(input: { conversationId: string; tenantKey: string; reason: string }): Promise<void>;

  scheduleReminder(input: { conversationId: string; tenantKey: string; awb: string; dueAt: string }): Promise<void>;
  cancelReminder(conversationId: string): Promise<void>;
  claimDueReminders(nowIso: string, limit: number): Promise<DueReminder[]>;
  markReminderSent(id: number, sentAt: string): Promise<void>;

  ingestNdrEvent(input: NdrIngestInput): Promise<{ inserted: boolean }>;

  // P6: ops console
  listConversations(filters: ConversationListFilters): Promise<ConversationListItem[]>;
  setConversationOpsPaused(input: { conversationId: string; tenantKey?: string; paused: boolean; at: string }): Promise<ConversationRecord | null>;
  getOpsMetrics(input: { dateFrom?: string; dateTo?: string; priceInputPerM?: number; priceOutputPerM?: number }): Promise<OpsMetrics>;
}

export interface HealthChecker {
  checkDb(): Promise<void>;
}

export type TimelineEventType =
  | "ndr_received"
  | "conversation_started"
  | "customer_message"
  | "agent_message"
  | "state_transition"
  | "tms_call"
  | "writeback_result"
  | "takeover"
  | "reminder_sent"
  | "opt_out"
  | "closure";

export type RegisterOptOutInput = {
  tenantKey: string;
  customerHash: string;
  awb?: string | null;
  sourceConversationId?: string | null;
  source?: string;
};

export type OptOutRecord = {
  tenantKey: string;
  customerHash: string;
  awb: string | null;
  sourceConversationId: string | null;
  source: string;
  createdAt: string;
};

export type TimelineEventInput = {
  tenantKey: string;
  conversationId?: string | null;
  awb: string;
  eventType: TimelineEventType;
  detail: Record<string, unknown>; // masked only; never plaintext PII/keys
};

export type ActionLedgerStatus = "pending" | "succeeded" | "failed" | "unknown";

export type ActionLedgerRecord = {
  id: string; // deterministic idempotency key
  tenantKey: string;
  conversationId: string;
  awb: string;
  actionType: string;
  normalizedPayload: Record<string, unknown>;
  status: ActionLedgerStatus;
  tmsResponse?: Record<string, unknown> | null; // masked summary only
  error?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt?: string | null;
};

export type UpsertActionLedgerInput = {
  id: string;
  tenantKey: string;
  conversationId: string;
  awb: string;
  actionType: string;
  normalizedPayload: Record<string, unknown>;
  status: ActionLedgerStatus;
  tmsResponse?: Record<string, unknown> | null;
  error?: Record<string, unknown> | null;
  lastVerifiedAt?: string | null;
};

export type ReminderRecord = {
  id: number;
  conversationId: string;
  tenantKey: string;
  awb: string;
  dueAt: string;
  status: "pending" | "claimed" | "sent" | "cancelled";
  attempts: number;
};

export type DueReminder = ReminderRecord & {
  language?: string | null;
  brand?: string | null;
  customerHash?: string | null;
};

export type NdrIngestInput = {
  tenantKey: string;
  ndrId: string;
  awb: string;
  brand?: string | null;
  reasonCode: string;
  attemptedAt?: string | null;
  customerHash?: string | null; // HMAC-SHA256 of normalised phone; never a raw phone
  payload: Record<string, unknown>; // PII-sanitised TMS NDR payload (system record) - never log
  source: "poll" | "webhook";
};
