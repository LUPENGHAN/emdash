import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationManagerStore } from './conversation-manager';
import { sendToConversation } from './send-to-conversation';

const seam = vi.hoisted(() => ({
  attach: vi.fn(),
  sendPrompt: vi.fn(),
  sendInput: vi.fn(),
}));

vi.mock('./client', () => ({
  getConversationsClient: async () => ({
    acp: { attach: seam.attach, sendPrompt: seam.sendPrompt },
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
    seam.attach.mockReset().mockResolvedValue({ success: true, data: { sessionId: 'existing' } });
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
    ).rejects.toMatchObject({ code: 'transport-error', certainty: 'rejected' });
    expect(targetManager.hydrateConversation).not.toHaveBeenCalled();
  });

  it.each([false, true])('attaches the intended chat and reports queued=%s', async (queued) => {
    seam.sendPrompt.mockResolvedValue({ success: true, data: { queued } });
    const promptId = crypto.randomUUID();
    const target = conversation('acp');

    await expect(sendToConversation(manager(), target, 'Review this', promptId)).resolves.toBe(
      queued ? 'queued' : 'accepted'
    );
    expect(seam.attach).toHaveBeenCalledWith({ conversationId: target.id });
    expect(seam.attach.mock.invocationCallOrder[0]).toBeLessThan(
      seam.sendPrompt.mock.invocationCallOrder[0]!
    );
    expect(seam.sendPrompt).toHaveBeenCalledWith(
      {
        conversationId: target.id,
        promptId,
        placement: 'queue',
        prompt: { text: 'Review this' },
      },
      { timeoutMs: 0 }
    );
  });

  it('preserves an unavailable saved chat and reports its refusal', async () => {
    seam.sendPrompt.mockResolvedValue({ success: false, error: { type: 'session_not_found' } });
    await expect(
      sendToConversation(manager(), conversation('acp'), 'Review this')
    ).rejects.toMatchObject({ code: 'session_not_found', certainty: 'rejected' });
    expect(seam.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a lost acknowledgement from failure to connect', async () => {
    seam.attach.mockRejectedValueOnce(new Error('disconnected'));
    await expect(
      sendToConversation(manager(), conversation('acp'), 'Review this')
    ).rejects.toMatchObject({ code: 'connection_failed', certainty: 'rejected' });
    expect(seam.sendPrompt).not.toHaveBeenCalled();
    seam.sendPrompt.mockRejectedValue(new Error('disconnected'));
    await expect(
      sendToConversation(manager(), conversation('acp'), 'Review this')
    ).rejects.toMatchObject({ code: 'receipt_unavailable', certainty: 'unknown' });
    expect(seam.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it.each(['codex', 'opencode'] as const)(
    'submits multiline text as one %s terminal prompt',
    async (providerId) => {
      seam.sendInput.mockResolvedValue({ success: true, data: undefined });
      await expect(
        sendToConversation(manager(), { ...conversation('pty'), providerId }, 'line 1\nline 2')
      ).resolves.toBe('written');
      expect(seam.sendInput).toHaveBeenCalledExactlyOnceWith({
        conversationId: 'conversation-1',
        data: '\x1b[200~line 1\nline 2\x1b[201~\r',
      });
    }
  );
});
