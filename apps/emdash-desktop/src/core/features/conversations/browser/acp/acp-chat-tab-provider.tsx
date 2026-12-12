import { AgentStatus } from '@emdash/ui/react/components';
import { observer } from 'mobx-react-lite';
import { formatConversationTitleForDisplay } from '@core/features/conversations/api/browser/conversation-title-utils';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import {
  ConversationSourceSuffix,
  conversationSourceTooltip,
  useConversationSource,
} from '@core/features/model-providers/contributions/browser/conversation-source';
import type { TaskTabContext } from '@core/features/workbench/api/browser/tabs/task-tab-context';
import { MAX_CONVERSATION_TITLE_LENGTH } from '@core/primitives/conversations/api';
import type {
  TabEntry,
  TabHandle,
  TabProvider,
  TabViewContext,
  TabBarItemProps,
  ResolvedTab,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabProvider } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import {
  GenericTabDragPreview,
  GenericTabItem,
} from '@core/primitives/workbench-shell/browser/tabs/tab-bar/generic-tab-item';
import { TabTitle } from '@core/primitives/workbench-shell/browser/tabs/tab-bar/tab-title';
import {
  closeIfMissingConversation,
  type MissingConversationTab,
} from '../close-tab-on-membership-loss';
import { ConversationAgentIcon } from '../conversation-agent-icon';
import { ConversationCompactedHistoryBadge } from '../conversation-compacted-history';
import { ConversationCostBadge } from '../conversation-cost';
import { ConversationSubagentsBadge } from '../conversation-subagents';
import { handoffCommands } from '../handoff';
import { restartConversationCommands } from '../restart-conversation';
import { switchConversationUiCommands } from '../switch-conversation-ui';
import { AcpChatPanel } from './acp-chat-panel';
import { getAcpChatResourceManager } from './acp-chat-resource-manager';
import { AcpChatTabResource } from './acp-chat-tab-resource';

export interface AcpChatState {
  conversationId: string;
}

export interface AcpChatOpenArgs {
  conversationId: string;
}

export type AcpChatTab = AcpChatTabResource | MissingConversationTab;

export const AcpChatTabBarItem = observer(function AcpChatTabBarItem({
  tab,
  host,
  ctx,
}: TabBarItemProps<AcpChatTab>) {
  const store = tab.resource.store;
  if (!store) return null;
  const conversation = conversationRegistry
    .get(store.taskId)
    ?.conversations.get(store.conversationId);
  const providerId = conversation?.data.providerId ?? '';
  const rawTitle = conversation?.data.title ?? '';
  const label = conversation
    ? formatConversationTitleForDisplay(conversation.data.providerId, conversation.data.title)
    : 'ACP Chat';
  // The model picked in the chat (OpenCode's `provider/model` names its provider).
  const liveModel = store.providerOptions?.find((option) => option.category === 'model');
  const source = useConversationSource(
    conversation?.data,
    typeof liveModel?.currentValue === 'string' ? liveModel.currentValue : undefined
  );

  return (
    <GenericTabItem
      tab={tab}
      host={host}
      ctx={ctx}
      label={label}
      tooltip={conversationSourceTooltip(label, source)}
      labelSlot={
        <>
          <TabTitle isActive={tab.isActive} isPreview={tab.isPreview}>
            {label}
            <ConversationSourceSuffix agentId={providerId} source={source} />
          </TabTitle>
          {conversation ? (
            <ConversationCompactedHistoryBadge conversation={conversation.data} />
          ) : null}
          {conversation ? <ConversationSubagentsBadge conversation={conversation.data} /> : null}
          {conversation ? <ConversationCostBadge conversation={conversation.data} /> : null}
        </>
      }
      preSlot={<ConversationAgentIcon providerId={providerId} isAcp size={16} />}
      statusSlot={
        conversation ? (
          <span className="transition-opacity group-hover:opacity-0">
            <AgentStatus status={conversation.indicatorStatus} />
          </span>
        ) : undefined
      }
      kindCommands={[
        {
          id: 'conversation:rename',
          label: 'Rename',
          group: 'edit',
          shortcut: { commandId: 'workbench.tabRename' },
          run: () => host.requestRename(tab.tabId),
        },
        ...switchConversationUiCommands(conversation?.data),
        ...handoffCommands(conversation?.data),
        ...restartConversationCommands(conversation?.data),
      ]}
      renameValue={rawTitle}
      renameMaxLength={MAX_CONVERSATION_TITLE_LENGTH}
    />
  );
});

export const AcpChatTabBarItemDragPreview = observer(function AcpChatTabBarItemDragPreview({
  tab,
}: {
  tab: ResolvedTab<AcpChatTab>;
}) {
  const store = tab.resource.store;
  if (!store) return null;
  const conversation = conversationRegistry
    .get(store.taskId)
    ?.conversations.get(store.conversationId);
  const providerId = conversation?.data.providerId ?? '';
  const label = conversation
    ? formatConversationTitleForDisplay(conversation.data.providerId, conversation.data.title)
    : 'ACP Chat';

  return (
    <GenericTabDragPreview
      preSlot={<ConversationAgentIcon providerId={providerId} isAcp size={16} />}
      label={label}
    />
  );
});

const AcpChatTabContent = observer(function AcpChatTabContent() {
  return <AcpChatPanel />;
});

export const acpChatTabProvider: TabProvider<
  'acp-chat',
  AcpChatState,
  AcpChatTab,
  AcpChatOpenArgs
> = createTabProvider({
  kind: 'acp-chat',
  mount: 'single',
  resourceKey: (s: AcpChatState) => s.conversationId,

  onBeforeOpen: (args: AcpChatOpenArgs): AcpChatState | null => {
    return { conversationId: args.conversationId };
  },

  initialize(entry: TabEntry<AcpChatState>, handle: TabHandle, ctx: TabViewContext): AcpChatTab {
    const taskCtx = ctx as TaskTabContext;
    const missing = closeIfMissingConversation(taskCtx.taskId, entry.state.conversationId, handle);
    if (missing) return missing;
    const manager = getAcpChatResourceManager(taskCtx.taskId, taskCtx.projectId);
    const authorizedStart = manager.consumeAuthorizedStart(entry.state.conversationId);
    const store = manager.acquire(entry.state.conversationId);
    return new AcpChatTabResource(store, handle, authorizedStart);
  },

  dispose(entry, resource, ctx): void {
    if (!resource.store) return;
    const taskCtx = ctx as TaskTabContext;
    getAcpChatResourceManager(taskCtx.taskId, taskCtx.projectId).release(
      entry.state.conversationId
    );
  },

  commands: {
    rename: {
      label: 'Rename',
      exec: (resource: AcpChatTab, name?: string) => {
        if (name && resource.store) resource.rename(name);
      },
    },
  },

  TabBarItem: AcpChatTabBarItem,
  TabBarItemDragPreview: AcpChatTabBarItemDragPreview,
  TabContent: AcpChatTabContent,
});
