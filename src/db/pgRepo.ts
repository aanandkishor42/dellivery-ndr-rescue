import crypto from "node:crypto";
import pg from "pg";
import type {
  AgentStateRecord,
  AgentTurnUsageRecord,
  AppendMessageInput,
  ConversationListFilters,
  ConversationRecord,
  ConversationRepo,
  CreateConversationInput,
  HealthChecker,
  MessageRecord,
  OptOutRecord,
  RegisterOptOutInput,
} from "./repo.js";
import {
  ACTIVE_EXCLUDED_STATUSES,
  CONVERSATION_STATUSES,
  median,
  normalizeIso,
  normalizeListLimit,
  seedCollectedFromAddress,
  toIsoTimestamp,
  toIsoTimestampOrNull,
} from "./repo.js";

const { Pool } = pg;

/**
 * Every dynamic SQL value is appended here and its $n placeholder is returned,
 * so placeholder numbering can never drift from the bound parameter array.
 * SQL identifiers come only from fixed allow-lists below (or the regex-validated schema).
 */
function createParams() {
  const values: unknown[] = [];
  return {
    values,
    add(value: unknown): string {
      values.push(value);
      return `$${values.length}`;
    },
  };
}

const LAST_MESSAGE_COLUMNS = {
  customer: "last_customer_message_at",
  agent: "last_agent_message_at",
} as const;

export type PgPoolLike = Pick<pg.Pool, "query" | "connect" | "end" | "on">;

export type PgRepoOptions = {
  connectionString?: string;
  /** Test-only: set search_path to an isolated schema. */
  schema?: string;
  /** Test-only: inject a pg.Pool-compatible pool (e.g. a PGlite adapter). */
  pool?: PgPoolLike;
};

export class PgRepo implements ConversationRepo, HealthChecker {
  readonly pool: PgPoolLike;

  constructor(options: PgRepoOptions) {
    if (options.pool) {
      this.pool = options.pool;
      return;
    }
    if (!options.connectionString) {
      throw new Error("PgRepo requires connectionString or pool");
    }
    const schema = options.schema;
    if (schema && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
      throw new Error("Invalid schema name");
    }
    this.pool = new Pool({
      connectionString: options.connectionString,
      max: 5,
      ...(schema ? { options: `-c search_path=${schema},public` } : {}),
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async checkDb(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async createConversation(input: CreateConversationInput): Promise<ConversationRecord> {
    const client = await this.pool.connect();
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    try {
      await client.query("BEGIN");
      const convRes = await client.query(
        `INSERT INTO conversations
          (id, tenant_key, tms_key_encrypted, awb, ndr_id, brand, reason_code, language, customer_hash, status, attempted_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'awaiting_customer',$10,$11,$11)
         RETURNING id, tenant_key, awb, ndr_id, brand, reason_code, language, customer_hash, status, attempted_at, created_at`,
        [
          id,
          input.tenantKey,
          input.tmsKeyEncrypted,
          input.awb,
          input.ndrId ?? null,
          input.brand ?? null,
          input.reasonCode,
          input.language ?? null,
          input.customerHash ?? null,
          normalizeIso(input.attemptedAt),
          now,
        ],
      );

      await client.query(
        `INSERT INTO conversation_state
           (conversation_id, state, reason_code, language, collected, asked_for, updated_at)
         VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
        [
          id,
          "opened",
          input.reasonCode,
          input.language ?? null,
          JSON.stringify(seedCollectedFromAddress(input.existingAddress)),
          now,
        ],
      );

      if (input.openingText) {
        await client.query(
          `INSERT INTO messages (conversation_id, role, text, language, metadata, created_at)
           VALUES ($1, 'agent', $2, $3, $4, $5)`,
          [id, input.openingText, input.openingLanguage ?? input.language ?? null, JSON.stringify({ kind: "opening" }), now],
        );
      }

      await client.query(
        `INSERT INTO event_timeline (tenant_key, conversation_id, awb, event_type, detail, created_at)
         VALUES ($1,$2,$3,'conversation_started',$4,$5)`,
        [input.tenantKey, id, input.awb, JSON.stringify({ reason_code: input.reasonCode, ndr_id: input.ndrId ?? null }), now],
      );

      await client.query("COMMIT");
      return mapConversation(convRes.rows[0] as Record<string, unknown>);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getConversation(id: string, tenantKey?: string): Promise<ConversationRecord | null> {
    const res = tenantKey
      ? await this.pool.query(
          `SELECT id, tenant_key, awb, ndr_id, brand, reason_code, language, customer_hash, status, attempted_at, created_at, resolved_at
           FROM conversations WHERE id = $1 AND tenant_key = $2`,
          [id, tenantKey],
        )
      : await this.pool.query(
          `SELECT id, tenant_key, awb, ndr_id, brand, reason_code, language, customer_hash, status, attempted_at, created_at, resolved_at
           FROM conversations WHERE id = $1`,
          [id],
        );
    if (res.rows.length === 0) return null;
    return mapConversation(res.rows[0] as Record<string, unknown>);
  }

  async getEncryptedTmsKey(conversationId: string, tenantKey?: string): Promise<string | null> {
    const res = tenantKey
      ? await this.pool.query(
          `SELECT tms_key_encrypted FROM conversations WHERE id = $1 AND tenant_key = $2`,
          [conversationId, tenantKey],
        )
      : await this.pool.query(`SELECT tms_key_encrypted FROM conversations WHERE id = $1`, [conversationId]);
    if (res.rows.length === 0) return null;
    return (res.rows[0]?.tms_key_encrypted as string | null) ?? null;
  }

  async appendMessage(input: AppendMessageInput): Promise<MessageRecord> {
    const conv = await this.getConversation(input.conversationId, input.tenantKey);
    if (!conv) throw new Error("Conversation not found");

    const now = new Date().toISOString();
    const res = await this.pool.query(
      `INSERT INTO messages (conversation_id, role, text, language, metadata, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, conversation_id, role, text, language, created_at`,
      [
        input.conversationId,
        input.role,
        input.text,
        input.language ?? null,
        JSON.stringify(input.metadata ?? {}),
        now,
      ],
    );

    const col = input.role === "customer" ? LAST_MESSAGE_COLUMNS.customer : LAST_MESSAGE_COLUMNS.agent;
    await this.pool.query(`UPDATE conversations SET ${col} = $2, updated_at = $2 WHERE id = $1`, [
      input.conversationId,
      now,
    ]);

    return mapMessage(res.rows[0] as Record<string, unknown>);
  }

  async listMessages(conversationId: string, tenantKey?: string): Promise<MessageRecord[]> {
    if (tenantKey) {
      const conv = await this.getConversation(conversationId, tenantKey);
      if (!conv) return [];
    }
    const res = await this.pool.query(
      `SELECT id, conversation_id, role, text, language, created_at
       FROM messages WHERE conversation_id = $1 ORDER BY id ASC`,
      [conversationId],
    );
    return res.rows.map((r) => mapMessage(r as Record<string, unknown>));
  }

  async getAgentState(conversationId: string): Promise<AgentStateRecord | null> {
    const res = await this.pool.query(
      `SELECT conversation_id, state, reason_code, language, collected, pending_action, asked_for,
              pincode_retries, redirect_count, opted_out, handed_over, ops_paused, outcome_action, outcome_status,
              writeback_status, last_action_type, last_action_idempotency_key
       FROM conversation_state WHERE conversation_id = $1`,
      [conversationId],
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0] as Record<string, unknown>;
    const pending = row.pending_action;
    return {
      conversationId: String(row.conversation_id),
      state: String(row.state),
      reasonCode: String(row.reason_code),
      language: (row.language as string | null) ?? null,
      collected: (row.collected as Record<string, unknown>) ?? {},
      pendingAction: typeof pending === "string" ? pending : null,
      askedFor: (row.asked_for as string | null) ?? null,
      pincodeRetries: Number(row.pincode_retries ?? 0),
      redirectCount: Number(row.redirect_count ?? 0),
      optedOut: Boolean(row.opted_out),
      handedOver: Boolean(row.handed_over),
      opsPaused: Boolean(row.ops_paused),
      outcomeAction: (row.outcome_action as string | null) ?? null,
      outcomeStatus: (row.outcome_status as string | null) ?? null,
      writebackStatus: (row.writeback_status as string | null) ?? null,
      lastActionType: (row.last_action_type as string | null) ?? null,
      lastActionIdempotencyKey: (row.last_action_idempotency_key as string | null) ?? null,
    };
  }

  async saveAgentTurn(state: AgentStateRecord, usage: AgentTurnUsageRecord): Promise<void> {
    const now = new Date().toISOString();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO conversation_state
          (conversation_id, state, reason_code, language, collected, pending_action, asked_for,
           pincode_retries, redirect_count, opted_out, handed_over, ops_paused, outcome_action, outcome_status,
           writeback_status, last_action_type, last_action_idempotency_key, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         ON CONFLICT (conversation_id) DO UPDATE SET
           state = EXCLUDED.state,
           reason_code = EXCLUDED.reason_code,
           language = EXCLUDED.language,
           collected = EXCLUDED.collected,
           pending_action = EXCLUDED.pending_action,
           asked_for = EXCLUDED.asked_for,
           pincode_retries = EXCLUDED.pincode_retries,
           redirect_count = EXCLUDED.redirect_count,
           opted_out = EXCLUDED.opted_out,
           handed_over = EXCLUDED.handed_over,
           ops_paused = EXCLUDED.ops_paused,
           outcome_action = EXCLUDED.outcome_action,
           outcome_status = EXCLUDED.outcome_status,
           writeback_status = EXCLUDED.writeback_status,
           last_action_type = EXCLUDED.last_action_type,
           last_action_idempotency_key = EXCLUDED.last_action_idempotency_key,
           updated_at = EXCLUDED.updated_at`,
        [
          state.conversationId,
          state.state,
          state.reasonCode,
          state.language ?? null,
          JSON.stringify(state.collected),
          state.pendingAction ? JSON.stringify(state.pendingAction) : null,
          state.askedFor ?? null,
          state.pincodeRetries,
          state.redirectCount,
          state.optedOut,
          state.handedOver,
          Boolean(state.opsPaused),
          state.outcomeAction ?? null,
          state.outcomeStatus ?? null,
          state.writebackStatus ?? null,
          state.lastActionType ?? null,
          state.lastActionIdempotencyKey ?? null,
          now,
        ],
      );

      const nextRes = await client.query<{ next_index: number }>(
        `SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_index
         FROM agent_turns WHERE conversation_id = $1`,
        [usage.conversationId],
      );
      await client.query(
        `INSERT INTO agent_turns
          (conversation_id, turn_index, model, prompt_tokens, completion_tokens,
           total_tokens, fallback_used, handed_over, outcome_action, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          usage.conversationId,
          Number(nextRes.rows[0]?.next_index ?? 0),
          usage.model,
          usage.promptTokens,
          usage.completionTokens,
          usage.totalTokens,
          usage.fallbackUsed,
          usage.handedOver,
          usage.outcomeAction ?? 'none',
          now,
        ],
      );

      // Preserve terminal resolved/closed/opted_out status set by writeback/reminder flows.
      const current = await client.query(`SELECT status FROM conversations WHERE id = $1`, [state.conversationId]);
      const currentStatus = String(current.rows[0]?.status ?? "");
      if (currentStatus !== "resolved" && currentStatus !== "closed" && currentStatus !== "opted_out") {
        const conversationStatus = state.opsPaused
          ? "handed_over"
          : state.optedOut || state.state === "closed_abuse"
            ? "closed"
            : state.handedOver
              ? "handed_over"
              : "awaiting_customer";
        await client.query(
          `UPDATE conversations SET status = $2, updated_at = $3 WHERE id = $1`,
          [state.conversationId, conversationStatus, now],
        );
      } else {
        await client.query(`UPDATE conversations SET updated_at = $2 WHERE id = $1`, [state.conversationId, now]);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async appendTimelineEvent(input: any): Promise<void> {
    await this.pool.query(
      `INSERT INTO event_timeline (tenant_key, conversation_id, awb, event_type, detail, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [input.tenantKey, input.conversationId ?? null, input.awb, input.eventType, JSON.stringify(input.detail ?? {}), new Date().toISOString()],
    );
  }

  async listTimeline(awb: string, tenantKey?: string): Promise<Array<{ eventType: string; detail: Record<string, unknown>; createdAt: string }>> {
    const res = tenantKey
      ? await this.pool.query(`SELECT event_type, detail, created_at FROM event_timeline WHERE awb=$1 AND tenant_key=$2 ORDER BY id ASC`, [awb, tenantKey])
      : await this.pool.query(`SELECT event_type, detail, created_at FROM event_timeline WHERE awb=$1 ORDER BY id ASC`, [awb]);
    return res.rows.map((r: any) => ({ eventType: String(r.event_type), detail: (r.detail as Record<string, unknown>) ?? {}, createdAt: toIsoTimestamp(r.created_at) }));
  }

  async getActionLedger(conversationId: string, actionType: string): Promise<any> {
    const res = await this.pool.query(`SELECT * FROM actions_ledger WHERE conversation_id=$1 AND action_type=$2`, [conversationId, actionType]);
    if (res.rows.length === 0) return null;
    return mapAction(res.rows[0] as Record<string, unknown>);
  }

  async getActionLedgerById(id: string): Promise<any> {
    const res = await this.pool.query(`SELECT * FROM actions_ledger WHERE id=$1`, [id]);
    if (res.rows.length === 0) return null;
    return mapAction(res.rows[0] as Record<string, unknown>);
  }

  async insertActionLedgerPending(input: any): Promise<any> {
    const now = new Date().toISOString();
    const res = await this.pool.query(
      `INSERT INTO actions_ledger
         (id, tenant_key, conversation_id, awb, action_type, payload, normalized_payload, status, tms_response, error, created_at, updated_at, last_verified_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12)
       ON CONFLICT (conversation_id, action_type) WHERE conversation_id IS NOT NULL
       DO NOTHING
       RETURNING *`,
      [input.id, input.tenantKey, input.conversationId, input.awb, input.actionType,
       JSON.stringify(input.normalizedPayload ?? {}), JSON.stringify(input.normalizedPayload ?? {}),
       input.status, input.tmsResponse ? JSON.stringify(input.tmsResponse) : null,
       input.error ? JSON.stringify(input.error) : null, now, input.lastVerifiedAt ?? null],
    );
    if (res.rows.length > 0) return mapAction(res.rows[0] as Record<string, unknown>);
    const existing = await this.getActionLedger(input.conversationId, input.actionType);
    if (!existing) throw new Error('Failed to insert or load action ledger row');
    return existing;
  }

  async updateActionLedger(input: any): Promise<any> {
    const now = new Date().toISOString();
    const res = await this.pool.query(
      `UPDATE actions_ledger
          SET status=$3, tms_response=COALESCE($4, tms_response), error=$5, updated_at=$6, last_verified_at=COALESCE($7, last_verified_at)
        WHERE conversation_id=$1 AND action_type=$2
        RETURNING *`,
      [input.conversationId, input.actionType, input.status,
       input.tmsResponse ? JSON.stringify(input.tmsResponse) : null,
       input.error ? JSON.stringify(input.error) : null,
       now, input.lastVerifiedAt ?? null],
    );
    if (res.rows.length === 0) return this.insertActionLedgerPending(input);
    return mapAction(res.rows[0] as Record<string, unknown>);
  }

  async resetActionLedgerForRetry(input: any): Promise<any> {
    const now = new Date().toISOString();
    const res = await this.pool.query(
      `UPDATE actions_ledger
          SET id=$3, payload=$4, normalized_payload=$4, status=$5, tms_response=$6, error=$7, updated_at=$8, last_verified_at=$9
        WHERE conversation_id=$1 AND action_type=$2
        RETURNING *`,
      [input.conversationId, input.actionType, input.id,
       JSON.stringify(input.normalizedPayload ?? {}), input.status,
       input.tmsResponse ? JSON.stringify(input.tmsResponse) : null,
       input.error ? JSON.stringify(input.error) : null,
       now, input.lastVerifiedAt ?? null],
    );
    if (res.rows.length === 0) return this.insertActionLedgerPending(input);
    return mapAction(res.rows[0] as Record<string, unknown>);
  }

  async markConversationResolved(input: { conversationId: string; tenantKey: string; resolvedAt: string }): Promise<void> {
    await this.pool.query(
      `UPDATE conversations SET status='resolved', resolved_at=$3, closed_at=COALESCE(closed_at,$3), updated_at=$3 WHERE id=$1 AND tenant_key=$2`,
      [input.conversationId, input.tenantKey, input.resolvedAt],
    );
  }

  async markConversationHandedOver(input: { conversationId: string; tenantKey: string; reason: string }): Promise<void> {
    const now = new Date().toISOString();
    await this.pool.query(`UPDATE conversations SET status='handed_over', updated_at=$3 WHERE id=$1 AND tenant_key=$2`, [input.conversationId, input.tenantKey, now]);
    await this.pool.query(`UPDATE conversation_state SET handed_over=true, ops_paused=false, state='handed_over', updated_at=$2 WHERE conversation_id=$1`, [input.conversationId, now]);
    await this.appendTimelineEvent({ tenantKey: input.tenantKey, conversationId: input.conversationId, awb: (await this.getConversation(input.conversationId, input.tenantKey))?.awb ?? '', eventType: 'takeover', detail: { reason: input.reason } });
  }

  async isOptedOut(tenantKey: string, customerHash: string): Promise<boolean> {
    if (!customerHash) return false;
    const res = await this.pool.query(
      `SELECT 1 FROM opt_outs WHERE tenant_key=$1 AND customer_hash=$2 LIMIT 1`,
      [tenantKey, customerHash],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async registerOptOut(input: RegisterOptOutInput): Promise<OptOutRecord> {
    const now = new Date().toISOString();
    const res = await this.pool.query(
      `INSERT INTO opt_outs (tenant_key, customer_hash, awb, source_conversation_id, source, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_key, customer_hash) DO NOTHING
       RETURNING tenant_key, customer_hash, awb, source_conversation_id, source, created_at`,
      [input.tenantKey, input.customerHash, input.awb ?? null, input.sourceConversationId ?? null, input.source ?? "customer_message", now],
    );
    const row = (res.rows[0] ?? (
      await this.pool.query(
        `SELECT tenant_key, customer_hash, awb, source_conversation_id, source, created_at
         FROM opt_outs WHERE tenant_key=$1 AND customer_hash=$2`,
        [input.tenantKey, input.customerHash],
      )
    ).rows[0]) as Record<string, unknown>;
    // Cancel all pending/claimed reminders for this customer in this tenant.
    await this.pool.query(
      `UPDATE reminders SET status='cancelled'
        WHERE status IN ('pending','claimed')
          AND conversation_id IN (
            SELECT id FROM conversations WHERE tenant_key=$1 AND customer_hash=$2
          )`,
      [input.tenantKey, input.customerHash],
    );
    return {
      tenantKey: String(row.tenant_key),
      customerHash: String(row.customer_hash),
      awb: (row.awb as string | null) ?? null,
      sourceConversationId: (row.source_conversation_id as string | null) ?? null,
      source: String(row.source),
      createdAt: toIsoTimestamp(row.created_at),
    };
  }

  async markConversationOptedOut(input: { conversationId: string; tenantKey: string; at: string; source?: string }): Promise<void> {
    const conv = await this.getConversation(input.conversationId, input.tenantKey);
    if (!conv) return;
    await this.pool.query(
      `UPDATE conversations
          SET status='opted_out', resolved_at=COALESCE(resolved_at,$3), closed_at=COALESCE(closed_at,$3), updated_at=$3
        WHERE id=$1 AND tenant_key=$2`,
      [input.conversationId, input.tenantKey, input.at],
    );
    await this.pool.query(
      `UPDATE conversation_state SET opted_out=true, handed_over=false, state='closed_opted_out', updated_at=$2
        WHERE conversation_id=$1`,
      [input.conversationId, input.at],
    );
    await this.cancelReminder(input.conversationId);
    await this.appendTimelineEvent({
      tenantKey: input.tenantKey,
      conversationId: input.conversationId,
      awb: conv.awb,
      eventType: "opt_out",
      detail: { source: input.source ?? "stop" },
    });
  }

  async markConversationOpsFollowup(input: { conversationId: string; tenantKey: string; reason: string }): Promise<void> {
    const now = new Date().toISOString();
    await this.pool.query(`UPDATE conversations SET status='ops_followup', updated_at=$3 WHERE id=$1 AND tenant_key=$2`, [input.conversationId, input.tenantKey, now]);
    // Do NOT set handed_over; customer may reply and resume normal agent flow.
  }

  async scheduleReminder(input: { conversationId: string; tenantKey: string; awb: string; dueAt: string }): Promise<void> {
    await this.pool.query(
      `INSERT INTO reminders (conversation_id, tenant_key, awb, due_at, status, attempts, created_at)
       VALUES ($1,$2,$3,$4,'pending',0,$5)
       ON CONFLICT (conversation_id) DO UPDATE
         SET due_at = EXCLUDED.due_at, awb = EXCLUDED.awb
         WHERE reminders.status = 'pending'`,
      [input.conversationId, input.tenantKey, input.awb, input.dueAt, new Date().toISOString()],
    );
  }

  async cancelReminder(conversationId: string): Promise<void> {
    await this.pool.query(`UPDATE reminders SET status='cancelled' WHERE conversation_id=$1 AND status IN ('pending','claimed')`, [conversationId]);
  }

  async claimDueReminders(nowIso: string, limit: number): Promise<any[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `SELECT r.id, r.conversation_id, r.tenant_key, r.awb, r.due_at, r.status, r.attempts,
                c.language, c.brand, c.customer_hash, c.status AS conv_status
         FROM reminders r
         JOIN conversations c ON c.id = r.conversation_id
         LEFT JOIN conversation_state cs ON cs.conversation_id = c.id
         WHERE r.status='pending' AND r.due_at <= $1
           AND c.status NOT IN ('resolved','closed','handed_over','ops_followup','opted_out')
           AND COALESCE(cs.opted_out, false) = false
           AND NOT EXISTS (
             SELECT 1 FROM opt_outs o
              WHERE o.tenant_key = r.tenant_key AND o.customer_hash = c.customer_hash
           )
         ORDER BY r.due_at ASC
         FOR UPDATE OF r SKIP LOCKED
         LIMIT $2`,
        [nowIso, limit],
      );
      const out = [];
      for (const row of res.rows as any[]) {
        // Mark claimed in the SAME transaction as FOR UPDATE SKIP LOCKED, so once committed
        // no other worker can claim/send this reminder (exactly one reminder).
        await client.query(`UPDATE reminders SET status='claimed', attempts = attempts + 1 WHERE id=$1`, [row.id]);
        out.push({
          id: Number(row.id),
          conversationId: String(row.conversation_id),
          tenantKey: String(row.tenant_key),
          awb: String(row.awb),
          dueAt: toIsoTimestamp(row.due_at),
          status: 'claimed',
          attempts: Number(row.attempts) + 1,
          language: row.language ?? 'en',
          brand: row.brand ?? null,
          customerHash: (row.customer_hash as string | null) ?? null,
        });
      }
      await client.query(
        `UPDATE reminders SET status='cancelled'
          WHERE status IN ('pending','claimed') AND due_at <= $1
            AND (
              conversation_id IN (
                SELECT id FROM conversations WHERE status IN ('resolved','closed','handed_over','ops_followup','opted_out')
              )
              OR EXISTS (
                SELECT 1 FROM conversations c
                 JOIN opt_outs o ON o.tenant_key = c.tenant_key AND o.customer_hash = c.customer_hash
                 WHERE c.id = reminders.conversation_id
              )
            )`,
        [nowIso],
      );
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async markReminderSent(id: number, sentAt: string): Promise<void> {
    await this.pool.query(`UPDATE reminders SET status='sent', sent_at=$2 WHERE id=$1`, [id, sentAt]);
  }

  async ingestNdrEvent(input: any): Promise<{ inserted: boolean }> {
    const res = await this.pool.query(
      `INSERT INTO ndr_events (tenant_key, ndr_id, awb, brand, reason_code, attempted_at, customer_hash, payload, ingested_at, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant_key, ndr_id) DO NOTHING
       RETURNING id`,
      [input.tenantKey, input.ndrId, input.awb, input.brand ?? null, input.reasonCode, normalizeIso(input.attemptedAt),
       input.customerHash ?? null, JSON.stringify(input.payload ?? {}), new Date().toISOString(), input.source],
    );
    if ((res.rowCount ?? 0) > 0) {
      const attemptedAt = normalizeIso(input.attemptedAt);
      if (attemptedAt) {
        // Backfill attempted_at on any existing conversation for this NDR shipment.
        await this.pool.query(
          `UPDATE conversations SET attempted_at=$3 WHERE tenant_key=$1 AND awb=$2 AND attempted_at IS NULL`,
          [input.tenantKey, input.awb, attemptedAt],
        );
      }
      await this.pool.query(
        `INSERT INTO event_timeline (tenant_key, conversation_id, awb, event_type, detail, created_at)
         VALUES ($1,NULL,$2,'ndr_received',$3,$4)`,
        [input.tenantKey, input.awb, JSON.stringify({ ndr_id: input.ndrId, reason_code: input.reasonCode, source: input.source }), new Date().toISOString()],
      );
      return { inserted: true };
    }
    return { inserted: false };
  }
  async listActionLedger(conversationId: string): Promise<any[]> {
    const res = await this.pool.query(`SELECT * FROM actions_ledger WHERE conversation_id=$1 ORDER BY created_at ASC`, [conversationId]);
    return res.rows.map((r: any) => mapAction(r as Record<string, unknown>));
  }

  async listConversations(filters: ConversationListFilters): Promise<any[]> {
    const params = createParams();
    const where: string[] = [];
    if (filters.status) {
      if (filters.status === "active") {
        const placeholders = [...ACTIVE_EXCLUDED_STATUSES].map((s) => params.add(s));
        where.push(`c.status NOT IN (${placeholders.join(", ")})`);
      } else if (CONVERSATION_STATUSES.has(filters.status)) {
        where.push(`c.status = ${params.add(filters.status)}`);
      } else {
        return []; // unknown status: no rows (matches InMemoryRepo)
      }
    }
    if (filters.reasonCode) where.push(`c.reason_code = ${params.add(filters.reasonCode)}`);
    if (filters.language) where.push(`c.language = ${params.add(filters.language)}`);
    if (filters.brand) where.push(`c.brand = ${params.add(filters.brand)}`);
    if (filters.dateFrom) where.push(`c.created_at >= ${params.add(filters.dateFrom)}`);
    if (filters.dateTo) where.push(`c.created_at <= ${params.add(filters.dateTo)}`);
    const limitPlaceholder = params.add(normalizeListLimit(filters.limit));
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    // Documented order (must match InMemoryRepo + contract test): most recent activity first =
    // last_message_at desc (nulls last), then created_at desc, then id desc.
    // Truncate to milliseconds in ORDER BY so SQL ordering agrees with JS millisecond-precision
    // ISO values we return (Postgres timestamps can carry microseconds).
    // Wrap in a subquery so ORDER BY can reference last_message_at inside date_trunc()
    // (Postgres cannot use a SELECT alias inside an expression at the same query level).
    const res = await this.pool.query(
      `SELECT * FROM (
         SELECT c.id, c.tenant_key, c.awb, c.ndr_id, c.brand, c.reason_code, c.language, c.customer_hash, c.status, c.attempted_at, c.created_at, c.resolved_at,
                (SELECT m.created_at FROM messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_message_at,
                (SELECT m.text FROM messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_message_text
           FROM conversations c
           ${whereSql}
       ) sub
       ORDER BY date_trunc('milliseconds', sub.last_message_at) DESC NULLS LAST, date_trunc('milliseconds', sub.created_at) DESC, sub.id DESC
       LIMIT ${limitPlaceholder}`,
      params.values,
    );
    return res.rows.map((r: any) => ({
      ...mapConversation(r as Record<string, unknown>),
      lastMessageAt: toIsoTimestampOrNull(r.last_message_at),
      lastMessageText: r.last_message_text ? String(r.last_message_text) : null,
    }));
  }

  async setConversationOpsPaused(input: { conversationId: string; tenantKey?: string; paused: boolean; at: string }): Promise<any> {
    const conv = await this.getConversation(input.conversationId, input.tenantKey);
    if (!conv) return null;
    const now = input.at;
    if (input.paused) {
      await this.pool.query(`UPDATE conversations SET status='handed_over', updated_at=$2 WHERE id=$1`, [conv.id, now]);
      await this.pool.query(`UPDATE conversation_state SET ops_paused=true, handed_over=true, state='handed_over', updated_at=$2 WHERE conversation_id=$1`, [conv.id, now]);
      await this.cancelReminder(conv.id);
    } else {
      await this.pool.query(`UPDATE conversations SET status='awaiting_customer', updated_at=$2 WHERE id=$1 AND status='handed_over'`, [conv.id, now]);
      await this.pool.query(`UPDATE conversation_state SET ops_paused=false, handed_over=false, state='collecting', updated_at=$2 WHERE conversation_id=$1`, [conv.id, now]);
      const dueAt = new Date(new Date(now).getTime() + 30*60*1000).toISOString();
      await this.scheduleReminder({ conversationId: conv.id, tenantKey: conv.tenantKey, awb: conv.awb, dueAt });
    }
    return await this.getConversation(conv.id, conv.tenantKey);
  }

  async getOpsMetrics(input: { dateFrom?: string; dateTo?: string; priceInputPerM?: number; priceOutputPerM?: number }): Promise<any> {
    const params = createParams();
    const where: string[] = [];
    if (input.dateFrom) where.push(`c.created_at >= ${params.add(input.dateFrom)}`);
    if (input.dateTo) where.push(`c.created_at <= ${params.add(input.dateTo)}`);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const convsRes = await this.pool.query(
      `SELECT c.id, c.tenant_key, c.awb, c.ndr_id, c.status, c.attempted_at, c.created_at, c.resolved_at
         FROM conversations c ${whereSql}`, params.values);
    const convs = convsRes.rows as any[];
    const ids = convs.map(c=>c.id);
    const contactedRes = ids.length ? await this.pool.query(`SELECT DISTINCT conversation_id FROM messages WHERE role='customer' AND conversation_id = ANY($1::text[])`, [ids]) : { rows: [] as any[] };
    const contactedSet = new Set((contactedRes.rows as any[]).map(r=>String(r.conversation_id)));
    const contacted = contactedSet.size;
    const resolved = convs.filter(c=>c.status==='resolved').length;
    const optOuts = convs.filter(c=>c.status==='opted_out').length;
    const handedOver = convs.filter(c=>c.status==='handed_over').length;
    const rescuedRes = ids.length ? await this.pool.query(
      `SELECT DISTINCT conversation_id FROM actions_ledger WHERE conversation_id = ANY($1::text[]) AND status='succeeded' AND action_type IN ('reattempt','address_update','prepaid')`, [ids]) : { rows: [] as any[] };
    const rescuedCount = (rescuedRes.rows as any[]).length;
    const rescuedPct = contacted > 0 ? (rescuedCount / contacted) * 100 : 0;
    // docs/discovery.md: contact rate within 30 minutes = share of conversations
    // whose created_at is within 30 minutes AFTER the NDR's attempted_at.
    let within30Num = 0;
    const attemptDelays: number[] = [];
    for (const c of convs) {
      if (!c.attempted_at) continue;
      const delayMin = ((new Date(toIsoTimestamp(c.created_at)).getTime() - new Date(toIsoTimestamp(c.attempted_at)).getTime())) / 60000;
      if (!Number.isFinite(delayMin)) continue;
      attemptDelays.push(delayMin);
      if (delayMin >= 0 && delayMin <= 30) within30Num += 1;
    }
    const contactRateWithin30MinPct = convs.length > 0 ? (within30Num / convs.length) * 100 : 0;
    const medianAttemptToCreateDelayMinutes = median(attemptDelays);
    const resolveMins: number[] = [];
    for (const c of convs) {
      if (c.status === 'resolved' && c.resolved_at) {
        const mins = (new Date(toIsoTimestamp(c.resolved_at)).getTime() - new Date(toIsoTimestamp(c.created_at)).getTime()) / 60000;
        if (Number.isFinite(mins) && mins >= 0) resolveMins.push(mins);
      }
    }
    const avgTimeToResolveMinutes = resolveMins.length ? resolveMins.reduce((a,b)=>a+b,0)/resolveMins.length : null;
    const medianTimeToResolveMinutes = median(resolveMins);
    const usageRes = ids.length ? await this.pool.query(`SELECT COALESCE(SUM(prompt_tokens),0) as pt, COALESCE(SUM(completion_tokens),0) as ct, COALESCE(SUM(total_tokens),0) as tt FROM agent_turns WHERE conversation_id = ANY($1::text[])`, [ids]) : { rows: [{pt:0,ct:0,tt:0}] as any[] };
    const tokenUsage = { promptTokens: Number((usageRes.rows[0] as any)?.pt ?? 0), completionTokens: Number((usageRes.rows[0] as any)?.ct ?? 0), totalTokens: Number((usageRes.rows[0] as any)?.tt ?? 0) };
    const hasPricing = typeof input.priceInputPerM === 'number' && typeof input.priceOutputPerM === 'number';
    const totalCostInr = hasPricing ? (tokenUsage.promptTokens/1_000_000)*input.priceInputPerM! + (tokenUsage.completionTokens/1_000_000)*input.priceOutputPerM! : null;
    const costPerRescuedShipmentInr = hasPricing && rescuedCount>0 ? (totalCostInr!/rescuedCount) : null;
    return { contacted, resolved, rescuedCount, rescuedPct, optOuts, handedOver, contactRateWithin30MinPct, medianAttemptToCreateDelayMinutes, avgTimeToResolveMinutes, medianTimeToResolveMinutes, tokenUsage, costPerRescuedShipmentInr, totalCostInr };
  }

}

function mapAction(row: Record<string, unknown>): any {
  return {
    id: String(row.id),
    tenantKey: String(row.tenant_key),
    conversationId: String(row.conversation_id),
    awb: String(row.awb),
    actionType: String(row.action_type),
    normalizedPayload: (row.normalized_payload as Record<string, unknown>) ?? (row.payload as Record<string, unknown>) ?? {},
    status: String(row.status) as any,
    tmsResponse: (row.tms_response as Record<string, unknown> | null) ?? null,
    error: (row.error as Record<string, unknown> | null) ?? null,
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
    lastVerifiedAt: toIsoTimestampOrNull(row.last_verified_at),
  };
}

function mapConversation(row: Record<string, unknown>): ConversationRecord {
  return {
    id: String(row.id),
    tenantKey: String(row.tenant_key),
    awb: String(row.awb),
    ndrId: (row.ndr_id as string | null) ?? null,
    brand: (row.brand as string | null) ?? null,
    reasonCode: String(row.reason_code),
    language: (row.language as string | null) ?? null,
    customerHash: (row.customer_hash as string | null) ?? null,
    status: row.status as ConversationRecord["status"],
    createdAt: toIsoTimestamp(row.created_at),
    attemptedAt: toIsoTimestampOrNull(row.attempted_at),
    resolvedAt: toIsoTimestampOrNull(row.resolved_at),
  };
}

function mapMessage(row: Record<string, unknown>): MessageRecord {
  return {
    id: Number(row.id),
    conversationId: String(row.conversation_id),
    role: row.role as MessageRecord["role"],
    text: String(row.text),
    language: (row.language as string | null) ?? null,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

