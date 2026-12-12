import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  hostRef,
  formatHostRef,
  isLocalHostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@emdash/core/primitives/host/api';
import { encodeResourceUri } from '@emdash/core/primitives/path/api';
import { integrationPluginRegistry } from '@emdash/plugins/integrations';
import { pullRequestsPluginRegistry } from '@emdash/plugins/pull-requests';
import { repositoryPluginRegistry } from '@emdash/plugins/repository';
import { secret } from '@emdash/shared';
import { runWithTimeout } from '@emdash/shared/scheduling';
import { peek } from '@emdash/wire/state';
import { and, eq, isNull } from 'drizzle-orm';
import { app, Notification, powerMonitor } from 'electron';
import { AccountAuthServerClient } from '@core/features/account/node/services/account-auth-server-client';
import { AccountOAuthClient } from '@core/features/account/node/services/account-oauth-client';
import type { AccountKVSchema } from '@core/features/account/node/services/account-session-store';
import { AccountCredentialStore } from '@core/features/account/node/services/credential-store';
import { createEmdashAccountService } from '@core/features/account/node/services/emdash-account-service';
import { ProviderTokenDispatcher } from '@core/features/account/node/services/provider-token-dispatcher';
import type { AgentCaller } from '@core/features/agent-control/api';
import type { AgentControlDispatcher } from '@core/features/agent-control/node/agent-control-dispatcher';
import { createAgentControlDispatcher } from '@core/features/agent-control/node/agent-control-dispatcher';
import { startAgentControlServer } from '@core/features/agent-control/node/agent-control-server';
import { createBackendTaskDelegation } from '@core/features/agent-control/node/backend-task-delegation';
import {
  BackgroundAgentControl,
  type AgentMessageRecord,
  type AgentTaskSnapshot,
} from '@core/features/agent-control/node/background-agent-control';
import {
  agentControlEvents,
  agentMessageEvents,
} from '@core/features/agent-control/node/event-host';
import {
  listExternalWorkspaceScopes,
  resolveExternalWorkspaceScope,
} from '@core/features/agent-control/node/external-workspace-scope';
import { registerExternalWorkspaceTools } from '@core/features/agent-control/node/external-workspace-tools';
import { resolveAgentCaller } from '@core/features/agent-control/node/resolve-caller';
import type { TaskDelegationService } from '@core/features/agent-control/node/task-delegation-service';
import type { LaunchMcpServer } from '@core/features/agent-library/api';
import {
  createAgentLibraryService,
  listLocalWorkspaces,
  type AgentLibraryService,
} from '@core/features/agent-library/node/agent-library-service';
import {
  pruneCursorPluginDirs,
  writeCursorPluginDir,
} from '@core/features/agent-library/node/cursor-plugin';
import {
  acpMcpServers,
  launchableMcpServers,
  terminalLaunchForMcp,
} from '@core/features/agent-library/node/mcp-launch';
import { writeOmpMcpConfig } from '@core/features/agent-library/node/omp-mcp-config';
import { SKILL_LIBRARY_DIRNAME } from '@core/features/agent-library/node/skill-library';
import { getPluginMetadata } from '@core/features/agents/api/node/plugin-registry';
import { AutomationsService } from '@core/features/automations/api/node/automations-service';
import { buildAutomationDeployment } from '@core/features/automations/node/deployment-builder';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { mapConversationRowToConversation } from '@core/features/conversations/api/node/utils';
import { resolveConversationRuntimeTarget } from '@core/features/conversations/node/conversation-runtime-target';
import { getConversationsForProject } from '@core/features/conversations/node/getConversationsForProject';
import { launchTuiConversation } from '@core/features/conversations/node/launch-tui-conversation';
import { resumeLegacyCursorConversation } from '@core/features/conversations/node/legacy-cursor-sessions';
import { getProviderSettingsService } from '@core/features/conversations/node/provider-settings-service';
import {
  createPriceCatalog,
  type PriceCatalog,
} from '@core/features/conversations/node/session-cost';
import { createConversationDeletionSweepKind } from '@core/features/conversations/node/sweep/conversation-deletion-sweep';
import { ConversationBackfillService } from '@core/features/conversations/node/sync/conversation-backfill';
import { ConversationSyncService } from '@core/features/conversations/node/sync/conversation-sync-service';
import { TuiConversationProvider } from '@core/features/conversations/node/tui-conversation-provider';
import { createUsageScanner } from '@core/features/conversations/node/usage-stats/session-records';
import {
  readUsageAttribution,
  createOpenCodeCallReader,
  usageSessionRoots,
} from '@core/features/conversations/node/usage-stats/usage-attribution';
import { createUsageStatsService } from '@core/features/conversations/node/usage-stats/usage-stats-service';
import { MAIN_AGENT_HOST_PROJECT_ID } from '@core/features/coordination/api/main-agent-host';
import type { Coordinator } from '@core/features/coordination/api/types';
import { CoordinatorService } from '@core/features/coordination/node/coordinator-service';
import { coordinationEvents } from '@core/features/coordination/node/event-host';
import { createSelectionResolver } from '@core/features/coordination/node/selection-resolver';
import { WorkspaceAgentFiles } from '@core/features/coordination/node/workspace-agent-files';
import { submitMarkdownAnnotationResults } from '@core/features/editor/node/markdown-annotation-results';
import {
  createGitCredentialsService,
  type GitCredentialsService,
} from '@core/features/github/api/node/services/git-credentials-service';
import { createGitHubCredentialReader } from '@core/features/github/api/node/services/github-credentials';
import { GitHubCliAccountImportService } from '@core/features/github/node/accounts/github-cli-account-import';
import { GitHubLegacyTokenImportStep } from '@core/features/github/node/accounts/github-legacy-token-import-step';
import { bindGitCredentialChannels } from '@core/features/github/node/services/git-credential-channels-controller';
import { GitCredentialServer } from '@core/features/github/node/services/git-credential-server';
import { githubIdentityClient } from '@core/features/github/node/services/github-identity-client';
import { LegacyGitHubTokenMigrationStore } from '@core/features/github/node/services/legacy-github-token-migration-store';
import { clearOctokitCache } from '@core/features/github/node/services/octokit-cache';
import { createGitHubRepositoryService } from '@core/features/github/node/services/repo-service';
import { createIntegrationCredentialReader } from '@core/features/integrations/api/node/integration-credential-reader';
import { createProjectIntegrationAccountResolver } from '@core/features/integrations/api/node/project-integration-account-resolver';
import { integrationsEvents } from '@core/features/integrations/node/event-host';
import { IntegrationAccountStore } from '@core/features/integrations/node/integration-account-store';
import { setIntegrationAccountStore } from '@core/features/integrations/node/integration-account-store-instance';
import {
  IntegrationConnectionService,
  setIntegrationConnectionService,
} from '@core/features/integrations/node/integration-connection-service';
import {
  IntegrationDeviceFlowService,
  setIntegrationDeviceFlowService,
} from '@core/features/integrations/node/integration-device-flow-service';
import {
  createEmdashOAuthRenewer,
  EMDASH_OAUTH_CREDENTIAL_SOURCE,
  IntegrationOAuthTokens,
} from '@core/features/integrations/node/integration-oauth-tokens';
import { migrateGitHubJsonCredentials } from '@core/features/integrations/node/migrations/github-json-credentials';
import { LegacyIntegrationAccountsMigration } from '@core/features/integrations/node/migrations/legacy-integration-accounts';
import { createIssueProviderRegistry } from '@core/features/issues/node/registry';
import {
  createPromptLibraryService,
  type PromptLibraryKV,
} from '@core/features/library/node/prompt-library-service';
import { LocalSettingsSync } from '@core/features/machines/node/local-settings-sync';
import type { ProjectMemory } from '@core/features/memory/api/types';
import { memoryEvents } from '@core/features/memory/node/event-host';
import { MemoryService } from '@core/features/memory/node/memory-service';
import type { GatewayUsage } from '@core/features/model-gateway/api/contract';
import {
  ModelGatewayService,
  type GatewayRoute,
} from '@core/features/model-gateway/node/gateway-service';
import {
  isOfficialAccount,
  type ModelProvider,
  type ModelProviderKeys,
  type ModelSourceOverride,
  type UsageLimitsService,
} from '@core/features/model-providers/api';
import {
  ensureCodexAppServerWrapper,
  ensureCodexModelCatalog,
  readKnownCodexModels,
} from '@core/features/model-providers/api/node/codex-launch';
import { prepareAgentProvider } from '@core/features/model-providers/node/agent-provider-files';
import {
  createEffectiveAgentConfig,
  type EffectiveAgentConfig,
} from '@core/features/model-providers/node/effective-agent-config';
import {
  mainAgentHome,
  prepareAccountHome,
} from '@core/features/model-providers/node/official-accounts';
import { describeOwnSource } from '@core/features/model-providers/node/own-source';
import { createModelProviderKeys } from '@core/features/model-providers/node/provider-keys';
import { createUsageLimitsService } from '@core/features/model-providers/node/usage-limits';
import { previewServerService } from '@core/features/preview-servers/api/node/preview-server-service-instance';
import { PreviewServerAccessService } from '@core/features/preview-servers/node/preview-server-access-service';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { resolveProjectEffectiveSettings } from '@core/features/projects/api/node/settings/effective-settings';
import {
  loadStoredGitSettings,
  loadStoredIntegrationAccounts,
} from '@core/features/projects/api/node/settings/effective-settings';
import { ProjectSettingsService } from '@core/features/projects/api/node/settings/project-settings-service';
import { createBackendProjectBaselineSync } from '@core/features/projects/node/backend-baseline-sync';
import { createBackendBaselineVerification } from '@core/features/projects/node/backend-baseline-verification';
import { baselineSyncPokes } from '@core/features/projects/node/baseline-sync-pokes';
import {
  ProjectBaselineSyncTriggers,
  resolveProjectBaselineMergeTarget,
} from '@core/features/projects/node/baseline-sync-triggers';
import { createProject } from '@core/features/projects/node/operations/create-project';
import { createProjectFromRemote } from '@core/features/projects/node/operations/create-project-from-remote';
import type { ProjectDeletionDependencies } from '@core/features/projects/node/operations/deleteProject';
import { getProjects } from '@core/features/projects/node/operations/getProjects';
import {
  getProjectById,
  getProjectByPath,
} from '@core/features/projects/node/operations/getProjects';
import { renameProject } from '@core/features/projects/node/operations/renameProject';
import { createProjectAttachmentAdapter } from '@core/features/projects/node/project-attachment-adapter';
import { createProjectAttachmentManager } from '@core/features/projects/node/project-attachment-manager';
import { migrateAppWorktreeRootToLocalHostDefault } from '@core/features/projects/node/settings/migrations/app-worktree-root';
import type { RemoteAccessService, RemoteClientService } from '@core/features/remote-access/api';
import { createRemoteAccessAuth } from '@core/features/remote-access/node/remote-access-auth';
import { createRemoteAccessService } from '@core/features/remote-access/node/remote-access-service';
import {
  pullRequestRepositoryUrls,
  resolvePullRequestAccount,
  resolvePullRequestIntegration,
} from '@core/features/repository/api/node/pull-request-routing';
import { repositoryRouter } from '@core/features/repository/api/node/repository-router';
import { createGitLabRepositoryService } from '@core/features/repository/node/gitlab-repository-service';
import { GLOBAL_TODO_LIST, type ProjectRequirements } from '@core/features/requirements/api/types';
import { requirementsEvents } from '@core/features/requirements/node/event-host';
import { RequirementsService } from '@core/features/requirements/node/requirements-service';
import { createSearchService } from '@core/features/search/node/search-service';
import { createBackendTaskPullRequests } from '@core/features/source-control/node/backend-task-pull-requests';
import type { TaskPullRequestService } from '@core/features/source-control/node/task-pull-request-service';
import { TaskService } from '@core/features/tasks/api/node/task-service';
import type { TaskSessionCleanup } from '@core/features/tasks/api/node/task-session-cleanup';
import { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import { mapTaskRowToTask } from '@core/features/tasks/api/node/utils/utils';
import { installAutomationTelemetry } from '@core/features/telemetry/node/automation-telemetry';
import { installTaskTelemetry } from '@core/features/telemetry/node/task-telemetry';
import { createUsageOverview } from '@core/features/usage/node/usage-overview';
import { desktopHostEvents } from '@core/features/workbench/node/event-host';
import {
  createWorkspaceLifecycleParticipants,
  deactivateWorkspaceParticipants,
} from '@core/features/workspaces/api/node/lifecycle-participants';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import { resolveProjectWorkspaceTarget } from '@core/features/workspaces/api/node/project-workspace-target';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { WorkspaceCreations } from '@core/features/workspaces/api/node/registry-verbs';
import { acquireWorkspaceRuntime } from '@core/features/workspaces/api/node/runtime-access';
import type { TaskProviderOpts } from '@core/features/workspaces/api/node/workspace-factory';
import { listProjectWorkspaces } from '@core/features/workspaces/node/operations/list-project-workspaces';
import { createWorkspaceDeletionSweepKind } from '@core/features/workspaces/node/sweep/workspace-deletion-sweep';
import { WorkspaceRegistryBackfillService } from '@core/features/workspaces/node/sync/workspace-registry-backfill';
import { WorkspaceRegistrySyncService } from '@core/features/workspaces/node/sync/workspace-registry-sync-service';
import { getLiveSourceRepositoryPath } from '@core/primitives/app-identity/node/live-source-repository';
import { startPeriodicSweep } from '@core/primitives/periodic-sweep/node/periodic-sweep';
import { DEFAULT_AGENT_GIT_CREDENTIALS } from '@core/primitives/project-settings/api';
import { projectHostRef } from '@core/primitives/projects/api';
import { buildPromptInjectionPayload } from '@core/primitives/prompt-injection/api/prompt-injection';
import type { HostReachabilityProbe } from '@core/primitives/ssh/api';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import { conversations, tasks } from '@core/services/app-db/node/schema';
import { createNotificationService } from '@core/services/notifications/node';
import { LegacyAccountImports } from '@core/services/provider-accounts/node/migrations/legacy-account-imports';
import { listProviderAccountSummaries } from '@core/services/provider-accounts/node/provider-account-service';
import {
  ProviderAccountService,
  setProviderAccountService,
} from '@core/services/provider-accounts/node/provider-account-service';
import {
  projectHostReadiness,
  projectMayUseProvider,
  PullRequestsRegistration,
} from '@core/services/pull-requests/node/pull-requests-registration';
import {
  bindPullRequestIntegrationResolver,
  bindPullRequestSyncIdentityResolver,
} from '@core/services/pull-requests/node/sync-identity';
import { ReconcileSweepService } from '@core/services/reconcile-sweep/node/reconcile-sweep-service';
import {
  createReconcileSweepTriggers,
  installReconcileSweepTriggers,
} from '@core/services/reconcile-sweep/node/reconcile-sweep-triggers';
import type { AppSettingsKey } from '@core/services/settings/api';
import { createProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';
import { createHostReachabilityProbe } from '@core/services/ssh/node/host-reachability';
import { agentStatusService } from '@main/core/agent-status/agent-status-service';
import { appService } from '@main/core/app/service';
import {
  createFileSearchRuntime,
  searchFileSearchRoot,
} from '@main/core/file-search/runtime-client';
import { GitRepositoryFetchService } from '@main/core/git/repository/fetch-service';
import { GitRepositoryService } from '@main/core/git/repository/service';
import { providerAccountRegistry } from '@main/core/provider-accounts/provider-account-registry-instance';
import { ensureAbsoluteDir } from '@main/core/runtime/files-helpers';
import {
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  resolveLifecycleSessionTargets,
  type SessionCleanupDependencies,
} from '@main/core/runtime/operations/session-cleanup';
import { sweepSessionHygiene } from '@main/core/runtime/operations/session-hygiene';
import { createDesktopSessionIntentStores } from '@main/core/runtime/session-intent-stores';
import { executeOAuthFlow } from '@main/core/shared/oauth-flow';
import { getTerminalColorEnv } from '@main/core/terminal-shell/color-env';
import { createPickedFolderGit } from '@core/features/projects/node/operations/picked-folder-git';
import { getGitExecutable, runLocalCommand } from '@main/core/utils/exec';
import { desktopKeyValueStore } from '@main/db/kv';
import { cleanupLegacyOperationsDatabases } from '@main/db/legacy-operations-cleanup';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { openRemoteWireSession, setRemoteRouting } from '@main/gateway/desktop-wire';
import { createDesktopWorkspaceRuntimeAcquirer } from '@main/gateway/workspace-runtime';
import { setBrowserCorsRelaxationSettings } from '@main/host/browser/browser-profile-session';
import { browserWebContentsRegistry } from '@main/host/browser/browser-webcontents-registry';
import { HostAttachmentRegistry } from '@main/host/host-attachment-registry';
import { createSystemNotificationSink } from '@main/host/notifications/system-notification-sink';
import { createRemoteAccessServer } from '@main/host/remote-access-server';
import { setRemoteBrowserProxyPort } from '@main/host/remote-client/browser-proxy';
import { createRemoteClientService } from '@main/host/remote-client/remote-client-service';
import { launchAppWindow, takeWindowServer } from '@main/host/remote-client/window-launcher';
import { encryptedAppSecretsStore } from '@main/host/secrets/encrypted-app-secrets-store';
import { toPlaintextSecretStore } from '@main/host/secrets/plaintext-secret-store';
import { setTrayVisible } from '@main/host/tray';
import { installUpdateNotifications } from '@main/host/updates/update-notifications';
import { getMainWindow } from '@main/host/window';
import { applyNativeTheme, isAppFocused, setWindowComputer } from '@main/host/window';
import { log } from '@main/lib/logger';
import { telemetryService } from '@main/lib/telemetry';
import { appScope } from '../../core/app-scope';
import { runInBackground } from '../../core/background';
import { step } from '../../core/phase';
import { setCoreServiceInstances } from '../../core/service-instances';
import { wireAccountTelemetry } from '../wiring';
import type { DatabaseBundle } from './database';
import type { InfrastructureBundle } from './infrastructure';

export type ServicesBundle = {
  readonly account: ReturnType<typeof createEmdashAccountService>;
  readonly automations: AutomationsService;
  readonly github: {
    cliImport: GitHubCliAccountImportService;
    legacyTokenImport: GitHubLegacyTokenImportStep;
    repositories: ReturnType<typeof createGitHubRepositoryService>;
  };
  readonly gitlabRepositories: ReturnType<typeof createGitLabRepositoryService>;
  readonly gitCredentials: GitCredentialsService;
  readonly issueProviders: ReturnType<typeof createIssueProviderRegistry>;
  readonly hostIsReachable: HostReachabilityProbe;
  readonly hostAttachments: HostAttachmentRegistry;
  readonly notifications: ReturnType<typeof createNotificationService>;
  readonly previewServerAccess: PreviewServerAccessService;
  readonly promptLibrary: ReturnType<typeof createPromptLibraryService>;
  readonly coordination: CoordinatorService;
  readonly taskPullRequests: TaskPullRequestService;
  readonly requirements: RequirementsService;
  readonly modelGateway: ModelGatewayService;
  readonly memory: MemoryService;
  readonly projectDeletion: ProjectDeletionDependencies;
  readonly projects: ProjectAttachmentManager;
  readonly projectSettings: ProjectSettingsService;
  readonly projectBaselines: ReturnType<typeof createBackendProjectBaselineSync>;
  readonly providerSettings: ReturnType<typeof createProviderOverrideSettings>;
  /** Agent config for a launch, including its model provider source (both UIs). */
  readonly effectiveAgentConfig: EffectiveAgentConfig;
  /** API list prices of models, for conversations' equivalent cost. */
  readonly priceCatalog: () => Promise<PriceCatalog>;
  readonly modelProviderKeys: ModelProviderKeys;
  readonly usageLimits: UsageLimitsService;
  readonly agentControl: AgentControlDispatcher;
  /** Emdash's own MCP URL for a local conversation's agent; null if unavailable. */
  readonly agentLibrary: AgentLibraryService;
  /** Readies a local chat agent's workspace and returns the MCP servers Emdash adds. */
  readonly prepareAgentLaunch: (input: {
    conversationId: string;
    projectId: string;
    workspacePath: string;
    synchronizeSkills?: boolean;
  }) => Promise<ReturnType<typeof acpMcpServers>>;
  readonly remoteAccess: RemoteAccessService;
  readonly remoteClient: RemoteClientService;
  readonly pullRequestsRegistration: PullRequestsRegistration;
  readonly search: ReturnType<typeof createSearchService>;
  readonly sessionLaunchContexts: TaskSessionLaunchContextResolver;
  readonly taskService: TaskService;
  readonly taskSessions: TaskSessionManager;
  readonly usage: ReturnType<typeof createUsageOverview>;
  readonly usageStats: ReturnType<typeof createUsageStatsService>;
  readonly workspacePlacement: WorkspacePlacementResolver;
  readonly conversationSync: ConversationSyncService;
  readonly reconcileSweep: ReconcileSweepService;
};

export async function bootServices(
  database: DatabaseBundle,
  infrastructure: InfrastructureBundle,
  desktopRuntimes: DesktopRuntimes
): Promise<ServicesBundle> {
  const { appSettings: appSettingsService, db, sqlite, workspaceIdentity } = database;
  const { clients, broker: runtimes } = desktopRuntimes;
  const usage = createUsageOverview({
    scope: appScope,
    runtimes,
    machines: infrastructure.ssh.machines,
    hosts: infrastructure.hosts,
    hostAvailability: desktopRuntimes.hostAvailability,
  });
  const getMementosRuntimeClient = async () => clients.mementos;
  const getPullRequestsRuntimeClient = async () => clients.pullRequests;
  const getTerminalsRuntimeClient = async () => clients.terminals;
  const getTuiAgentsRuntimeClient = async () => clients.tuiAgents;
  previewServerService.attachSshRuntime({
    getConnectionState: (connectionId) =>
      infrastructure.ssh.manager.getConnectionState(connectionId),
    getSshProxy: async (connectionId) => {
      await infrastructure.ssh.ssh.ensureConnected(connectionId);
      const proxy = infrastructure.ssh.manager.getProxy(connectionId);
      if (!proxy) throw new Error(`SSH connection ${connectionId} is not available`);
      return proxy;
    },
    inspectRemotePort: async (connectionId, remotePort) => {
      // Advisory only: rejections here mean "no hint" to the tunnel, which
      // then keeps its blind dual-family dial. The usability guard keeps the
      // probe from triggering workspace-server provisioning as a side effect.
      if (peek(infrastructure.hosts.availability(connectionId)).kind !== 'ready') {
        throw new Error(`No usable workspace server for SSH connection ${connectionId}`);
      }
      const host = infrastructure.hosts.get(hostRef('remote', connectionId));
      if (!host) throw new Error(`Host '${connectionId}' is not managed`);
      const connection = await host.runtime.client();
      const inspected = await runWithTimeout(
        () => connection.client.portForwards.inspect({ port: remotePort }),
        { timeoutMs: 2_000 }
      );
      if (!inspected.success) throw new Error(inspected.error.message);
      return inspected.data;
    },
  });
  const handleSshConnectionEvent = (
    event: Parameters<typeof previewServerService.handleSshConnectionEvent>[0]
  ) => {
    previewServerService.handleSshConnectionEvent(event);
  };
  infrastructure.ssh.manager.on('connection-event', handleSshConnectionEvent);
  appScope.add(() => {
    infrastructure.ssh.manager.off('connection-event', handleSshConnectionEvent);
  });
  const fileSearchRuntime = createFileSearchRuntime(runtimes, {
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
    hostReadiness: {
      ready: (host) => peek(desktopRuntimes.hostAvailability.state(host)).kind === 'ready',
      onReady: (listener) =>
        infrastructure.hosts.onReady((connectionId) => listener(hostRef('remote', connectionId))),
    },
  });
  const handleFileSearchSettingsChanged = (key: AppSettingsKey) => {
    if (key === 'files') void fileSearchRuntime.refreshExclusions();
  };
  appSettingsService.on('app-settings:changed', handleFileSearchSettingsChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleFileSearchSettingsChanged);
  });
  const providerOverrideSettings = createProviderOverrideSettings(db);
  const modelProviderKeys = createModelProviderKeys(encryptedAppSecretsStore);
  // Reads process.env lazily, so it sees the PATH the login-shell probe fills in.
  const usageLimits = createUsageLimitsService({
    listAccounts: async () =>
      (await appSettingsService.get('modelProviders')).providers.filter(isOfficialAccount),
    accountHome: (account) => prepareAccountHome(account),
  });
  const REMOTE_ACCESS_TOKEN_KEY = 'remote-access-token';
  const REMOTE_ACCESS_KEY_HASH = 'remote-access-key-hash';
  const remoteAccessAuth = createRemoteAccessAuth({
    file: join(app.getPath('userData'), 'remote-access-devices.json'),
    readKeyHash: async () =>
      (await encryptedAppSecretsStore.getSecret(REMOTE_ACCESS_KEY_HASH))?.expose() ?? null,
    writeKeyHash: (hash) =>
      hash === null
        ? encryptedAppSecretsStore.deleteSecret(REMOTE_ACCESS_KEY_HASH)
        : encryptedAppSecretsStore.setSecret(
            REMOTE_ACCESS_KEY_HASH,
            secret(hash, REMOTE_ACCESS_KEY_HASH)
          ),
    // Whoever signs in, the person at this computer should hear about it.
    onDevicePaired: (device) => {
      if (!Notification.isSupported()) return;
      new Notification({
        title: 'New device signed in to remote access',
        body: `${device.name}${device.lastAddress ? ` · ${device.lastAddress}` : ''}`,
      }).show();
    },
  });
  appScope.add(() => remoteAccessAuth.flush());
  const remoteAccess = createRemoteAccessService({
    getSettings: () => appSettingsService.get('remoteAccess'),
    onSettingsChanged: (listener) => {
      const handler = (key: AppSettingsKey) => {
        if (key === 'remoteAccess') listener();
      };
      appSettingsService.on('app-settings:changed', handler);
      return () => appSettingsService.off('app-settings:changed', handler);
    },
    readToken: async () =>
      (await encryptedAppSecretsStore.getSecret(REMOTE_ACCESS_TOKEN_KEY))?.expose() ?? null,
    writeToken: (token) =>
      encryptedAppSecretsStore.setSecret(
        REMOTE_ACCESS_TOKEN_KEY,
        secret(token, REMOTE_ACCESS_TOKEN_KEY)
      ),
    server: createRemoteAccessServer({
      rendererRoot: join(app.getAppPath(), 'out', 'renderer'),
      openSession: (transport) => openRemoteWireSession(transport),
      info: () => ({ name: hostname(), version: app.getVersion() }),
      auth: remoteAccessAuth,
      usageStats: (from, to) => usageStats.localUsage(from, to),
    }),
    auth: remoteAccessAuth,
    warn: (message, details) => log.warn(message, details),
  });
  void remoteAccess.apply();
  appScope.add(() => remoteAccess.dispose());
  const REMOTE_SERVER_TOKEN_PREFIX = 'remote-server-token:';
  const remoteClient = createRemoteClientService({
    storePath: join(app.getPath('userData'), 'remote-servers.json'),
    secrets: {
      read: async (serverId) =>
        (
          await encryptedAppSecretsStore.getSecret(`${REMOTE_SERVER_TOKEN_PREFIX}${serverId}`)
        )?.expose() ?? null,
      write: (serverId, token) =>
        encryptedAppSecretsStore.setSecret(
          `${REMOTE_SERVER_TOKEN_PREFIX}${serverId}`,
          secret(token, `${REMOTE_SERVER_TOKEN_PREFIX}${serverId}`)
        ),
      remove: (serverId) =>
        encryptedAppSecretsStore.deleteSecret(`${REMOTE_SERVER_TOKEN_PREFIX}${serverId}`),
    },
    localVersion: app.getVersion(),
    setRouting: setRemoteRouting,
    setBrowserProxyPort: setRemoteBrowserProxyPort,
    reloadWindow: () => getMainWindow()?.webContents.reload(),
    warn: (message, details) => log.warn(message, details),
    launchWindow: launchAppWindow,
    windowServer: takeWindowServer(),
    setWindowTitle: setWindowComputer,
  });
  // Before the gateway registers controllers: window traffic waits for the choice.
  void remoteClient.start();
  appScope.add(() => remoteClient.dispose());
  const priceCatalog = createPriceCatalog({
    cacheFile: join(app.getPath('userData'), 'model-prices.json'),
  });
  const usageStats = createUsageStatsService({
    scanner: createUsageScanner({
      cacheFile: join(app.getPath('userData'), 'usage-stats-cache.json'),
      roots: async () =>
        usageSessionRoots(
          { claude: mainAgentHome('claude'), codex: mainAgentHome('codex') },
          { home: homedir(), env: process.env }
        ),
      openCodeCalls: createOpenCodeCallReader({ home: homedir(), env: process.env }),
      catalog: priceCatalog,
      warn: (message, details) => log.warn(message, details),
    }),
    attribution: () =>
      readUsageAttribution({
        db,
        providers: async () => (await appSettingsService.get('modelProviders')).providers,
        agentConfig: (agentId) => providerOverrideSettings.getItem(agentId),
      }),
    catalog: priceCatalog,
    refreshCatalog: () => priceCatalog.refreshNow(),
    catalogFetchedAt: () => priceCatalog.fetchedAt(),
    listings: (model) => priceCatalog.listings(model),
    pricingFile: join(app.getPath('userData'), 'usage-pricing.json'),
    machineName: () => hostname().replace(/\.(local|lan|home)$/i, ''),
    remotes: async () => {
      const { servers } = await remoteClient.state();
      const signedIn = await Promise.all(
        servers.map(async (server) => ({
          name: server.name,
          baseUrl: server.baseUrl,
          token:
            (
              await encryptedAppSecretsStore.getSecret(`${REMOTE_SERVER_TOKEN_PREFIX}${server.id}`)
            )?.expose() ?? null,
        }))
      );
      return signedIn.flatMap((remote) =>
        remote.token ? [{ name: remote.name, baseUrl: remote.baseUrl, token: remote.token }] : []
      );
    },
  });
  // Read the agents' session history once Emdash has settled, so the first look is quick.
  const usageWarmTimer = setTimeout(() => usageStats.warm(), 60_000);
  appScope.add(() => clearTimeout(usageWarmTimer));
  const gatewayResources = app.isPackaged
    ? join(process.resourcesPath, 'model-gateway')
    : join(app.getAppPath(), '..', 'model-gateway', 'dist');
  const modelGateway = new ModelGatewayService({
    getModels: () => appSettingsService.get('gatewayModels'),
    saveModels: async (settings) => {
      await appSettingsService.update('gatewayModels', settings);
    },
    secrets: encryptedAppSecretsStore,
    routes: new AppDbKeyValueStore<Record<string, GatewayRoute>>(db, 'model-gateway-routes', log),
    ledger: new AppDbKeyValueStore<Record<string, GatewayUsage>>(db, 'model-gateway-usage', log),
    binary: join(
      gatewayResources,
      ...(app.isPackaged
        ? []
        : [
            `${{ darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux']}-${process.arch}`,
          ]),
      process.platform === 'win32' ? 'model-gateway.exe' : 'model-gateway'
    ),
    dataDir: join(app.getPath('userData'), 'model-gateway'),
    inventory: async () =>
      Promise.all(
        (await appSettingsService.get('modelProviders')).providers.map(async (provider) => ({
          provider,
          apiKey: await modelProviderKeys.read(provider.id),
          protocolKeys: Object.fromEntries(
            await Promise.all(
              (['anthropic', 'openai-chat', 'openai-responses'] as const).map(async (protocol) => [
                protocol,
                await modelProviderKeys.read(provider.id, protocol),
              ])
            )
          ),
        }))
      ),
    adoptLegacy: async (entries) => {
      const aliases: Record<string, string> = {};
      const additions: ModelProvider[] = [];
      const inventory = (await appSettingsService.get('modelProviders')).providers;
      for (const entry of entries) {
        let target = inventory.find((p) => p.id === entry.id);
        if (!target) {
          for (const candidate of inventory) {
            if (
              !candidate.account &&
              candidate.protocol !== 'anthropic' &&
              candidate.protocol !== 'openai-chat' &&
              candidate.baseUrl.replace(/\/+$/, '') === entry.baseUrl &&
              (await modelProviderKeys.read(candidate.id)) === entry.apiKey
            ) {
              target = candidate;
              break;
            }
          }
        }
        const id = target?.id ?? entry.id;
        await modelProviderKeys.set(id, entry.apiKey);
        additions.push({
          ...target,
          id,
          name: target?.name ?? entry.name,
          protocol: target ? target.protocol : 'openai-responses',
          baseUrl: target?.baseUrl ?? entry.baseUrl,
          models: [...new Set([...(target?.models ?? []), ...entry.models])],
          contextWindows: { ...target?.contextWindows, ...entry.contextWindows },
          modelAliases: { ...target?.modelAliases, ...entry.modelMap },
        });
        aliases[entry.id] = id;
      }
      const latest = (await appSettingsService.get('modelProviders')).providers;
      const changed = new Map(additions.map((p) => [p.id, p]));
      await appSettingsService.update('modelProviders', {
        providers: [
          ...latest.map((p) => changed.get(p.id) ?? p),
          ...additions.filter((p) => !latest.some((item) => item.id === p.id)),
        ],
      });
      return aliases;
    },
    conversations: async () =>
      db
        .select({ id: conversations.id, title: conversations.title, agent: conversations.provider })
        .from(conversations),
    conversationIdle: async (id) => {
      const [row] = await db
        .select({ status: conversations.agentStatus })
        .from(conversations)
        .where(eq(conversations.id, id))
        .limit(1);
      return row?.status === 'idle' || row?.status === 'completed' || row?.status === 'error';
    },
    conversationLocal: async (id) => {
      const [row] = await db
        .select({ location: conversations.location, ssh: conversations.sshConnectionId })
        .from(conversations)
        .where(eq(conversations.id, id))
        .limit(1);
      return Boolean(row && row.location !== 'remote' && !row.ssh);
    },
  });
  appScope.add(() => modelGateway.dispose());
  appScope.add(
    conversationEvents.on('conversation:deleted', (id) => modelGateway.forgetConversation(id))
  );
  void modelGateway
    .reconcileProviderInventory()
    .then(() => modelGateway.restore())
    .catch(() => log.warn('Could not restore the model gateway. Retry from settings.'));
  const effectiveAgentConfig = createEffectiveAgentConfig({
    nativeSourceAvailable: async (agentId, config) => {
      if (/ANTHROPIC_BASE_URL|model_provider|base_url/.test(config?.extraArgs ?? '')) return false;
      return (
        (
          await describeOwnSource(agentId, undefined, {
            home: homedir(),
            env: { ...process.env, ...config?.env },
          })
        )?.official !== false
      );
    },
    prepareTaskGateway: (supplierId, model, conversationId, agentId) =>
      modelGateway.prepareTaskLaunch(supplierId, model, conversationId, agentId),
    prepareGateway: (sourceId, model, conversationId, agentId) =>
      modelGateway.prepareLaunch(sourceId, model, conversationId, agentId),
    getAgentConfig: (agentId) => providerOverrideSettings.getItem(agentId),
    getProviders: async () => (await appSettingsService.get('modelProviders')).providers,
    getApiKey: modelProviderKeys.read,
    prepareAgentProvider: (agent) => prepareAgentProvider(agent),
    prepareAccountHome: (account) => prepareAccountHome(account),
    ensureCodexAppServerWrapper: () => ensureCodexAppServerWrapper(),
    ensureCodexModelCatalog: (catalog) => ensureCodexModelCatalog(catalog),
    readKnownCodexModels: () => readKnownCodexModels(),
    warn: (message, details) => log.warn(message, details),
  });
  const workspacePlacement = new WorkspacePlacementResolver({
    broker: runtimes,
    getSettings: () => appSettingsService,
    findProjectByPath: (host, projectPath) => getProjectByPath(db, host, projectPath),
    // Placement is record-only and must not depend on Host attachment.
    getStoredProjectWorktreeRoot: async (projectId) => {
      const stored = await loadStoredGitSettings(db, projectId);
      return stored.worktreeRoot;
    },
  });
  const lifecycleParticipants = createWorkspaceLifecycleParticipants({
    acquireFileSearchRoot: fileSearchRuntime.acquireRoot,
    releaseFileSearchRoot: fileSearchRuntime.releaseRoot,
    stopPreviewServers: (projectId, workspaceId) =>
      previewServerService.stopForWorkspace(projectId, workspaceId),
  });
  const taskSessionManager = new TaskSessionManager({
    db,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: (identity) =>
      deactivateWorkspaceParticipants(lifecycleParticipants, identity),
  });
  // Requirements have one KV row per project. The global list has its own app-level key.
  const requirementsService = new RequirementsService({
    store: new AppDbKeyValueStore<Record<string, ProjectRequirements>>(db, 'requirements', log),
    emit: (event) => requirementsEvents.emit(undefined, event),
  });
  const memoryService = new MemoryService({
    projects: new AppDbKeyValueStore<Record<string, ProjectMemory>>(db, 'project-memory', log),
    global: new AppDbKeyValueStore<Record<string, ProjectMemory>>(db, 'global-memory', log),
    emit: (event) => memoryEvents.emit(undefined, event),
  });
  // Agent control: Emdash's own MCP tools for every local agent (see agent-control).
  const coordinationRuntime: {
    service?: CoordinatorService;
    background?: BackgroundAgentControl;
    pullRequests?: TaskPullRequestService;
  } = {};
  const linkedRepositoryContext = async (
    record: Coordinator,
    projectId: string,
    workerTaskId?: string
  ) => {
    const project = await getProjectById(db, projectId);
    if (!project || project.archivedAt) return { projectId, unavailable: true };
    const attached = projectManager.requireAttached(projectId);
    const defaultBranch =
      attached.success && attached.data.hasRepository
        ? ((
            await resolveProjectEffectiveSettings({
              settings: attached.data.settings,
              repoFacts: attached.data.repoFacts,
              projectId,
            })
          ).defaultBranch.value ?? project.baseRef)
        : project.baseRef;
    const remotes =
      attached.success && attached.data.hasRepository
        ? (
            await attached.data.git.repository.model
              .state(attached.data.repository, 'remotes')
              .snapshot()
          ).data.remotes.map((remote) => remote.name)
        : null;
    const assigned = Object.values(record.tasks).filter((task) => task.projectId === projectId);
    const worktrees = await Promise.all(
      assigned
        .filter(({ taskId }) => !workerTaskId || taskId === workerTaskId)
        .map(async ({ taskId, name }) => {
          const [task] = await db
            .select({ workspaceId: tasks.workspaceId })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, taskId),
                eq(tasks.projectId, projectId),
                isNull(tasks.deletedAt),
                isNull(tasks.archivedAt)
              )
            )
            .limit(1);
          const workspace = task?.workspaceId
            ? await workspaceIdentity.resolve(task.workspaceId)
            : null;
          return workspace ? { taskId, name, path: workspace.path } : null;
        })
    );
    return {
      projectId,
      name: project.name,
      path: project.path,
      host: project.type,
      defaultBranch,
      remotes,
      worktrees: worktrees.filter((entry) => entry !== null),
      association: Object.values(record.projectImports ?? {}).some(
        (entry) => entry.projectId === projectId
      )
        ? 'workspace-import'
        : assigned.length
          ? 'workspace-task'
          : 'workspace-link',
      access: 'metadata; write and delegation require separate authorization',
    };
  };
  const projectImportControllers = new Map<string, AbortController>();
  const taskDelegation: { service?: TaskDelegationService } = {};
  // Only the authenticated local transport can construct these callers. Never
  // infer external authority from fields deserialized from IPC or stored tasks.
  const externalDispatches = new WeakSet<AgentCaller>();
  const assertActiveAgentCaller = async (caller: AgentCaller) => {
    if (externalDispatches.has(caller)) return;
    const actual = await resolveAgentCaller(
      db,
      async (workspaceId) => (await workspaceIdentity.resolve(workspaceId))?.path ?? null,
      caller.conversationId
    );
    if (
      !actual ||
      actual.projectId !== caller.projectId ||
      actual.taskId !== caller.taskId ||
      actual.providerId !== caller.providerId
    )
      throw new Error('The calling conversation or task is no longer active.');
  };
  const agentControl = createAgentControlDispatcher({
    messages: {
      list: async (taskId) => {
        if (!coordinationRuntime.background) throw new Error('Agent messages are still starting.');
        const messages = await coordinationRuntime.background.pendingMessages(taskId);
        const main = await coordinationRuntime.service?.getByTask(taskId);
        for (const event of main?.events ?? []) {
          if (event.state !== 'pending' || !event.error || !main) continue;
          const resultConversationId =
            Object.values(main.agentRuns).sort((a, b) => b.startedAt - a.startedAt)[0]
              ?.conversationId ?? main.conversationId;
          if (!resultConversationId) continue;
          messages.push({
            id: `result:${event.id}`,
            promptId: event.id,
            conversationId: resultConversationId,
            title: `Task result: ${main.tasks[event.taskId]?.name ?? event.taskId}`,
            text: `Task ${event.taskId}, result version ${event.version}, event ${event.id}\n${event.result.summary}\nCommits: ${event.result.commits.join(', ')}\nChecks:\n${event.result.checks.map((check) => `${check.passed ? 'Passed' : 'Failed'}: ${check.command}${check.output ? `\n${check.output}` : ''}`).join('\n')}\nUnresolved: ${event.result.unresolved.join('; ')}\nPRs: ${event.result.prUrls.join(', ')}`,
            status: 'queued',
            reason: event.error,
          });
        }
        return messages;
      },
      resolve: async (taskId, id, resolution) => {
        if (!coordinationRuntime.background) throw new Error('Agent messages are still starting.');
        if (id.startsWith('result:')) {
          const main = await coordinationRuntime.service?.getByTask(taskId);
          if (!main || !coordinationRuntime.service)
            throw new Error('The responsible main task workspace is unavailable.');
          return coordinationRuntime.service.resolveResultEventForUser(
            main.id,
            id.slice('result:'.length)
          );
        }
        return coordinationRuntime.background.resolvePendingMessage(taskId, id, resolution);
      },
    },
    backend: async (caller, action) => {
      if (action.kind === 'submit_markdown_annotation_results') {
        await assertActiveAgentCaller(caller);
        submitMarkdownAnnotationResults(db, caller, action.batchId, action.results);
        return { text: '标注结果已保存，等待用户审阅。没有修改文件。' };
      }
      if (action.kind === 'create_pull_request' || action.kind === 'retry_pull_request') {
        const service = coordinationRuntime.pullRequests;
        if (!service) throw new Error('Task PR creation is starting.');
        const record =
          action.kind === 'create_pull_request'
            ? await service.create({ ...action, taskId: action.taskId ?? caller.taskId }, caller)
            : await service.run(action.taskId, action.requestId, caller);
        return { text: JSON.stringify(record) };
      }
      if (
        [
          'list_projects',
          'list_tasks',
          'get_task_status',
          'list_conversations',
          'send_message',
          'get_message_status',
          'deliver_message',
          'archive_task',
          'delete_task',
        ].includes(action.kind)
      ) {
        if (!coordinationRuntime.background)
          throw new Error('Background agent control is starting.');
        return coordinationRuntime.background.dispatch(caller, action);
      }
      if (action.kind === 'get_main_agent_context') {
        await assertActiveAgentCaller(caller);
        const service = coordinationRuntime.service;
        if (!service) throw new Error('Main task workspace coordination is starting.');
        const main = await service.getByTask(caller.taskId);
        if (
          !main ||
          main.deletedAt ||
          main.projectId !== caller.projectId ||
          main.tasks[caller.taskId]
        )
          throw new Error('Only a main task workspace conversation can read this context.');
        const projectIds: string[] = [];
        for (const projectId of main.projectIds) {
          if (await service.mayAccessProject(caller, projectId, 'read')) projectIds.push(projectId);
        }
        const projects = await Promise.all(
          projectIds.map(async (projectId) => ({
            project: await getProjectById(db, projectId),
            requirements: await requirementsService.list(projectId),
            decisions: await memoryService.list({ kind: 'project', projectId }),
            repository: await linkedRepositoryContext(main, projectId),
          }))
        );
        return {
          text: JSON.stringify({
            workspace: {
              id: main.id,
              name: main.name,
              purpose: main.purpose,
              lifecycle: main.lifecycle,
              workItems: Object.values(main.workItems),
              optimizationRuns: Object.values(main.optimizationRuns),
              optimizationSuggestions: Object.values(main.optimizationSuggestions),
              livePromotions: Object.values(main.livePromotions),
              checkpoints: main.checkpoints,
              completionReport: main.completionReport,
              projectImports: Object.values(main.projectImports ?? {}),
            },
            projects: projects.map(({ project, requirements, decisions, repository }, index) => ({
              id: projectIds[index],
              name: project?.name ?? projectIds[index],
              requirements,
              decisions,
              repository,
            })),
            globalTodos: await requirementsService.list(GLOBAL_TODO_LIST),
            globalMemory: await memoryService.list({ kind: 'global' }),
          }),
        };
      }
      if (action.kind === 'cancel_project_import') {
        await assertActiveAgentCaller(caller);
        const service = coordinationRuntime.service;
        if (!service) throw new Error('Main task workspace coordination is starting.');
        const main = await service.getByTask(caller.taskId);
        if (!main) throw new Error('Only a main task workspace conversation can cancel an import.');
        projectImportControllers.get(`${main.id}:${action.requestId}`)?.abort();
        const record = await service.updateProjectImport(main.id, action.requestId, {
          state: 'cancelled',
          error: '已由用户取消。',
        });
        return { text: JSON.stringify(record.projectImports?.[action.requestId]) };
      }
      if (action.kind === 'import_project' || action.kind === 'retry_project_import') {
        await assertActiveAgentCaller(caller);
        const service = coordinationRuntime.service;
        if (!service) throw new Error('Main task workspace coordination is starting.');
        let main = await service.getByTask(caller.taskId);
        if (!main) throw new Error('Only a main task workspace conversation can import a project.');
        const saved = main.projectImports?.[action.requestId];
        const url =
          action.kind === 'import_project' ? action.repositoryUrl.trim() : saved?.repositoryUrl;
        if (!url) throw new Error('The saved project import is unavailable.');
        const inferredName =
          url
            .split(/[?#]/, 1)[0]
            ?.replace(/\/+$/, '')
            .split(/[/:]/)
            .at(-1)
            ?.replace(/\.git$/i, '') || 'repository';
        const name =
          action.kind === 'import_project' ? action.name?.trim() || inferredName : saved!.name;
        const defaultDirectory = `${name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repository'}-${action.requestId.slice(0, 8)}`;
        const directory =
          action.kind === 'import_project'
            ? (action.directory ?? defaultDirectory)
            : saved!.directory;
        if (!/^[a-zA-Z0-9._-]+$/.test(directory))
          throw new Error(
            'Target directory may only contain letters, numbers, dot, underscore and dash.'
          );
        main = await service.prepareProjectImport(main.id, {
          requestId: action.requestId,
          repositoryUrl: url,
          name,
          directory,
        });
        const prepared = main.projectImports?.[action.requestId];
        if (prepared?.state === 'ready' && prepared.projectId) {
          const project = await getProjectById(db, prepared.projectId);
          if (project) return { text: JSON.stringify(project) };
        }
        let project = await getProjectById(db, action.requestId);
        const controller = new AbortController();
        const controllerKey = `${main.id}:${action.requestId}`;
        projectImportControllers.set(controllerKey, controller);
        try {
          if (!project) {
            const root = join(app.getPath('userData'), 'agent-imported-repositories');
            await mkdir(root, { recursive: true });
            let lastProgress = -1;
            const imported = await createProjectFromRemote(
              {
                db,
                runtimes,
                pickedFolderGit: createPickedFolderGit(
                  getGitExecutable,
                  infrastructure.ssh.manager
                ),
                mintCloneCredentials: (input) => gitCredentials.mintCloneCredentials(input),
              },
              {
                projectId: action.requestId,
                host: { type: 'local' },
                mode: 'clone',
                repositoryUrl: url,
                targetPath: join(root, directory),
                name,
              },
              {
                jobId: action.requestId,
                signal: controller.signal,
                progress: (progress) => {
                  const percent = Math.max(0, Math.min(100, progress.percent ?? 0));
                  if (percent < 100 && Math.floor(percent / 5) === Math.floor(lastProgress / 5))
                    return;
                  lastProgress = percent;
                  void service
                    .updateProjectImport(main.id, action.requestId, {
                      state: progress.phase === 'cloning' ? 'cloning' : 'registering',
                      progress: progress.phase === 'cloning' ? percent : Math.max(percent, 95),
                    })
                    .catch(() => {});
                },
              },
              (_projectId, state) => {
                if (state.phase !== 'cloning')
                  void service
                    .updateProjectImport(main.id, action.requestId, {
                      state:
                        state.phase === 'error'
                          ? 'failed'
                          : state.phase === 'ready'
                            ? 'ready'
                            : 'registering',
                      progress: state.phase === 'ready' ? 100 : 95,
                      ...(state.phase === 'error' && { error: state.message }),
                    })
                    .catch(() => {});
              }
            );
            if (!imported.success) throw new Error(imported.error.message);
            project = imported.data;
          }
          const projectIds = [...new Set([...main.projectIds, project.id])];
          const projectAccess =
            main.projectAccess?.mode === 'selected'
              ? {
                  mode: 'selected' as const,
                  projectIds: [...new Set([...main.projectAccess.projectIds, project.id])],
                }
              : main.projectAccess;
          await service.update(main.id, {
            projectIds,
            ...(projectAccess && { projectAccess }),
          });
          await service.updateProjectImport(main.id, action.requestId, {
            state: 'ready',
            progress: 100,
            projectId: project.id,
          });
          return { text: JSON.stringify(project) };
        } catch (error) {
          const cancelled = controller.signal.aborted;
          await service.updateProjectImport(main.id, action.requestId, {
            state: cancelled ? 'cancelled' : 'failed',
            error: cancelled ? '已由用户取消。' : String(error),
          });
          throw error;
        } finally {
          projectImportControllers.delete(controllerKey);
        }
      }
      if (
        [
          'submit_task_result',
          'acknowledge_task_results',
          'review_task_result',
          'take_over_task',
          'cancel_pending_task',
          'add_work_item',
          'update_work_item',
          'create_optimization_run',
          'transition_optimization_run',
          'add_optimization_suggestion',
          'update_optimization_suggestion',
          'create_checkpoint',
          'set_main_agent_state',
        ].includes(action.kind)
      )
        await assertActiveAgentCaller(caller);
      if (
        action.kind === 'add_work_item' ||
        action.kind === 'update_work_item' ||
        action.kind === 'create_optimization_run' ||
        action.kind === 'transition_optimization_run' ||
        action.kind === 'add_optimization_suggestion' ||
        action.kind === 'update_optimization_suggestion' ||
        action.kind === 'create_checkpoint' ||
        action.kind === 'set_main_agent_state'
      ) {
        const service = coordinationRuntime.service;
        if (!service) throw new Error('Main task workspace coordination is starting.');
        const main = await service.getByTask(caller.taskId);
        if (!main)
          throw new Error('Only a main task workspace conversation can change its workspace.');
        const record =
          action.kind === 'add_work_item'
            ? await service.addWorkItem(main.id, {
                requestId: action.requestId,
                title: action.title,
                ...(action.detail !== undefined && { detail: action.detail }),
              })
            : action.kind === 'update_work_item'
              ? await service.updateWorkItem(main.id, action.workItemId, {
                  state: action.state,
                  ...(action.title !== undefined && { title: action.title }),
                  ...(action.detail !== undefined && { detail: action.detail }),
                })
              : action.kind === 'create_optimization_run'
                ? await service.createOptimizationRun(main.id, {
                    requestId: action.requestId,
                    conversationId: action.conversationId,
                    ...(action.suggestionId && { suggestionId: action.suggestionId }),
                    executionMode: action.executionMode,
                    experienceConfirmation: action.experienceConfirmation,
                    objective: action.objective,
                    observedProblem: action.observedProblem,
                    capturedContext: {
                      ...(action.surface && { surface: action.surface }),
                      ...(action.route && { route: action.route }),
                      selectedEntityRefs: action.selectedEntityRefs,
                      ...(action.screenshotRef && { screenshotRef: action.screenshotRef }),
                      logRefs: action.logRefs,
                    },
                    baseline: {
                      ...(action.liveRevision && { liveRevision: action.liveRevision }),
                      appVersion: action.appVersion,
                    },
                    risk: action.risk,
                  })
                : action.kind === 'transition_optimization_run'
                  ? await service.transitionOptimizationRun(main.id, action.runId, {
                      state: action.state,
                      ...(action.reason && { reason: action.reason }),
                      ...(action.technicalValidationPassed !== undefined && {
                        technicalValidationPassed: action.technicalValidationPassed,
                      }),
                      ...(action.userDecision && { userDecision: action.userDecision }),
                      ...(action.note && { note: action.note }),
                    })
                  : action.kind === 'add_optimization_suggestion'
                    ? await service.addOptimizationSuggestion(main.id, action)
                    : action.kind === 'update_optimization_suggestion'
                      ? await service.updateOptimizationSuggestion(
                          main.id,
                          action.suggestionId,
                          action.state
                        )
                      : action.kind === 'create_checkpoint'
                        ? await service.checkpoint(main.id, action.requestId, action.title)
                        : await service.setLifecycleState(main.id, action.action, action.note);
        return { text: JSON.stringify(record) };
      }
      if (action.kind === 'cancel_pending_task') {
        if (!coordinationRuntime.service)
          throw new Error('Main task workspace coordination is starting.');
        const main = await coordinationRuntime.service.getByTask(caller.taskId);
        if (!main)
          throw new Error('Only a main task workspace conversation can cancel a planned task.');
        const record = await coordinationRuntime.service.cancelPendingTask(
          main.id,
          action.taskId,
          caller
        );
        return {
          text: JSON.stringify({ task_id: action.taskId, assignment: record.tasks[action.taskId] }),
        };
      }
      if (action.kind === 'take_over_task') {
        if (!coordinationRuntime.service)
          throw new Error('Main task workspace coordination is starting.');
        const main = await coordinationRuntime.service.getByTask(caller.taskId);
        if (!main) throw new Error('Only a main task workspace conversation can take over a task.');
        const record = await coordinationRuntime.service.takeOverTask(
          main.id,
          action.taskId,
          action.expectedOwner,
          caller
        );
        return {
          text: JSON.stringify({
            task_id: action.taskId,
            coordinator_id: record.id,
            assignment: record.tasks[action.taskId],
          }),
        };
      }
      if (action.kind === 'submit_task_result') {
        if (!coordinationRuntime.service)
          throw new Error('Main task workspace coordination is starting.');
        const receipt = await coordinationRuntime.service.submit(
          caller,
          action.taskId ?? caller.taskId,
          action.requestId,
          action.result
        );
        return { text: JSON.stringify(receipt) };
      }
      if (action.kind === 'acknowledge_task_results') {
        if (!coordinationRuntime.service)
          throw new Error('Main task workspace coordination is starting.');
        await coordinationRuntime.service.acknowledge(caller, action.eventIds);
        return { text: 'Result events acknowledged.' };
      }
      if (action.kind === 'review_task_result') {
        if (!coordinationRuntime.service)
          throw new Error('Main task workspace coordination is starting.');
        const record = await coordinationRuntime.service.getByTask(caller.taskId);
        if (!record?.tasks[action.taskId])
          throw new Error(
            'Only a conversation in the responsible main task workspace can review this task.'
          );
        await coordinationRuntime.service.review(
          record.id,
          action.taskId,
          action.accepted,
          action.note,
          action.resultVersion,
          caller
        );
        return { text: action.accepted ? 'Task result accepted.' : 'Changes requested.' };
      }
      if (action.kind === 'retry_task') {
        await assertActiveAgentCaller(caller);
        if (!taskDelegation.service) throw new Error('Task delegation is still starting.');
        return taskDelegation.service.retry(caller, action.taskId);
      }
      if (action.kind !== 'create_task') return undefined;
      if (!taskDelegation.service)
        throw new Error('Task delegation is still starting. Retry after startup.');
      return taskDelegation.service.dispatch(caller, action);
    },
    emit: (request) => agentControlEvents.emit(undefined, request),
  });
  appScope.add(() => agentControl.dispose());
  const AGENT_CONTROL_SECRET_KEY = 'agent-control-secret';
  const agentControlServer = (async () => {
    let stored = (await encryptedAppSecretsStore.getSecret(AGENT_CONTROL_SECRET_KEY))?.expose();
    if (!stored) {
      stored = randomBytes(32).toString('base64url');
      await encryptedAppSecretsStore.setSecret(
        AGENT_CONTROL_SECRET_KEY,
        secret(stored, AGENT_CONTROL_SECRET_KEY)
      );
    }
    const server = await startAgentControlServer({
      onExternalError: (error) =>
        log.warn('External workspace MCP unavailable', { error: String(error) }),
      external: {
        directory: join(app.getPath('userData'), 'external-mcp'),
        registerTools: async (server, session) => {
          const resolve = async (selectedId = session.selectedId) => {
            const coordination = coordinationRuntime.service;
            if (!coordination) throw new Error('Workspace coordination is still starting.');
            const catalog = await listExternalWorkspaceScopes(db, await coordination.list());
            const binding = await resolveExternalWorkspaceScope(session.roots, catalog, selectedId);
            return session.requireSelection && !selectedId ? { ...binding, scope: null } : binding;
          };
          await registerExternalWorkspaceTools(server, {
            sessionId: session.sessionId,
            clientName: session.client,
            resolve,
            select: (id) => session.select(id),
            requirements: requirementsService,
            dispatch: async (scope, action) => {
              if (!scope.taskId) throw new Error('Select a task workspace for this operation.');
              const caller: AgentCaller = {
                externalSessionId: session.sessionId,
                conversationId: `external:${session.sessionId}`,
                projectId: scope.projectId,
                taskId: scope.taskId,
                cwd: scope.path,
                providerId: session.client,
                title: `External ${session.client}`,
              };
              externalDispatches.add(caller);
              try {
                return await agentControl.dispatch(caller, action);
              } finally {
                externalDispatches.delete(caller);
              }
            },
          });
        },
      },
      secret: Buffer.from(stored),
      version: app.getVersion(),
      resolveCaller: (conversationId) =>
        resolveAgentCaller(
          db,
          async (workspaceId) => (await workspaceIdentity.resolve(workspaceId))?.path ?? null,
          conversationId
        ),
      dispatch: (caller, action) => agentControl.dispatch(caller, action),
      usageLimits: () => usageLimits.get(),
      requirements: requirementsService,
      memory: memoryService,
    });
    appScope.add(() => server.close());
    return server;
  })().catch((error: unknown) => {
    log.warn('agent control: MCP server unavailable', { error: String(error) });
    return null;
  });
  const agentControlUrl = async (conversationId: string) =>
    (await agentControlServer)?.urlFor(conversationId) ?? null;
  // Emdash's skill and MCP library, handed to every agent it starts (see agent-library).
  const agentLibrary = createAgentLibraryService({
    home: homedir(),
    getSettings: () => appSettingsService.get('agentLibrary'),
    onSettingsChanged: (listener) => {
      const handler = (key: AppSettingsKey) => {
        if (key === 'agentLibrary') listener();
      };
      appSettingsService.on('app-settings:changed', handler);
      return () => appSettingsService.off('app-settings:changed', handler);
    },
    listLocalWorkspaces: () => listLocalWorkspaces(db),
    refreshSkillCatalog: async () => {
      const local = await runtimes.client(LOCAL_HOST_REF);
      if (local.success) await local.data.agentConfig.refreshSkills({});
    },
    warn: (message, details) => log.warn(message, details),
    // Late-bound: the GitHub credential reader is built further down in this
    // phase; the library only asks for a token after boot completes.
    getGitHubToken: async () => {
      const accountId = await providerAccountRegistry.getDefaultAccountId('github');
      if (!accountId) return null;
      const credentials = await readGitHubCredentials(accountId, 'github.com');
      return credentials.success ? credentials.data.accessToken : null;
    },
  });
  appScope.add(() => agentLibrary.dispose());
  void agentLibrary.resyncAll();
  /** Emdash's own tools first, then the library servers for the project. */
  const launchMcpServers = async (
    conversationId: string,
    projectId: string
  ): Promise<LaunchMcpServer[]> => {
    const url = await agentControlUrl(conversationId);
    const library = await launchableMcpServers(
      await agentLibrary.launchMcpServers(projectId),
      (message, details) => log.warn(message, details)
    );
    return [
      ...(url ? [{ name: 'emdash', transport: 'http' as const, url }] : []),
      ...library.filter((server) => server.name !== 'emdash'),
    ];
  };
  const prepareAgentLaunch = async (input: {
    conversationId: string;
    projectId: string;
    workspacePath: string;
    synchronizeSkills?: boolean;
  }) => {
    if (input.synchronizeSkills !== false) {
      await agentLibrary.prepareWorkspace({
        projectId: input.projectId,
        path: input.workspacePath,
      });
    }
    return acpMcpServers(await launchMcpServers(input.conversationId, input.projectId));
  };
  // When this Emdash began naming Cursor terminal sessions; older terminals resume the old way.
  const cursorSessionsNamedSince = (async () => {
    const key = 'conversations:cursorSessionsNamedSince';
    const stored = await desktopKeyValueStore.get(key);
    if (!stored.success) return new Date(0);
    if (typeof stored.data === 'string') return new Date(stored.data);
    const now = new Date();
    await desktopKeyValueStore.set(key, now.toISOString());
    return now;
  })();
  // Cursor plugin folders live under the skill library's own metadata dir: a root of
  // our own that never carries spaces, holding per-conversation MCP configs.
  const cursorPluginRoot = join(homedir(), SKILL_LIBRARY_DIRNAME, '.emdash', 'cursor-plugins');
  runInBackground('cursor-plugin-prune', () => pruneCursorPluginDirs(cursorPluginRoot));
  const tuiConversationDependencies = {
    db,
    getProviderConfig: (providerId: string, override?: ModelSourceOverride) =>
      effectiveAgentConfig(providerId, override),
    getTaskSettings: () => appSettingsService.get('tasks'),
    getTerminalColorEnv,
    // Late-bound: the git-credentials service is constructed further down in
    // this phase; sessions only call this after boot completes.
    resolveSessionGitCredentials: (params: {
      sessionId: string;
      projectId: string;
      host: HostRef;
    }) => gitCredentials.resolveSessionSpec(params),
    prepareAgentLaunch: async (params: {
      conversationId: string;
      providerId: string;
      projectId: string;
      workspacePath: string;
      host: HostRef;
      env: Record<string, string>;
      autoApprove: boolean;
    }) => {
      // Skills and MCP servers live on this computer; remote agents keep their own.
      if (!isLocalHostRef(params.host)) return null;
      await agentLibrary.prepareWorkspace({
        projectId: params.projectId,
        path: params.workspacePath,
      });
      const servers = await launchMcpServers(params.conversationId, params.projectId);
      if (params.providerId === 'cursor') {
        if (servers.length === 0) return null;
        const dir = await writeCursorPluginDir(cursorPluginRoot, params.conversationId, servers);
        // Cursor asks before it starts a plugin's MCP servers unless told to approve them.
        return {
          args: ['--plugin-dir', dir, ...(params.autoApprove ? ['--approve-mcps'] : [])],
          env: {},
        };
      }
      if (params.providerId === 'oh-my-pi') {
        if (servers.length === 0) return null;
        try {
          const result = await writeOmpMcpConfig(params.workspacePath, servers);
          if (result.status === 'skipped') {
            log.warn('Could not give Oh My Pi the Emdash MCP servers', {
              reason: result.reason,
            });
          }
        } catch (error) {
          log.warn('Could not write the Oh My Pi MCP config', { error });
          return null;
        }
        const emdash = servers.find((server) => server.name === 'emdash' && server.url);
        return { args: [], env: emdash?.url ? { EMDASH_MCP_URL: emdash.url } : {} };
      }
      return terminalLaunchForMcp(params.providerId, servers, params.env);
    },
    beforeResume: async (params: {
      conversationId: string;
      providerId: string;
      sessionId: string;
      cwd: string;
    }) => {
      if (params.providerId !== 'cursor') return;
      await resumeLegacyCursorConversation({
        db,
        ...params,
        namedSince: await cursorSessionsNamedSince,
      }).catch((error: unknown) => {
        log.warn('Could not give an older Cursor terminal its session back', { error });
      });
    },
  };
  const projectAttachmentAdapter = createProjectAttachmentAdapter({
    db,
    taskSessions: taskSessionManager,
    createGitRepository: (client, repository, resolveEffectiveSettings) =>
      new GitRepositoryService(client, repository, resolveEffectiveSettings),
    createGitRepositoryFetch: (client, repository, getBaseRemote) =>
      new GitRepositoryFetchService(client, repository, getBaseRemote),
    ensureAbsoluteDir: (client, rootPath, absolutePath, options) =>
      ensureAbsoluteDir(async () => client, rootPath, absolutePath, options),
    runtimes,
    getProjectDefaults: async () => ({
      tmuxByDefault: (await appSettingsService.get('project')).tmuxByDefault,
    }),
    migrateAppWorktreeRoot: async () => {
      const local = await runtimes.client(LOCAL_HOST_REF);
      if (!local.success) throw new Error('local host runtime unavailable');
      const hostSettings = local.data.hostSettings;
      await migrateAppWorktreeRootToLocalHostDefault({
        getAppDefaultWorktreeDirectoryOverride: async () => {
          const { overrides } = await appSettingsService.getWithMeta('localProject');
          return Object.hasOwn(overrides, 'defaultWorktreeDirectory')
            ? overrides.defaultWorktreeDirectory
            : undefined;
        },
        clearAppDefaultWorktreeDirectory: () =>
          appSettingsService.resetField('localProject', 'defaultWorktreeDirectory'),
        localHostSettings: {
          getWorktreeRoot: async () => {
            const state = await hostSettings.get();
            return state.success
              ? { success: true, worktreeRoot: state.data.settings.worktreeRoot }
              : { success: false };
          },
          setWorktreeRoot: async (worktreeRoot) => {
            const result = await hostSettings.update({ worktreeRoot });
            return { success: result.success };
          },
        },
      });
    },
  });
  const projectManager = createProjectAttachmentManager({
    scope: appScope,
    availability: desktopRuntimes.hostAvailability,
    adapter: projectAttachmentAdapter,
  });
  const liveSourceRepositoryPath = getLiveSourceRepositoryPath();
  if (liveSourceRepositoryPath) {
    runInBackground('live-source-project', async () => {
      const existing = await getProjectByPath(db, LOCAL_HOST_REF, liveSourceRepositoryPath);
      if (existing) return;
      const created = await createProject(
        {
          db,
          runtimes,
          pickedFolderGit: createPickedFolderGit(getGitExecutable, infrastructure.ssh.manager),
        },
        {
          type: 'local',
          path: liveSourceRepositoryPath,
          name: 'emdash',
        }
      );
      if (!created.success) {
        log.error('Could not bind the Live source repository', {
          path: liveSourceRepositoryPath,
          error: created.error,
        });
      }
    });
  }
  const sessionLaunchContexts = new TaskSessionLaunchContextResolver({
    db,
    projects: projectManager,
    runtimes,
    workspaceIdentity,
  });
  const previewServerAccess = new PreviewServerAccessService({
    projects: projectManager,
    previewServers: previewServerService,
  });
  appScope.add(
    projectEvents.on('project:deleted', (projectId) => {
      previewServerAccess.forgetProject(projectId);
    })
  );
  const workspaceRegistryBackfill = new WorkspaceRegistryBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  const projectSettingsService = new ProjectSettingsService({
    db,
    projects: projectManager,
    workspaceIdentity,
    isRegistryBackfilled: (host) => workspaceRegistryBackfill.isComplete(host),
  });
  const createConversationProvider = (options: TaskProviderOpts) =>
    new TuiConversationProvider(
      {
        projectId: options.projectId,
        taskId: options.taskId,
        taskPath: options.taskPath,
        host: options.host,
        tuiAgents: options.tuiAgents,
        launchContextSource: options.launchContextSource,
      },
      tuiConversationDependencies
    );
  const workspaceCreations = new WorkspaceCreations();
  const sessionCleanupDependencies: SessionCleanupDependencies = {
    getAcpRuntimeClient: async () => clients.acp,
    getProjectTerminals: (projectId: string) => {
      const attached = projectManager.requireAttached(projectId);
      return attached.success ? attached.data.terminals : undefined;
    },
    getTerminalsRuntimeClient,
    getTuiAgentsRuntimeClient,
  };
  const lifecycleSessions: TaskSessionCleanup = {
    resolve: (database, scope, context) =>
      resolveLifecycleSessionTargets(sessionCleanupDependencies, database, scope, context),
    killAcp: (database, scope, targets) =>
      killLifecycleAcpSessions(sessionCleanupDependencies, database, scope, targets),
    killTerminals: (database, scope, context, targets) =>
      killLifecycleTerminalSessions(sessionCleanupDependencies, database, scope, context, targets),
  };
  // Legacy consumers still read raw SSH reachability. Task/workspace mutations use
  // ProjectAttachmentManager.requireAttached instead.
  const hostIsReachable = createHostReachabilityProbe(infrastructure.ssh.manager);
  const taskService = new TaskService({
    db,
    getDefaultEffort: async (agentId) => (await providerOverrideSettings.getItem(agentId))?.effort,
    projects: projectManager,
    sessions: taskSessionManager,
    workspacePlacement,
    runtimes,
    lifecycleParticipants,
    sessionLaunchContexts,
    createConversationProvider,
    workspaceIdentity,
    creations: workspaceCreations,
    // Plain task deletion (spec §3): no kernel submit; the host-artifact half rides
    // the workspace removal verbs and the reconcile-sweep tombstones.
    deletion: {
      db,
      runtimes,
      sessionCleanup: lifecycleSessions,
      getMementosRuntimeClient,
      telemetry: telemetryService,
      evictFileSearchRoot: fileSearchRuntime.evictRoot,
      forgetEditorBuffers: (path, host) =>
        database.editorBuffer.clearBuffersUnder(encodeResourceUri({ host, path })),
    },
  });
  taskDelegation.service = createBackendTaskDelegation({
    db,
    scope: appScope,
    projects: projectManager,
    taskService,
    prepareBaseline: (projectId) => projectBaselines.prepareDelegation(projectId),
    getAcpOptions: async (host, agentId) =>
      (
        await getProviderSettingsService(db).read({
          host: formatHostRef(host),
          providerId: agentId,
        })
      ).acp.options,
    startConversation: async (params) => {
      const conversation = params.taskConfig.initialConversation;
      if (!conversation) return;
      const context = await coordinationRuntime.service?.instructionsForTask(params.id);
      if (conversation.type !== 'acp') {
        await launchTuiConversation({
          projectId: params.projectId,
          taskId: params.id,
          conversationId: conversation.id,
          database: db,
          telemetry: telemetryService,
          taskSessions: taskSessionManager,
          initialSize: { cols: 120, rows: 36 },
          promptPrefix: context,
        });
        return;
      }
      const target = await resolveConversationRuntimeTarget(
        conversation.id,
        workspaceIdentity,
        db,
        async (agentId, override) => (await effectiveAgentConfig(agentId, override))?.env,
        sessionLaunchContexts,
        prepareAgentLaunch
      );
      if (!target.acpInput) throw new Error('The delegated ACP session has no runtime target.');
      const runtime = await runtimes.client(target.host);
      if (!runtime.success) throw new Error(`Agent host unavailable: ${runtime.error.type}`);
      if (context && target.acpInput.initialQueue)
        target.acpInput.initialQueue = target.acpInput.initialQueue.map((prompt) => ({
          ...prompt,
          hiddenContext: [context, prompt.hiddenContext].filter(Boolean).join('\n\n'),
        }));
      const started = await runtime.data.acp.startSession(
        { ...target.acpInput, mode: target.sessionId ? 'resume' : 'fresh' },
        { timeoutMs: 0 }
      );
      if (!started.success)
        throw new Error(`Agent startup failed: ${JSON.stringify(started.error)}`);
    },
    onPrepared: async (caller, params, request) => {
      await coordinationRuntime.service?.registerDelegation(
        caller,
        params,
        request.projectGrants,
        request.dependsOn,
        request.optimizationRunId,
        request.requestId
      );
    },
    getBlocker: async (taskId) => {
      if (!coordinationRuntime.service)
        throw new Error('Main task workspace coordination is starting.');
      return coordinationRuntime.service.dependencyGate(taskId);
    },
    onCreated: async (taskId) => coordinationRuntime.service?.markTaskCreated(taskId),
    onStarted: async (_caller, params) => {
      await coordinationRuntime.service?.markAgentRunStarted(params.id).catch((error) =>
        log.warn('Could not mark worker Agent Run as started', {
          taskId: params.id,
          error: String(error),
        })
      );
    },
    onFailed: async (_caller, params, _request, runError) => {
      await coordinationRuntime.service?.markAgentRunFailed(params.id, runError).catch((error) =>
        log.warn('Could not mark worker Agent Run as failed', {
          taskId: params.id,
          error: String(error),
        })
      );
    },
    recoveryContext: async (params, fallback) => {
      if (!coordinationRuntime.service)
        throw new Error('Main task workspace coordination is starting.');
      const context = await coordinationRuntime.service.recoveryContext(params.id, fallback);
      const actual = await resolveAgentCaller(
        db,
        async (workspaceId) => (await workspaceIdentity.resolve(workspaceId))?.path ?? null,
        context.caller.conversationId
      );
      if (
        !actual ||
        actual.taskId !== context.caller.taskId ||
        actual.projectId !== context.caller.projectId
      )
        throw new Error('The responsible main conversation is unavailable.');
      return { ...context, caller: actual };
    },
    onStateChange: (taskId) => {
      void coordinationRuntime.service
        ?.notifyTaskChanged(taskId)
        .catch((error) =>
          log.warn('Could not notify task startup state', { taskId, error: String(error) })
        );
    },
    getDelegationDefaults: async (caller) => {
      const defaults = await coordinationRuntime.service?.defaultsForCaller(caller);
      const callerRow = createConversationRegistry(db).getLive(caller.conversationId);
      const callerConversation = callerRow ? mapConversationRowToConversation(callerRow) : null;
      return defaults
        ? {
            providerId: defaults.agent,
            connection: defaults.connection,
            supplierId: defaults.supplierId,
            model: defaults.model,
            effort: defaults.effort,
            permissionMode: callerConversation?.autoApprove === true ? 'full' : 'ask',
          }
        : { permissionMode: callerConversation?.autoApprove === true ? 'full' : 'ask' };
    },
    getAgentSettings: (id) => providerOverrideSettings.getItem(id),
    getBranchDefaults: () => appSettingsService.get('project'),
    authorize: async (caller, targetProjectId, request) => {
      await assertActiveAgentCaller(caller);
      if (!coordinationRuntime.service)
        throw new Error('Main task workspace coordination is starting.');
      const main = await coordinationRuntime.service.getByTask(caller.taskId);
      if (main?.kind === 'cross-project' && !request?.projectId)
        throw new Error(
          'Specify project_id when a cross-project main task workspace delegates code work.'
        );
      if (
        !(await coordinationRuntime.service.mayAccessProject(caller, targetProjectId, 'delegate'))
      )
        throw new Error(`Project permission denied: ${targetProjectId}`);
      await coordinationRuntime.service.assertDelegationGrants(
        caller,
        request?.projectGrants ?? []
      );
      const project = await getProjectById(db, targetProjectId);
      if (!project || project.archivedAt)
        throw new Error('The target project is unavailable or archived.');
    },
  });
  let delegationDrain: Promise<void> | undefined;
  let delegationDrainRequested = false;
  let delegationDrainStopped = false;
  const scheduleDelegations = () => {
    delegationDrainRequested = true;
    if (delegationDrain || delegationDrainStopped) return;
    const report = (error: unknown) =>
      log.warn('Could not recover task delegation', { error: String(error) });
    delegationDrain = Promise.resolve()
      .then(async () => {
        while (delegationDrainRequested && !delegationDrainStopped) {
          delegationDrainRequested = false;
          await taskDelegation.service?.resumePending(report);
        }
      })
      .catch(report)
      .finally(() => {
        delegationDrain = undefined;
      });
  };
  appScope.add(() => {
    delegationDrainStopped = true;
  });
  const mainTaskWorkspaceStorageName = 'Emdash 主任务资料库';
  let mainAgentHostProjectPromise: Promise<string> | undefined;
  const ensureMainAgentHostProject = () => {
    if (mainAgentHostProjectPromise) return mainAgentHostProjectPromise;
    mainAgentHostProjectPromise = (async () => {
      const repositoryPath = join(app.getPath('userData'), 'main-agent-workspaces');
      const seedRepository = async () => {
        const git = getGitExecutable();
        await mkdir(repositoryPath, { recursive: true });
        try {
          await runLocalCommand(git, ['-C', repositoryPath, 'rev-parse', '--git-dir']);
        } catch {
          await runLocalCommand(git, ['-C', repositoryPath, 'init', '-b', 'main']);
        }
        try {
          await runLocalCommand(git, ['-C', repositoryPath, 'rev-parse', '--verify', 'HEAD']);
          return;
        } catch {}
        const readme = join(repositoryPath, 'README.md');
        await writeFile(
          readme,
          '# Emdash 主任务资料库\n\n此仓库由 Emdash 自动维护，用于保存顶层主任务工作区的独立工作树和工作区文档。\n',
          { flag: 'wx' }
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        await runLocalCommand(git, ['-C', repositoryPath, 'add', 'README.md']);
        await runLocalCommand(git, [
          '-C',
          repositoryPath,
          '-c',
          'user.name=Emdash',
          '-c',
          'user.email=emdash@local',
          'commit',
          '-m',
          'chore: initialize main task workspace',
        ]);
      };
      const existing = await getProjectById(db, MAIN_AGENT_HOST_PROJECT_ID);
      if (existing) {
        if (existing.name === 'Emdash 主任务管理')
          await renameProject(db, existing.id, mainTaskWorkspaceStorageName);
        await seedRepository();
        return existing.id;
      }
      await mkdir(repositoryPath, { recursive: true });
      const created = await createProject(
        {
          db,
          runtimes,
          pickedFolderGit: createPickedFolderGit(getGitExecutable, infrastructure.ssh.manager),
        },
        {
          type: 'local',
          id: MAIN_AGENT_HOST_PROJECT_ID,
          path: repositoryPath,
          name: mainTaskWorkspaceStorageName,
          initGitRepository: true,
        }
      );
      if (!created.success)
        throw new Error(
          `无法创建主任务资料库：${'message' in created.error ? created.error.message : created.error.type}`
        );
      await seedRepository();
      return created.data.id;
    })().catch((error) => {
      mainAgentHostProjectPromise = undefined;
      throw error;
    });
    return mainAgentHostProjectPromise;
  };
  const workspaceAgentFiles = new WorkspaceAgentFiles(
    join(app.getPath('userData'), 'main-task-workspace-contexts')
  );
  const coordinatorService = new CoordinatorService({
    agentFiles: workspaceAgentFiles,
    linkedRepositoryContext,
    delegations: {
      status: async (taskId) => {
        if (!taskDelegation.service) throw new Error('Task delegation is still starting.');
        return taskDelegation.service.status(taskId);
      },
      retry: async (caller, taskId) => {
        if (!taskDelegation.service) throw new Error('Task delegation is still starting.');
        return taskDelegation.service.retry(caller, taskId);
      },
    },
    onSchedulingChange: scheduleDelegations,
    store: new AppDbKeyValueStore<Record<string, Coordinator>>(db, 'coordinators'),
    taskDeletion: {
      getDeletePreflight: (taskIds) => taskService.getDeletePreflight(taskIds),
      deleteTask: (projectId, taskId, options) =>
        taskService.deleteTask(projectId, taskId, options),
      deleteCoordinationTask: (projectId, taskId, options) =>
        taskService.deleteCoordinationTask(projectId, taskId, options),
    },
    taskControl: {
      stop: async (taskId, projectId) => {
        const result = await taskService.teardown(projectId, taskId, 'archive');
        if (!result.success) throw new Error(result.error.message);
      },
    },
    resources: () => {
      if (!taskDelegation.service) throw new Error('Task resources are still starting.');
      return taskDelegation.service.resources;
    },
    defaultAgent: () => appSettingsService.get('defaultAgent'),
    getTask: async (id) => {
      const [row] = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
        .limit(1);
      return row ? mapTaskRowToTask(row) : null;
    },
    listProjectWorkspaces: (projectId) =>
      listProjectWorkspaces({ db, runtimes, taskSessions: taskSessionManager }, projectId),
    getConversation: async (id) => {
      const row = createConversationRegistry(db).getLive(id);
      if (!row?.taskId || !row.projectId || !row.provider || row.deletionTombstone) return null;
      return {
        taskId: row.taskId,
        projectId: row.projectId,
        selection: {
          agent: row.provider,
          model:
            row.config?.sourceModel ?? (row.config?.type === 'pty' ? row.config.model : undefined),
          supplierId: row.config?.supplierId,
          effort: row.config?.effort,
          connection:
            row.config?.modelSource === null
              ? 'official'
              : row.config?.modelSource
                ? 'gateway'
                : undefined,
        },
      };
    },
    resolveSelection: createSelectionResolver({
      defaultAgent: () => appSettingsService.get('defaultAgent'),
      getAgentSettings: (agent) => providerOverrideSettings.getItem(agent),
      getProviders: async () => (await appSettingsService.get('modelProviders')).providers,
      getModels: async () => (await appSettingsService.get('gatewayModels')).models,
    }),
    assertProjectAvailable: async (projectId) => {
      const project = await getProjectById(db, projectId);
      if (!project || project.archivedAt)
        throw new Error('The project is unavailable or archived.');
    },
    ensureMainAgentHostProject,
    setTaskStatus: (taskId, status) =>
      taskService.updateTaskStatus(taskId, status, telemetryService),
    emit: (event) => {
      coordinationEvents.emit(undefined, event);
      if (event.taskId) agentMessageEvents.emit(undefined, { taskId: event.taskId });
    },
    reportError: (error, id) =>
      log.warn('Could not restore main task workspace state', { id, error: String(error) }),
    deliver: async (record, eventId, text, hiddenContext, conversationId, taskId, projectId) => {
      await taskDelegation.service?.resources.activate(
        taskId ?? record.taskId,
        projectId ?? record.projectId
      );
      const targetConversationId = conversationId ?? record.conversationId;
      const target = await resolveConversationRuntimeTarget(
        targetConversationId,
        workspaceIdentity,
        db,
        async (agentId, override) => (await effectiveAgentConfig(agentId, override))?.env,
        sessionLaunchContexts,
        prepareAgentLaunch
      );
      if (!target.acpInput)
        throw new Error('Automatic result delivery requires a structured chat session.');
      const runtime = await runtimes.client(target.host);
      if (!runtime.success)
        throw new Error(`The main task workspace host is unavailable: ${runtime.error.type}`);
      const attached = await runtime.data.acp.attach(target.acpInput);
      if (!attached.success)
        throw new Error(
          `Could not attach the main task workspace: ${JSON.stringify(attached.error)}`
        );
      const delivered = await runtime.data.acp.sendPrompt(
        {
          conversationId: targetConversationId,
          promptId: eventId,
          placement: 'queue',
          prompt: { text, origin: 'background', hiddenContext },
        },
        { timeoutMs: 0 }
      );
      if (!delivered.success)
        throw new Error(`Result delivery failed: ${JSON.stringify(delivered.error)}`);
    },
  });
  const stopWorkspaceAgentFileMonitoring = workspaceAgentFiles.startMonitoring((relativePath) => {
    void coordinatorService.repairWorkspaceAgentFile(relativePath).catch((error) =>
      log.warn('Could not repair protected workspace context', {
        relativePath,
        error: String(error),
      })
    );
  });
  appScope.add(stopWorkspaceAgentFileMonitoring);
  coordinationRuntime.service = coordinatorService;
  const taskBranchFacts = (workspaceId?: string) => {
    const workspace = workspaceId ? createWorkspaceRegistry(db).getLive(workspaceId) : undefined;
    return {
      branch: workspace?.observedGit?.branch ?? null,
      branchObservedAt: workspace?.observedAt ?? null,
    };
  };
  const plannedTaskSnapshots = async (projectId: string): Promise<AgentTaskSnapshot[]> =>
    (await coordinatorService.plannedTasks(projectId)).map((task) => {
      const timestamp = new Date(task.createdAt ?? 0).toISOString();
      return {
        id: task.taskId,
        projectId,
        name: task.name,
        type: 'task',
        status: 'todo',
        isPinned: false,
        createdAt: timestamp,
        updatedAt: timestamp,
        statusChangedAt: timestamp,
        prs: [],
        conversations: {},
        workspacePending: true,
      };
    });
  coordinationRuntime.background = new BackgroundAgentControl({
    pullRequests: async (taskId, caller) => {
      if (!coordinationRuntime.pullRequests) throw new Error('Task PR creation is starting.');
      // Planned dependency tasks are already authorized by background discovery and have no DB row.
      const [task] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)))
        .limit(1);
      if (!task) return [];
      return coordinationRuntime.pullRequests.list(taskId, caller);
    },
    delegationStatus: async (taskId) => {
      if (!taskDelegation.service) throw new Error('Task delegation is still starting.');
      return taskDelegation.service.status(taskId);
    },
    emitMessagesChanged: (taskId) => agentMessageEvents.emit(undefined, { taskId }),
    reportError: (error, id) =>
      log.warn('Could not read stored agent message', { id, error: String(error) }),
    access: coordinatorService,
    assertCaller: assertActiveAgentCaller,
    projects: async () =>
      Promise.all(
        (await getProjects(db)).map(async (project) => {
          const attached = projectManager.requireAttached(project.id);
          const effective = attached.success
            ? await resolveProjectEffectiveSettings({
                settings: attached.data.settings,
                repoFacts: attached.data.repoFacts,
                projectId: project.id,
              })
            : undefined;
          return {
            id: project.id,
            name: project.name,
            host: projectHostRef(project),
            availability: project.archivedAt
              ? ('archived' as const)
              : attached.success
                ? ('available' as const)
                : ('not-attached' as const),
            baseline: effective?.defaultBranch.value ?? null,
          };
        })
      ),
    assertProject: async (projectId) => {
      const project = await getProjectById(db, projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      if (project.archivedAt) throw new Error(`The target project is archived: ${projectId}`);
    },
    tasks: async (projectId) => {
      const live = (await taskService.getTasks(projectId)).map((task) => ({
        ...task,
        ...taskBranchFacts(task.workspaceId),
      }));
      const planned = await plannedTaskSnapshots(projectId);
      return [...live, ...planned.filter((task) => !live.some((entry) => entry.id === task.id))];
    },
    task: async (id) => {
      const [row] = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
        .limit(1);
      if (row)
        return { ...mapTaskRowToTask(row), ...taskBranchFacts(row.workspaceId ?? undefined) };
      const assignment = (await coordinatorService.getTaskCoordination(id))?.assignment;
      return assignment?.taskCreated === false
        ? ((await plannedTaskSnapshots(assignment.projectId)).find((task) => task.id === id) ??
            null)
        : null;
    },
    conversations: (projectId) => getConversationsForProject(db, projectId),
    conversation: async (id) => {
      const row = createConversationRegistry(db).getLive(id);
      return row && !row.deletionTombstone ? mapConversationRowToConversation(row) : null;
    },
    messages: new AppDbKeyValueStore<Record<string, AgentMessageRecord>>(db, 'agent-messages'),
    deliver: async (conversation, promptId, text) => {
      if (conversation.type !== 'acp') {
        if (conversation.agentStatus !== 'idle' && conversation.agentStatus !== 'completed')
          return {
            status: 'queued',
            reason:
              conversation.agentStatus === 'working'
                ? 'The target agent is working. The message remains queued until the terminal is idle.'
                : conversation.agentStatus === 'awaiting-input'
                  ? 'The target terminal is awaiting interactive input, which may be a permission prompt. Resolve it first, then retry delivery.'
                  : 'The target terminal state is not safely idle. Start or resume the conversation, wait until it is idle, then retry delivery.',
          };
        try {
          await taskDelegation.service?.resources.activate(
            conversation.taskId,
            conversation.projectId
          );
          if (!conversation.sessionId)
            return {
              status: 'failed',
              reason:
                'The target conversation has never established an agent session. Start it once, wait until it is idle, then retry with the same request_id.',
            };
          await launchTuiConversation({
            projectId: conversation.projectId,
            taskId: conversation.taskId,
            conversationId: conversation.id,
            database: db,
            telemetry: telemetryService,
            taskSessions: taskSessionManager,
            initialSize: { cols: 120, rows: 36 },
          });
          const target = await resolveConversationRuntimeTarget(
            conversation.id,
            workspaceIdentity,
            db,
            async (agentId, override) => (await effectiveAgentConfig(agentId, override))?.env,
            sessionLaunchContexts,
            prepareAgentLaunch
          );
          const runtime = await runtimes.client(target.host);
          if (!runtime.success)
            return {
              status: 'failed',
              reason: `The target host is unavailable (${runtime.error.type}). Restore the host, start or resume the target conversation, then retry with the same request_id.`,
            };
          const payload = buildPromptInjectionPayload({
            providerId: conversation.providerId,
            text,
          });
          const sent = await runtime.data.tuiAgents.sendInput({
            conversationId: conversation.id,
            data: `${payload}\r`,
          });
          if (!sent.success)
            return {
              status: 'failed',
              reason:
                'No active PTY owns the target conversation. Start or resume the target conversation, wait until it is idle, then retry with the same request_id.',
            };
          return { status: 'injected' };
        } catch (error) {
          return {
            status: 'failed',
            reason: `${error instanceof Error ? error.message : String(error)} Start or resume the target conversation, wait until it is idle, then retry with the same request_id.`,
          };
        }
      }
      const ready = await (async () => {
        try {
          await taskDelegation.service?.resources.activate(
            conversation.taskId,
            conversation.projectId
          );
          const target = await resolveConversationRuntimeTarget(
            conversation.id,
            workspaceIdentity,
            db,
            async (agentId, override) => (await effectiveAgentConfig(agentId, override))?.env,
            sessionLaunchContexts,
            prepareAgentLaunch
          );
          if (!target.acpInput) throw new Error('The target structured chat has no runtime input.');
          const runtime = await runtimes.client(target.host);
          if (!runtime.success)
            throw new Error(`The target host is unavailable: ${runtime.error.type}`);
          const attached = await runtime.data.acp.attach(target.acpInput);
          if (!attached.success)
            throw new Error(
              `Could not attach target conversation: ${JSON.stringify(attached.error)}`
            );
          const context = await coordinatorService.instructionsForTask(conversation.taskId);
          return { success: true as const, runtime: runtime.data, context };
        } catch (error) {
          return {
            success: false as const,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      })();
      if (!ready.success) return { status: 'queued', reason: ready.reason };
      const sent = await ready.runtime.acp.sendPrompt(
        {
          conversationId: conversation.id,
          promptId,
          placement: 'queue',
          prompt: {
            text,
            origin: 'background',
            ...(ready.context && { hiddenContext: ready.context }),
          },
        },
        { timeoutMs: 0 }
      );
      if (!sent.success)
        return {
          status: 'failed',
          reason: `The target did not accept the message: ${JSON.stringify(sent.error)}`,
        };
      return { status: 'delivered', queued: sent.data.queued };
    },
  });

  // A repository does not implicitly create a main workspace. Project-specific main
  // workspaces are materialized only when the user explicitly opens one.
  void coordinatorService
    .recover()
    .catch((error) => log.warn('Could not restore main task workspaces', { error: String(error) }));
  const delegationRecoveryTimer = setTimeout(scheduleDelegations, 1000);
  appScope.add(() => clearTimeout(delegationRecoveryTimer));
  const searchService = createSearchService({
    db,
    sqlite,
    acquireWorkspaceRuntime: (workspaceId) =>
      acquireWorkspaceRuntime(runtimes, workspaceIdentity, workspaceId),
    searchFileSearchRoot,
    getSearchExclusions: async () => (await appSettingsService.get('files')).searchExclude,
    tasks: taskService,
  });
  searchService.initialize();
  const automationRuntime = {
    runtimes,
    getProjectById: (projectId: string) => getProjectById(db, projectId),
  };
  const automationsService = new AutomationsService({
    db,
    runtime: automationRuntime,
    isProjectArchived: async (projectId) => {
      const project = await getProjectById(db, projectId);
      return project?.archivedAt != null;
    },
    buildDeployment: (automation) =>
      buildAutomationDeployment(
        {
          db,
          getProjectById: (projectId) => getProjectById(db, projectId),
          getRepoFacts: async (project) => {
            const attached = projectManager.requireAttached(project.id);
            return attached.success ? attached.data.repoFacts.get() : null;
          },
          resolveProjectWorkspace: (project, workspaceId) =>
            resolveProjectWorkspaceTarget(db, project, workspaceId),
          resolveWorktreePool: (project) => workspacePlacement.resolveWorktreePool(project),
        },
        automation
      ),
  });
  installAutomationTelemetry(telemetryService, automationsService);
  installTaskTelemetry(telemetryService, taskService, taskSessionManager);

  // Unmigrated string-typed consumers get the documented plaintext view over
  // the Secret-typed secrets store (see toPlaintextSecretStore).
  const plaintextSecrets = toPlaintextSecretStore(encryptedAppSecretsStore);
  const promptLibraryService = createPromptLibraryService({
    db,
    keyValueStore: new AppDbKeyValueStore<PromptLibraryKV>(db, 'prompt-library', log),
  });
  const notificationService = createNotificationService({
    db,
    settings: appSettingsService,
    isAppFocused,
    onAgentEvent: (handler) => agentStatusService.on('agent:event', handler),
    resolveProviderName: (providerId) => {
      try {
        return getPluginMetadata(providerId).name;
      } catch {
        return providerId;
      }
    },
    logger: log,
    createSystemSink: createSystemNotificationSink,
  });
  const legacyAccountImports = new LegacyAccountImports(db, plaintextSecrets, log);
  const legacyIntegrationAccounts = new LegacyIntegrationAccountsMigration(
    db,
    providerAccountRegistry,
    plaintextSecrets,
    legacyAccountImports
  );
  await migrateGitHubJsonCredentials(providerAccountRegistry);
  const integrationAccountStore = new IntegrationAccountStore(
    providerAccountRegistry,
    (id) => legacyIntegrationAccounts.run(id),
    Date.now,
    (id) => legacyIntegrationAccounts.discard(id)
  );
  setIntegrationAccountStore(integrationAccountStore);
  const onIntegrationAccountsChanged = (providerId: string) => {
    integrationsEvents.emit(undefined, { type: 'accounts-changed', providerId });
  };
  const integrationConnections = new IntegrationConnectionService(
    providerAccountRegistry,
    integrationAccountStore,
    telemetryService,
    log,
    onIntegrationAccountsChanged
  );
  setIntegrationConnectionService(integrationConnections);
  const accountService = createEmdashAccountService({
    authServerClient: new AccountAuthServerClient(),
    credentials: new AccountCredentialStore(plaintextSecrets, log),
    keyValueStore: new AppDbKeyValueStore<AccountKVSchema>(db, 'account', log),
    oauthClient: new AccountOAuthClient(executeOAuthFlow),
    providerTokenDispatcher: new ProviderTokenDispatcher(
      new IntegrationOAuthTokens(integrationConnections, log)
    ),
  });
  integrationAccountStore.setRenewer(
    EMDASH_OAUTH_CREDENTIAL_SOURCE,
    createEmdashOAuthRenewer((provider, providerAccountId) =>
      accountService.renewProviderToken(provider, providerAccountId)
    )
  );
  // A renewal that failed under one Emdash account (e.g. "not linked") says
  // nothing about the next one, so retry after every sign-in or sign-out.
  const forgetEmdashRenewalFailures = () =>
    integrationAccountStore.forgetRenewalFailures(EMDASH_OAUTH_CREDENTIAL_SOURCE);
  accountService.on('accountChanged', forgetEmdashRenewalFailures);
  accountService.on('accountCleared', forgetEmdashRenewalFailures);
  const integrationDeviceFlow = new IntegrationDeviceFlowService({
    connections: integrationConnections,
    logger: log,
  });
  setIntegrationDeviceFlowService(integrationDeviceFlow);
  appScope.add(() => integrationDeviceFlow.dispose());
  const providerAccounts = new ProviderAccountService(providerAccountRegistry, {
    prepare: (providerId) => legacyIntegrationAccounts.run(providerId),
    onAccountsChanged: onIntegrationAccountsChanged,
    onRemoved: (account) => {
      if (account.providerId === 'github') clearOctokitCache(account.meta?.host, account.accountId);
      telemetryService.capture('integration_disconnected', { provider: account.providerId });
    },
  });
  setProviderAccountService(providerAccounts);
  const legacyGitHubTokens = new LegacyGitHubTokenMigrationStore(db, plaintextSecrets);
  const githubCliImporter = new GitHubCliAccountImportService(
    integrationConnections,
    runLocalCommand,
    githubIdentityClient
  );
  const readGitHubCredentials = createGitHubCredentialReader(
    integrationAccountStore,
    providerAccountRegistry
  );
  const resolveProjectIntegrationAccount = createProjectIntegrationAccountResolver({
    getStoredIntegrationAccounts: (projectId) => loadStoredIntegrationAccounts(db, projectId),
    listAccounts: (providerId) => providerAccounts.listAccounts(providerId),
    getProjectRepositoryContext: async (projectId) => {
      const project = await getProjectById(db, projectId);
      if (!project) throw new Error(`Project ${projectId} does not exist.`);
      const attached = projectManager.requireAttached(projectId);
      const [storedGitSettings, repoFacts] = await Promise.all([
        loadStoredGitSettings(db, projectId),
        attached.success ? attached.data.repoFacts.get() : null,
      ]);
      return { storedGitSettings, repoFacts };
    },
  });
  // Emdash git credential helper (spec: github-git-settings §4): loopback
  // server holding tokens desktop-side plus the policy seam consumed by the
  // terminals/source-control controllers and TUI sessions.
  const gitCredentialServer = new GitCredentialServer({
    resolveProjectIntegrationAccount,
    listAccounts: (providerId = 'github') =>
      listProviderAccountSummaries(providerAccountRegistry, providerId),
    readCredentials: readGitHubCredentials,
    readIntegrationCredentials: createIntegrationCredentialReader(
      integrationAccountStore,
      providerAccountRegistry
    ),
    reportRejectedCredentials: (integrationId, accountId, credentials) =>
      integrationAccountStore.reportRejected(integrationId, accountId, credentials),
    logger: log,
  });
  bindGitCredentialChannels(gitCredentialServer);
  appScope.add(() => {
    gitCredentialServer.stop();
  });
  const gitCredentials = createGitCredentialsService({
    getAgentGitCredentialsSetting: async (projectId) => {
      const settings = await loadStoredGitSettings(db, projectId);
      return settings.agentGitCredentials ?? DEFAULT_AGENT_GIT_CREDENTIALS;
    },
    resolveProjectIntegrationAccount,
    listAccounts: (providerId = 'github') =>
      listProviderAccountSummaries(providerAccountRegistry, providerId),
    channels: gitCredentialServer,
    logger: log,
  });
  const issueProviders = createIssueProviderRegistry({ resolveProjectIntegrationAccount });
  const projectBaselines = createBackendProjectBaselineSync({
    db,
    scope: appScope,
    projects: projectManager,
    credentials: gitCredentials,
    verification: createBackendBaselineVerification({
      scope: appScope,
      projects: projectManager,
      runtimes,
      placement: workspacePlacement,
    }),
    changed: (projectId) => baselineSyncPokes.poke({ projectId }),
  });
  const baselineTriggers = new ProjectBaselineSyncTriggers({
    scope: appScope,
    projects: projectManager,
    availability: desktopRuntimes.hostAvailability,
    baselines: projectBaselines,
    mergeTarget: (project) =>
      resolveProjectBaselineMergeTarget(project, (url) =>
        pullRequestRepositoryUrls(
          (value) => repositoryRouter.route(value),
          [url],
          (integrationId) => pullRequestsPluginRegistry.get(integrationId) !== undefined
        )
      ),
    onError: (projectId, error) =>
      log.warn('Automatic baseline check failed', { projectId, error: String(error) }),
  });
  // Register hooks before seeding attachments that started during service composition.
  void getProjects(db)
    .then((projects) => {
      for (const project of projects) {
        const attached = projectManager.requireAttached(project.id);
        if (attached.success) baselineTriggers.projectOpened(project.id, attached.data);
      }
    })
    .catch((error) => log.warn('Could not seed baseline observers', { error: String(error) }));
  let baselineMergeSubscribed = false;
  let baselineMergeSubscription: Promise<void> | undefined;
  const subscribeBaselineMerges = () => {
    if (baselineMergeSubscribed || baselineMergeSubscription || appScope.disposed) return;
    baselineMergeSubscription = (async () => {
      const client = await getPullRequestsRuntimeClient();
      const unsubscribe = await client.merged.subscribe(undefined, {
        signal: appScope.signal,
        onEvent: (event) => {
          void baselineTriggers.merged(event);
        },
        onGap: () => baselineTriggers.recover(),
        onError: (error) =>
          log.warn('Baseline merge observations unavailable', { error: String(error) }),
      });
      appScope.add(unsubscribe);
      baselineMergeSubscribed = true;
    })()
      .catch((error) => {
        if (!appScope.disposed)
          log.warn('Could not subscribe to baseline merge observations', { error: String(error) });
      })
      .finally(() => {
        baselineMergeSubscription = undefined;
      });
  };
  appScope.add(
    desktopRuntimes.workers.pullRequests.onStateChanged((state) => {
      if (state.kind !== 'ready') return;
      baselineTriggers.recover();
      subscribeBaselineMerges();
    })
  );
  const resumeBaselineChecks = () => baselineTriggers.recover();
  powerMonitor.on('resume', resumeBaselineChecks);
  appScope.add(() => {
    powerMonitor.off('resume', resumeBaselineChecks);
  });
  subscribeBaselineMerges();
  const taskPullRequests = createBackendTaskPullRequests({
    db,
    scope: appScope,
    projects: projectManager,
    workspaceIdentity,
    runtimes,
    credentials: gitCredentials,
    pullRequests: getPullRequestsRuntimeClient,
    refreshRepositoryInterest: (projectId) => pullRequestsRegistration.refreshProject(projectId),
    access: coordinatorService,
    assertCaller: assertActiveAgentCaller,
    changed: (taskId) => {
      void coordinatorService
        .notifyTaskChanged(taskId)
        .catch((error) =>
          log.warn('Could not notify task PR change', { taskId, error: String(error) })
        );
    },
  });
  coordinationRuntime.pullRequests = taskPullRequests;
  const pullRequestsRegistration = new PullRequestsRegistration({
    getClient: getPullRequestsRuntimeClient,
    onResume: (handler) => {
      powerMonitor.on('resume', handler);
      return () => {
        powerMonitor.off('resume', handler);
      };
    },
    onWorkerReady: (handler) =>
      desktopRuntimes.workers.pullRequests.onStateChanged((state) => {
        if (state.kind === 'ready') handler();
      }),
    onProjectOpened: (handler) => projectManager.on('projectOpened', handler),
    onProjectClosed: (handler) => projectManager.on('projectClosed', handler),
    onAccountsChanged: (handler) =>
      integrationsEvents.resolve(undefined).subscribe(({ delta }) => {
        const event = integrationsEvents.def.eventSchema.safeParse(
          (delta as { event?: unknown })?.event
        );
        if (event.success && repositoryPluginRegistry.get(event.data.providerId)) {
          handler(event.data.providerId);
        }
      }),
    projectUsesProvider: (projectId, providerId) =>
      projectMayUseProvider(
        {
          requireAttached: (id) => {
            const attached = projectManager.requireAttached(id);
            if (!attached.success) return attached;
            return {
              success: true,
              data: {
                hasRepository: attached.data.hasRepository,
                host: attached.data.host,
                getRemoteUrls: async () =>
                  (
                    await attached.data.git.repository.model
                      .state(attached.data.repository, 'remotes')
                      .snapshot()
                  ).data.remotes.map((remote) => remote.url),
              },
            };
          },
          isRemoteHostReady: (host) =>
            peek(desktopRuntimes.hostAvailability.state(host as HostRef)).kind === 'ready',
          getProviderKnownHosts: (id) =>
            repositoryPluginRegistry.get(id)?.capabilities.repository.knownHosts,
          getOtherProvidersKnownHosts: (id) =>
            repositoryPluginRegistry
              .getAll()
              .filter((candidate) => candidate.metadata.integrationId !== id)
              .flatMap((candidate) => candidate.capabilities.repository.knownHosts),
          listAccountHosts: async (id) =>
            (await providerAccounts.listAccounts(id)).map((account) => account.host),
        },
        projectId,
        providerId
      ),
    subscribeToProjectRemotes: (projectId, handler) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return undefined;
      return attached.data.gitRepository.subscribeRemotes(handler);
    },
    resolveProjectRepositoryUrls: async (projectId) => {
      const attached = projectManager.requireAttached(projectId);
      if (!attached.success || !attached.data.hasRepository) return [];
      const remotes = (
        await attached.data.git.repository.model
          .state(attached.data.repository, 'remotes')
          .snapshot()
      ).data.remotes;
      const fromRemotes = await pullRequestRepositoryUrls(
        (url) => repositoryRouter.route(url),
        remotes.map((remote) => remote.url),
        (integrationId) => pullRequestsPluginRegistry.get(integrationId) !== undefined
      );
      return [
        ...new Set([...fromRemotes, ...(await taskPullRequests.repositoryTargets(projectId))]),
      ];
    },
    hostReadiness: (projectId) =>
      projectHostReadiness(
        {
          requireAttached: (id) => projectManager.requireAttached(id),
          hostAvailabilityState: (host) => desktopRuntimes.hostAvailability.state(host),
        },
        projectId
      ),
    onHostInvalidated: (handler) =>
      infrastructure.hosts.onInvalidate(({ connectionId }) => handler(connectionId)),
    resolveProjectAuthContext: async (projectId, integrationId) =>
      await resolvePullRequestAccount(
        resolveProjectIntegrationAccount,
        projectId,
        integrationId,
        integrationPluginRegistry.get(integrationId)?.metadata.name ?? integrationId
      ),
  });
  // Answers the PR worker's per-sync "as whom" requests through the blessed
  // resolver (spec: github-git-settings §8); before this binding, identity
  // requests fail closed and the worker skips the sync.
  bindPullRequestSyncIdentityResolver((repositoryUrl, integrationId, projectId) =>
    pullRequestsRegistration.resolveSyncIdentity(repositoryUrl, integrationId, projectId)
  );
  bindPullRequestIntegrationResolver((repositoryUrl) =>
    resolvePullRequestIntegration((url) => repositoryRouter.route(url), repositoryUrl)
  );
  const githubRepositories = createGitHubRepositoryService({
    listAccounts: () => providerAccounts.listAccounts('github'),
    readCredentials: readGitHubCredentials,
  });
  const gitlabRepositories = createGitLabRepositoryService({
    listAccounts: () => providerAccounts.listAccounts('gitlab'),
    readCredentials: createIntegrationCredentialReader(
      integrationAccountStore,
      providerAccountRegistry
    ),
  });
  // Run-once upgrade step (spec: github-git-settings §10): the legacy
  // single-token import lives behind an app-DB done-flag instead of a
  // recurring startup backfill. The KV github-account backfill retired into
  // Drizzle data migration 0046.
  const githubLegacyTokenImport = new GitHubLegacyTokenImportStep(
    legacyAccountImports,
    legacyGitHubTokens,
    githubIdentityClient
  );
  const githubServices = {
    cliImport: githubCliImporter,
    legacyTokenImport: githubLegacyTokenImport,
    repositories: githubRepositories,
  };
  setCoreServiceInstances({
    account: accountService,
    appSettings: appSettingsService,
    notifications: notificationService,
    promptLibrary: promptLibraryService,
    providerSettings: providerOverrideSettings,
  });
  try {
    await step('services:telemetry-init', () =>
      telemetryService.initialize({
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        installSource: app.isPackaged ? 'dmg' : 'dev',
      })
    );
  } catch (error) {
    log.warn('telemetry init failed:', error);
  }

  wireAccountTelemetry(accountService);
  projectSettingsService.initialize();
  pullRequestsRegistration.initialize();
  appService.initialize({
    acquireWorkspaceRuntime: createDesktopWorkspaceRuntimeAcquirer(runtimes, workspaceIdentity),
    emitHostEvent: (event) => desktopHostEvents.emit(undefined, event),
  });
  appScope.add(() => appService.dispose());
  await step('services:app-settings-init', () => appSettingsService.initialize());
  setTrayVisible((await appSettingsService.get('interface')).showTrayIcon);
  applyNativeTheme(await appSettingsService.get('theme'));
  await step('services:automations-init', () => automationsService.initialize());
  await step('services:notifications-init', () => notificationService.initialize());
  installUpdateNotifications(notificationService);
  browserWebContentsRegistry.setKeyboardSettings(await appSettingsService.get('keyboard'));
  setBrowserCorsRelaxationSettings(await appSettingsService.get('browser'));
  await step('services:prompt-library-init', () => promptLibraryService.initialize());
  // Plain project deletion (spec §3): the cascade reuses the task session cleanup and
  // the workspace removal verbs; nothing submits to the operations kernel.
  const projectDeletion: ProjectDeletionDependencies = {
    beforeDelete: async (projectId) => {
      if (projectId === MAIN_AGENT_HOST_PROJECT_ID)
        throw new Error('Emdash 内部主任务资料库不能删除；如有损坏，应用会自动修复。');
    },
    db,
    runtimes,
    automations: automationsService,
    getMementosRuntimeClient,
    logger: log,
    projects: projectManager,
    pullRequests: pullRequestsRegistration,
    requirements: requirementsService,
    memory: memoryService,
    sessionCleanup: lifecycleSessions,
    telemetry: telemetryService,
  };
  // Push-based mirror of each host's workspace registry (ADR 0005).
  const workspaceRegistrySync = new WorkspaceRegistrySyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationPreferences = getProviderSettingsService(db);
  appScope.add(() => conversationPreferences.dispose());
  const conversationSync = new ConversationSyncService({
    db,
    runtimes,
    scope: appScope,
    onError: (context, error) => log.warn(context, { error }),
  });
  const conversationBackfill = new ConversationBackfillService({
    db,
    runtimes,
    onError: (context, error) => log.warn(context, { error }),
  });
  // The operations kernel is gone (ADR 0006 demolition): best-effort cleanup of the
  // orphaned SQLite store older builds left next to the app database.
  cleanupLegacyOperationsDatabases(log);
  // The reconcile sweep (ADR 0006): tombstoned mirror rows are the durable deletion
  // queue; they converge whenever their host is reachable. Boot trigger: the local
  // host attaches once its registry sync is up; the service's internal 10-minute
  // backstop is the retry vehicle (per-item backoff, no separate scheduler).
  const reconcileSweep = new ReconcileSweepService({
    scope: appScope,
    onError: (context, error) => log.warn(context, { error: String(error) }),
  });
  reconcileSweep.registerKind(createWorkspaceDeletionSweepKind({ db, runtimes }));
  // Conversations sweep after workspaces: the same-host ordering heuristic lets a
  // workspace cascade's freshly written conversation tombstones converge in the same
  // pass; correctness never depends on the order (ADR 0006).
  reconcileSweep.registerKind(createConversationDeletionSweepKind({ db, runtimes }));
  const hostAttachments = new HostAttachmentRegistry({
    scope: appScope,
    hosts: infrastructure.hosts,
    logger: log,
  });
  // Registration order is the per-host convergence order. Backfills precede the
  // authoritative live subscription, and workspace convergence precedes deletion sweeps.
  hostAttachments.register({
    label: 'conversation-sync',
    async attach(host) {
      await conversationBackfill.backfillHost(host);
      await conversationSync.attachHost(host);
    },
    detach: (host) => conversationSync.detachHost(host),
  });
  hostAttachments.register({
    label: 'workspace-registry-sync',
    async attach(host) {
      const backfill = await workspaceRegistryBackfill.backfillHost(host);
      if (backfill.status !== 'complete') return;
      await workspaceRegistrySync.attachHost(host);
      reconcileSweep.attachHost(host);
    },
    detach(host) {
      workspaceRegistrySync.detachHost(host);
      reconcileSweep.detachHost(host);
    },
  });
  hostAttachments.register({
    label: 'automations-tombstone-sweep',
    attach: async (host) => {
      if (!isLocalHostRef(host)) await automationsService.sweepDeletionTombstones();
    },
    detach: () => {},
  });
  // "Sync local settings" (spec: release-code-prep §6): mirror the local
  // watcherExclude to hosts whose toggle is ON — on attach, on local change,
  // and when the toggle flips ON. Fire-and-forget so a slow host never blocks
  // the per-host attachment chain; failures are logged inside the service.
  const localSettingsSync = new LocalSettingsSync({
    runtimes,
    getWatcherExclude: async () => (await appSettingsService.get('files')).watcherExclude,
    isSyncEnabled: async (connectionId) => {
      const machines = await infrastructure.ssh.machines.getMachines();
      return machines.find((machine) => machine.id === connectionId)?.syncLocalSettings ?? false;
    },
    logger: log,
  });
  hostAttachments.register({
    label: 'local-settings-sync',
    attach: (host) => {
      void localSettingsSync.attachHost(host);
    },
    detach: (host) => localSettingsSync.detachHost(host),
  });
  const handleLocalSettingsSyncChanged = (key: AppSettingsKey) => {
    if (key === 'files') void localSettingsSync.handleLocalSettingsChanged();
  };
  appSettingsService.on('app-settings:changed', handleLocalSettingsSyncChanged);
  appScope.add(() => {
    appSettingsService.off('app-settings:changed', handleLocalSettingsSyncChanged);
  });
  appScope.add(
    infrastructure.ssh.machines.on('machine:sync-local-settings-changed', (event) => {
      void localSettingsSync.handleSyncToggled(event.connectionId, event.enabled);
    })
  );
  // Tombstoned-while-reachable trigger: constructed here (composition root) and
  // installed on the module bridge the tombstone write paths poke.
  const reconcileSweepTriggers = createReconcileSweepTriggers();
  installReconcileSweepTriggers(reconcileSweepTriggers);
  appScope.add(
    reconcileSweepTriggers.subscribe((host) => {
      void reconcileSweep.sweepHost(host);
    })
  );
  const sessionHygieneDependencies = {
    agentStatus: agentStatusService,
    createSessionIntentStores: createDesktopSessionIntentStores,
    logger: log,
  };
  const sessionHygieneSweep = startPeriodicSweep({
    scope: appScope,
    intervalMs: 10 * 60 * 1000,
    run: () => sweepSessionHygiene(db, sessionHygieneDependencies),
    onError: (error) => {
      log.warn('session hygiene sweep failed', { error: String(error) });
    },
  });
  void sessionHygieneSweep.runNow().catch((error) => {
    log.warn('session hygiene sweep failed', { error: String(error) });
  });
  return {
    account: accountService,
    automations: automationsService,
    github: githubServices,
    gitlabRepositories,
    gitCredentials,
    hostIsReachable,
    hostAttachments,
    issueProviders,
    notifications: notificationService,
    previewServerAccess,
    promptLibrary: promptLibraryService,
    coordination: coordinatorService,
    taskPullRequests,
    requirements: requirementsService,
    memory: memoryService,
    modelGateway,
    projectDeletion,
    projects: projectManager,
    projectSettings: projectSettingsService,
    projectBaselines,
    providerSettings: providerOverrideSettings,
    effectiveAgentConfig,
    // Costs shown anywhere count prices set by hand (Usage statistics → Prices).
    priceCatalog: () => usageStats.pricedCatalog(),
    modelProviderKeys,
    usageLimits,
    usageStats,
    agentControl,
    agentLibrary,
    prepareAgentLaunch,
    remoteAccess,
    remoteClient,
    pullRequestsRegistration,
    search: searchService,
    sessionLaunchContexts,
    taskService,
    taskSessions: taskSessionManager,
    usage,
    workspacePlacement,
    conversationSync,
    reconcileSweep,
  };
}
