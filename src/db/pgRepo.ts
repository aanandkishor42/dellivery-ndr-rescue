import crypto from "node:crypto";
import pg from "pg";
import type {
  AgentStateRecord,
  AgentTurnUsageRecord,
  AppendMessageInput,
  ConversationRecord,
  ConversationRepo,
  CreateConversationInput,
  HealthChecker,
  MessageRecord,
} from "./repo.js";
import { seedCollectedFromAddress } from "./repo.js";

const { Pool } = pg;

export type PgRepoOptions = {
  connectionString: string;
};

export class PgRepo implements ConversationRepo, HealthChecker {
  readonly pool: pg.Pool;

  constructor(options: PgRepoOptions) {
    this.pool = new Pool({
      connectionString: options.connectionString,
      max: 5,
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
          (id, tenant_key, tms_key_encrypted, awb, ndr_id, brand, reason_code, language, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'awaiting_customer',$9,$9)
         RETURNING id, tenant_key, awb, ndr_id, brand, reason_code, language, status, created_at`,
        [
          id,
          input.tenantKey,
          input.tmsKeyEncrypted,
          input.awb,
          input.ndrId ?? null,
          input.brand ?? null,
          input.reasonCode,
          input.language ?? null,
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

      await client.query(
        `INSERT INTO messages (conversation_id, role, text, language, metadata, created_at)
         VALUES ($1, 'agent', $2, $3, $4, $5)`,
        [id, input.openingText, input.openingLanguage ?? input.language ?? null, JSON.stringify({ kind: "opening" }), now],
      );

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
          `SELECT id, tenant_key, awb, ndr_id, brand, reason_code, language, status, created_at
           FROM conversations WHERE id = $1 AND tenant_key = $2`,
          [id, tenantKey],
        )
      : await this.pool.query(
          `SELECT id, tenant_key, awb, ndr_id, brand, reason_code, language, status, created_at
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

    const col = input.role === "customer" ? "last_customer_message_at" : "last_agent_message_at";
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
              pincode_retries, redirect_count, opted_out, handed_over, outcome_action, outcome_status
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
      outcomeAction: (row.outcome_action as string | null) ?? null,
      outcomeStatus: (row.outcome_status as string | null) ?? null,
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
           pincode_retries, redirect_count, opted_out, handed_over, outcome_action, outcome_status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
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
           outcome_action = EXCLUDED.outcome_action,
           outcome_status = EXCLUDED.outcome_status,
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
          state.outcomeAction ?? null,
          state.outcomeStatus ?? null,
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
          usage.outcomeAction,
          now,
        ],
      );

      const conversationStatus = state.optedOut || state.state === "closed_abuse"
        ? "closed"
        : state.handedOver
          ? "handed_over"
          : "awaiting_customer";
      await client.query(
        `UPDATE conversations SET status = $2, updated_at = $3 WHERE id = $1`,
        [state.conversationId, conversationStatus, now],
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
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
    status: row.status as ConversationRecord["status"],
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

function mapMessage(row: Record<string, unknown>): MessageRecord {
  return {
    id: Number(row.id),
    conversationId: String(row.conversation_id),
    role: row.role as MessageRecord["role"],
    text: String(row.text),
    language: (row.language as string | null) ?? null,
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}
