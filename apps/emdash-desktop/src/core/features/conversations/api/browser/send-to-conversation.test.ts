import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationManagerStore } from './conversation-manager';
import { sendToConversation } from './send-to-conversation';

const seam = vi.hoisted(() => ({
  sendPrompt: vi.fn(),
  sendInput: vi.fn(),
}));

vi.mock('./client', () => ({
  getConversationsClient: async () => ({
    acp: { sendPrompt: seam.sendPrompt },
    tui: { sendInput: seam.sendInput },
  }),
}));

function manager() {
  return {
    hydrateConversation: vi.fn(async () => {}),
  } as unknown as ConversationManagerStore;
}

function conversation(type: 'acp' | 'pty') {
  return {
    id: 'conversation-1',
    projectId: 'project-1',
    taskId: 'task-1',
    providerId: 'codex',
    title: 'Review agent',
    lastInteractedAt: null,
    isInitialConversation: false,
    type,
  } as const;
}

describe('sendToConversation', () => {
  beforeEach(() => {
    seam.sendPrompt.mockReset();
    seam.sendInput.mockReset();
  });

  it('hydrates and retries a terminal conversation that is not running', async () => {
    const targetManager = manager();
    seam.sendInput
      .mockResolvedValueOnce({ success: false, error: { type: 'not-found' } })
      .mockResolvedValueOnce({ success: true, data: undefined });

    await sendToConversation(targetManager, conversation('pty'), 'Review this');

    expect(targetManager.hydrateConversation).toHaveBeenCalledWith('conversation-1');
    expect(seam.sendInput).toHaveBeenCalledTimes(2);
    expect(seam.sendInput).toHaveBeenLastCalledWith({
      conversationId: 'conversation-1',
      data: 'Review this\r',
    });
  });

  it('surfaces a terminal delivery failure instead of reporting success', async () => {
    const targetManager = manager();
    seam.sendInput.mockResolvedValue({ success: false, error: { type: 'transport-error' } });

    await expect(
      sendToConversation(targetManager, conversation('pty'), 'Review this')
    ).rejects.toThrow('The terminal did not accept the message');
    expect(targetManager.hydrateConversation).not.toHaveBeenCalled();
  });

  it('hydrates and retries an ACP conversation whose session is missing', async () => {
    const targetManager = manager();
    seam.sendPrompt
      .mockResolvedValueOnce({ success: false, error: { type: 'session_not_found' } })
      .mockResolvedValueOnce({ success: true, data: undefined });

    await sendToConversation(targetManager, conversation('acp'), 'Review this');

    expect(targetManager.hydrateConversation).toHaveBeenCalledWith('conversation-1');
    expect(seam.sendPrompt).toHaveBeenCalledTimes(2);
  });
});
