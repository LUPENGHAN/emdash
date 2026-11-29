import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import type { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';
import type { Conversation } from '@core/primitives/conversations/api';

/**
 * Sends a message to a conversation's agent as if typed there: a chat takes it as a
 * prompt (queued while a turn runs), a terminal gets it typed and entered.
 */
export async function sendToConversation(
  manager: ConversationManagerStore,
  conversation: Conversation,
  text: string
): Promise<void> {
  const client = await getConversationsClient();
  if (conversation.type === 'acp') {
    const send = () =>
      client.acp.sendPrompt(
        {
          conversationId: conversation.id,
          promptId: crypto.randomUUID(),
          prompt: { text },
          placement: 'auto',
        },
        { timeoutMs: 0 }
      );
    const first = await send();
    if (first.success) return;
    if (errorType(first.error) !== 'session_not_found') {
      throw new Error('The chat did not accept the message');
    }
    await manager.hydrateConversation(conversation.id);
    const second = await send();
    if (!second.success) throw new Error('The chat did not accept the message');
    return;
  }

  const send = () => client.tui.sendInput({ conversationId: conversation.id, data: `${text}\r` });
  const first = await send();
  if (first.success) return;
  if (errorType(first.error) !== 'not-found') {
    throw new Error('The terminal did not accept the message');
  }
  await manager.hydrateConversation(conversation.id);
  const second = await send();
  if (!second.success) throw new Error('The terminal did not accept the message');
}

function errorType(error: unknown): string | null {
  return error && typeof error === 'object' && 'type' in error && typeof error.type === 'string'
    ? error.type
    : null;
}
