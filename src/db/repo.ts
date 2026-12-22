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

export type CreateConversationInput = {
  tenantKey: string;
  tmsKeyEncrypted: string; // ciphertext only; never plaintext
  awb: string;
  ndrId?: string | null;
  brand?: string | null;
  reasonCode: string;
  language?: string | null;
  openingText: string;
  openingLanguage?: string | null;
};

export type AppendMessageInput = {
  conversationId: string;
  tenantKey: string;
  role: "customer" | "agent" | "system" | "human";
  text: string;
  language?: string | null;
  metadata?: Record<string, unknown>;
};

export interface ConversationRepo {
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  getConversation(id: string, tenantKey?: string): Promise<ConversationRecord | null>;
  getEncryptedTmsKey(conversationId: string, tenantKey?: string): Promise<string | null>;
  appendMessage(input: AppendMessageInput): Promise<MessageRecord>;
  listMessages(conversationId: string, tenantKey?: string): Promise<MessageRecord[]>;
}

export interface HealthChecker {
  checkDb(): Promise<void>;
}
