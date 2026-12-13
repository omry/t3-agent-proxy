import { createHash } from 'node:crypto';
import { selectCompatibility } from './compatibility.mjs';
import { resolveOverrides } from './config.mjs';
import { templates, toolTemplates, legacyToolTemplates, fixed, claudeInstructions, acpInstructions } from './instructions.mjs';
import shortDescriptions from './tool-descriptions.json' with { type: 'json' };
export { REVIEW_GUIDANCE, REVIEW_FIXER_GUIDANCE, DELEGATE_WAITING_GUIDANCE, PR_WAITING_GUIDANCE,
  BROWSER_ROUTING_GUIDANCE, ENVIRONMENT_ROUTING_GUIDANCE, PR_TOOL_ROUTING_GUIDANCE } from './instructions.mjs';

export const WAITING_TOOL_NAMES = ['delegate_task', 'task_status', 't3_thread_wait'];
export const RUNNING_TASK_NEXT_HINTS = [
  'Completion wakes this thread, so end your turn. Do not wait on it or poll it.',
  'Completion wakes this thread. End your turn unless you need this result now.',
  'Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.',
];
export const THREAD_WAIT_END_TURN = 'On timeout, with `next` end your turn; without, call again.';
export const WORKFLOW_WAITING_NEXT = 'Completion will notify this thread. Follow the workflow\'s bounded wait, deadline and recovery rules. When no workflow owns the wait, end this turn and await the notification.';

// Compile the local choices once. Only whole, reviewed inputs and our own
// outputs can select a historical variant. No input is used as template text.
const render = (parts, settings) => parts.map(part =>
  typeof part === 'string' ? part : part[settings[part[0]] ? 2 : 1]).join('');
function compile(variants) {
  const byText = new Map();
  for (const parts of variants) {
    const flags = [...new Set(parts.filter(Array.isArray).map(choice => choice[0]))];
    const entry = { parts, flags, original: render(parts, {}) };
    // Reinjection may contain output from before a configuration change.
    for (let mask = 0; mask < 2 ** flags.length; mask++) {
      const settings = Object.fromEntries(flags.map((flag, i) => [flag, Boolean(mask & (1 << i))]));
      byText.set(render(parts, settings), entry);
    }
  }
  const latest = byText.get(render(variants.at(-1), {}));
  return { byText, latest };
}
const catalog = new Map();
for (const [name, variants] of Object.entries({ ...templates, ...toolTemplates })) catalog.set(name, compile(variants));
for (const [name, variants] of Object.entries(legacyToolTemplates)) catalog.set('legacy_' + name, compile(variants));

// Each Codex tools field is a single comparison unit. Markdown headings
// cannot select a capability or split an unfamiliar field.
catalog.set('tools', compile([
  ...templates.browser, ...templates.devices,
  ...templates.devices.map(device => [...templates.browser.at(-1), '\n\n', ...device]),
]));

const warnings = {
  reviewWorkflow: 'unrecognized_review_guidance', prWaiting: 'unrecognized_pr_wait_guidance',
  browserRouting: 'unrecognized_browser_routing_guidance', environmentRouting: 'unrecognized_environment_routing_guidance',
  prToolRouting: 'unrecognized_pr_tool_routing_guidance', deviceRouting: 'unrecognized_device_routing_guidance',
  sudoAuthentication: 'unrecognized_sudo_authentication_guidance',
};

function rewriteDeveloperContext(message, rewriteContext) {
  if (!message || typeof message !== 'object' || !message.params) return message;
  const params = message.params;
  if (message.method === 'turn/start' && params.additionalContext && !Array.isArray(params.additionalContext)) {
    for (const [key, entry] of Object.entries(params.additionalContext)) {
      if (entry?.kind === 'application') {
        entry.value = rewriteContext(key, entry.value);
      }
    }
  }
  if (message.method === 'thread/inject_items' && Array.isArray(params.items)) {
    for (const item of params.items) {
      if (item?.type !== 'message' || item.role !== 'developer' || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (part?.type !== 'input_text' || typeof part.text !== 'string') continue;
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

// Transport adapters supply compatibility evidence; substitutions stay shared.
export function createGuidancePolicy({ t3Version: version, requireCharts = true, requireIssueLinking = true, ...compatibility }, report = () => {}, overrides) {
  const settings = resolveOverrides(overrides);
  const choices = { ...settings, optionalCharts: !requireCharts, optionalIssueLinking: !requireIssueLinking };
  const legacy = compatibility.fixSet === 'legacy';
  const observations = Object.fromEntries([...Object.keys(settings), 'waitingResults']
    .map(key => [key, { rewrites: 0, unrecognized: 0 }]));
  // Aggregate only fixed names and statuses. Never retain prompt text, model
  // identifiers, workspace paths, or names supplied by unknown tools.
  const upstream = new Map();
  const observe = (surface, status) => {
    if (upstream.get(surface) === 'changed') return;
    if (status === 'unknown' && upstream.has(surface)) return;
    upstream.set(surface, status);
    if (status === 'changed') report('upstream_guidance_changed');
  };
  const unknown = surface => observe(surface, 'unknown');
  // The legacy protocol has no workflow wait override. Retain its reviewed
  // standard wording for the two newer wait tools if they are exposed.
  const settingsFor = name => legacy && (name === 'task_status' || name === 't3_thread_wait')
    ? { ...choices, reviewWorkflow: false } : choices;
  function select(name, input, surface = name) {
    const { byText, latest } = catalog.get(name);
    const normalized = input.replaceAll('\r\n', '\n');
    const match = byText.get(normalized);
    const entry = match ?? latest;
    const active = settingsFor(name);
    const output = render(entry.parts, active);
    const changed = !match;
    if (changed || normalized === entry.original) observe(surface, changed ? 'changed' : 'unchanged');
    else unknown(surface);
    for (const flag of entry.flags) {
      if (!active[flag] || !Object.hasOwn(observations, flag)) continue;
      if (changed) {
        observations[flag].unrecognized++;
        report(warnings[flag]);
      }
      if (normalized !== output) {
        observations[flag].rewrites++;
        report('guidance_rewritten');
      }
    }
    return input.includes('\r\n') ? output.replaceAll('\n', '\r\n') : output;
  }

  const sections = legacy ? ['legacyReview'] : ['review', 'threads', 'visuals'];
  const orchestration = (key, value) => {
    const normalized = value.replaceAll('\r\n', '\n');
    const candidates = legacy ? sections : [...sections, 'delegateWait', 'environmentPair'];
    const name = candidates.find(n => catalog.get(n).byText.has(normalized)) ?? sections[Number(key.split('_').at(-1)) - 1];
    if (name) return select(name, value);
    observe('extraOrchestration', 'changed');
    return '';
  };

  function workspace(value) {
    const lines = value.split(/\r?\n/);
    if (lines[0] !== '<workspace_folders>' || lines.at(-1) !== '</workspace_folders>') {
      unknown('workspace');
      return '';
    }
    const data = lines.slice(1, -1).filter(line =>
      /^- (?:Your working directory|[^\r\n]+ \((?:Git repository|folder)\)): (?:\/|[A-Za-z]:[\\/]|\\\\)/.test(line) ||
      /^- Not listed: \d+ more$/.test(line));
    const known = lines.length === data.length + 3 && lines[1] === fixed.gitDirective;
    if (lines[1] === fixed.workspaceDirective && lines.length === data.length + 3) unknown('workspace');
    else observe('workspace', known ? 'unchanged' : 'changed');
    return ['<workspace_folders>', fixed.workspaceDirective, ...data, '</workspace_folders>']
      .join(value.includes('\r\n') ? '\r\n' : '\n');
  }

  function runtime(value) {
    const separator = value.includes('\r\n') ? '\r\n\r\n' : '\n\n';
    const blocks = [];
    const info = /^<runtime_info>([^\r\n]*?)<\/runtime_info>(?:\r?\n\r?\n|$)/.exec(value);
    if (info) {
      // Keep only the typed harness, model and effort fields. The rest of
      // runtime_info contains behavioral instructions, including file links.
      const identity = /^In case you're asked: you are running in T3 Code through the (Codex|Claude Code|Antigravity) harness(?:, as [A-Za-z0-9_./:+-]+(?: with (?:none|minimal|low|medium|high|xhigh) reasoning effort)?)?\.(?= |$)/.exec(info[1]);
      if (identity) {
        const suffix = info[1].slice(identity[0].length);
        observe('runtimeInfo', suffix === fixed.runtimeSuffix ? 'unchanged' : 'changed');
        blocks.push('<runtime_info>' + identity[0] + fixed.runtimeSuffix + '</runtime_info>');
      } else unknown('runtimeInfo');
      value = value.slice(info[0].length);
    }
    const folders = value.match(/(?:^|\r?\n\r?\n)(<workspace_folders>[\s\S]*<\/workspace_folders>)$/);
    if (folders) value = value.slice(0, folders.index);
    if (value) blocks.push(select(legacy ? 'legacyPr' : 'pr', value));
    if (folders) blocks.push(workspace(folders[1]));
    return blocks.join(separator);
  }

  function rewriteContext(key, value) {
    if (!key.startsWith('t3_code_')) return value;
    if (typeof value !== 'string') {
      unknown('contextFormat');
      return '';
    }
    if (/^t3_code_orchestration_\d+$/.test(key)) return orchestration(key, value);
    if (key === 't3_code_runtime') return runtime(value);
    if (key === 't3_code_tools') return select(legacy ? 'legacyBrowser' : 'tools', value);
    if (key === 't3_code_workspace') return workspace(value);
    observe('newContext', 'changed');
    return '';
  }

  function claudeAppend(input) {
    for (const devices of [false, true]) {
      const parts = claudeInstructions(devices);
      const output = render(parts, choices);
      if (input === render(claudeInstructions(devices, true), {}) || input === render(parts, {})) {
        observe('claudeAppend', 'unchanged');
        return output;
      }
      if (input === output) {
        unknown('claudeAppend');
        return output;
      }
    }
    observe('claudeAppend', typeof input === 'string' ? 'changed' : 'unknown');
    return render(claudeInstructions(false), choices);
  }

  function claudeHook(input) {
    // The callback can contain browser guidance, device guidance, or both.
    // Only the complete reviewed device callback has a local replacement.
    if (catalog.get('claudeDevices').byText.has(input.replaceAll('\r\n', '\n'))) {
      return select('claudeDevices', input, 'claudeHook');
    }
    observe('claudeHook', 'changed');
    return '';
  }

  function acpEnvelope(input, interactionMode) {
    const current = interactionMode === 'plan' ? 'Plan' : interactionMode === 'default' ? 'Default' : null;
    // A thread setting can change while a turn is in flight. A conflicting
    // lookup must never relax a reviewed Plan instruction for that turn.
    const modeFor = captured => {
      if (!current || current === captured) return captured;
      report('acp_mode_conflict');
      return 'Plan';
    };
    // Without T3 MCP, the entire field can be just the mode instruction.
    if (input === fixed.acpPlan || input === fixed.acpDefault) {
      observe('acpEnvelope', 'unchanged');
      return modeFor(input === fixed.acpPlan ? 'Plan' : 'Default') === 'Plan' ? fixed.acpPlan : fixed.acpDefault;
    }
    for (const mode of ['Plan', 'Default']) {
      for (const browser of [true, false]) for (const devices of [false, true]) {
        const parts = acpInstructions(mode, { browser, devices });
        const matched = input === render(parts, {}) ||
          input === render(acpInstructions(mode, { browser, devices, captured: true }), {});
        if (matched || input === render(parts, choices)) {
          observe('acpEnvelope', matched ? 'unchanged' : 'unknown');
          return render(acpInstructions(modeFor(mode), { browser, devices }), choices);
        }
      }
    }
    observe('acpEnvelope', 'changed');
    if (!current) report('acp_mode_unavailable');
    return render(acpInstructions(current), choices);
  }

  function describe(tool) {
    const name = tool?.name;
    if (typeof name !== 'string') return;
    if (Object.hasOwn(toolTemplates, name)) {
      const key = legacy && catalog.has('legacy_' + name) ? 'legacy_' + name : name;
      if (typeof tool.description === 'string') tool.description = select(key, tool.description, 'tool.' + name);
      else {
        observe('tool.' + name, 'changed');
        tool.description = render(catalog.get(key).latest.parts, settingsFor(key));
      }
    } else if (Object.hasOwn(shortDescriptions, name)) {
      // These fingerprints are evidence only. Even a match never forwards
      // upstream prose. A provider without a capture has no comparison.
      const { description, upstreamSha256 } = shortDescriptions[name];
      const surface = 'tool.' + name;
      if (!upstreamSha256 || tool.description === description) unknown(surface);
      else {
        const digest = typeof tool.description === 'string'
          ? createHash('sha256').update(tool.description.replaceAll('\r\n', '\n')).digest('hex') : null;
        observe(surface, digest === upstreamSha256 ? 'unchanged' : 'changed');
      }
      tool.description = description;
    } else {
      observe('newTool', 'changed');
      delete tool.description;
    }
  }

  const shouldRewriteToolResult = name => WAITING_TOOL_NAMES.includes(name);
  const unknownHint = 'Use the reported status and timeout facts. Follow the applicable waiting and recovery instructions.';
  function hint(value, surface) {
    if (typeof value !== 'string' || value === WORKFLOW_WAITING_NEXT || value === unknownHint) return value;
    const known = RUNNING_TASK_NEXT_HINTS.includes(value);
    observe(surface, known ? 'unchanged' : 'changed');
    if (!known) {
      // A new schema literal can be a machine value. Only translate the
      // established waiting literals, keeping all other schema values intact.
      if (surface === 'waitingSchema') return value;
      observations.waitingResults.unrecognized++;
      report('unrecognized_waiting_hint');
      // A new hint might describe a terminal state. Do not promise a wakeup.
      return unknownHint;
    }
    return settings.reviewWorkflow && !legacy ? WORKFLOW_WAITING_NEXT : value;
  }
  function rewriteWaitingData(data, name) {
    if (!data || typeof data !== 'object' || typeof data.status !== 'string') return false;
    const identified = name === 't3_thread_wait'
      ? typeof data.threadId === 'string' && typeof data.timedOut === 'boolean'
      : typeof data.taskId === 'string' && (typeof data.childThreadId === 'string' || data.childThreadId === null) && typeof data.waitTimedOut === 'boolean';
    if (!identified || typeof data.next !== 'string') return false;
    const next = hint(data.next, 'waitingHint');
    if (data.next === next) return false;
    data.next = next;
    observations.waitingResults.rewrites++;
    report('waiting_hint_rewritten');
    return true;
  }
  if (!compatibility.fixSet) report('unsupported_t3_version');
  else report(`t3_fixset_${compatibility.fixSet}`);
  return {
    ...compatibility, rewriteContext, claudeAppend, acpEnvelope, unknown,
    claudeHook,
    acpAppend: input => select('pr', typeof input === 'string' ? input : '', 'acpAppend'),
    rewriteDeveloperContext: message => rewriteDeveloperContext(message, rewriteContext),
    rewriteToolsList: message => {
      for (const tool of Array.isArray(message?.result?.tools) ? message.result.tools : []) {
        describe(tool);
        if (!shouldRewriteToolResult(tool?.name)) continue;
        const next = tool.outputSchema?.properties?.next;
        if (typeof next?.const === 'string') next.const = hint(next.const, 'waitingSchema');
        if (Array.isArray(next?.enum)) next.enum = [...new Set(next.enum.map(value => hint(value, 'waitingSchema')))];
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
      upstreamGuidance: Object.fromEntries(upstream),
      observations: structuredClone(observations),
      observationScope: 'wrapper process, possibly including other threads; not proof of the current model context',
    }),
  };
}
