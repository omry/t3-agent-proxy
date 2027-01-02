import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Duplex } from 'node:stream';
import { createGuidancePolicy } from './policy.mjs';
import { selectCompatibility } from './compatibility.mjs';
import { SseRewrite } from './framing.mjs';
import { readBounded, startMcpProxy } from './mcp-proxy.mjs';
import { runProcess } from './process.mjs';
import { inspectFolders } from './config.mjs';
import { applyAntigravityRules } from './folders.mjs';
import { createFolderTest } from './folder-test.mjs';

const WRAPPER_PATHS = ['t3-codex-proxy.mjs', 't3-claude-proxy.mjs', 'agy'].map(name =>
  fileURLToPath(new URL(`../bin/${name}`, import.meta.url)));
const OPEN = '<t3_code_instructions>\n';
const OPEN_TAG = '<t3_code_instructions>';
const BOUNDARY = '\n</t3_code_instructions>\n\n<user_request>\n';
// By nightly 6978 T3 sends the request first and signs the instructions.
const REQUEST_OPEN = '<user_request>\n';
const REQUEST_BOUNDARY = '\n</user_request>\n\n<t3_code_instructions>\n';
const INSTRUCTIONS_CLOSE = '\n</t3_code_instructions>';
const SIGNATURE = '\n\n[T3 Code ';
const SETUP = new Set(['session/new', 'session/load', 'session/resume', 'session/fork']);

export function createAntigravityPolicy(version, overrides, report = () => {}, { requireCharts, requireIssueLinking } = {}) {
  const compatibility = selectCompatibility(version);
  // Codex fixture coverage does not establish coverage of this ACP adapter.
  return createGuidancePolicy({ ...compatibility, tested: false, t3Version: version, requireCharts, requireIssueLinking,
    provider: 'antigravity', compatibilityBasis: 'T3 ACP client version' }, report, overrides);
}

export function isAntigravityAcpInvocation(args) {
  return args[0] === 'acp' && !args.some(arg => ['--help', '-h', '--version'].includes(arg));
}

// T3 recomputes this digest to remove its instructions from replayed messages,
// so rewritten instructions need a new signature.
const signInstructions = text =>
  `${text}${SIGNATURE}${createHash('sha256').update(text).digest('hex').slice(0, 16)}]`;

function parseRequestFirst(value) {
  if (!value.endsWith(INSTRUCTIONS_CLOSE)) return;
  // The request can quote a whole envelope. T3's own boundary is the last one.
  const end = value.lastIndexOf(REQUEST_BOUNDARY);
  if (end < REQUEST_OPEN.length) return;
  const start = end + REQUEST_BOUNDARY.length;
  const signed = value.slice(start, -INSTRUCTIONS_CLOSE.length);
  const instructions = signed.slice(0, Math.max(0, signed.lastIndexOf(SIGNATURE)));
  if (signed !== signInstructions(instructions)) return;
  return { request: value.slice(REQUEST_OPEN.length, end), prefix: value.slice(0, start), instructions };
}

export function rewriteAntigravityPrompt(value, policy, report = () => {}, lookupMode) {
  if (typeof value !== 'string') return value;
  const requestFirst = value.startsWith(REQUEST_OPEN) && value.includes(REQUEST_BOUNDARY);
  if (!requestFirst && !value.startsWith(OPEN_TAG)) return value;
  const parsed = requestFirst && parseRequestFirst(value);
  if (parsed) {
    policy.observeMessage(parsed.request);
    const render = mode => parsed.prefix + signInstructions(policy.acpEnvelope(parsed.instructions, mode)) + INSTRUCTIONS_CLOSE;
    return lookupMode ? lookupMode().then(render) : render();
  }
  // Only the T3 wire tags delimit the two fields. The entire instruction
  // field is one comparison unit, even when it contains several headings.
  const end = value.indexOf(BOUNDARY, OPEN.length);
  if (value.startsWith(OPEN) && end >= 0 && value.endsWith('\n</user_request>')) {
    policy.observeMessage(value.slice(end + BOUNDARY.length, -'\n</user_request>'.length));
    const render = mode => OPEN + policy.acpEnvelope(value.slice(OPEN.length, end), mode) + value.slice(end);
    return lookupMode ? lookupMode().then(render) : render();
  }
  if (requestFirst || value.includes('</t3_code_instructions>') || value.includes('<user_request>') || value.includes('</user_request>')) {
    policy.unknown('acpEnvelope');
    report('unrecognized_antigravity_prompt');
    throw new Error('unrecognized_antigravity_prompt');
  }
  return value;
}

// Read the calling thread's mode from stateless MCP capabilities without
// opening a second session or retrieving thread history.
async function readInteractionMode({ endpoint, authorization, threadId }, report) {
  const version = '2026-07-28';
  const name = 'orchestrator_capabilities';
  const id = randomUUID();
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
      headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version, 'mcp-method': 'tools/call', 'mcp-name': name },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {}, _meta: {
        'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
      } } }),
    });
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    let reply;
    if (response.ok && type === 'application/json') {
      reply = JSON.parse(await readBounded(response.body));
    } else if (response.ok && type === 'text/event-stream') {
      const events = new SseRewrite(message => {
        if (message?.id === id && !message.method) reply ??= message;
        return message;
      });
      // Stop on the matching event, even if T3 keeps the stream open.
      for await (const chunk of response.body.pipeThrough(Duplex.toWeb(events))) {
        if (reply) break;
      }
    } else await response.body?.cancel();
    const data = reply?.result?.structuredContent;
    if (reply?.jsonrpc === '2.0' && reply.id === id && !reply.method && !reply.error &&
        !reply.result?.isError && data?.parentThreadId === threadId &&
        (data.interactionMode === 'plan' || data.interactionMode === 'default')) return data.interactionMode;
  } catch { /* Do not log transport details, prompt contents or thread IDs. */ }
  report('acp_mode_lookup_failed');
  return null;
}

function routeServers(servers, proxy, source) {
  if (!Array.isArray(servers)) return false;
  let matches = false;
  for (const server of servers) {
    if (!['t3-code', 't3-code-direct'].includes(server?.name)) continue;
    let url, authorization;
    if (server.type === 'http' && typeof server.url === 'string') {
      server.url = proxy.register(server.url);
      url = server.url;
      if (Array.isArray(server.headers)) {
        authorization = server.headers.find(entry => typeof entry?.name === 'string' &&
          entry.name.toLowerCase() === 'authorization')?.value;
      }
    } else if ((server.type === undefined || server.type === 'stdio') &&
        Array.isArray(server.args) && server.args.includes('acp-mcp-bridge') && Array.isArray(server.env)) {
      const endpoint = server.env.find(entry => entry?.name === 'T3_ACP_MCP_ENDPOINT');
      if (typeof endpoint?.value !== 'string') throw new Error('unsupported_t3_mcp_config');
      endpoint.value = proxy.register(endpoint.value);
      url = endpoint.value;
      authorization = server.env.find(entry => entry?.name === 'T3_ACP_MCP_AUTHORIZATION')?.value;
    } else throw new Error('unsupported_t3_mcp_config');
    if (server.name === 't3-code' && source && url === source.endpoint && authorization === source.authorization) matches = true;
  }
  return matches;
}

export function createAntigravityRewriter({ proxy, overrides, requireCharts, requireIssueLinking, modeSource, report = () => {} }) {
  let policy = createAntigravityPolicy(null, overrides, report, { requireCharts, requireIssueLinking });
  let initializeId, initialized = false;
  const pending = new Map();
  const sessions = new Map();
  const lookupMode = () => readInteractionMode(modeSource, report);
  return {
    diagnostics: () => policy.diagnostics(),
    rewriteToolsList: message => policy.rewriteToolsList(message),
    shouldRewriteToolResult: name => policy.shouldRewriteToolResult(name),
    rewriteToolResult: (message, name) => policy.rewriteToolResult(message, name),
    rewriteInput: message => {
      if (message?.jsonrpc !== '2.0' || !Object.hasOwn(message, 'id') || !message.params) return message;
      const params = message.params;
      if (message.method === 'initialize' && params.clientInfo?.name === 't3-code') {
        initializeId = message.id;
        initialized = false;
        pending.clear(); sessions.clear();
        policy = createAntigravityPolicy(params.clientInfo.version, overrides, report, { requireCharts, requireIssueLinking });
      } else if (initialized && SETUP.has(message.method)) {
        if (pending.size >= 4096) throw new Error('too_many_session_requests');
        const scoped = routeServers(params.mcpServers, proxy, modeSource);
        const system = params._meta?.antigravity?.systemPrompt;
        const hasPrAppend = system !== null && typeof system === 'object' && Object.hasOwn(system, 'append');
        if (hasPrAppend) system.append = policy.acpAppend(system.append);
        pending.set(message.id, { method: message.method, sessionId: params.sessionId, scoped, hasPrAppend });
      } else if (initialized && message.method === 'session/prompt' && sessions.has(params.sessionId) && Array.isArray(params.prompt)) {
        const session = sessions.get(params.sessionId);
        // T3 prepends app-context blocks, then sends its user envelope, then
        // attachments, then an optional runtime block. Match only this layout.
        const index = params.prompt.findIndex(part => !(part?.type === 'text' &&
          typeof part.text === 'string' && /^<external_([A-Za-z0-9_]+)(?: updated_at="[^"]*")?>[\s\S]*<\/external_\1>$/.test(part.text)));
        const user = params.prompt[index];
        const last = params.prompt.at(-1);
        if (index >= 0 && index < params.prompt.length - 1 && last?.type === 'text' && typeof last.text === 'string' &&
            last.text.startsWith('<runtime_info>')) {
          last.text = policy.rewriteContext('t3_code_runtime', last.text, { includePr: !session.hasPrAppend });
        }
        if (user?.type === 'text') {
          const value = rewriteAntigravityPrompt(user.text, policy, report, session.lookupMode);
          if (value instanceof Promise) return value.then(text => { user.text = text; return message; });
          user.text = value;
        }
      }
      return message;
    },
    rewriteOutput: message => {
      if (message?.jsonrpc !== '2.0' || message.method || !Object.hasOwn(message, 'id')) return message;
      if (initializeId !== undefined && message.id === initializeId) {
        initialized = !message.error && message.result?.protocolVersion === 1;
        if (!initialized) report('unsupported_antigravity_acp_handshake');
        initializeId = undefined;
      } else if (pending.has(message.id)) {
        const request = pending.get(message.id); pending.delete(message.id);
        const id = message.result?.sessionId ?? (request.method !== 'session/new' && request.method !== 'session/fork' ? request.sessionId : undefined);
        if (!message.error && message.result && typeof id === 'string') {
          if (sessions.size >= 4096) throw new Error('too_many_sessions');
          sessions.set(id, { lookupMode: request.scoped ? lookupMode : undefined, hasPrAppend: request.hasPrAppend });
        }
      }
      return message;
    },
  };
}

export function runAntigravityWrapper({ realAntigravity, args, input, output, stderr, report = () => {}, overrides, requireCharts, requireIssueLinking,
  additionalWritableRoots = [], additionalReadableRoots = [], foldersInvalid }) {
  return runProcess({ executable: realAntigravity, args, input, output, stderr, report, wrapperPaths: WRAPPER_PATHS,
    prepare: !isAntigravityAcpInvocation(args) ? undefined : async () => {
      let rewriter;
      const folderTest = createFolderTest();
      const proxy = await startMcpProxy({ report, deferredTools: true,
        diagnostics: () => ({ ...rewriter.diagnostics(),
          writableRoots: folderTest.prepare(inspectFolders({ additionalWritableRoots, additionalReadableRoots, foldersInvalid })) }),
        rewriteToolsList: message => rewriter.rewriteToolsList(message),
        shouldRewriteToolResult: name => rewriter.shouldRewriteToolResult(name),
        rewriteToolResult: (message, name) => rewriter.rewriteToolResult(message, name) });
      try {
        await applyAntigravityRules(args, { write: additionalWritableRoots, read: additionalReadableRoots }, report);
        // T3's terminal fallback must use the same route as native MCP tools.
        const env = { ...process.env };
        if (env.T3_ACP_MCP_ENDPOINT) env.T3_ACP_MCP_ENDPOINT = proxy.register(env.T3_ACP_MCP_ENDPOINT);
        const { T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization, T3CODE_THREAD_ID: threadId } = env;
        const modeSource = endpoint && authorization && threadId ? { endpoint, authorization, threadId } : undefined;
        rewriter = createAntigravityRewriter({ proxy, overrides, requireCharts, requireIssueLinking, modeSource, report });
        return { ...rewriter, env, close: () => { folderTest.close(); return proxy.close(); } };
      } catch (error) { await proxy.close(); throw error; }
    } });
}
