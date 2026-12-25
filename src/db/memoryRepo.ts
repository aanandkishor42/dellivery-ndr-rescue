import crypto from "node:crypto";
import type {
  ActionLedgerRecord,
  ActionLedgerStatus,
  AgentStateRecord,
  AgentTurnUsageRecord,
  AppendMessageInput,
  ConversationRecord,
  ConversationRepo,
  CreateConversationInput,
  DueReminder,
  HealthChecker,
  MessageRecord,
  NdrIngestInput,
  OptOutRecord,
  RegisterOptOutInput,
  TimelineEventInput,
  UpsertActionLedgerInput,
} from "./repo.js";
import {
  ACTIVE_EXCLUDED_STATUSES,
  CONVERSATION_STATUSES,
  median,
  normalizeIso,
  normalizeListLimit,
  seedCollectedFromAddress,
} from "./repo.js";

export class InMemoryRepo implements ConversationRepo, HealthChecker {
  readonly conversations = new Map<string, ConversationRecord & { resolvedAt?: string | null }>();
  readonly encryptedKeys = new Map<string, string>();
  readonly messages: MessageRecord[] = [];
  readonly agentStates = new Map<string, AgentStateRecord>();
  readonly agentTurns: AgentTurnUsageRecord[] = [];
  readonly timeline: Array<{ tenantKey: string; conversationId: string | null; awb: string; eventType: string; detail: Record<string, unknown>; createdAt: string }> = [];
  readonly actions = new Map<string, ActionLedgerRecord>();
  readonly reminders = new Map<string, { id: number; conversationId: string; tenantKey: string; awb: string; dueAt: string; status: "pending" | "claimed" | "sent" | "cancelled"; attempts: number; sentAt?: string | null }>();
  readonly ndrEvents = new Map<string, string | null>(); // tenantKey::ndrId -> attemptedAt
  readonly optOuts = new Map<string, OptOutRecord>(); // tenantKey::customerHash
  private messageId = 1;
  private reminderId = 1;
  dbHealthy = true;

  async checkDb(): Promise<void> {
    if (!this.dbHealthy) throw new Error("db unavailable");
  }

  async createConversation(input: CreateConversationInput): Promise<ConversationRecord> {
    const now = new Date().toISOString();
    const conv: ConversationRecord = {
      id: crypto.randomUUID(),
      tenantKey: input.tenantKey,
      awb: input.awb,
      ndrId: input.ndrId ?? null,
      brand: input.brand ?? null,
      reasonCode: input.reasonCode,
      language: input.language ?? null,
      customerHash: input.customerHash ?? null,
      status: "awaiting_customer",
      createdAt: now,
      attemptedAt: normalizeIso(input.attemptedAt),
      resolvedAt: null,
    };
    this.conversations.set(conv.id, conv);
    this.encryptedKeys.set(conv.id, input.tmsKeyEncrypted);
    this.agentStates.set(conv.id, {
      conversationId: conv.id,
      state: "opened",
      reasonCode: conv.reasonCode,
      language: conv.language ?? null,
      collected: seedCollectedFromAddress(input.existingAddress),
      pendingAction: null,
      askedFor: null,
      pincodeRetries: 0,
      redirectCount: 0,
      optedOut: false,
      handedOver: false,
      opsPaused: false,
    });
    if (input.openingText) {
      this.messages.push({
        id: this.messageId++,
        conversationId: conv.id,
        role: "agent",
        text: input.openingText,
        language: input.openingLanguage ?? input.language ?? null,
        createdAt: now,
      });
    }
    this.timeline.push({
      tenantKey: conv.tenantKey,
      conversationId: conv.id,
      awb: conv.awb,
      eventType: "conversation_started",
      detail: { reason_code: conv.reasonCode, ndr_id: conv.ndrId ?? null },
      createdAt: now,
    });
    return conv;
  }

  async getConversation(id: string, tenantKey?: string): Promise<ConversationRecord | null> {
    const conv = this.conversations.get(id) ?? null;
    if (!conv) return null;
    if (tenantKey && conv.tenantKey !== tenantKey) return null;
    return conv;
  }

  async getEncryptedTmsKey(conversationId: string, tenantKey?: string): Promise<string | null> {
    const conv = await this.getConversation(conversationId, tenantKey);
    if (!conv) return null;
    return this.encryptedKeys.get(conversationId) ?? null;
  }

  async appendMessage(input: AppendMessageInput): Promise<MessageRecord> {
    const conv = this.conversations.get(input.conversationId);
    if (!conv || conv.tenantKey !== input.tenantKey) {
      throw new Error("Conversation not found");
    }
    const msg: MessageRecord = {
      id: this.messageId++,
      conversationId: input.conversationId,
      role: input.role,
      text: input.text,
      language: input.language ?? null,
      createdAt: new Date().toISOString(),
    };
    this.messages.push(msg);
    return msg;
  }

  async listMessages(conversationId: string, tenantKey?: string): Promise<MessageRecord[]> {
    if (tenantKey) {
      const conv = this.conversations.get(conversationId);
      if (!conv || conv.tenantKey !== tenantKey) return [];
    }
    return this.messages.filter((m) => m.conversationId === conversationId);
  }

  async getAgentState(conversationId: string): Promise<AgentStateRecord | null> {
    return this.agentStates.get(conversationId) ?? null;
  }

  async saveAgentTurn(state: AgentStateRecord, usage: AgentTurnUsageRecord): Promise<void> {
    const prev = this.agentStates.get(state.conversationId);
    this.agentStates.set(state.conversationId, { ...prev, ...state, opsPaused: state.opsPaused ?? prev?.opsPaused ?? false });
    this.agentTurns.push({ ...usage, outcomeAction: usage.outcomeAction ?? "none" });
    const conv = this.conversations.get(state.conversationId);
    if (conv) {
      // Preserve terminal resolved/closed/opted_out statuses set by writeback/reminder flows.
      if (conv.status !== "resolved" && conv.status !== "closed" && conv.status !== "opted_out") {
        if (state.opsPaused) {
          conv.status = "handed_over";
        } else {
          conv.status = state.optedOut || state.state === "closed_abuse"
            ? "closed"
            : state.handedOver
              ? "handed_over"
              : "awaiting_customer";
        }
      }
    }
  }

  async appendTimelineEvent(input: TimelineEventInput): Promise<void> {
    this.timeline.push({
      tenantKey: input.tenantKey,
      conversationId: input.conversationId ?? null,
      awb: input.awb,
      eventType: input.eventType,
      detail: { ...input.detail },
      createdAt: new Date().toISOString(),
    });
  }

  async listTimeline(awb: string, tenantKey?: string): Promise<Array<{ eventType: string; detail: Record<string, unknown>; createdAt: string }>> {
    return this.timeline
      .filter((t) => t.awb === awb && (!tenantKey || t.tenantKey === tenantKey))
      .map((t) => ({ eventType: t.eventType, detail: { ...t.detail }, createdAt: t.createdAt }));
  }

  private actionKey(conversationId: string, actionType: string): string {
    return `${conversationId}::${actionType}`;
  }

  async getActionLedger(conversationId: string, actionType: string): Promise<ActionLedgerRecord | null> {
    return this.actions.get(this.actionKey(conversationId, actionType)) ?? null;
  }

  async getActionLedgerById(id: string): Promise<ActionLedgerRecord | null> {
    for (const a of this.actions.values()) if (a.id === id) return a;
    return null;
  }

  async insertActionLedgerPending(input: UpsertActionLedgerInput): Promise<ActionLedgerRecord> {
    const k = this.actionKey(input.conversationId, input.actionType);
    const existing = this.actions.get(k);
    if (existing) return existing; // idempotent insert: keep existing logical row
    const now = new Date().toISOString();
    const rec: ActionLedgerRecord = {
      id: input.id,
      tenantKey: input.tenantKey,
      conversationId: input.conversationId,
      awb: input.awb,
      actionType: input.actionType,
      normalizedPayload: { ...input.normalizedPayload },
      status: input.status,
      tmsResponse: input.tmsResponse ?? null,
      error: input.error ?? null,
      createdAt: now,
      updatedAt: now,
      lastVerifiedAt: input.lastVerifiedAt ?? null,
    };
    this.actions.set(k, rec);
    return rec;
  }

  async updateActionLedger(input: UpsertActionLedgerInput): Promise<ActionLedgerRecord> {
    const k = this.actionKey(input.conversationId, input.actionType);
    const existing = this.actions.get(k);
    if (!existing) {
      return this.insertActionLedgerPending(input);
    }
    existing.status = input.status;
    existing.tmsResponse = input.tmsResponse ?? existing.tmsResponse ?? null;
    existing.error = input.error ?? null;
    existing.updatedAt = new Date().toISOString();
    existing.lastVerifiedAt = input.lastVerifiedAt ?? existing.lastVerifiedAt ?? null;
    // keep original deterministic id/payload
    return existing;
  }

  async resetActionLedgerForRetry(input: UpsertActionLedgerInput): Promise<ActionLedgerRecord> {
    const k = this.actionKey(input.conversationId, input.actionType);
    const existing = this.actions.get(k);
    if (!existing) {
      return this.insertActionLedgerPending(input);
    }
    existing.id = input.id;
    existing.normalizedPayload = { ...input.normalizedPayload };
    existing.status = input.status;
    existing.tmsResponse = input.tmsResponse ?? null;
    existing.error = input.error ?? null;
    existing.updatedAt = new Date().toISOString();
    existing.lastVerifiedAt = input.lastVerifiedAt ?? null;
    return existing;
  }

  async markConversationResolved(input: { conversationId: string; tenantKey: string; resolvedAt: string }): Promise<void> {
    const conv = this.conversations.get(input.conversationId);
    if (!conv || conv.tenantKey !== input.tenantKey) return;
    conv.status = "resolved";
    conv.resolvedAt = normalizeIso(input.resolvedAt) ?? input.resolvedAt;
  }

  async markConversationHandedOver(input: { conversationId: string; tenantKey: string; reason: string }): Promise<void> {
    const conv = this.conversations.get(input.conversationId);
    if (!conv || conv.tenantKey !== input.tenantKey) return;
    conv.status = "handed_over";
    const state = this.agentStates.get(input.conversationId);
    if (state) {
      state.handedOver = true;
      state.state = "handed_over";
      state.opsPaused = false;
    }
  }

  async isOptedOut(tenantKey: string, customerHash: string): Promise<boolean> {
    if (!customerHash) return false;
    return this.optOuts.has(`${tenantKey}::${customerHash}`);
  }

  async registerOptOut(input: RegisterOptOutInput): Promise<OptOutRecord> {
    const key = `${input.tenantKey}::${input.customerHash}`;
    const existing = this.optOuts.get(key);
    if (existing) return existing;
    const record: OptOutRecord = {
      tenantKey: input.tenantKey,
      customerHash: input.customerHash,
      awb: input.awb ?? null,
      sourceConversationId: input.sourceConversationId ?? null,
      source: input.source ?? "customer_message",
      createdAt: new Date().toISOString(),
    };
    this.optOuts.set(key, record);
    // Cancel all pending/claimed reminders for this customer in this tenant.
    for (const conv of this.conversations.values()) {
      if (conv.tenantKey === input.tenantKey && conv.customerHash === input.customerHash) {
        await this.cancelReminder(conv.id);
      }
    }
    return record;
  }

  async markConversationOptedOut(input: { conversationId: string; tenantKey: string; at: string; source?: string }): Promise<void> {
    const conv = this.conversations.get(input.conversationId);
    if (!conv || conv.tenantKey !== input.tenantKey) return;
    const at = normalizeIso(input.at) ?? input.at;
    conv.status = "opted_out";
    conv.resolvedAt = at;
    await this.cancelReminder(conv.id);
    const state = this.agentStates.get(input.conversationId);
    if (state) {
      state.optedOut = true;
      state.handedOver = false;
      state.state = "closed_opted_out";
    }
    await this.appendTimelineEvent({
      tenantKey: conv.tenantKey,
      conversationId: conv.id,
      awb: conv.awb,
      eventType: "opt_out",
      detail: { source: input.source ?? "stop" },
    });
  }

  async markConversationOpsFollowup(input: { conversationId: string; tenantKey: string; reason: string }): Promise<void> {
    const conv = this.conversations.get(input.conversationId);
    if (!conv || conv.tenantKey !== input.tenantKey) return;
    conv.status = "ops_followup";
    // Do NOT mark agent state as handed_over; customer may reply and resume normal flow.
  }

  async scheduleReminder(input: { conversationId: string; tenantKey: string; awb: string; dueAt: string }): Promise<void> {
    const dueAt = normalizeIso(input.dueAt) ?? input.dueAt;
    const existing = this.reminders.get(input.conversationId);
    if (existing) {
      // Only one reminder may ever be sent. If already sent/cancelled, do not create another.
      if (existing.status === "sent") return;
      if (existing.status === "pending") {
        existing.dueAt = dueAt; // reschedule pending reminder (customer replied)
        existing.awb = input.awb;
        return;
      }
      return;
    }
    this.reminders.set(input.conversationId, {
      id: this.reminderId++,
      conversationId: input.conversationId,
      tenantKey: input.tenantKey,
      awb: input.awb,
      dueAt,
      status: "pending",
      attempts: 0,
    });
  }

  async cancelReminder(conversationId: string): Promise<void> {
    const r = this.reminders.get(conversationId);
    if (r && (r.status === "pending" || r.status === "claimed")) r.status = "cancelled";
  }

  async claimDueReminders(nowIso: string, limit: number): Promise<DueReminder[]> {
    const due = [...this.reminders.values()]
      .filter((r) => r.status === "pending" && r.dueAt <= nowIso)
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .slice(0, limit);
    const out: DueReminder[] = [];
    for (const r of due) {
      r.attempts += 1;
      const conv = this.conversations.get(r.conversationId);
      const state = this.agentStates.get(r.conversationId);
      // skip if conversation is already closed/resolved/handed_over/ops_followup/opted_out,
      // or if the customer has a durable opt-out in this tenant.
      if (
        !conv ||
        conv.status === "resolved" ||
        conv.status === "closed" ||
        conv.status === "handed_over" ||
        conv.status === "ops_followup" ||
        conv.status === "opted_out" ||
        state?.optedOut ||
        (await this.isOptedOut(r.tenantKey, conv.customerHash ?? ""))
      ) {
        r.status = "cancelled";
        continue;
      }
      // Mark claimed inside the claim so no other worker can claim/send the same reminder.
      r.status = "claimed";
      out.push({
        id: r.id,
        conversationId: r.conversationId,
        tenantKey: r.tenantKey,
        awb: r.awb,
        dueAt: r.dueAt,
        status: r.status,
        attempts: r.attempts,
        language: state?.language ?? conv.language ?? "en",
        brand: conv.brand ?? null,
        customerHash: conv.customerHash ?? null,
      });
    }
    return out;
  }

  async markReminderSent(id: number, sentAt: string): Promise<void> {
    for (const r of this.reminders.values()) {
      if (r.id === id) {
        r.status = "sent";
        r.sentAt = normalizeIso(sentAt) ?? sentAt;
      }
    }
  }

  async ingestNdrEvent(input: NdrIngestInput): Promise<{ inserted: boolean }> {
    const key = `${input.tenantKey}::${input.ndrId}`;
    if (this.ndrEvents.has(key)) return { inserted: false };
    const attemptedAt = normalizeIso(input.attemptedAt);
    this.ndrEvents.set(key, attemptedAt);
    // Backfill attempted_at on any existing conversation for this NDR shipment.
    if (attemptedAt) {
      for (const conv of this.conversations.values()) {
        if (conv.tenantKey === input.tenantKey && conv.awb === input.awb && !conv.attemptedAt) {
          conv.attemptedAt = attemptedAt;
        }
      }
    }
    this.timeline.push({
      tenantKey: input.tenantKey,
      conversationId: null,
      awb: input.awb,
      eventType: "ndr_received",
      detail: { ndr_id: input.ndrId, reason_code: input.reasonCode, source: input.source },
      createdAt: new Date().toISOString(),
    });
    return { inserted: true };
  }
  async listActionLedger(conversationId: string): Promise<any[]> {
    return [...this.actions.values()].filter((a) => a.conversationId === conversationId);
  }

  async listConversations(filters: any): Promise<any[]> {
    let rows = [...this.conversations.values()];
    if (filters.status) {
      if (filters.status === "active") rows = rows.filter((c) => !ACTIVE_EXCLUDED_STATUSES.has(c.status));
      else if (CONVERSATION_STATUSES.has(filters.status)) rows = rows.filter((c) => c.status === filters.status);
      else return []; // unknown status: no rows (matches PgRepo)
    }
    if (filters.reasonCode) rows = rows.filter((c) => c.reasonCode === filters.reasonCode);
    if (filters.language) rows = rows.filter((c) => c.language === filters.language);
    if (filters.brand) rows = rows.filter((c) => c.brand === filters.brand);
    if (filters.dateFrom) rows = rows.filter((c) => c.createdAt >= filters.dateFrom);
    if (filters.dateTo) rows = rows.filter((c) => c.createdAt <= filters.dateTo);

    const withLast = rows.map((c) => {
      const msgs = this.messages.filter((m) => m.conversationId === c.id);
      const last = msgs[msgs.length - 1];
      return { ...c, lastMessageAt: last?.createdAt ?? null, lastMessageText: last?.text ?? null };
    });

    // Documented order (must match PgRepo + contract test): most recent activity first =
    // lastMessageAt desc (nulls last), then createdAt desc, then id desc.
    withLast.sort((a, b) => {
      const am = a.lastMessageAt ?? null;
      const bm = b.lastMessageAt ?? null;
      if (am !== bm) {
        if (am === null) return 1;
        if (bm === null) return -1;
        if (am > bm) return -1;
        if (am < bm) return 1;
      }
      if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
      return b.id.localeCompare(a.id);
    });

    return withLast.slice(0, normalizeListLimit(filters.limit));
  }

  async setConversationOpsPaused(input: { conversationId: string; tenantKey?: string; paused: boolean; at: string }): Promise<any> {
    const conv = this.conversations.get(input.conversationId);
    if (!conv) return null;
    if (input.tenantKey && conv.tenantKey !== input.tenantKey) return null;
    const state = this.agentStates.get(input.conversationId);
    if (state) {
      state.opsPaused = input.paused;
      state.handedOver = input.paused ? true : false;
      if (input.paused) state.state = 'handed_over';
      else if (state.state === 'handed_over') state.state = 'collecting';
    }
    if (input.paused) {
      conv.status = 'handed_over';
      await this.cancelReminder(conv.id);
    } else {
      if (conv.status === 'handed_over') conv.status = 'awaiting_customer';
      if (conv.status === 'awaiting_customer' || conv.status === 'open') {
        const dueAt = new Date(new Date(input.at).getTime() + 30*60*1000).toISOString();
        await this.scheduleReminder({ conversationId: conv.id, tenantKey: conv.tenantKey, awb: conv.awb, dueAt });
      }
    }
    return conv;
  }

  async getOpsMetrics(input: { dateFrom?: string; dateTo?: string; priceInputPerM?: number; priceOutputPerM?: number }): Promise<any> {
    const inRange = (iso: string) => (!input.dateFrom || iso >= input.dateFrom) && (!input.dateTo || iso <= input.dateTo);
    const convs = [...this.conversations.values()].filter((c)=>inRange(c.createdAt));
    const convIds = new Set(convs.map(c=>c.id));
    const contacted = convs.filter((c)=> this.messages.some(m=>m.conversationId===c.id && m.role==='customer')).length;
    const resolved = convs.filter((c)=>c.status==='resolved').length;
    const optOuts = convs.filter((c)=>c.status==='opted_out').length;
    const handedOver = convs.filter((c)=>c.status==='handed_over').length;
    const rescuedActions = [...this.actions.values()].filter((a)=> convIds.has(a.conversationId) && a.status==='succeeded' && ['reattempt','address_update','prepaid'].includes(a.actionType));
    const rescuedConversations = new Set(rescuedActions.map(a=>a.conversationId));
    const rescuedCount = rescuedConversations.size;
    const rescuedPct = contacted > 0 ? (rescuedCount / contacted) * 100 : 0;
    // docs/discovery.md: contact rate within 30 minutes = share of conversations
    // whose created_at is within 30 minutes AFTER the NDR's attempted_at.
    let within30Num = 0;
    const attemptDelays: number[] = [];
    for (const c of convs) {
      if (!c.attemptedAt) continue;
      const delayMin = (new Date(c.createdAt).getTime() - new Date(c.attemptedAt).getTime()) / 60000;
      if (!Number.isFinite(delayMin)) continue;
      attemptDelays.push(delayMin);
      if (delayMin >= 0 && delayMin <= 30) within30Num += 1;
    }
    const contactRateWithin30MinPct = convs.length > 0 ? (within30Num / convs.length) * 100 : 0;
    const medianAttemptToCreateDelayMinutes = median(attemptDelays);
    const resolveMins = [];
    for (const c of convs) {
      if (c.status === 'resolved' && c.resolvedAt) {
        const mins = (new Date(c.resolvedAt).getTime() - new Date(c.createdAt).getTime()) / 60000;
        if (Number.isFinite(mins) && mins >= 0) resolveMins.push(mins);
      }
    }
    const avgTimeToResolveMinutes = resolveMins.length ? resolveMins.reduce((a,b)=>a+b,0)/resolveMins.length : null;
    const medianTimeToResolveMinutes = median(resolveMins);
    const turns = this.agentTurns.filter((t)=> convIds.has(t.conversationId));
    const tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    for (const t of turns) { tokenUsage.promptTokens += t.promptTokens||0; tokenUsage.completionTokens += t.completionTokens||0; tokenUsage.totalTokens += t.totalTokens||0; }
    const priceIn = input.priceInputPerM;
    const priceOut = input.priceOutputPerM;
    const hasPricing = typeof priceIn === 'number' && typeof priceOut === 'number';
    const totalCostInr = hasPricing ? (tokenUsage.promptTokens/1_000_000)*priceIn + (tokenUsage.completionTokens/1_000_000)*priceOut : null;
    const costPerRescuedShipmentInr = (hasPricing && rescuedCount>0 && totalCostInr !== null) ? (totalCostInr / rescuedCount) : null;
    return { contacted, resolved, rescuedCount, rescuedPct, optOuts, handedOver, contactRateWithin30MinPct, medianAttemptToCreateDelayMinutes, avgTimeToResolveMinutes, medianTimeToResolveMinutes, tokenUsage, costPerRescuedShipmentInr, totalCostInr };
  }

}
