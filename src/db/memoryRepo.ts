import crypto from "node:crypto";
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

export class InMemoryRepo implements ConversationRepo, HealthChecker {
  readonly conversations = new Map<string, ConversationRecord>();
  readonly encryptedKeys = new Map<string, string>();
  readonly messages: MessageRecord[] = [];
  readonly agentStates = new Map<string, AgentStateRecord>();
  readonly agentTurns: AgentTurnUsageRecord[] = [];
  private messageId = 1;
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
      status: "awaiting_customer",
      createdAt: now,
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
    });
    this.messages.push({
      id: this.messageId++,
      conversationId: conv.id,
      role: "agent",
      text: input.openingText,
      language: input.openingLanguage ?? input.language ?? null,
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
    this.agentStates.set(state.conversationId, { ...state });
    this.agentTurns.push({ ...usage });
    const conv = this.conversations.get(state.conversationId);
    if (conv) {
      conv.status = state.optedOut || state.state === "closed_abuse"
        ? "closed"
        : state.handedOver
          ? "handed_over"
          : "awaiting_customer";
    }
  }
}
