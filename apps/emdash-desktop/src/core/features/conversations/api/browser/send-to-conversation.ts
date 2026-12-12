import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import type { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';
import type { Conversation } from '@core/primitives/conversations/api';
import { buildPromptInjectionPayload } from '@core/primitives/prompt-injection/api/prompt-injection';

export class ConversationDeliveryError extends Error {
  constructor(
    readonly code: string,
    readonly certainty: 'rejected' | 'unknown',
    message: string
  ) {
    super(message);
    this.name = 'ConversationDeliveryError';
  }
}

function rejected(operation: string, error: { type: string; message?: string }) {
  return new ConversationDeliveryError(
    error.type,
    'rejected',
    `${operation}（${error.type}）${error.message ? '：' + error.message : ''}`
  );
}

/** An acknowledgement describes what the transport accepted, before the agent responds. */
export async function sendToConversation(
  manager: ConversationManagerStore,
  conversation: Conversation,
  text: string,
  promptId: string = crypto.randomUUID()
): Promise<'accepted' | 'queued' | 'written'> {
  const conversationId = conversation.id;
  let sending = false;
  try {
    const client = await getConversationsClient();
    if (conversation.type === 'acp') {
      // attach restores the runtime's handle for this exact conversation. sendPrompt
      // then wakes its existing session, including when the tab is in the background.
      const attached = await client.acp.attach({ conversationId });
      if (!attached.success) throw rejected('无法连接目标对话', attached.error);
      sending = true;
      const sent = await client.acp.sendPrompt(
        { conversationId, promptId, prompt: { text }, placement: 'queue' },
        { timeoutMs: 0 }
      );
      if (!sent.success) throw rejected('目标对话未接收消息', sent.error);
      return sent.data.queued ? 'queued' : 'accepted';
    }

    const data = buildPromptInjectionPayload({ providerId: conversation.providerId, text }) + '\r';
    const send = () => client.tui.sendInput({ conversationId, data });
    sending = true;
    let result = await send();
    if (!result.success && result.error.type === 'not-found') {
      sending = false;
      await manager.hydrateConversation(conversationId);
      sending = true;
      result = await send();
    }
    if (!result.success) throw rejected('目标终端未接收消息', result.error);
    return 'written';
  } catch (error) {
    if (error instanceof ConversationDeliveryError) throw error;
    throw new ConversationDeliveryError(
      sending ? 'receipt_unavailable' : 'connection_failed',
      sending ? 'unknown' : 'rejected',
      `${sending ? '未收到投递回执' : '无法连接目标会话'}：${error instanceof Error ? error.message : String(error)}`
    );
  }
}
