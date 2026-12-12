import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import {
  buildStandardCommand,
  codexMcpAdapter,
  homebrewOption,
  npmDependency,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { connectStdioAcp } from '../../helpers/acp-stdio';
import { resolveAdapterAsset } from '../../helpers/adapter-assets';
import { authenticatedFromEnv, commandAuthStatus } from '../../helpers/auth';
import { enrichCodexUpdate } from './acp-enrich';
import { isCodexSessionNotFound } from './acp-errors';
import { codexAdapter } from './adapter';
import { buildCodexHookConfig } from './hooks';
import { icon } from './icon';
import { probeCodexUsage } from './usage';

export const plugin = definePlugin(
  {
    id: 'codex',
    name: 'Codex',
    description:
      'CLI that connects to OpenAI models for project-aware code assistance and terminal workflows.',
    websiteUrl: 'https://github.com/openai/codex',
  },
  {
    effort: {
      kind: 'selectable',
      effortOptions: {
        minimal: { label: 'Minimal', level: 1 },
        low: { label: 'Low', level: 2 },
        medium: { label: 'Medium', level: 3 },
        high: { label: 'High', level: 4 },
        xhigh: { label: 'Xhigh', level: 5 },
        max: { label: 'Max', level: 6 },
        ultra: { label: 'Ultra', level: 7 },
      },
    },
    usageLimits: { kind: 'supported' },
    acp: {
      kind: 'supported',
    },
    autoApprove: {
      kind: 'supported',
    },
    auth: {
      kind: 'supported',
      methods: [
        {
          kind: 'cli-login',
          id: 'codex-login',
          name: 'Sign in with Codex',
          args: ['login', '--device-auth'],
          description: 'Open the Codex CLI sign-in flow in a terminal.',
        },
        {
          kind: 'api-key',
          id: 'openai-api-key',
          name: 'Use an OpenAI API key',
          envVars: [{ name: 'OPENAI_API_KEY', label: 'OpenAI API key' }],
          helpUrl: 'https://platform.openai.com/api-keys',
        },
      ],
    },
    models: {
      kind: 'selectable',
      modelOptions: {
        'gpt-6-astra': {
          name: '6 Astra',
          description: 'Frontier intelligence for the most demanding work.',
          modelFeatures: { intelligence: 5, speed: 3 },
        },
        'gpt-6-sol': {
          name: '6 Sol',
          description: 'Workhorse model for coding and everyday work.',
          modelFeatures: { intelligence: 5, speed: 4 },
        },
        'gpt-6-luna': {
          name: '6 Luna',
          description: 'Fast and affordable model for easier tasks.',
          modelFeatures: { intelligence: 4, speed: 5 },
        },
        'gpt-5.6-sol': {
          name: '5.6 Sol',
          description: 'Older coding model for complex work.',
          modelFeatures: { intelligence: 5, speed: 2 },
        },
        'gpt-5.6-terra': {
          name: '5.6 Terra',
          description: 'Older balanced model for straightforward work.',
          modelFeatures: { intelligence: 5, speed: 4 },
        },
        'gpt-5.6-luna': {
          name: '5.6 Luna',
          description: 'Older fast and efficient model.',
          modelFeatures: { intelligence: 4, speed: 5 },
        },
        'gpt-5.5': {
          name: '5.5',
          description: 'Legacy coding model.',
          modelFeatures: { intelligence: 5, speed: 3 },
        },
      },
    },
    hooks: {
      kind: 'config',
      scope: 'global',
      supportedEvents: ['start', 'notification', 'stop', 'session'],
    },
    hostDependency: npmDependency({
      id: 'codex',
      package: '@openai/codex',
      extraOptions: {
        macos: [
          {
            method: 'curl',
            command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
            elevation: 'never',
          },
          homebrewOption({ formula: 'codex', cask: true }),
        ],
        linux: [
          {
            method: 'curl',
            command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
            elevation: 'never',
          },
          homebrewOption({ formula: 'codex', cask: true }),
        ],
        windows: [
          {
            method: 'powershell',
            command:
              'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
            updateCommand:
              'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
          },
        ],
      },
    }),
    mcp: {
      kind: 'supported',
      scope: 'global',
      supportedTransports: ['stdio', 'http'],
    },
    prompt: {
      kind: 'argv',
      flag: '',
    },
    sessions: {
      kind: 'resumable',
    },
  },
  { icon }
);

const NO_DAEMON_FLAG = '--no-daemon';
const EMDASH_FILE_LINK_INSTRUCTIONS =
  'When referencing a local file in a response, render a short descriptive Markdown label whose destination is https://open-file.emdash.invalid/open?path=<percent-encoded-absolute-path-with-optional-line-suffix>. Do not show the full path as visible text and do not put the path beside the label. This Emdash-only URL opens the file inside Emdash; use ordinary URLs for web links.';
const EMDASH_TUI_ARGS = [
  '-c',
  'features.tui_workspace=false',
  '-c',
  `developer_instructions=${JSON.stringify(EMDASH_FILE_LINK_INSTRUCTIONS)}`,
];

export const provider = registerPluginBehavior(plugin, {
  usageLimits: { probe: probeCodexUsage },
  acp: {
    buildSpawn: (ctx) => ({
      command: process.execPath,
      args: [resolveAdapterAsset(codexAdapter)],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        CODEX_PATH: ctx.cli,
        // The real CLI, for a launch that points CODEX_PATH at a wrapper around it.
        EMDASH_CODEX_BIN: ctx.cli,
      },
    }),
    connect: (io, toClient) => {
      return connectStdioAcp(io, toClient);
    },
    enrich: enrichCodexUpdate,
    isSessionNotFound: isCodexSessionNotFound,
  },
  auth: {
    checkStatus: async (ctx) => {
      const envStatus = authenticatedFromEnv(ctx, ['OPENAI_API_KEY']);
      if (envStatus.kind === 'authenticated') return envStatus;
      return commandAuthStatus(ctx, ['login', 'status'], {
        authenticatedPattern: /authenticated|logged in|signed in/i,
        unauthenticatedPattern: /not authenticated|not logged in|not signed in|login required/i,
      });
    },
  },
  prompt: {
    // Newer Codex runs terminal sessions in a shared background server that keeps the
    // session open after Emdash stops the terminal, so resuming it elsewhere (another
    // provider, the chat UI) is refused as "open in another app". Emdash owns the
    // agent's lifetime, so the session stays in the process it starts.
    probeFlags: [NO_DAEMON_FLAG],
    buildCommand: (ctx) => {
      const extraArgs = [...(ctx.extraArgs ?? []), ...EMDASH_TUI_ARGS];
      if (ctx.supportedFlags?.includes(NO_DAEMON_FLAG)) extraArgs.push(NO_DAEMON_FLAG);
      return buildStandardCommand(
        { ...ctx, extraArgs },
        {
          autoApproveFlag:
            '-c approval_policy=never -c sandbox_mode=danger-full-access --dangerously-bypass-hook-trust',
          initialPromptFlag: '',
          resumeFlag: 'resume',
          sessionIdFlag: ' ',
          sessionIdOnResumeOnly: true,
          resumeWithoutSessionFlag: 'resume --last',
          deduplicateFlags: ['--dangerously-bypass-approvals-and-sandbox', NO_DAEMON_FLAG],
          modelFlag: '-m',
        }
      );
    },
  },
  hooks: buildCodexHookConfig(),
  mcp: codexMcpAdapter(),
});
