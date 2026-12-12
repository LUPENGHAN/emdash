import type { HostRef } from '@emdash/core/primitives/host/api';
import type { GitCredentialsService } from '@core/features/github/api/node/services/git-credentials-service';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import type { ProjectSettingsService } from '@core/features/projects/api/node/settings/project-settings-service';
import type { ProjectSettingsDomainPatch } from '@core/features/projects/api/project-settings-page';
import type { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import type {
  MigrateProjectConfigRequest,
  WriteProjectConfigRequest,
} from '@core/primitives/project-settings/api';
import { isProtectedSystemProject } from '@core/primitives/projects/api';
import type { ProjectBaselineSyncService } from './baseline-sync-service';
import {
  archiveProject,
  restoreProject,
  type ProjectArchiveAutomations,
} from './operations/archiveProject';
import type { CreateProjectDependencies } from './operations/create-project';
import { createProject, inspectProjectPath } from './operations/create-project';
import { deleteProject, type ProjectDeletionDependencies } from './operations/deleteProject';
import { ensureDefaultRepositoriesRoot } from './operations/ensure-default-repositories-root';
import { getProjects } from './operations/getProjects';
import { initializeRepository } from './operations/initialize-repository';
import {
  createProjectFolder,
  deleteProjectFolder,
  listProjectFolders,
  moveProjectToFolder,
  renameProjectFolder,
} from './operations/project-folders';
import { renameProject } from './operations/renameProject';
import { resolveRepositoryDestination } from './operations/resolve-repository-destination';
import { trustProjectRepository } from './operations/trust-repository';
import { updateProjectConnection } from './operations/updateProjectConnection';
import { countProjectsUsingProviderAccount } from './settings/count-projects-using-provider-account';

export type ProjectOperationDependencies = CreateProjectDependencies & {
  placement: WorkspacePlacementResolver;
  projectDeletion: ProjectDeletionDependencies;
  projectAutomations: ProjectArchiveAutomations;
  projectSettings: ProjectSettingsService;
  projectBaselines: Pick<
    ProjectBaselineSyncService,
    'get' | 'configure' | 'synchronize' | 'cleanupVerification'
  >;
  projects: Pick<ProjectAttachmentManager, 'invalidate' | 'recover' | 'track'>;
  pullRequestsRegistration?: { refreshOpenProject(projectId: string): Promise<void> };
  mintCloneCredentials: GitCredentialsService['mintCloneCredentials'];
};

export function createProjectOperations(dependencies: ProjectOperationDependencies) {
  const { db, placement, projectDeletion, projectSettings, projects } = dependencies;
  return {
    createProject: (params: Parameters<typeof createProject>[1]) =>
      createProject(dependencies, params),
    inspectProjectPath: (params: Parameters<typeof inspectProjectPath>[1]) =>
      inspectProjectPath(dependencies, params),
    trustRepository: (host: HostRef, path: string, safeDirectory: string) =>
      trustProjectRepository(dependencies, host, path, safeDirectory),
    initializeRepository: (projectId: string) => initializeRepository(dependencies, projectId),
    resolveRepositoryDestination: (input: Parameters<typeof resolveRepositoryDestination>[1]) =>
      resolveRepositoryDestination(placement, input),
    getDefaultRepositoriesRoot: (host: HostRef) => placement.resolveRepositoriesRoot(host),
    ensureDefaultRepositoriesRoot: (host: HostRef) =>
      ensureDefaultRepositoriesRoot(dependencies, host),
    getProjects: () => getProjects(db),
    deleteProject: async (projectId: string) => {
      const result = await deleteProject(projectDeletion, projectId);
      if (!result.success && result.error.type !== 'project-not-found') {
        throw new Error(result.error.message);
      }
    },
    getProjectSettingsPage: (projectId: string) =>
      projectSettings.getProjectSettingsPage(projectId),
    updateProjectSettings: (projectId: string, patch: ProjectSettingsDomainPatch) =>
      projectSettings.updateProjectSettings(projectId, patch),
    shareProjectSettingsToConfig: (projectId: string, request: WriteProjectConfigRequest) =>
      projectSettings.shareProjectSettingsToConfig(projectId, request),
    migrateProjectConfig: (projectId: string, request: MigrateProjectConfigRequest) =>
      projectSettings.migrateProjectConfig(projectId, request),
    countProjectsUsingProviderAccount: (providerId: string, accountId: string) =>
      countProjectsUsingProviderAccount(db, providerId, accountId),
    updateProjectConnection: (projectId: string, connectionId: string) =>
      updateProjectConnection(db, dependencies.runtimes, projects, projectId, connectionId),
    renameProject: (projectId: string, name: string) => renameProject(db, projectId, name),
    listProjectFolders: () => listProjectFolders(db),
    createProjectFolder: (name: string, projectId?: string) =>
      createProjectFolder(db, name, projectId),
    renameProjectFolder: (folderId: string, name: string) =>
      renameProjectFolder(db, folderId, name),
    deleteProjectFolder: (folderId: string) => deleteProjectFolder(db, folderId),
    moveProjectToFolder: (projectId: string, folderId: string | null) =>
      moveProjectToFolder(db, projectId, folderId),
    archiveProject: (projectId: string) => {
      if (isProtectedSystemProject(projectId)) throw new Error('Emdash 内部主任务资料库不能归档。');
      return archiveProject(db, dependencies.projectAutomations, projectId);
    },
    restoreProject: (projectId: string) =>
      restoreProject(db, dependencies.projectAutomations, projectId),
  };
}
