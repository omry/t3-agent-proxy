import { renderInstructions } from './instructions.mjs';
import { stripCodexSenderNotice } from './message-formats.mjs';
import { createUpstreamReview } from './upstream.mjs';
import { selectCompatibility } from './compatibility.mjs';
import { resolveOverrides } from './config.mjs';
export { REVIEW_GUIDANCE, REVIEW_FIXER_GUIDANCE, DELEGATE_WAITING_GUIDANCE, PR_WAITING_GUIDANCE,
  BROWSER_ROUTING_GUIDANCE, ENVIRONMENT_ROUTING_GUIDANCE, PR_TOOL_ROUTING_GUIDANCE } from './instructions.mjs';

export const WAITING_TOOL_NAMES = ['delegate_task', 'task_status', 't3_thread_wait'];
export const RUNNING_TASK_NEXT_HINTS = [
  'Completion wakes this thread, so end your turn. Do not wait on it or poll it.',
  'Completion wakes this thread. End your turn unless you need this result now.',
  'Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.',
];
export const THREAD_WAIT_END_TURN = 'On timeout, with `next` end your turn; without, call again.';
export { WORKFLOW_WAITING_NEXT } from './instructions.mjs';

// These labels describe the local settings associated with a whole field.
// A comparison never identifies which individual sentence changed.
const features = {
  review: ['reviewWorkflow'], threads: ['environmentRouting', 'sudoAuthentication'],
  visuals: ['browserRouting'], tools: ['browserRouting', 'deviceRouting'],
  pr: ['prWaiting', 'prToolRouting'], acpAppend: ['prWaiting', 'prToolRouting'],
  claudeAppend: ['reviewWorkflow', 'environmentRouting', 'sudoAuthentication', 'browserRouting', 'deviceRouting', 'prWaiting', 'prToolRouting'],
  claudeHook: ['browserRouting', 'deviceRouting'],
  acpEnvelope: ['reviewWorkflow', 'environmentRouting', 'sudoAuthentication', 'browserRouting', 'deviceRouting'],
  'tool.task_status': ['reviewWorkflow'], 'tool.t3_thread_wait': ['reviewWorkflow'],
  'tool.watch_pull_request': ['prWaiting'], 'tool.t3_environment_link': ['environmentRouting'],
  'tool.device_open': ['deviceRouting'], 'tool.device_screenshot': ['deviceRouting'],
  waitingHint: ['waitingResults'],
};
const warnings = {
  reviewWorkflow: 'unrecognized_review_guidance', prWaiting: 'unrecognized_pr_wait_guidance',
  browserRouting: 'unrecognized_browser_routing_guidance', environmentRouting: 'unrecognized_environment_routing_guidance',
  prToolRouting: 'unrecognized_pr_tool_routing_guidance', deviceRouting: 'unrecognized_device_routing_guidance',
  sudoAuthentication: 'unrecognized_sudo_authentication_guidance', waitingResults: 'unrecognized_waiting_hint',
};

function rewriteDeveloperContext(message, rewriteContext, observeMessage, handleSender) {
  if (!message || typeof message !== 'object' || !message.params) return message;
  const params = message.params;
  if ((message.method === 'turn/start' || message.method === 'turn/steer') && Array.isArray(params.input)) {
    for (const part of params.input) if (part?.type === 'text') observeMessage(part.text);
  }
  if (message.method === 'turn/start' && params.additionalContext && !Array.isArray(params.additionalContext)) {
    for (const [key, entry] of Object.entries(params.additionalContext)) {
      if (entry?.kind === 'application') {
        entry.value = rewriteContext(key, entry.value);
      }
    }
  }
  if (message.method === 'turn/start') handleSender(params);
  if (message.method === 'thread/inject_items' && Array.isArray(params.items)) {
    for (const item of params.items) {
      if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (part?.type !== 'input_text' || typeof part.text !== 'string') continue;
        if (item.role === 'user') observeMessage(part.text);
        if (item.role !== 'developer') continue;
        part.text = part.text.replace(/(<(t3_code_[a-zA-Z0-9_.-]+)>)([\s\S]*?)(<\/\2>)/g,
          (_whole, open, key, body, close) => open + rewriteContext(key, body) + close);
      }
    }
  }
  return message;
}

export function createPolicy(version, report = () => {}, overrides, { requireCharts, requireIssueLinking } = {}) {
  return createGuidancePolicy({ ...selectCompatibility(version), t3Version: version, requireCharts, requireIssueLinking }, report, overrides);
}

// Schema combinators apply to the same value. Do not descend into other
// properties (e.g. a user payload that happens to contain a field named next).
function* alternatives(schema) {
  if (!schema || typeof schema !== 'object') return;
  yield schema;
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    if (Array.isArray(schema[key])) for (const branch of schema[key]) yield* alternatives(branch);
  }
}

const schemaAnnotationKeys = ['title', 'description', '$comment', 'examples'];
const schemaDictionaryKeys = ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas', 'dependencies'];
const schemaKeys = ['additionalItems', 'additionalProperties', 'contains', 'contentSchema', 'else', 'if', 'not',
  'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties'];
const schemaArrayKeys = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];

function withholdSchemaAnnotations(schema, compare, preservedDescriptions = new WeakSet()) {
  const pending = [];
  const visited = new WeakSet();
  const addSchema = value => {
    if (value && typeof value === 'object' && !Array.isArray(value)) pending.push(value);
  };
  const addSchemas = value => {
    if (Array.isArray(value)) for (const item of value) addSchema(item);
  };
  addSchema(schema);
  while (pending.length) {
    const node = pending.pop();
    if (visited.has(node)) continue;
    visited.add(node);
    for (const key of schemaAnnotationKeys) {
      if (!Object.hasOwn(node, key) || (key === 'description' && preservedDescriptions.has(node))) continue;
      const value = node[key];
      compare('schemaAnnotation', key === 'examples' || typeof value !== 'string' ? undefined : value);
      delete node[key];
    }
    for (const key of schemaDictionaryKeys) {
      const dictionary = node[key];
      if (dictionary && typeof dictionary === 'object' && !Array.isArray(dictionary)) {
        for (const value of Object.values(dictionary)) addSchema(value);
      }
    }
    for (const key of schemaKeys) addSchema(node[key]);
    if (Array.isArray(node.items)) addSchemas(node.items);
    else addSchema(node.items);
    for (const key of schemaArrayKeys) addSchemas(node[key]);
  }
}

export function createGuidancePolicy({ t3Version: version, requireCharts = true, requireIssueLinking = true, ...compatibility }, report = () => {}, overrides) {
  const settings = resolveOverrides(overrides);
  const choices = { ...settings, optionalCharts: !requireCharts, optionalIssueLinking: !requireIssueLinking };

  const local = renderInstructions(compatibility.provider, choices);
  const senderNotices = { stripped: 0, unresolved: 0 };
  function handleSender(params) {
    const outcome = stripCodexSenderNotice(params);
    if (!outcome) return;
    senderNotices[outcome]++;
    if (outcome === 'unresolved') report('codex_sender_notice_unresolved');
  }
  const observations = Object.fromEntries([...Object.keys(settings), 'waitingResults']
    .map(key => [key, { rewrites: 0, unrecognized: 0, unrecognizedSurfaces: [] }]));
  const review = createUpstreamReview((event, surface) => {
    report(event);
    for (const feature of features[surface] ?? []) {
      if (settings[feature] === false) continue;
      observations[feature].unrecognized++;
      if (!observations[feature].unrecognizedSurfaces.includes(surface)) observations[feature].unrecognizedSurfaces.push(surface);
      report(warnings[feature]);
    }
  });

  function replace(surface, input, output) {
    if (surface === 'pr') review.compareRuntime(input);
    else review.compare(surface, input);
    if (input !== output) {
      for (const feature of features[surface] ?? []) {
        if (settings[feature] === false) continue;
        observations[feature].rewrites++;
        report(feature === 'waitingResults' ? 'waiting_hint_rewritten' : 'guidance_rewritten');
      }
    }
    return output;
  }

  function rewriteContext(key, value, options) {
    if (!key.startsWith('t3_code_')) return value;
    const section = /^t3_code_orchestration_0?([123])$/.exec(key);
    if (section) {
      const name = ['review', 'threads', 'visuals'][Number(section[1]) - 1];
      return replace(name, value, local[name]);
    }
    if (key === 't3_code_runtime') return replace('pr', value,
      options?.includePr === false ? local.runtimeWithoutPr : local.runtime);
    if (key === 't3_code_tools') return replace('tools', value, local.tools);
    if (key === 't3_code_workspace') return replace('workspace', value, local.workspace);
    return replace(key.startsWith('t3_code_orchestration_') ? 'extraOrchestration' : 'newContext', value, '');
  }

  function acpEnvelope(input, mode) {
    if (mode !== 'plan' && mode !== 'default') report('acp_mode_unavailable');
    return replace('acpEnvelope', input, local.acpEnvelope(mode));
  }

  function describe(tool) {
    if (typeof tool?.name !== 'string') return;
    const description = local.descriptions.get(tool.name);
    if (description === undefined) {
      review.compare('newTool', tool.description);
      delete tool.description;
    } else {
      tool.description = replace('tool.' + tool.name, tool.description, description);
    }
  }

  function withholdToolTitles(tool) {
    for (const target of [tool, tool.annotations]) {
      if (typeof target?.title !== 'string') continue;
      review.compare('toolTitle', target.title);
      delete target.title;
    }
  }

  const shouldRewriteToolResult = name => WAITING_TOOL_NAMES.includes(name);
  function schemaHint(value) {
    return typeof value === 'string' ? replace('waitingSchema', value, local.waiting) : value;
  }
  function rewriteWaitingData(data, name) {
    if (!data || typeof data !== 'object' || typeof data.status !== 'string') return false;
    const identified = name === 't3_thread_wait'
      ? typeof data.threadId === 'string' && typeof data.timedOut === 'boolean'
      : typeof data.taskId === 'string' && (typeof data.childThreadId === 'string' || data.childThreadId === null) && typeof data.waitTimedOut === 'boolean';
    if (!identified || typeof data.next !== 'string') return false;
    // A single conditional hint must also satisfy the advertised next.const.
    data.next = replace('waitingHint', data.next, local.waiting);
    return true;
  }
  if (!compatibility.fixSet) report('unsupported_t3_version');
  else report(`t3_fixset_${compatibility.fixSet}`);
  return {
    ...compatibility, rewriteContext, acpEnvelope,
    unknown: surface => review.compare(surface, undefined),
    claudeAppend: input => replace('claudeAppend', input, local.claudeAppend),
    claudeHook: input => replace('claudeHook', input, local.claudeHook),
    acpAppend: input => replace('acpAppend', input, local.acpAppend),
    observeMessage: review.observeMessage,
    rewriteDeveloperContext: message => rewriteDeveloperContext(message, rewriteContext, review.observeMessage, handleSender),
    rewriteToolsList: message => {
      for (const tool of Array.isArray(message?.result?.tools) ? message.result.tools : []) {
        if (!tool || typeof tool !== 'object') continue;
        withholdToolTitles(tool);
        describe(tool);
        const waitingDescriptions = new WeakSet();
        if (shouldRewriteToolResult(tool?.name)) {
          for (const schema of alternatives(tool.outputSchema)) {
            for (const next of alternatives(schema.properties?.next)) {
              for (const key of ['const', 'description', 'default']) {
                if (typeof next[key] === 'string') {
                  next[key] = schemaHint(next[key]);
                  if (key === 'description') waitingDescriptions.add(next);
                }
              }
              if (Array.isArray(next.enum)) next.enum = [...new Set(next.enum.map(schemaHint))];
            }
          }
        }
        withholdSchemaAnnotations(tool.inputSchema, review.compare);
        withholdSchemaAnnotations(tool.outputSchema, review.compare, waitingDescriptions);
      }
      return message;
    },
    shouldRewriteToolResult,
    rewriteToolResult: (message, name) => {
      if (!shouldRewriteToolResult(name) || !message?.result || message.result.isError) return message;
      rewriteWaitingData(message.result.structuredContent, name);
      if (Array.isArray(message.result.content)) for (const part of message.result.content) {
        if (part?.type !== 'text' || typeof part.text !== 'string') continue;
        let data;
        try { data = JSON.parse(part.text); } catch { continue; }
        if (rewriteWaitingData(data, name)) part.text = JSON.stringify(data);
      }
      return message;
    },
    diagnostics: () => ({
      t3Version: compatibility.fixSet ? version : null,
      ...compatibility,
      requireCharts,
      requireIssueLinking,
      overrides: { ...settings },
      upstreamGuidance: review.diagnostics(),
      ...(senderNotices.stripped || senderNotices.unresolved ? { senderNotices: { ...senderNotices } } : {}),
      observations: structuredClone(observations),
      observationScope: 'wrapper process, possibly including other threads; not proof of the current model context',
    }),
  };
}
