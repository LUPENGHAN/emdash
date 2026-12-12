import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { nextDefaultConversationTitle } from '@core/features/conversations/api/browser/conversation-title-utils';
import { usesProviderSource } from '@core/features/model-providers/api';
import type { InitialConversationState } from '@core/features/tasks/contributions/browser/task-config/initial-conversation-section';
import { extractIssueMentionTargets, wrapUntrustedIssueText } from '@core/primitives/issues/api';
import type { TaskConfig } from '@core/primitives/tasks/api';
import type { TaskLifecycleStatus } from '@core/primitives/tasks/api';
import { buildFinalPrompt } from './initial-conversation-text';
import type { LinkedType } from './use-create-task-state';

function buildInitialQueue(state: InitialConversationState) {
  const text = state.prompt.trim();
  if (!text) return undefined;

  const hiddenContextParts: string[] = [];
  if (state.issueContext?.trim()) {
    hiddenContextParts.push(state.issueContext.trim());
  }

  const targets = extractIssueMentionTargets(state.prompt);
  for (const target of targets) {
    const context = state.issueMentionContexts[target.token];
    if (context?.trim()) hiddenContextParts.push(context.trim());
  }

  // Hidden context is sent inside the <emdash-hidden-context> marker, so the issue text is encoded
  // there; the terminal initial prompt below has no wrapper and keeps the plain text.
  const issueText = hiddenContextParts.join('\n\n').trim();
  const hiddenContext = issueText ? wrapUntrustedIssueText(issueText) : '';
  return [
    {
      text: state.prompt,
      ...(hiddenContext && { hiddenContext }),
    },
  ];
}

export function buildInitialConversation(
  state: InitialConversationState
): NonNullable<TaskConfig['initialConversation']> | undefined {
  const { provider } = state;
  // An empty request means "create the task/workspace only". Do not materialize a
  // provider session just because the task has an inherited default agent.
  if (!provider || !state.prompt.trim()) return undefined;
  const type = state.useChatUi ? 'acp' : 'pty';

  return {
    id: crypto.randomUUID(),
    provider,
    title: nextDefaultConversationTitle(provider, []),
    ...(type === 'acp'
      ? { initialQueue: buildInitialQueue(state) }
      : state.initialPromptSupported
        ? { initialPrompt: buildFinalPrompt(state.issueContext, state.prompt) }
        : {}),
    autoApprove: state.autoApprove,
    ...(type === 'acp'
      ? { options: state.options }
      : {
          // A provider source brings its own model choice; the agent catalog model does not apply.
          model: usesProviderSource(state.source) ? undefined : (state.model ?? undefined),
        }),
    ...(state.source.modelSource !== undefined && { modelSource: state.source.modelSource }),
    ...(state.source.sourceModel && { sourceModel: state.source.sourceModel }),
    type,
  };
}

export function deriveInitialStatus(
  linkedType: LinkedType,
  linkedPR: PullRequest | null
): TaskLifecycleStatus | undefined {
  if (linkedType !== 'pr' || !linkedPR) return undefined;
  return linkedPR.status === 'open' && !linkedPR.isDraft ? 'review' : undefined;
}
