import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import type { Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import {
  createController,
  forwardController,
  type Contract,
  type ContractDefinitions,
  type ContractImpl,
  type Controller,
} from '@emdash/wire/rpc';
import type { EmdashAccountService } from '@core/features/account/node/services/emdash-account-service';
import { createAccountWireController } from '@core/features/account/node/wire-controller';
import type { AgentControlDispatcher } from '@core/features/agent-control/node/agent-control-dispatcher';
import { createAgentControlWireController } from '@core/features/agent-control/node/wire-controller';
import type { AgentLibraryService } from '@core/features/agent-library/node/agent-library-service';
import { createAgentLibraryWireController } from '@core/features/agent-library/node/wire-controller';
import { getPlugin } from '@core/features/agents/api/node/plugin-registry';
import { createAgentOperations } from '@core/features/agents/node/controller';
import { createAgentsWireController } from '@core/features/agents/node/wire-controller';
import type { AutomationsService } from '@core/features/automations/api/node/automations-service';
import { createAutomationsWireController } from '@core/features/automations/node/wire-controller';
import {
  createBrowserWireController,
  type BrowserOperations,
} from '@core/features/browser/node/wire-controller';
import { createCatalogWireController } from '@core/features/catalog/node/wire-controller';
import type { CompensationRunner } from '@core/features/conversations/node/createConversation';
import type { PriceCatalog } from '@core/features/conversations/node/session-cost';
import {
  createConversationsWireController,
  type CreateConversationsWireControllerOptions,
} from '@core/features/conversations/node/wire-controller';
import type { CoordinatorService } from '@core/features/coordination/node/coordinator-service';
import { createCoordinationWireController } from '@core/features/coordination/node/wire-controller';
import {
  createDevPerfWireController,
  type DevPerfOperations,
} from '@core/features/dev-perf/node/wire-controller';
import type { EditorBufferService } from '@core/features/editor/node/editor-buffer-service';
import { markdownAnnotationWireOperations } from '@core/features/editor/node/markdown-annotation-results';
import { createEditorWireController } from '@core/features/editor/node/wire-controller';
import { createFilesWireController } from '@core/features/files/node/wire-controller';
import type { GitCredentialsService } from '@core/features/github/api/node/services/git-credentials-service';
import { createGithubWireController } from '@core/features/github/node/wire-controller';
import { createIntegrationsWireController } from '@core/features/integrations/node/wire-controller';
import type { IssueProviderRegistry } from '@core/features/issues/node/registry';
import { createIssuesWireController } from '@core/features/issues/node/wire-controller';
import {
  createLegacyPortWireController,
  type LegacyPortControllerOperations,
} from '@core/features/legacy-port/node/wire-controller';
import type { PromptLibraryService } from '@core/features/library/node/prompt-library-service';
import { createPromptLibraryWireController } from '@core/features/library/node/wire-controller';
import { createMachinesWireController } from '@core/features/machines/node/wire-controller';
import type { ExternalClientInstaller } from '@core/features/mcp/node/external-client-installer';
import { createMcpWireController } from '@core/features/mcp/node/wire-controller';
import type { MemoryService } from '@core/features/memory/node/memory-service';
import { createMemoryWireController } from '@core/features/memory/node/wire-controller';
import { catalogProvider } from '@core/features/model-gateway/api/model-catalog';
import type { ModelGatewayService } from '@core/features/model-gateway/node/gateway-service';
import { createModelGatewayWireController } from '@core/features/model-gateway/node/wire-controller';
import type { ModelProviderKeys, UsageLimitsService } from '@core/features/model-providers/api';
import { isOfficialAccount, type OfficialAccount } from '@core/features/model-providers/api';
import { assertModelEffort } from '@core/features/model-providers/api/model-effort';
import type { EffectiveAgentConfig } from '@core/features/model-providers/node/effective-agent-config';
import {
  openOfficialAccountLogin,
  officialAccountStatus,
} from '@core/features/model-providers/node/official-accounts';
import { describeOwnSource } from '@core/features/model-providers/node/own-source';
import { createProviderTransfer } from '@core/features/model-providers/node/provider-transfer';
import type { PreviewServerAccessOperations } from '@core/features/preview-servers/node/preview-server-access-service';
import { createPreviewServersWireController } from '@core/features/preview-servers/node/wire-controller';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { loadStoredGitSettings } from '@core/features/projects/api/node/settings/effective-settings';
import type { ProjectSettingsService } from '@core/features/projects/api/node/settings/project-settings-service';
import type { ProjectBaselineSyncService } from '@core/features/projects/node/baseline-sync-service';
import type { ProjectDeletionDependencies } from '@core/features/projects/node/operations/deleteProject';
import { getProjectById } from '@core/features/projects/node/operations/getProjects';
import { createPickedFolderGit } from '@core/features/projects/node/operations/picked-folder-git';
import { createProjectsWireController } from '@core/features/projects/node/wire-controller';
import type { RemoteAccessService, RemoteClientService } from '@core/features/remote-access/api';
import { createRemoteClientWireController } from '@core/features/remote-access/node/remote-client-wire-controller';
import { createRemoteAccessWireController } from '@core/features/remote-access/node/wire-controller';
import type { GitLabRepositoryService } from '@core/features/repository/node/gitlab-repository-service';
import { createRepositoryWireController } from '@core/features/repository/node/wire-controller';
import type { RequirementsService } from '@core/features/requirements/node/requirements-service';
import { createRequirementsWireController } from '@core/features/requirements/node/wire-controller';
import type { SearchService } from '@core/features/search/node/search-service';
import { createSearchWireController } from '@core/features/search/node/wire-controller';
import { createSkillsWireController } from '@core/features/skills/node/wire-controller';
import type { TaskPullRequestService } from '@core/features/source-control/node/task-pull-request-service';
import { createSourceControlWireController } from '@core/features/source-control/node/wire-controller';
import type { TaskService } from '@core/features/tasks/api/node/task-service';
import type { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import type { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import { TaskListService } from '@core/features/tasks/node/task-list-service';
import { createTasksWireController } from '@core/features/tasks/node/wire-controller';
import { createTelemetryWireController } from '@core/features/telemetry/node/wire-controller';
import {
  createTerminalsWireController,
  type CreateTerminalsWireControllerOptions,
} from '@core/features/terminals/node/wire-controller';
import {
  createUpdatesWireController,
  type UpdateOperations,
} from '@core/features/updates/node/wire-controller';
import type { UsageStatsService } from '@core/features/usage-stats/api';
import { createUsageStatsWireController } from '@core/features/usage-stats/node/wire-controller';
import type { UsageOverviewSource } from '@core/features/usage/node/usage-overview';
import { createUsageWireController } from '@core/features/usage/node/wire-controller';
import {
  createWaitlistWireController,
  type WaitlistOperations,
} from '@core/features/waitlist/node/wire-controller';
import {
  createDesktopHostWireController,
  type DesktopHostControllerOperations,
} from '@core/features/workbench/node/wire-controller';
import type { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import type { WorkspaceIdentityService } from '@core/features/workspaces/api/node/workspace-identity-service';
import { createLifecycleScriptsWireController } from '@core/features/workspaces/node/lifecycle-scripts-wire-controller';
import {
  createProjectSettingsWireController,
  createProjectWorkspacesWireController,
} from '@core/features/workspaces/node/project-wire-controllers';
import { createWorkspaceRegistryWireController } from '@core/features/workspaces/node/registry-wire-controller';
import {
  createWorkspacesWireController,
  type CreateWorkspacesWireControllerOptions,
} from '@core/features/workspaces/node/wire-controller';
import { WorkspaceMutationService } from '@core/features/workspaces/node/workspace-mutation-service';
import type { SshServiceHandle } from '@core/manifests/node/ssh-service-handle';
import { desktopDomainContracts } from '@core/manifests/shared/domain-contracts';
import type { HostReachabilityProbe } from '@core/primitives/ssh/api';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { AppDb } from '@core/services/app-db/node/db';
import type { TerminalFileSources } from '@core/services/attachments/node/prepare-terminal-files';
import type { HostAvailabilityService } from '@core/services/hosts/node/availability';
import type { Hosts } from '@core/services/hosts/node/hosts';
import { hostSupportsLsp } from '@core/services/hosts/node/lsp-capability';
import { createHostsWireController } from '@core/services/hosts/node/wire-controller';
import {
  createLoggingWireController,
  type LoggingControllerOperations,
} from '@core/services/logging/node/wire-controller';
import type { NotificationService } from '@core/services/notifications/node';
import { createNotificationsWireController } from '@core/services/notifications/node/wire-controller';
import type { PullRequestsRuntimeClient } from '@core/services/pull-requests/api';
import type { ReconcileSweepHandle } from '@core/services/reconcile-sweep/node/reconcile-sweep-service';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import type { AppSettingsService } from '@core/services/settings/node';
import type { ProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';
import {
  createAppSettingsWireController,
  type SettingsRuntimePort,
} from '@core/services/settings/node/wire-controller';
import { createSshWireController } from '@core/services/ssh/node/controller';

export type DesktopControllerContext = {
  readonly accountService: EmdashAccountService;
  readonly agentDependencies: Omit<
    Parameters<typeof createAgentOperations>[0],
    'providerOverrideSettings'
  >;
  readonly appSettings: AppSettingsService;
  readonly automations: AutomationsService;
  readonly browserOperations: BrowserOperations;
  readonly compensation: CompensationRunner;
  readonly db: AppDb;
  readonly devPerfOperations: DevPerfOperations;
  readonly editorBuffer: EditorBufferService;
  readonly github: Omit<Parameters<typeof createGithubWireController>[0], 'logger'>;
  readonly gitlabRepositories: GitLabRepositoryService;
  readonly gitCredentials: GitCredentialsService;
  readonly getGitExecutable: (connectionId?: string) => string;
  readonly hostAvailability: HostAvailabilityService;
  readonly hostIsReachable: HostReachabilityProbe;
  readonly hostOperations: DesktopHostControllerOperations;
  readonly issueProviders: IssueProviderRegistry;
  readonly legacyPortOperations: LegacyPortControllerOperations;
  readonly logger: Logger;
  readonly loggingOperations: LoggingControllerOperations;
  readonly notifications: NotificationService;
  readonly previewServerAccess: PreviewServerAccessOperations;
  readonly projectDeletion: ProjectDeletionDependencies;
  readonly promptLibrary: PromptLibraryService;
  readonly coordination: CoordinatorService;
  readonly taskPullRequests: TaskPullRequestService;
  readonly requirements: RequirementsService;
  readonly modelGateway: ModelGatewayService;
  readonly memory: MemoryService;
  readonly projects: ProjectAttachmentManager;
  readonly projectSettings: ProjectSettingsService;
  readonly projectBaselines: ProjectBaselineSyncService;
  readonly pullRequestsRegistration?: { refreshOpenProject(projectId: string): Promise<void> };
  readonly providerSettings: ProviderOverrideSettings;
  readonly effectiveAgentConfig: EffectiveAgentConfig;
  readonly priceCatalog: () => Promise<PriceCatalog>;
  readonly externalClients: ExternalClientInstaller;
  readonly modelProviderKeys: ModelProviderKeys;
  /** Native JSON file pickers; undefined when the user cancels. */
  readonly jsonFileDialogs: {
    pickSavePath: (input: { title: string; defaultPath: string }) => Promise<string | undefined>;
    pickOpenPath: (input: { title: string }) => Promise<string | undefined>;
  };
  readonly usageLimits: UsageLimitsService;
  readonly remoteAccess: RemoteAccessService;
  readonly remoteClient: RemoteClientService;
  readonly agentControl: AgentControlDispatcher;
  readonly prepareAgentLaunch: CreateConversationsWireControllerOptions['prepareAgentLaunch'];
  readonly trashItem: (target: string) => Promise<void>;
  readonly agentLibrary: AgentLibraryService;
  readonly reconcileSweep: ReconcileSweepHandle;
  readonly hosts: Hosts;
  readonly runtimeClients: {
    getMementosRuntimeClient(): Promise<MementosRuntimeClient>;
    getPullRequestsRuntimeClient(): Promise<PullRequestsRuntimeClient>;
  };
  readonly scope: Scope;
  readonly search: SearchService;
  readonly sessionLaunchContexts: TaskSessionLaunchContextResolver;
  readonly runtimes: RuntimeBroker;
  readonly ssh: SshServiceHandle;
  readonly settingsRuntime: SettingsRuntimePort;
  readonly telemetry: TelemetryService;
  readonly taskService: TaskService;
  readonly taskSessions: TaskSessionManager;
  readonly terminalFileSources: TerminalFileSources;
  readonly terminalShell: CreateTerminalsWireControllerOptions['terminalShell'];
  readonly updateOperations: UpdateOperations;
  readonly usage: UsageOverviewSource;
  readonly usageStats: UsageStatsService;
  readonly waitlistOperations: WaitlistOperations;
  readonly workspaceIdentity: WorkspaceIdentityService;
  readonly workspacePlacement: WorkspacePlacementResolver;
  readonly workspaces: Omit<CreateWorkspacesWireControllerOptions, 'db' | 'mutations'>;
};

type DesktopDomain = Extract<keyof typeof desktopDomainContracts, string>;

export type DesktopNodeControllerContribution = {
  readonly create: (context: DesktopControllerContext) => Controller | Promise<Controller>;
};

function controllerFromImpl<Defs extends ContractDefinitions>(
  contract: Contract<Defs>,
  owner: { impl: ContractImpl<Defs>; dispose(): Promise<void> },
  scope: Scope
): Controller {
  scope.add(() => owner.dispose());
  return createController(contract, owner.impl);
}

async function findOfficialAccount(
  appSettings: AppSettingsService,
  providerId: string
): Promise<OfficialAccount> {
  const provider = (await appSettings.get('modelProviders')).providers.find(
    (candidate) => candidate.id === providerId
  );
  if (!provider || !isOfficialAccount(provider)) throw new Error('No such official account');
  return provider;
}

export const desktopNodeControllers = {
  modelGateway: { create: ({ modelGateway }) => createModelGatewayWireController(modelGateway) },
  account: {
    create: ({ accountService, logger, telemetry }) =>
      createAccountWireController(accountService, { logger, telemetry }),
  },
  agents: {
    create: ({
      agentDependencies,
      appSettings,
      logger,
      providerSettings,
      runtimes,
      modelProviderKeys,
      jsonFileDialogs,
      usageLimits,
      effectiveAgentConfig,
    }) =>
      createAgentsWireController({
        operations: createAgentOperations({
          ...agentDependencies,
          providerOverrideSettings: providerSettings,
        }),
        runtimes,
        providerSettings,
        logger,
        modelProviderKeys,
        validateSettings: async (agentId, config) => {
          const provider =
            config.modelSource === 'gateway:models'
              ? catalogProvider((await appSettings.get('gatewayModels')).models, agentId)
              : (await appSettings.get('modelProviders')).providers.find(
                  (p) => p.id === config.modelSource
                );
          assertModelEffort(
            config.effort,
            getPlugin(agentId).capabilities.effort,
            agentId,
            provider,
            config.sourceModel
          );
        },
        providerTransfer: createProviderTransfer({
          getProviders: async () => (await appSettings.get('modelProviders')).providers,
          saveProviders: (providers) => appSettings.update('modelProviders', { providers }),
          keys: modelProviderKeys,
          pickExportPath: (defaultPath) =>
            jsonFileDialogs.pickSavePath({ title: 'Export providers', defaultPath }),
          pickImportPath: () => jsonFileDialogs.pickOpenPath({ title: 'Import providers' }),
        }),
        usageLimits,
        effectiveAgentConfig,
        describeOwnSource: (agentId, modelId) => describeOwnSource(agentId, modelId),
        officialAccounts: {
          status: async (providerId) =>
            officialAccountStatus(await findOfficialAccount(appSettings, providerId)),
          openLogin: async (providerId) =>
            openOfficialAccountLogin(await findOfficialAccount(appSettings, providerId)),
        },
      }),
  },
  appSettings: {
    create: ({ appSettings, settingsRuntime }) =>
      createAppSettingsWireController(appSettings, settingsRuntime),
  },
  devPerf: {
    create: ({ devPerfOperations, logger }) =>
      createDevPerfWireController(devPerfOperations, logger),
  },
  editor: {
    create: ({ db, editorBuffer, runtimes, hosts }) =>
      createEditorWireController({
        annotationResults: markdownAnnotationWireOperations(db),
        editorBuffer,
        runtimes,
        isSupported: (host) => hostSupportsLsp(host, hosts),
      }),
  },
  files: {
    create: ({ runtimes }) => createFilesWireController({ runtimes }),
  },
  legacyPort: {
    create: ({ legacyPortOperations }) => createLegacyPortWireController(legacyPortOperations),
  },
  logging: {
    create: ({ loggingOperations }) => createLoggingWireController(loggingOperations),
  },
  machines: {
    create: ({ runtimes, ssh }) => createMachinesWireController(ssh.machines, runtimes),
  },
  remoteAccess: {
    create: ({ remoteAccess }) => createRemoteAccessWireController(remoteAccess),
  },
  remoteClient: {
    create: ({ remoteClient }) => createRemoteClientWireController(remoteClient),
  },
  agentControl: {
    create: ({ agentControl }) => createAgentControlWireController(agentControl),
  },
  agentLibrary: {
    create: ({ agentLibrary }) => createAgentLibraryWireController(agentLibrary),
  },
  projectSettings: {
    create: ({ runtimes, workspaceIdentity }) =>
      createProjectSettingsWireController({ runtimes, workspaceIdentity }),
  },
  projectWorkspaces: {
    create: ({ db, projects, runtimes, scope, taskService, taskSessions }) => {
      const controller = createProjectWorkspacesWireController({
        db,
        projects,
        runtimes,
        taskService,
        taskSessions,
      });
      scope.add(() => controller.dispose());
      return controller.controller;
    },
  },
  promptLibrary: {
    create: ({ promptLibrary }) => createPromptLibraryWireController(promptLibrary),
  },
  coordination: { create: ({ coordination }) => createCoordinationWireController(coordination) },
  requirements: {
    create: ({ requirements }) => createRequirementsWireController(requirements),
  },
  memory: {
    create: ({ memory }) => createMemoryWireController(memory),
  },
  repository: {
    create: ({ db, projects, gitlabRepositories }) =>
      createRepositoryWireController({
        projects,
        loadProject: (projectId) => getProjectById(db, projectId),
        gitlab: gitlabRepositories,
      }),
  },
  search: {
    create: ({ search }) => createSearchWireController(search),
  },
  telemetry: {
    create: ({ telemetry }) => createTelemetryWireController(telemetry),
  },
  sourceControl: {
    create: ({ db, gitCredentials, runtimes, workspaceIdentity, projects, taskPullRequests }) =>
      createSourceControlWireController({
        runtimes,
        workspaceIdentity,
        projects,
        mintOperationCredentials: gitCredentials.mintOperationCredentials,
        taskPullRequests,
        loadStoredPushRemote: async (projectId) =>
          (await loadStoredGitSettings(db, projectId)).pushRemote,
      }),
  },
  mcp: {
    create: ({ providerSettings, runtimes, externalClients }) =>
      createMcpWireController({ runtimes, providerSettings, externalClients }),
  },
  skills: {
    create: ({ runtimes }) => createSkillsWireController({ runtimes }),
  },
  terminals: {
    create: ({
      appSettings,
      db,
      terminalFileSources,
      gitCredentials,
      logger,
      projects,
      runtimes,
      sessionLaunchContexts,
      telemetry,
      terminalShell,
      workspaceIdentity,
    }) =>
      createTerminalsWireController({
        terminalFileSources,
        db,
        projects,
        runtimes,
        sessionLaunchContexts,
        settings: appSettings,
        logger,
        telemetry,
        terminalShell,
        workspaceIdentity,
        resolveSessionGitCredentials: gitCredentials.resolveSessionSpec,
      }),
  },
  mementos: {
    create: async ({ runtimeClients }) =>
      forwardController(
        desktopDomainContracts.mementos,
        await runtimeClients.getMementosRuntimeClient()
      ),
  },
  notifications: {
    create: ({ notifications }) => createNotificationsWireController(notifications),
  },
  pullRequests: {
    create: async ({ runtimeClients }) =>
      forwardController(
        desktopDomainContracts.pullRequests,
        await runtimeClients.getPullRequestsRuntimeClient()
      ),
  },
  catalog: {
    create: ({ scope }) =>
      controllerFromImpl(desktopDomainContracts.catalog, createCatalogWireController(), scope),
  },
  workspaces: {
    create: ({ db, projects, runtimes, scope, workspaces }) => {
      const mutations = new WorkspaceMutationService({ db, projects, runtimes });
      return controllerFromImpl(
        desktopDomainContracts.workspaces,
        createWorkspacesWireController({
          ...workspaces,
          db,
          mutations,
        }),
        scope
      );
    },
  },
  workspaceRegistry: {
    create: ({ db, reconcileSweep, runtimes }) =>
      createWorkspaceRegistryWireController({ db, runtimes, sweep: reconcileSweep }),
  },
  lifecycleScripts: {
    create: ({ runtimes, workspaceIdentity }) =>
      createLifecycleScriptsWireController({ runtimes, workspaceIdentity }),
  },
  projects: {
    create: ({
      automations,
      db,
      gitCredentials,
      getGitExecutable,
      ssh,
      projectDeletion,
      projects,
      projectSettings,
      projectBaselines,
      pullRequestsRegistration,
      runtimes,
      scope,
      workspacePlacement,
    }) =>
      controllerFromImpl(
        desktopDomainContracts.projects,
        createProjectsWireController({
          db,
          pickedFolderGit: createPickedFolderGit(getGitExecutable, ssh.manager),
          placement: workspacePlacement,
          projectDeletion,
          projectAutomations: automations,
          projects,
          projectSettings,
          projectBaselines,
          pullRequestsRegistration,
          runtimes,
          mintCloneCredentials: gitCredentials.mintCloneCredentials,
        }),
        scope
      ),
  },
  automations: {
    create: ({ automations, db, logger, runtimes, taskService }) =>
      createAutomationsWireController({
        db,
        getProjectById: (projectId) => getProjectById(db, projectId),
        logger,
        runtime: {
          runtimes,
          getProjectById: (projectId) => getProjectById(db, projectId),
        },
        service: automations,
        taskService,
      }),
  },
  browser: {
    create: ({ browserOperations }) => createBrowserWireController(browserOperations),
  },
  conversations: {
    create: ({
      coordination,
      compensation,
      db,
      terminalFileSources,
      hostIsReachable,
      logger,
      projects,
      effectiveAgentConfig,
      providerSettings,
      priceCatalog,
      runtimes,
      sessionLaunchContexts,
      taskSessions,
      telemetry,
      workspaceIdentity,
      prepareAgentLaunch,
      trashItem,
    }) =>
      createConversationsWireController({
        getHiddenContext: (taskId) => coordination.instructionsForTask(taskId),
        terminalFileSources,
        db,
        getDefaultEffort: async (agentId) => (await providerSettings.getItem(agentId))?.effort,
        logger,
        projects,
        getProviderEnv: async (providerId, override) =>
          (await effectiveAgentConfig(providerId, override))?.env,
        priceCatalog,
        sessionLaunchContexts,
        runtimes,
        taskSessions,
        telemetry,
        workspaceIdentity,
        withCompensation: compensation,
        hostIsReachable,
        prepareAgentLaunch,
        trashItem,
      }),
  },
  previewServers: {
    create: ({ previewServerAccess }) => createPreviewServersWireController(previewServerAccess),
  },
  github: {
    create: ({ github, logger }) => createGithubWireController({ ...github, logger }),
  },
  integrations: {
    create: () => createIntegrationsWireController(),
  },
  issues: {
    create: ({ issueProviders, projects }) =>
      createIssuesWireController({ projects, providers: issueProviders }),
  },
  ssh: {
    create: ({ ssh }) => createSshWireController(ssh.ssh, ssh.connections),
  },
  usage: {
    create: ({ scope, usage }) => createUsageWireController({ scope, usage }),
  },
  usageStats: {
    create: ({ usageStats }) => createUsageStatsWireController(usageStats),
  },
  hosts: {
    create: ({ hostAvailability, hosts, ssh }) =>
      createHostsWireController(hosts, hostAvailability, ssh.ssh),
  },
  tasks: {
    create: ({ db, scope, taskService, taskSessions, telemetry }) => {
      const taskList = new TaskListService({
        taskService,
        taskSessions,
        workspaces: createWorkspaceRegistry(db),
      });
      return controllerFromImpl(
        desktopDomainContracts.tasks,
        createTasksWireController({
          db,
          service: taskService,
          taskList,
          telemetry,
        }),
        scope
      );
    },
  },
  updates: {
    create: ({ updateOperations }) => createUpdatesWireController(updateOperations),
  },
  waitlist: {
    create: ({ logger, waitlistOperations }) =>
      createWaitlistWireController(waitlistOperations, logger),
  },
  host: {
    create: ({ hostOperations }) => createDesktopHostWireController(hostOperations),
  },
} satisfies {
  readonly [Domain in DesktopDomain]: DesktopNodeControllerContribution;
};
