export type ConversationStatus = "open" | "awaiting_customer" | "handed_over" | "closed";

export type ConversationRecord = {
  id: string;
  tenantKey: string;
  awb: string;
  ndrId?: string | null;
  brand?: string | null;
  reasonCode: string;
  language?: string | null;
  status: ConversationStatus;
  createdAt: string;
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
  existingAddress?: ExistingAddress | null; // NDR record on file; seeded into agent state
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
  outcomeAction?: string | null;
  outcomeStatus?: string | null;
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

export interface ConversationRepo {
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  getConversation(id: string, tenantKey?: string): Promise<ConversationRecord | null>;
  getEncryptedTmsKey(conversationId: string, tenantKey?: string): Promise<string | null>;
  appendMessage(input: AppendMessageInput): Promise<MessageRecord>;
  listMessages(conversationId: string, tenantKey?: string): Promise<MessageRecord[]>;
  getAgentState(conversationId: string): Promise<AgentStateRecord | null>;
  saveAgentTurn(state: AgentStateRecord, usage: AgentTurnUsageRecord): Promise<void>;
}

export interface HealthChecker {
  checkDb(): Promise<void>;
}
