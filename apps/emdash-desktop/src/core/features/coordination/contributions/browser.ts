import { CoordinatorOverviewPanel, CoordinatorTaskPanel } from '../browser/coordinator-task-panel';
import { createMainAgentModal, CrossProjectMainAgents } from '../browser/cross-project-main-agents';
import { deleteMainAgentModal } from '../browser/delete-main-agent-modal';
import { MainAgentSidebarItem } from '../browser/main-agent-sidebar-item';
import { mainTaskWorkspaceViewRuntime } from '../browser/workspace-view';

export const coordinationBrowserContributions = {
  taskPanel: CoordinatorTaskPanel,
  overviewPanel: CoordinatorOverviewPanel,
  sidebarItem: MainAgentSidebarItem,
  crossProjectSidebar: CrossProjectMainAgents,
  modalDefs: [createMainAgentModal, deleteMainAgentModal],
  views: [mainTaskWorkspaceViewRuntime],
} as const;
