import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { secret } from '@emdash/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultAfterRemoving,
  formatContextWindow,
  modelProviderSchema,
  normalizeCodexReasoningLevels,
  parseContextWindow,
  anthropicBaseUrl,
  openAiBaseUrl,
  providerEndpoints,
  providerModelsAuth,
  providerModelsUrl,
  providerProtocolForAgent,
  providerSupportsAgent,
  sourceOverrideOf,
  usesProviderSource,
  type CodexReasoning,
  type ModelProvider,
} from '../api';
import { AGENT_MODEL_ENV } from '../api/launch-env';
import {
  AGENT_PROVIDER_ENV,
  buildSourceLaunch,
  PROVIDER_KEY_ENV,
  type SourceLaunch,
  userCodexEfforts,
} from '../api/node/source-launch';
import { agentProviderFilePath, removeLegacyProviderEntries } from './agent-provider-files';
import { createEffectiveAgentConfig, ModelSourceUnavailableError } from './effective-agent-config';
import { createModelProviderKeys } from './provider-keys';

const provider: ModelProvider = {
  id: 'NewAPI',
  name: 'new-api',
  baseUrl: 'http://127.0.0.1:3000/v1/',
  models: ['moonshotai/kimi-k3', 'z-ai/glm-5.3-flash'],
};

/** The provider config a Pi / Oh My Pi launch hands Emdash's extension. */
function piProvider(launch: SourceLaunch | null) {
  return JSON.parse(launch!.env[AGENT_PROVIDER_ENV]!);
}

describe('base urls', () => {
  it('inherits the shared base and selects Chat, Responses or Messages for flexible agents', () => {
    const multi: ModelProvider = {
      ...provider,
      baseUrl: 'https://shared.example/v1',
      endpoints: { anthropic: '', 'openai-chat': '', 'openai-responses': '' },
    };
    expect(providerEndpoints(multi)).toEqual({
      anthropic: { url: 'https://shared.example', auth: 'bearer' },
      openai: { url: 'https://shared.example/v1', api: 'both' },
    });
    for (const preferredProtocol of ['anthropic', 'openai-chat', 'openai-responses'] as const) {
      const selected = { ...multi, preferredProtocol };
      expect(providerProtocolForAgent(selected, 'pi')).toBe(preferredProtocol);
      expect(providerProtocolForAgent(selected, 'codex')).toBe('openai-responses');
      expect(providerProtocolForAgent(selected, 'claude')).toBe('anthropic');
      expect(piProvider(buildSourceLaunch('pi', selected, 'fake')).api).toBe(
        preferredProtocol === 'anthropic'
          ? 'anthropic-messages'
          : preferredProtocol === 'openai-chat'
            ? 'openai-completions'
            : 'openai-responses'
      );
      const config = JSON.parse(
        buildSourceLaunch('opencode', selected, 'fake')!.env.OPENCODE_CONFIG_CONTENT
      );
      expect(config.provider['emdash-newapi'].npm).toBe(
        preferredProtocol === 'anthropic'
          ? '@ai-sdk/anthropic'
          : preferredProtocol === 'openai-chat'
            ? '@ai-sdk/openai-compatible'
            : '@ai-sdk/openai'
      );
    }
  });

  it('keeps one provider with separate protocol bases and launches each agent on its API', () => {
    const multi: ModelProvider = {
      ...provider,
      endpoints: {
        anthropic: 'https://messages.example/anthropic',
        'openai-chat': 'https://chat.example/api/v4',
        'openai-responses': 'https://responses.example/v1',
      },
    };
    expect(buildSourceLaunch('claude', multi, 'fake')?.env.ANTHROPIC_BASE_URL).toBe(
      'https://messages.example/anthropic'
    );
    expect(
      JSON.parse(buildSourceLaunch('codex', multi, 'fake')!.env.CODEX_CONFIG).model_providers[
        'emdash-newapi'
      ].base_url
    ).toBe('https://responses.example/v1');
    expect(piProvider(buildSourceLaunch('pi', multi, 'fake')).baseUrl).toBe(
      'https://chat.example/api/v4'
    );
    expect(providerModelsUrl(multi)).toBe('https://chat.example/api/v4/models');
    const chatOnly = { ...multi, endpoints: { 'openai-chat': 'https://chat.example/v1' } };
    expect(providerSupportsAgent(chatOnly, 'codex').ok).toBe(false);
    expect(providerSupportsAgent(chatOnly, 'claude').ok).toBe(false);
    expect(modelProviderSchema.safeParse({ ...multi, endpoints: {} }).success).toBe(false);
  });

  it('normalizes to an OpenAI /v1 base and an Anthropic root', () => {
    expect(openAiBaseUrl('http://h:3000')).toBe('http://h:3000/v1');
    expect(openAiBaseUrl('http://h:3000/v1/')).toBe('http://h:3000/v1');
    expect(anthropicBaseUrl('http://h:3000/v1/')).toBe('http://h:3000');
  });
});

describe('buildSourceLaunch', () => {
  it('points Claude Code at the Anthropic endpoint through env only', () => {
    expect(buildSourceLaunch('claude', provider, 'sk-1', 'z-ai/glm-5.3-flash')).toEqual({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3000',
        ANTHROPIC_AUTH_TOKEN: 'sk-1',
        ANTHROPIC_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'z-ai/glm-5.3-flash',
        ANTHROPIC_SMALL_FAST_MODEL: 'z-ai/glm-5.3-flash',
      },
      args: [],
    });
    // Claude models keep Claude Code's own aliases.
    expect(buildSourceLaunch('claude', provider, 'sk-1', 'claude-opus-5-5')?.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3000',
      ANTHROPIC_AUTH_TOKEN: 'sk-1',
      ANTHROPIC_MODEL: 'claude-opus-5-5',
    });
  });

  it('sizes Claude Code gateway models: [1m] for a 1M window, else the unknown-model window', () => {
    const sized = {
      ...provider,
      contextWindows: { 'z-ai/glm-5.3-flash': 1_000_000, 'moonshotai/kimi-k3': 256_000 },
    };
    const million = buildSourceLaunch('claude', sized, 'sk-1', 'z-ai/glm-5.3-flash')!.env;
    expect(million.ANTHROPIC_MODEL).toBe('z-ai/glm-5.3-flash[1m]');
    expect(million.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('z-ai/glm-5.3-flash[1m]');
    expect(million.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();

    const smaller = buildSourceLaunch('claude', sized, 'sk-1', 'moonshotai/kimi-k3')!.env;
    expect(smaller.ANTHROPIC_MODEL).toBe('moonshotai/kimi-k3');
    expect(smaller.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('256000');
  });

  it("points each Claude Code alias, subagents, and the default at the provider's models", () => {
    const roles: ModelProvider = {
      ...provider,
      models: ['claude-opus-4-8', 'claude-sonnet-4-5', 'glm-5', 'kimi-k3'],
      contextWindows: { 'claude-opus-4-8': 1_000_000 },
      claude: {
        model: 'claude-opus-4-8',
        opus: 'claude-opus-4-8',
        sonnet: 'claude-sonnet-4-5',
        haiku: 'glm-5',
        subagent: 'kimi-k3',
        names: { opus: 'Opus (gateway)', haiku: ' ', fable: 'unused' },
      },
    };
    expect(buildSourceLaunch('claude', roles, 'sk-1')!.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3000',
      ANTHROPIC_AUTH_TOKEN: 'sk-1',
      ANTHROPIC_MODEL: 'claude-opus-4-8[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Opus (gateway)',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5',
      ANTHROPIC_SMALL_FAST_MODEL: 'glm-5',
      CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k3',
    });
    // The conversation's own pick wins over the provider's default; unset aliases follow it.
    const picked = buildSourceLaunch('claude', roles, 'sk-1', 'kimi-k3')!.env;
    expect(picked.ANTHROPIC_MODEL).toBe('kimi-k3');
    expect(picked.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-8[1m]');
    expect(picked.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('kimi-k3');
  });

  it('uses x-api-key for Anthropic’s own API and keeps agents to suitable protocols', () => {
    const anthropicApi: ModelProvider = {
      id: 'a',
      name: 'Anthropic API',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/',
      models: [],
    };
    expect(buildSourceLaunch('claude', anthropicApi, 'sk-ant')?.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: 'sk-ant',
    });
    expect(buildSourceLaunch('codex', anthropicApi, 'sk-ant')).toBeNull();
    const opencode = JSON.parse(
      buildSourceLaunch('opencode', anthropicApi, 'sk-ant')!.env.OPENCODE_CONFIG_CONTENT!
    );
    expect(opencode.provider['emdash-a']).toMatchObject({
      npm: '@ai-sdk/anthropic',
      options: { baseURL: 'https://api.anthropic.com/v1' },
    });
    expect(piProvider(buildSourceLaunch('pi', anthropicApi, 'sk-ant'))).toMatchObject({
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
    });
    expect(providerModelsUrl(anthropicApi)).toBe('https://api.anthropic.com/v1/models');
    expect(providerModelsAuth(anthropicApi)).toBe('anthropic-api-key');
  });

  it('keeps an OpenAI base path as typed and picks the chat or Responses API', () => {
    const glm: ModelProvider = {
      id: 'glm',
      name: 'GLM',
      protocol: 'openai-chat',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/',
      models: ['glm-4.6'],
    };
    expect(providerEndpoints(glm)).toEqual({
      openai: { url: 'https://open.bigmodel.cn/api/paas/v4', api: 'chat' },
    });
    expect(providerEndpoints({ protocol: 'openai-chat', baseUrl: 'https://h.example' })).toEqual({
      openai: { url: 'https://h.example/v1', api: 'chat' },
    });
    expect(buildSourceLaunch('claude', glm, 'k')).toBeNull();
    expect(buildSourceLaunch('codex', glm, 'k')).toBeNull();
    expect(providerSupportsAgent(glm, 'codex')).toEqual({
      ok: false,
      reason: 'needs OpenAI Responses',
    });
    expect(piProvider(buildSourceLaunch('pi', glm, 'k'))).toMatchObject({
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      api: 'openai-completions',
    });
    expect(providerModelsUrl(glm)).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(providerModelsUrl({ ...glm, modelsUrl: 'https://x/models' })).toBe('https://x/models');

    const responses: ModelProvider = { ...glm, protocol: 'openai-responses' };
    expect(providerSupportsAgent(responses, 'codex')).toEqual({ ok: true });
    expect(piProvider(buildSourceLaunch('pi', responses, 'k')).api).toBe('openai-responses');
    expect(
      JSON.parse(buildSourceLaunch('opencode', responses, 'k')!.env.OPENCODE_CONFIG_CONTENT!)
        .provider['emdash-glm'].npm
    ).toBe('@ai-sdk/openai');
  });

  it('gives Codex both terminal -c overrides and the chat adapter config', () => {
    const launch = buildSourceLaunch('codex', provider, 'sk-1', 'moonshotai/kimi-k3')!;
    expect(launch.args).toContain('model_provider="emdash-newapi"');
    expect(launch.args).toContain(
      'model_providers.emdash-newapi.base_url="http://127.0.0.1:3000/v1"'
    );
    expect(launch.args).toContain(`model_providers.emdash-newapi.env_key="${PROVIDER_KEY_ENV}"`);
    expect(launch.args).toContain('model="moonshotai/kimi-k3"');
    // extraArgs is split on whitespace, so no argument may contain any.
    expect(launch.args.every((arg) => !/\s/.test(arg))).toBe(true);
    expect(JSON.parse(launch.env.CODEX_CONFIG!)).toMatchObject({
      model_provider: 'emdash-newapi',
      model: 'moonshotai/kimi-k3',
    });
    expect(launch.env[PROVIDER_KEY_ENV]).toBe('sk-1');
    expect(launch.env.CODEX_CONFIG).not.toContain('sk-1');
    // The chat adapter signs in to the provider itself instead of asking for ChatGPT,
    // and never logs that sign-in.
    expect(JSON.parse(launch.env.DEFAULT_AUTH_REQUEST!)).toEqual({
      methodId: 'gateway',
      _meta: {
        gateway: {
          baseUrl: 'http://127.0.0.1:3000/v1',
          providerName: provider.name,
          headers: { Authorization: 'Bearer sk-1' },
        },
      },
    });
    expect(launch.env.APP_SERVER_LOGS).toBe('');
  });

  it("gives Codex the model's context window and a catalog of every provider model", () => {
    const sized = { ...provider, contextWindows: { 'moonshotai/kimi-k3': 1_000_000 } };
    const launch = buildSourceLaunch('codex', sized, 'sk-1', 'moonshotai/kimi-k3')!;
    expect(launch.args).toContain('model_context_window=1000000');
    expect(JSON.parse(launch.env.CODEX_CONFIG!).model_context_window).toBe(1_000_000);
    // The catalog lists every provider model, sized only where a window is set;
    // without one Codex would list OpenAI's own models instead.
    expect(JSON.parse(launch.codexCatalog!).models).toMatchObject([
      { slug: 'moonshotai/kimi-k3', context_window: 1_000_000 },
      { slug: 'z-ai/glm-5.3-flash' },
    ]);
    const catalogArg = launch.args.find((arg) => arg.startsWith('model_catalog_json='));
    expect(catalogArg).toMatch(/emdash-model-catalog-[a-f0-9]{64}\.json"$/);
    expect(JSON.parse(launch.env.CODEX_CONFIG!).model_catalog_json).toBe(
      JSON.parse(catalogArg!.slice('model_catalog_json='.length))
    );
    // The chat UI's Codex reads it at startup, through the wrapper.
    expect(launch.env.CODEX_PATH).toMatch(
      process.platform === 'win32'
        ? /emdash-codex-app-server\.cmd$/
        : /emdash-codex-app-server\.sh$/
    );
    expect(launch.env.EMDASH_CODEX_MODEL_CATALOG).toBe(
      JSON.parse(catalogArg!.slice('model_catalog_json='.length))
    );
    // Another model without a set window keeps Codex's own context default but
    // still gets the catalog of all provider models.
    const other = buildSourceLaunch('codex', sized, 'sk-1', 'z-ai/glm-5.3-flash')!;
    expect(other.args.join(' ')).not.toContain('model_context_window');
    expect(JSON.parse(other.env.CODEX_CONFIG!).model_context_window).toBeUndefined();
    expect(other.codexCatalog).toEqual(launch.codexCatalog);
    expect(other.args.find((arg) => arg.startsWith('model_catalog_json='))).toMatch(
      /emdash-model-catalog-[a-f0-9]{64}\.json"$/
    );
  });

  it('lists every provider model in the catalog even when none has a window', () => {
    const three: ModelProvider = {
      ...provider,
      models: ['a/one', 'a/two', 'a/three'],
      contextWindows: { 'a/two': 200_000 },
    };
    const launch = buildSourceLaunch('codex', three, 'sk-1', 'a/three')!;
    expect(JSON.parse(launch.codexCatalog!).models).toMatchObject([
      { slug: 'a/one' },
      { slug: 'a/two', context_window: 200_000 },
      { slug: 'a/three' },
    ]);
    expect(launch.args.find((arg) => arg.startsWith('model_catalog_json='))).toBeDefined();
    expect(launch.args.every((arg) => !/\s/.test(arg))).toBe(true);
  });

  it("keeps Codex's web search tool off unless the model has it", () => {
    // Default: nothing listed with web search — disabled in both launch paths.
    const launch = buildSourceLaunch('codex', provider, 'sk-1', 'moonshotai/kimi-k3')!;
    expect(launch.args).toContain('web_search="disabled"');
    expect(JSON.parse(launch.env.CODEX_CONFIG!).web_search).toBe('disabled');
    expect(launch.args.every((arg) => !/\s/.test(arg))).toBe(true);

    // A model listed in webSearchModels keeps the tool.
    const searching: ModelProvider = { ...provider, webSearchModels: ['moonshotai/kimi-k3'] };
    const enabled = buildSourceLaunch('codex', searching, 'sk-1', 'moonshotai/kimi-k3')!;
    expect(enabled.args.join(' ')).not.toContain('web_search');
    expect(JSON.parse(enabled.env.CODEX_CONFIG!).web_search).toBeUndefined();
    expect(enabled.args.every((arg) => !/\s/.test(arg))).toBe(true);

    // No model chosen is still disabled: the launch must not depend on which
    // model the conversation ends up with.
    const bare = buildSourceLaunch('codex', searching, 'sk-1')!;
    expect(bare.args).toContain('web_search="disabled"');
    expect(JSON.parse(bare.env.CODEX_CONFIG!).web_search).toBe('disabled');
  });

  describe('Codex reasoning effort', () => {
    /** The effort in the -c flags and in CODEX_CONFIG, checked to agree. */
    function effortOf(launch: SourceLaunch | null): string | undefined {
      const arg = launch!.args.find((a) => a.startsWith('model_reasoning_effort='));
      const fromArgs = arg ? JSON.parse(arg.slice('model_reasoning_effort='.length)) : undefined;
      expect(JSON.parse(launch!.env.CODEX_CONFIG!).model_reasoning_effort).toBe(fromArgs);
      return fromArgs;
    }

    it("starts at medium, not the user's own config, when nothing is set", () => {
      expect(effortOf(buildSourceLaunch('codex', provider, 'sk-1', 'moonshotai/kimi-k3'))).toBe(
        'medium'
      );
    });

    it("starts at the provider's default, or the model's own when it has one", () => {
      const xhigh: ModelProvider = {
        ...provider,
        codexReasoning: { levels: ['low', 'high', 'xhigh'], default: 'xhigh' },
      };
      expect(effortOf(buildSourceLaunch('codex', xhigh, 'sk-1', 'moonshotai/kimi-k3'))).toBe(
        'xhigh'
      );
      const perModel: ModelProvider = {
        ...provider,
        codexReasoning: { levels: ['low', 'medium', 'high'], default: 'medium' },
        codexReasoningByModel: {
          'moonshotai/kimi-k3': { levels: ['low', 'high', 'max'], default: 'max' },
        },
      };
      expect(effortOf(buildSourceLaunch('codex', perModel, 'sk-1', 'moonshotai/kimi-k3'))).toBe(
        'max'
      );
      expect(effortOf(buildSourceLaunch('codex', perModel, 'sk-1', 'z-ai/glm-5.3-flash'))).toBe(
        'medium'
      );
    });

    it("uses a known model's own default from Codex's cache", () => {
      const known = [{ slug: 'kimi-k3', default_reasoning_level: 'high' }];
      expect(
        effortOf(buildSourceLaunch('codex', provider, 'sk-1', 'moonshotai/kimi-k3', known))
      ).toBe('high');
    });

    it('passes no effort for a model that does not reason, or when none is chosen', () => {
      const off: ModelProvider = { ...provider, nonReasoningModels: ['moonshotai/kimi-k3'] };
      expect(effortOf(buildSourceLaunch('codex', off, 'sk-1', 'moonshotai/kimi-k3'))).toBe(
        undefined
      );
      expect(effortOf(buildSourceLaunch('codex', provider, 'sk-1'))).toBe(undefined);
    });

    it("writes the user's efforts into the catalog", () => {
      const launch = buildSourceLaunch(
        'codex',
        {
          ...provider,
          nonReasoningModels: ['z-ai/glm-5.3-flash'],
          codexReasoning: { levels: ['low', 'high'], default: 'high' },
        },
        'sk-1',
        'moonshotai/kimi-k3'
      )!;
      expect(JSON.parse(launch.codexCatalog!).models).toMatchObject([
        {
          slug: 'moonshotai/kimi-k3',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
          default_reasoning_level: 'high',
        },
        {
          slug: 'z-ai/glm-5.3-flash',
          supported_reasoning_levels: [],
          default_reasoning_level: null,
        },
      ]);
    });

    it("picks the model's efforts over the provider's, and only for that model", () => {
      const ofProvider: CodexReasoning = { levels: ['low', 'medium'], default: 'low' };
      const ofModel: CodexReasoning = { levels: ['max'], default: 'max' };
      const withFields = (fields: Partial<ModelProvider>) => ({ ...provider, ...fields });
      expect(userCodexEfforts(withFields({ codexReasoning: ofProvider }), 'a')).toEqual(ofProvider);
      expect(userCodexEfforts(withFields({ codexReasoningByModel: { a: ofModel } }), 'a')).toEqual(
        ofModel
      );
      const both = withFields({
        codexReasoning: ofProvider,
        codexReasoningByModel: { a: ofModel },
      });
      expect(userCodexEfforts(both, 'a')).toEqual(ofModel);
      expect(userCodexEfforts(both, 'b')).toEqual(ofProvider);
      expect(userCodexEfforts(provider, 'a')).toBeUndefined();
      expect(userCodexEfforts(withFields({ codexReasoningByModel: { b: ofModel } }), 'a')).toBe(
        undefined
      );
    });
  });

  it('reads and writes context windows the way people type them', () => {
    expect(parseContextWindow('1m')).toBe(1_000_000);
    expect(parseContextWindow(' 256K ')).toBe(256_000);
    expect(parseContextWindow('1.5M')).toBe(1_500_000);
    expect(parseContextWindow('131072')).toBe(131_072);
    for (const bad of ['', 'abc', '0', '-1', '1g']) expect(parseContextWindow(bad)).toBeNull();
    expect(formatContextWindow(1_000_000)).toBe('1m');
    expect(formatContextWindow(256_000)).toBe('256k');
    expect(formatContextWindow(131_072)).toBe('131072');
  });

  it('adds an OpenCode provider inline, with the key referenced from env', () => {
    const launch = buildSourceLaunch('opencode', provider, 'sk-1')!;
    const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!);
    expect(config.provider['emdash-newapi'].options).toEqual({
      baseURL: 'http://127.0.0.1:3000/v1',
      apiKey: `{env:${PROVIDER_KEY_ENV}}`,
    });
    expect(Object.keys(config.provider['emdash-newapi'].models)).toEqual(provider.models);
    expect(config.model).toBeUndefined();
    expect(launch.env.OPENCODE_CONFIG_CONTENT).not.toContain('sk-1');
  });

  it('passes configured context windows to OpenCode models', () => {
    const sized = { ...provider, contextWindows: { 'moonshotai/kimi-k3': 1_000_000 } };
    const config = JSON.parse(
      buildSourceLaunch('opencode', sized, 'sk-1')!.env.OPENCODE_CONFIG_CONTENT!
    );

    expect(config.provider['emdash-newapi'].models).toEqual({
      'moonshotai/kimi-k3': {
        name: 'moonshotai/kimi-k3',
        limit: { context: 1_000_000, output: 32_000 },
      },
      'z-ai/glm-5.3-flash': { name: 'z-ai/glm-5.3-flash' },
    });
  });

  it('hands Pi / Oh My Pi the provider through env only, for their Emdash extension', () => {
    const launch = buildSourceLaunch('pi', provider, 'sk-1', 'moonshotai/kimi-k3')!;
    expect(launch.args).toEqual(['--model', 'emdash-newapi/moonshotai/kimi-k3']);
    expect(launch.extensionAgent).toBe('pi');
    expect(launch.env[AGENT_MODEL_ENV]).toBe('emdash-newapi/moonshotai/kimi-k3');
    expect(piProvider(launch)).toEqual({
      key: 'emdash-newapi',
      name: 'new-api',
      baseUrl: 'http://127.0.0.1:3000/v1',
      api: 'openai-completions',
      apiKey: `$${PROVIDER_KEY_ENV}`,
      models: [
        { id: 'moonshotai/kimi-k3', reasoning: true },
        { id: 'z-ai/glm-5.3-flash', reasoning: true },
      ],
    });
    expect(launch.env[AGENT_PROVIDER_ENV]).not.toContain('sk-1');
    const ompLaunch = buildSourceLaunch('oh-my-pi', provider, 'sk-1')!;
    expect(ompLaunch.args).toEqual(['--provider', 'emdash-newapi']);
    expect(piProvider(ompLaunch).apiKey).toBe(PROVIDER_KEY_ENV);
  });

  it('selects Oh My Pi model IDs containing colons through its session hook', () => {
    const model = 'deepseek/deepseek-v4.1-flash:deepseek';
    const launch = buildSourceLaunch('oh-my-pi', provider, 'sk-1', model)!;

    expect(launch.args).toEqual(['--provider', 'emdash-newapi']);
    expect(launch.env[AGENT_MODEL_ENV]).toBe(`emdash-newapi/${model}`);
    expect(buildSourceLaunch('pi', provider, 'sk-1', model)!.args).toEqual([
      '--model',
      `emdash-newapi/${model}`,
    ]);
    expect(buildSourceLaunch('oh-my-pi', provider, 'sk-1', 'moonshotai/kimi-k3')!.args).toEqual([
      '--model',
      'emdash-newapi/moonshotai/kimi-k3',
    ]);
  });

  it('passes context windows and reasoning (on unless turned off) to Pi and Oh My Pi models', () => {
    const sized = {
      ...provider,
      contextWindows: { 'moonshotai/kimi-k3': 1_000_000 },
      nonReasoningModels: ['z-ai/glm-5.3-flash'],
    };

    for (const agent of ['pi', 'oh-my-pi'] as const) {
      expect(piProvider(buildSourceLaunch(agent, sized, 'sk-1')).models).toEqual([
        { id: 'moonshotai/kimi-k3', reasoning: true, contextWindow: 1_000_000 },
        { id: 'z-ai/glm-5.3-flash', reasoning: false },
      ]);
    }
  });
});

describe('Codex reasoning settings', () => {
  it("stores levels in Codex's order, each once", () => {
    expect(normalizeCodexReasoningLevels(['max', 'low', 'high', 'low'])).toEqual([
      'low',
      'high',
      'max',
    ]);
  });

  it('moves the default down to the nearest level left when it is unticked', () => {
    expect(defaultAfterRemoving(['low', 'medium', 'high'], 'medium', 'medium')).toBe('low');
    expect(defaultAfterRemoving(['medium', 'high', 'max'], 'medium', 'medium')).toBe('high');
    expect(defaultAfterRemoving(['low', 'high', 'max'], 'max', 'max')).toBe('high');
    expect(defaultAfterRemoving(['low', 'medium', 'high'], 'medium', 'high')).toBe('medium');
  });

  it('reads providers saved before efforts, and rejects a default that is not offered', () => {
    expect(modelProviderSchema.safeParse(provider).success).toBe(true);
    const bad = { levels: ['low', 'high'], default: 'medium' };
    expect(modelProviderSchema.safeParse({ ...provider, codexReasoning: bad }).success).toBe(false);
    expect(
      modelProviderSchema.safeParse({ ...provider, codexReasoningByModel: { a: bad } }).success
    ).toBe(false);
    expect(
      modelProviderSchema.safeParse({
        ...provider,
        codexReasoningByModel: { a: { levels: ['ultra'], default: 'ultra' } },
      }).success
    ).toBe(true);
    expect(
      modelProviderSchema.safeParse({
        ...provider,
        codexReasoningByModel: { a: { levels: ['unknown'], default: 'unknown' } },
      }).success
    ).toBe(false);
  });
});

describe('removeLegacyProviderEntries', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'emdash-providers-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const env = () => ({ home, env: {} });
  const ours = { baseUrl: 'http://h/v1', api: 'openai-completions', models: [] };

  it("drops only Emdash's entries from Pi's models.json", async () => {
    const file = agentProviderFilePath('pi', env());
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        providers: {
          ollama: { baseUrl: 'x' },
          'emdash-newapi': { ...ours, apiKey: `$${PROVIDER_KEY_ENV}` },
          'emdash-mine': { baseUrl: 'y', apiKey: 'MY_KEY' },
        },
      })
    );

    await removeLegacyProviderEntries('pi', env());

    const written = JSON.parse(await readFile(file, 'utf8'));
    expect(Object.keys(written.providers)).toEqual(['ollama', 'emdash-mine']);
  });

  it("keeps comments in Oh My Pi's models.yml, and removes a file only Emdash wrote", async () => {
    const file = agentProviderFilePath('oh-my-pi', env());
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      `# my providers\nproviders:\n  zenmux:\n    baseUrl: https://z\n  emdash-newapi:\n    baseUrl: http://h/v1\n    apiKey: ${PROVIDER_KEY_ENV}\n`
    );
    await removeLegacyProviderEntries('oh-my-pi', env());
    const written = await readFile(file, 'utf8');
    expect(written).toContain('# my providers');
    expect(written).toContain('zenmux:');
    expect(written).not.toContain('emdash-newapi');

    await writeFile(file, `providers:\n  emdash-newapi:\n    apiKey: $${PROVIDER_KEY_ENV}\n`);
    await removeLegacyProviderEntries('oh-my-pi', env());
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });

  it('leaves files without Emdash entries untouched', async () => {
    const file = agentProviderFilePath('pi', env());
    await mkdir(path.dirname(file), { recursive: true });
    const content = '{"providers":{"ollama":{"baseUrl":"x"}}}';
    await writeFile(file, content);
    await removeLegacyProviderEntries('pi', env());
    expect(await readFile(file, 'utf8')).toBe(content);
  });
});

describe('createEffectiveAgentConfig', () => {
  function resolver(overrides: Partial<Parameters<typeof createEffectiveAgentConfig>[0]> = {}) {
    return createEffectiveAgentConfig({
      getAgentConfig: async () => ({ extraArgs: '--verbose', modelSource: 'NewAPI' }),
      getProviders: async () => [provider],
      getApiKey: async () => 'sk-1',
      prepareAgentProvider: vi.fn(async () => {}),
      prepareAccountHome: vi.fn(async () => '/accounts/claude-work'),
      ...overrides,
    });
  }

  it("merges the source's env and args after the user's own", async () => {
    const config = await resolver()('codex');
    expect(config?.extraArgs?.startsWith('--verbose -c model_provider=')).toBe(true);
    expect(config?.env?.[PROVIDER_KEY_ENV]).toBe('sk-1');
  });

  it('runs an official account on its own config dir, with no key or args', async () => {
    const work: ModelProvider = {
      id: 'work',
      name: 'Work',
      baseUrl: '',
      models: [],
      account: { agent: 'claude' },
    };
    const resolve = resolver({
      getProviders: async () => [work],
      getApiKey: async () => null,
      getAgentConfig: async () => ({ extraArgs: '--verbose', modelSource: 'work' }),
    });
    expect(await resolve('claude')).toEqual({
      extraArgs: '--verbose',
      modelSource: 'work',
      env: { CLAUDE_CONFIG_DIR: '/accounts/claude-work' },
    });
    await expect(resolve('codex')).rejects.toThrow(/account of another agent/);
  });

  it('gives Codex on its own login the set context window, capped at the official maximum', async () => {
    const resolve = resolver({
      getAgentConfig: async () => ({
        extraArgs: '--verbose',
        contextWindow: 1_000_000,
        env: { CODEX_CONFIG: '{"model":"gpt-6-sol"}' },
      }),
    });
    const config = await resolve('codex');
    expect(JSON.parse(config!.env!.CODEX_CONFIG!)).toEqual({
      model: 'gpt-6-sol',
      model_context_window: 872_000,
      model_auto_compact_token_limit: 784_800,
    });
    expect(config?.extraArgs).toBe(
      '--verbose -c model_context_window=872000 -c model_auto_compact_token_limit=784800'
    );
    expect((await resolve('claude'))?.env?.CODEX_CONFIG).toBe('{"model":"gpt-6-sol"}');
  });

  it('refuses to start rather than fall back to the own login', async () => {
    await expect(resolver({ getApiKey: async () => null })('claude')).rejects.toThrow(
      ModelSourceUnavailableError
    );
    await expect(resolver({ getProviders: async () => [] })('claude')).rejects.toThrow(
      /was deleted/
    );
    const chatOnly: ModelProvider = { ...provider, protocol: 'openai-chat' };
    await expect(resolver({ getProviders: async () => [chatOnly] })('codex')).rejects.toThrow(
      /protocol this agent cannot use/
    );
  });

  it('never routes official-only agents through a provider', async () => {
    expect(await resolver()('cursor')).toEqual({ extraArgs: '--verbose', modelSource: 'NewAPI' });
  });
  it('refuses an explicit official login when the native configuration routes to another API', async () => {
    await expect(
      resolver({ nativeSourceAvailable: async () => false })('claude', { modelSource: null })
    ).rejects.toThrow('custom API');
  });
  it('refuses a published gateway choice for an unsupported agent', async () => {
    await expect(
      resolver()('cursor', { modelSource: 'gateway:models', sourceModel: 'public' })
    ).rejects.toThrow('no gateway launch integration');
  });

  it('lets a conversation override the default, including back to the own login', async () => {
    const resolve = resolver();
    expect((await resolve('claude', { modelSource: null }))?.env).toBeUndefined();
    expect(
      (await resolve('claude', { modelSource: 'NewAPI', sourceModel: 'm' }))?.env?.ANTHROPIC_MODEL
    ).toBe('m');
    // No model picked: the provider's first one, never the agent's own default.
    expect((await resolve('claude', { modelSource: 'NewAPI' }))?.env?.ANTHROPIC_MODEL).toBe(
      'moonshotai/kimi-k3'
    );
  });
});

describe('createModelProviderKeys', () => {
  function memoryStore() {
    const values = new Map<string, string>();
    return {
      getSecret: async (key: string) => (values.has(key) ? secret(values.get(key)!, key) : null),
      setSecret: async (key: string, value: { expose(): string }) => {
        values.set(key, value.expose());
      },
      deleteSecret: async (key: string) => {
        values.delete(key);
      },
    } as never;
  }

  it('stores, reports and clears a key', async () => {
    const keys = createModelProviderKeys(memoryStore());
    expect(await keys.hasKey('p')).toBe(false);
    await keys.set('p', '  sk-1 ');
    expect(await keys.read('p')).toBe('sk-1');
    await keys.clear('p');
    expect(await keys.hasKey('p')).toBe(false);
  });

  it('stores and reads protocol overrides independently from the shared key', async () => {
    const keys = createModelProviderKeys(memoryStore());
    await keys.set('p', 'shared');
    await keys.set('p', 'messages', 'anthropic');
    expect(await keys.read('p')).toBe('shared');
    expect(await keys.read('p', 'anthropic')).toBe('messages');
    expect(await keys.read('p', 'openai-responses')).toBeNull();
    await keys.clear('p');
    expect(await keys.hasKey('p')).toBe(true);
    expect(await keys.read('p', 'anthropic')).toBe('messages');
    await keys.clear('p', 'anthropic');
    expect(await keys.hasKey('p')).toBe(false);
  });

  it('lists models from /v1/models with the stored key', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: [{ id: 'b-model' }, { id: 'a-model' }] })
    );
    const keys = createModelProviderKeys(memoryStore(), fetchImpl as never);
    await keys.set('p', 'sk-1');

    expect(
      await keys.listModels({ providerId: 'p', url: providerModelsUrl(provider), auth: 'bearer' })
    ).toEqual(['a-model', 'b-model']);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:3000/v1/models',
      expect.objectContaining({
        headers: { Authorization: 'Bearer sk-1' },
      })
    );

    await keys.listModels({
      providerId: 'p',
      url: 'https://api.anthropic.com/v1/models',
      auth: 'anthropic-api-key',
    });
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({
        headers: { 'anthropic-version': '2023-06-01', 'x-api-key': 'sk-1' },
      })
    );
  });
});

describe('per-conversation source', () => {
  it('follows the agent default unless the conversation chose a source', () => {
    expect(sourceOverrideOf(undefined)).toBeUndefined();
    expect(sourceOverrideOf({ sourceModel: 'm' })).toBeUndefined();
    expect(sourceOverrideOf({ modelSource: null })).toEqual({
      modelSource: null,
      sourceModel: undefined,
    });
    expect(sourceOverrideOf({ modelSource: 'p', sourceModel: 'm' })).toEqual({
      modelSource: 'p',
      sourceModel: 'm',
    });
  });

  it('treats only a provider id as a provider source', () => {
    expect(usesProviderSource({})).toBe(false);
    expect(usesProviderSource({ modelSource: null })).toBe(false);
    expect(usesProviderSource({ modelSource: 'p' })).toBe(true);
  });
});
