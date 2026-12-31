import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createGuidancePolicy } from './policy.mjs';
import { startMcpProxy } from './mcp-proxy.mjs';
import { MAX_FRAME_BYTES } from './framing.mjs';
import { runProcess } from './process.mjs';
import { inspectFolders } from './config.mjs';
import { applyClaudeFolders } from './folders.mjs';

const WRAPPER_PATHS = ['t3-codex-proxy.mjs', 't3-claude-proxy.mjs', 'agy'].map(name =>
  fileURLToPath(new URL(`../bin/${name}`, import.meta.url)));

export function createClaudePolicy(overrides, report = () => {}, { requireCharts, requireIssueLinking } = {}) {
  // Claude's SDK carries no T3 version. Do not invent one or claim a version match.
  return createGuidancePolicy({ t3Version: null, requireCharts, requireIssueLinking, fixSet: 'current', tested: false,
    compatibilityBasis: 'Claude SDK does not supply a T3 version',
    provider: 'claude' }, report, overrides);
}

// The SDK sends T3 and launch-argument appends as one field. No part of
// that string establishes authorship, including text after a known suffix.
export function rewriteClaudeAppend(value, policy) {
  return policy.claudeAppend(value);
}

function routeServers(servers, proxy) {
  let changed = false;
  for (const name of ['t3-code', 't3-code-direct']) {
    const server = servers?.[name];
    if (!server) continue;
    if (server.type !== 'http' || typeof server.url !== 'string') throw new Error('unsupported_t3_mcp_config');
    server.url = proxy.register(server.url);
    changed = true;
  }
  return changed;
}

const flagValue = (args, name) => {
  const index = args.indexOf(name);
  return index < 0 ? args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1) : args[index + 1];
};
export function isClaudeSdkInvocation(args) {
  return !args.some(arg => ['--version', '-v', '--help', '-h'].includes(arg)) &&
    flagValue(args, '--input-format') === 'stream-json' && flagValue(args, '--output-format') === 'stream-json';
}

export async function rewriteClaudeArgs(args, proxy) {
  const updated = [...args];
  for (let i = 0; i < updated.length; i++) {
    const inline = updated[i].startsWith('--mcp-config=');
    if (!inline && updated[i] !== '--mcp-config') continue;
    const index = inline ? i : ++i;
    const value = inline ? updated[index].slice('--mcp-config='.length) : updated[index];
    if (typeof value !== 'string' || !value) throw new Error('invalid_claude_mcp_config');
    let text = value;
    if (!value.trimStart().startsWith('{')) {
      if ((await stat(value)).size > MAX_FRAME_BYTES) throw new Error('frame_too_large');
      text = await readFile(value, 'utf8');
    }
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) throw new Error('frame_too_large');
    const config = JSON.parse(text);
    if (routeServers(config.mcpServers, proxy)) updated[index] = (inline ? '--mcp-config=' : '') + JSON.stringify(config);
  }
  return updated;
}

export function createClaudeRewriter(policy, proxy) {
  let initialized = false;
  const subagentHookIds = new Set();
  const pendingHooks = new Set();
  return {
    rewriteInput: message => {
      if (message?.type === 'control_request') {
        const request = message.request;
        if (request?.subtype === 'initialize') {
          initialized = true;
          subagentHookIds.clear();
          pendingHooks.clear();
          for (const hook of request.hooks?.SubagentStart ?? []) {
            for (const id of hook.hookCallbackIds ?? []) if (typeof id === 'string') subagentHookIds.add(id);
          }
          // T3 also registers SubagentStart for browser-only sessions.
          // The IDs correlate callbacks, they do not identify capabilities.
          request.appendSystemPrompt = rewriteClaudeAppend(request.appendSystemPrompt, policy);
        } else if (initialized && request?.subtype === 'mcp_set_servers') routeServers(request.servers, proxy);
      } else if (message?.type === 'user' && message.message?.role === 'user') {
        const content = message.message.content;
        if (typeof content === 'string') policy.observeMessage(content);
        if (Array.isArray(content)) {
          for (const part of content) if (part?.type === 'text') policy.observeMessage(part.text);
        }
      } else if (message?.type === 'control_response' && pendingHooks.delete(message.response?.request_id)) {
        const hook = message.response?.response?.hookSpecificOutput;
        if (message.response.subtype === 'success' && hook?.hookEventName === 'SubagentStart' && typeof hook.additionalContext === 'string') {
          hook.additionalContext = policy.claudeHook(hook.additionalContext);
        }
      }
      return message;
    },
    rewriteOutput: message => {
      const request = message?.request;
      if (message?.type === 'control_request' && request?.subtype === 'hook_callback' &&
          request.input?.hook_event_name === 'SubagentStart' && subagentHookIds.has(request.callback_id) &&
          typeof message.request_id === 'string') {
        if (pendingHooks.size >= 4096) throw new Error('too_many_hook_requests');
        pendingHooks.add(message.request_id);
      }
      return message;
    },
  };
}

export function runClaudeWrapper({ realClaude, args, input, output, stderr, report = () => {}, overrides, requireCharts, requireIssueLinking,
  additionalWritableRoots = [], additionalReadableRoots = [], foldersInvalid }) {
  return runProcess({ executable: realClaude, args, input, output, stderr, report, wrapperPaths: WRAPPER_PATHS,
    prepare: !isClaudeSdkInvocation(args) ? undefined : async () => {
      const policy = createClaudePolicy(overrides, report, { requireCharts, requireIssueLinking });
      const proxy = await startMcpProxy({ report, diagnostics: () => ({ ...policy.diagnostics(),
        writableRoots: inspectFolders({ additionalWritableRoots, additionalReadableRoots, foldersInvalid }) }),
        rewriteToolsList: message => policy.rewriteToolsList(message),
        shouldRewriteToolResult: name => policy.shouldRewriteToolResult(name),
        rewriteToolResult: (message, name) => policy.rewriteToolResult(message, name) });
      try {
        const routed = await rewriteClaudeArgs(args, proxy);
        return { args: await applyClaudeFolders(routed, { write: additionalWritableRoots, read: additionalReadableRoots }), ...createClaudeRewriter(policy, proxy), close: () => proxy.close() };
      } catch (error) { await proxy.close(); throw error; }
    } });
}
