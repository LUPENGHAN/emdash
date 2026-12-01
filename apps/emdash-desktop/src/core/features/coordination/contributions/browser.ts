import { CoordinatorChangesPanel } from '../browser/coordinator-changes-panel';
import { CoordinatorFileTree } from '../browser/coordinator-file-tree';
import { CoordinatorOverviewPanel, CoordinatorTaskPanel } from '../browser/coordinator-task-panel';
import { createMainAgentModal, CrossProjectMainAgents } from '../browser/cross-project-main-agents';
import { deleteMainAgentModal } from '../browser/delete-main-agent-modal';
import { MainAgentSidebarItem } from '../browser/main-agent-sidebar-item';
import { mainTaskWorkspaceViewRuntime } from '../browser/workspace-view';

export const coordinationBrowserContributions = {
  taskPanel: CoordinatorTaskPanel,
  overviewPanel: CoordinatorOverviewPanel,
  fileTree: CoordinatorFileTree,
  changesPanel: CoordinatorChangesPanel,
  sidebarItem: MainAgentSidebarItem,
  crossProjectSidebar: CrossProjectMainAgents,
  modalDefs: [createMainAgentModal, deleteMainAgentModal],
  views: [mainTaskWorkspaceViewRuntime],
} as const;
