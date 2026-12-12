import type { EnrichHook } from '@emdash/core/runtimes/acp/api';

const STARTUP_ID_PREFIX = 'mcp_startup.';
const STARTUP_TITLE = /^mcp__(.+)__startup$/s;

/**
 * codex-acp runs commands itself and reports their output not as tool content but as
 * `rawOutput.formatted_output` and terminal `_meta` for a terminal the client never
 * created (named after the tool call), so the command's result would show as empty.
 * The completed output becomes the tool's output text.
 */
function withCommandOutput(
  event: Parameters<EnrichHook>[0],
  raw: Parameters<EnrichHook>[1]
): Parameters<EnrichHook>[0] {
  if (event.kind !== 'tool_update' || event.outputText !== undefined) return event;
  if (raw.sessionUpdate !== 'tool_call_update') return event;
  const output = commandOutput(raw);
  return output === undefined ? event : { ...event, outputText: output };
}

function commandOutput(raw: Parameters<EnrichHook>[1]): string | undefined {
  const rawOutput = (raw as { rawOutput?: unknown }).rawOutput as
    | { formatted_output?: unknown }
    | null
    | undefined;
  if (typeof rawOutput?.formatted_output === 'string' && rawOutput.formatted_output) {
    return rawOutput.formatted_output.replace(/\n+$/, '');
  }
  const meta = (raw as { _meta?: unknown })._meta as
    | Record<string, { data?: unknown } | undefined>
    | null
    | undefined;
  const data = meta?.terminal_output?.data ?? meta?.terminal_output_delta?.data;
  return typeof data === 'string' && data ? data.replace(/\n+$/, '') : undefined;
}

/**
 * codex-acp represents startup diagnostics as synthetic failed tool calls titled
 * `mcp__<server>__startup`, with the id `mcp_startup.<encoded server>.<unique suffix>`.
 * The server comes from the title; the id must name the same server.
 */
export const enrichCodexUpdate: EnrichHook = (incoming, raw) => {
  const event = withCommandOutput(incoming, raw);
  if (
    event.kind !== 'tool_call' ||
    event.status !== 'failed' ||
    event.toolKind !== 'other' ||
    event.parentToolCallId !== null ||
    !event.toolCallId.startsWith(STARTUP_ID_PREFIX)
  )
    return event;

  const server = STARTUP_TITLE.exec(event.title)?.[1];
  if (!server) return event;
  const serverId = STARTUP_ID_PREFIX + encodeURIComponent(server);
  if (!event.toolCallId.startsWith(`${serverId}.`)) return event;
  const error =
    raw.sessionUpdate === 'tool_call'
      ? raw.content
          ?.flatMap((entry) =>
            entry.type === 'content' && entry.content.type === 'text' ? [entry.content.text] : []
          )
          .join('\n')
      : undefined;
  return {
    kind: 'mcp_startup_failure',
    server,
    error: error || 'MCP server failed to start.',
  };
};
