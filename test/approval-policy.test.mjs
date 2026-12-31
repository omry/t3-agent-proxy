import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, REVIEW_GUIDANCE, WORKFLOW_WAITING_NEXT, WAITING_TOOL_NAMES } from '../src/policy.mjs';
import { createClaudePolicy, rewriteClaudeAppend } from '../src/claude.mjs';
import { createAntigravityPolicy, rewriteAntigravityPrompt } from '../src/antigravity.mjs';
import { DEFAULT_OVERRIDES } from '../src/config.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';
import { toolTemplates } from '../src/instructions.mjs';
import descriptions from '../src/tool-descriptions.json' with { type: 'json' };
import legacyTools from './fixtures/t3-guidance.json' with { type: 'json' };
import currentTools from './fixtures/t3-guidance-5611.json' with { type: 'json' };
import claude from './fixtures/t3-claude-guidance-5611.json' with { type: 'json' };
import acp from './fixtures/t3-antigravity-guidance-5611.json' with { type: 'json' };

const comparison = policy => proxyCheckResult(policy.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
const tool = name => ({
  name, title: 'private tool title', description: 'private upstream rule',
  inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'argument text' } } },
  outputSchema: { type: 'object', properties: { next: { const: 'opaque value' } } },
  annotations: { title: 'private annotation title', readOnlyHint: true }, _meta: { preserve: true },
});

test('known tools receive local descriptions and schemas retain structure without upstream annotations', () => {
  const names = [...Object.keys(toolTemplates), ...Object.keys(descriptions)];
  assert.equal(new Set(names).size, names.length);
  for (const policy of [createPolicy('0.1.3'), createClaudePolicy(), createAntigravityPolicy(null)]) {
    const tools = [...names, 'future_tool', 'toString', '__proto__', 'legacy_delegate_task'].map(tool);
    const message = { result: { tools, nextCursor: 'next' } };
    policy.rewriteToolsList(message);
    for (const entry of tools) {
      const expected = tool(entry.name);
      if (names.includes(entry.name)) {
        assert.ok(entry.description);
        assert.doesNotMatch(entry.description, /private upstream/);
        expected.description = descriptions[entry.name] ?? entry.description;
        if (WAITING_TOOL_NAMES.includes(entry.name)) expected.outputSchema.properties.next.const = WORKFLOW_WAITING_NEXT;
      } else delete expected.description;
      delete expected.title;
      delete expected.annotations.title;
      delete expected.inputSchema.properties.text.description;
      assert.deepEqual(entry, expected);
    }
    assert.equal(tools.length, names.length + 4);
    assert.deepEqual(policy.rewriteToolsList(structuredClone(message)), message);
    assert.ok(comparison(policy).unknown.includes('newTool'));
    assert.ok(comparison(policy).unknown.includes('toolTitle'));
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /future_tool|private upstream|private tool title|private annotation title/);
  }
});

test('local tool descriptions explain scheduling, settling and T3 sidebar layout', () => {
  assert.match(descriptions.delete_scheduled_task, /A run already in progress may continue/);
  assert.doesNotMatch(descriptions.delete_scheduled_task, /stop it immediately/);
  assert.match(descriptions.t3_thread_organize, /current thread takes effect at turn end/);
  assert.match(descriptions.t3_thread_organize, /failed turn or a queued message cancels it/);
  assert.match(descriptions.t3_theme_read, /layout of thread rows in the sidebar/);
  assert.match(descriptions.t3_theme_set, /T3 Code's theme.*sidebar.*`sidebarRowLayout` when the user asks/);
});

test('attachment sends distinguish new request IDs from retries without changing the schema', () => {
  const version = '0.1.17-nightly.20261217.6373';
  const expected = 'Send attachments to a thread. If the tool accepts `clientRequestId`, use a new ID for each send and reuse it for retries of that send.';
  for (const policy of [createPolicy(version), createClaudePolicy(), createAntigravityPolicy(version)]) {
    for (const properties of [{}, { clientRequestId: { type: 'string' } }]) {
      const inputSchema = { type: 'object', properties };
      for (const description of ['The operation has no retry key.', 'Retry with the same `clientRequestId`.', '', 'Other guidance']) {
        const entry = { name: 't3_thread_send_attachments', description, inputSchema: structuredClone(inputSchema) };
        policy.rewriteToolsList({ result: { tools: [entry] } });
        assert.equal(entry.description, expected);
        assert.deepEqual(entry.inputSchema, inputSchema);
      }
    }
  }
});

test('thread launch lookup and worktree continuation guidance preserve old and new tool schemas', () => {
  const version = '0.1.18-nightly.20261222.6627';
  const expected = {
    t3_thread_launch: 'Start a top-level thread. If supported, use a new `clientRequestId` for each launch and reuse it for retries.',
    t3_thread_list: 'List threads newest first by project or across projects. If supported, pass `clientRequestId` to find your active launch. A missing result can mean the launch is still in progress.',
    t3_worktree_handoff: 'Move this thread to a new worktree and branch. `git worktree add` does not move it. If the thread is already in a worktree, use `git worktree add` for another checkout. Call last in the turn. Check the continuation result. Newer builds resume automatically. Older builds may require `continuationPrompt`.',
  };
  for (const enabled of [true, false]) {
    const overrides = Object.fromEntries(Object.keys(DEFAULT_OVERRIDES).map(key => [key, enabled]));
    for (const policy of [createPolicy(version, undefined, overrides), createClaudePolicy(overrides), createAntigravityPolicy(version, overrides)]) {
      for (const [name, text] of Object.entries(expected)) {
        const field = name === 't3_worktree_handoff' ? 'continuationPrompt' : 'clientRequestId';
        for (const properties of [{}, { [field]: { type: 'string' } }]) {
          const inputSchema = { type: 'object', properties };
          for (const description of ['', 'Other upstream guidance', text]) {
            const entry = { name, description, inputSchema: structuredClone(inputSchema) };
            policy.rewriteToolsList({ result: { tools: [entry] } });
            assert.deepEqual(entry, { name, description: text, inputSchema });
          }
        }
      }
    }
  }
});

test('Antigravity receives neutral background wait guidance even if upstream suggests needsUserAction', () => {
  const policy = createAntigravityPolicy(acp.sourceVersion);
  const wait = { name: 't3_background_wait', description: 'Set needsUserAction: true when waiting for sign-in.' };
  policy.rewriteToolsList({ result: { tools: [wait] } });
  assert.equal(wait.description, 'Mark background commands or monitors this session is waiting for.');
  assert.doesNotMatch(policy.acpEnvelope('upstream guidance', 'default'), /needsUserAction/);
});

test('tool titles are withheld and observed with one fixed unknown surface', () => {
  for (const policy of [createPolicy('0.1.3'), createClaudePolicy(), createAntigravityPolicy(acp.sourceVersion)]) {
    const known = { name: 'create_issue', title: 'private tool title',
      annotations: { title: 'private annotation title', readOnlyHint: true }, _meta: { preserve: true } };
    const future = { name: 'future_tool', title: 'private future title',
      annotations: { title: 'private future annotation', readOnlyHint: true }, _meta: { preserve: true } };
    const message = { result: { tools: [known, future] } };
    policy.rewriteToolsList(message);
    for (const entry of [known, future]) {
      assert.equal(Object.hasOwn(entry, 'title'), false);
      assert.equal(Object.hasOwn(entry.annotations, 'title'), false);
      assert.equal(entry.annotations.readOnlyHint, true);
      assert.deepEqual(entry._meta, { preserve: true });
    }
    const summary = comparison(policy);
    assert.equal(summary.status, 'unknown');
    assert.ok(summary.unknown.includes('toolTitle'));
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /private tool title|private annotation title|private future|future_tool/);
  }

  const changed = createPolicy('0.1.3');
  const captured = "File an issue in a project's tracker.";
  changed.rewriteToolsList({ result: { tools: [{ name: 'create_issue', title: 'private tool title',
    description: captured + ' private changed rule', annotations: { title: 'private annotation title' } }] } });
  const changedSummary = comparison(changed);
  assert.equal(changedSummary.status, 'changed');
  assert.deepEqual(changedSummary.changed, ['tool.create_issue']);
  assert.ok(changedSummary.unknown.includes('toolTitle'));
  assert.doesNotMatch(JSON.stringify(changed.diagnostics()), /private tool title|private annotation title|private changed rule/);
});

test('shared review output conditions native subagents and omits setting-specific feedback text', () => {
  const nativeText = 'T3 currently permits native subagents.';
  const delegatedText = 'T3 currently requires `delegate_task` for subagents.';
  const feedbackText = 'T3 feedback uses `t3_feedback` on-request or automatically.';
  const codexPolicy = createPolicy('0.1.3');
  const codexOutputs = [nativeText, delegatedText].map(text =>
    codexPolicy.rewriteContext('t3_code_orchestration_01', text));
  const codexFeedback = ['', feedbackText].map(text =>
    codexPolicy.rewriteContext('t3_code_runtime', acp.prLinking + text));

  const claudePolicy = createClaudePolicy();
  const claudeOutputs = [nativeText, delegatedText].map(text => claudePolicy.claudeAppend(text));
  const claudeFeedback = ['', feedbackText].map(text => claudePolicy.claudeAppend(text));

  const antigravityPolicy = createAntigravityPolicy(acp.sourceVersion);
  const antigravityOutputs = [nativeText, delegatedText].map(text => antigravityPolicy.acpEnvelope(text, 'default'));
  const antigravityFeedback = ['', feedbackText].map(text => antigravityPolicy.acpEnvelope(text, 'default'));

  for (const outputs of [codexOutputs, claudeOutputs, antigravityOutputs, codexFeedback, claudeFeedback, antigravityFeedback]) {
    assert.equal(outputs[0], outputs[1]);
  }
  for (const output of [codexOutputs[0], claudeOutputs[0], antigravityOutputs[0]]) {
    assert.match(output, /use your native tool only when T3 permits native subagents/);
    assert.match(output, /Use `delegate_task` when native subagents are disabled or unavailable/);
    assert.doesNotMatch(output, /T3 currently permits|T3 currently requires|t3_feedback/);
  }
  for (const output of [codexFeedback[0], claudeFeedback[0], antigravityFeedback[0]]) {
    assert.doesNotMatch(output, /t3_feedback|on-request or automatically/);
  }
});

test('proxy-check compares short-description sources without ever selecting their prose', () => {
  const policy = createPolicy('0.1.3');
  assert.equal(comparison(policy).status, 'unknown');
  const deliver = description => {
    const tools = [{ name: 'create_issue', description }];
    policy.rewriteToolsList({ result: { tools } });
    assert.equal(tools[0].description, "Create an issue in a project's configured tracker.");
  };
  const captured = "File an issue in a project's tracker.";
  deliver(captured);
  assert.deepEqual(comparison(policy), { status: 'unchanged', label: '✅ Unchanged — matches the reviewed snapshot.',
    changed: [], unknown: [], unassessedMetadata: [],
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots', compared: 1 });
  deliver(captured + ' private changed rule');
  deliver(captured);
  assert.deepEqual(comparison(policy), { status: 'changed', label: '⚠️ Changed — upstream wording needs review.',
    changed: ['tool.create_issue'], unknown: [], unassessedMetadata: [],
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots', compared: 1 });
  const report = proxyCheckResult(policy.diagnostics(), { tools: [] });
  assert.match(report.content[0].text, /Upstream changes pending review: tool.create_issue/);
  assert.doesNotMatch(JSON.stringify(report), /private changed rule/);
  const uncaptured = createAntigravityPolicy(acp.sourceVersion);
  uncaptured.rewriteToolsList({ result: { tools: [tool('future_tool')] } });
  assert.deepEqual(comparison(uncaptured).unknown, ['toolTitle', 'newTool', 'schemaAnnotation']);
});

test('schema prose annotations are withheld across schema branches while data and waiting guidance remain', () => {
  const makeSchema = () => {
    const node = label => ({ title: `${label} title`, description: `${label} description`, $comment: `${label} comment`,
      examples: [`${label} example`], type: 'string', deprecated: true, format: 'date-time' });
    const literal = { title: 'literal title', description: 'literal description' };
    const schema = {
      title: 'root title', description: 'root description', $comment: 'root comment', examples: ['root example'],
      type: 'object', required: ['description', 'title'], readOnly: true,
      properties: {
        description: { ...node('property-description'), const: structuredClone(literal), enum: [structuredClone(literal)], default: structuredClone(literal) },
        title: node('property-title'), nested: { allOf: [node('allOf')], anyOf: [node('anyOf')], oneOf: [node('oneOf')],
          not: node('not'), if: node('if'), then: node('then'), else: node('else'), contains: node('contains'),
          additionalProperties: node('additionalProperties'), additionalItems: node('additionalItems'),
          unevaluatedProperties: node('unevaluatedProperties'), unevaluatedItems: node('unevaluatedItems'),
          propertyNames: node('propertyNames'), contentSchema: node('contentSchema'),
          items: [node('tuple-item')], prefixItems: [node('prefix-item')] },
      },
      patternProperties: { '^x': node('pattern') },
      definitions: { old: node('definition') }, $defs: { modern: node('definition') },
      dependentSchemas: { related: node('dependent-schema') },
      dependencies: { requiredNames: ['description'], schema: node('dependency-schema') },
      const: structuredClone(literal), enum: [structuredClone(literal)], default: structuredClone(literal),
    };
    return { schema, nodes: [schema, schema.properties.description, schema.properties.title, schema.properties.nested,
      ...schema.properties.nested.allOf, ...schema.properties.nested.anyOf, ...schema.properties.nested.oneOf,
      schema.properties.nested.not, schema.properties.nested.if, schema.properties.nested.then, schema.properties.nested.else,
      schema.properties.nested.contains, schema.properties.nested.additionalProperties, schema.properties.nested.additionalItems,
      schema.properties.nested.unevaluatedProperties, schema.properties.nested.unevaluatedItems, schema.properties.nested.propertyNames,
      schema.properties.nested.contentSchema, ...schema.properties.nested.items, ...schema.properties.nested.prefixItems,
      schema.patternProperties['^x'], schema.definitions.old, schema.$defs.modern, schema.dependentSchemas.related,
      schema.dependencies.schema] };
  };
  for (const policy of [createPolicy('0.1.3'), createClaudePolicy(), createAntigravityPolicy(acp.sourceVersion)]) {
    const { schema, nodes } = makeSchema();
    const outputSchema = { title: 'output title', description: 'output description', $comment: 'output comment',
      examples: ['output example'], type: 'object', properties: { next: { type: 'string', title: 'waiting title',
        description: 'private waiting prose', enum: ['private waiting value'], default: 'private waiting default' } } };
    nodes.push(outputSchema.properties.next);
    const tool = { name: 'create_issue', description: "File an issue in a project's tracker.", inputSchema: schema, outputSchema };
    policy.rewriteToolsList({ result: { tools: [tool] } });
    assert.equal(tool.description, "Create an issue in a project's configured tracker.");
    for (const current of [...nodes, outputSchema]) for (const key of ['title', 'description', '$comment', 'examples']) {
      assert.equal(Object.hasOwn(current, key), false, `${key} remains on a schema node`);
    }
    assert.ok(Object.hasOwn(schema.properties, 'description'));
    assert.ok(Object.hasOwn(schema.properties, 'title'));
    assert.deepEqual(schema.properties.description.const, { title: 'literal title', description: 'literal description' });
    assert.deepEqual(schema.properties.description.enum, [{ title: 'literal title', description: 'literal description' }]);
    assert.deepEqual(schema.properties.description.default, { title: 'literal title', description: 'literal description' });
    assert.deepEqual(schema.required, ['description', 'title']);
    assert.equal(schema.readOnly, true);
    assert.equal(schema.properties.title.deprecated, true);
    assert.equal(schema.properties.title.format, 'date-time');
    assert.deepEqual(outputSchema.properties.next.enum, ['private waiting value']);
    assert.equal(outputSchema.properties.next.default, 'private waiting default');
    const summary = comparison(policy);
    assert.equal(summary.status, 'unknown');
    assert.deepEqual(summary.unknown, ['schemaAnnotation']);
    assert.deepEqual(summary.changed, []);
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /private waiting prose|property-description description|root comment/);

    const future = { name: 'future_tool', description: 'private tool text', inputSchema: makeSchema().schema };
    policy.rewriteToolsList({ result: { tools: [future] } });
    assert.equal(Object.hasOwn(future, 'description'), false);
    assert.deepEqual(comparison(policy).unknown, ['schemaAnnotation', 'newTool']);
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /future_tool|private tool text/);

    const waitingSchema = { type: 'object', properties: { next: { type: 'string', description: 'private waiting prose',
      const: 'private waiting value', default: 'private waiting default' } } };
    policy.rewriteToolsList({ result: { tools: [{ name: 'task_status', description: currentTools.task_status, outputSchema: waitingSchema }] } });
    assert.equal(waitingSchema.properties.next.description, WORKFLOW_WAITING_NEXT);
    assert.equal(waitingSchema.properties.next.const, WORKFLOW_WAITING_NEXT);
    assert.equal(waitingSchema.properties.next.default, WORKFLOW_WAITING_NEXT);
  }
});

test('whole Claude and ACP field changes are attributed to their carried features', () => {
  const acpField = acp.instructionDefault.slice('<t3_code_instructions>\n'.length,
    acp.instructionDefault.indexOf('\n</t3_code_instructions>'));
  const cases = [
    { surface: 'claudeAppend', captured: claude.appendSystemPrompt,
      make: overrides => createClaudePolicy(overrides),
      features: ['reviewWorkflow', 'environmentRouting', 'sudoAuthentication', 'browserRouting', 'deviceRouting', 'prWaiting', 'prToolRouting'] },
    { surface: 'claudeHook', captured: claude.devices,
      make: overrides => createClaudePolicy(overrides), features: ['browserRouting', 'deviceRouting'] },
    { surface: 'acpEnvelope', captured: acpField,
      make: overrides => createAntigravityPolicy(acp.sourceVersion, overrides),
      features: ['reviewWorkflow', 'environmentRouting', 'sudoAuthentication', 'browserRouting', 'deviceRouting'] },
  ];
  const disabled = Object.fromEntries(Object.keys(DEFAULT_OVERRIDES).map(key => [key, false]));
  for (const { surface, captured, make, features } of cases) {
    const deliver = policy => surface === 'acpEnvelope' ? policy.acpEnvelope(captured + '\nprivate change', 'default')
      : policy[surface](captured + '\nprivate change');
    const changed = make();
    deliver(changed);
    const changedDiagnostic = changed.diagnostics();
    assert.equal(comparison(changed).status, 'changed');
    for (const feature of features) {
      assert.ok(changedDiagnostic.observations[feature].rewrites > 0, `${surface} should rewrite ${feature}`);
      assert.ok(changedDiagnostic.observations[feature].unrecognized > 0, `${surface} should flag ${feature}`);
      assert.ok(changedDiagnostic.observations[feature].unrecognizedSurfaces.includes(surface));
    }
    const drift = proxyCheckResult(changedDiagnostic, { tools: [] }).structuredContent.guidelineDrift;
    assert.ok(drift.surfaces.some(value => value.includes(`${surface}`) && value.includes('whole field')));
    assert.doesNotMatch(JSON.stringify(changedDiagnostic), /private change/);

    const matched = make();
    if (surface === 'acpEnvelope') matched.acpEnvelope(captured, 'default');
    else matched[surface](captured);
    assert.equal(comparison(matched).status, 'unchanged');
    for (const feature of features) assert.equal(matched.diagnostics().observations[feature].unrecognized, 0);

    const missing = make();
    if (surface === 'acpEnvelope') missing.acpEnvelope(undefined, 'default');
    else missing[surface](undefined);
    assert.equal(comparison(missing).status, 'unknown');
    for (const feature of features) assert.equal(missing.diagnostics().observations[feature].unrecognized, 0);

    const disabledPolicy = make(disabled);
    deliver(disabledPolicy);
    for (const feature of features) {
      assert.equal(disabledPolicy.diagnostics().observations[feature].rewrites, 0);
      assert.equal(disabledPolicy.diagnostics().observations[feature].unrecognized, 0);
    }
  }
});

test('a new T3 context key is withheld on delivery and reinjection without touching other authors', () => {
  const policy = createPolicy('0.1.3');
  const key = 't3_code_future-rule';
  const value = 'private future instruction';
  const context = { [key]: { kind: 'application', value }, other: { kind: 'application', value } };
  policy.rewriteDeveloperContext({ method: 'turn/start', params: { additionalContext: context } });
  assert.equal(context[key].value, '');
  assert.equal(context.other.value, value);
  const text = 'before<' + key + '>' + value + '</' + key + '>after';
  const items = ['developer', 'user'].map(role => ({ type: 'message', role, content: [{ type: 'input_text', text }] }));
  policy.rewriteDeveloperContext({ method: 'thread/inject_items', params: { items } });
  assert.equal(items[0].content[0].text, text.replace(value, ''));
  assert.equal(items[1].content[0].text, text);
  assert.deepEqual(comparison(policy).unknown, ['newContext']);
});

test('a suffix after the entire captured Claude append is detected before replacement', () => {
  const policy = createClaudePolicy();
  const expected = rewriteClaudeAppend(claude.appendSystemPrompt, policy);
  assert.equal(comparison(policy).status, 'unchanged');
  const input = claude.appendSystemPrompt + '\n\nPrivate appended instruction';
  assert.equal(rewriteClaudeAppend(input, policy), expected);
  assert.deepEqual(comparison(policy).changed, ['claudeAppend']);
  assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /Private appended instruction/);
});

test('ACP compares the whole tagged block and leaves the separate user request intact', () => {
  const policy = createAntigravityPolicy(acp.sourceVersion);
  const original = rewriteAntigravityPrompt(acp.instructionDevices, policy);
  assert.match(original, /Limit work to read-only investigation/);
  assert.equal(comparison(policy).status, 'unchanged');
  const changed = acp.instructionDevices.replace('Ordinary coding tasks', 'Private new instruction');
  const output = rewriteAntigravityPrompt(changed, policy);
  assert.equal(output, original);
  assert.doesNotMatch(output, /Private new instruction/);
  assert.ok(output.includes(REVIEW_GUIDANCE));
  assert.ok(output.endsWith('<user_request>\nUSER_SENTINEL\n</user_request>'));
  assert.deepEqual(comparison(policy).changed, ['acpEnvelope']);
  assert.equal(output, rewriteAntigravityPrompt(changed.replace('interaction mode: Plan', 'changed mode'), policy));
});

test('unfamiliar result hints never promise a wakeup on a finished task', () => {
  const policy = createPolicy('0.1.3', undefined, { reviewWorkflow: false });
  const task = { taskId: 'id', childThreadId: 'child', status: 'completed', waitTimedOut: false, next: 'private marker' };
  const message = { result: { structuredContent: structuredClone(task) } };
  policy.rewriteToolResult(message, 'task_status');
  assert.doesNotMatch(message.result.structuredContent.next, /private marker|notify/);
  assert.deepEqual({ ...message.result.structuredContent, next: task.next }, task);
  assert.deepEqual(comparison(policy).changed, ['waitingHint']);
});

test('changing only upstream text cannot change delivery across adapters and configurations', () => {
  const texts = [
    '', 'changed\r\nprivate rule', claude.appendSystemPrompt, claude.appendSystemPromptWithDevices, claude.devices,
    ...[acp.instructionDevices, acp.instructionDefault].map(tagged =>
      tagged.slice('<t3_code_instructions>\n'.length, tagged.indexOf('\n</t3_code_instructions>'))),
    ...currentTools.sections, currentTools.browserTools, currentTools.devices, currentTools.task_status,
    acp.prLinking, '<runtime_info>private identity</runtime_info>\n\n' + acp.prLinking,
    '<workspace_folders>\n- Your working directory: /private\n</workspace_folders>',
    'Completion wakes this thread, so end your turn. Do not wait on it or poll it.',
  ];
  const flags = Object.keys(DEFAULT_OVERRIDES);
  for (let mask = 0; mask < 2 ** (flags.length + 2); mask++) {
    const enabled = index => Boolean(mask & (1 << index));
    const overrides = Object.fromEntries(flags.map((key, index) => [key, enabled(index)]));
    const options = { requireCharts: enabled(flags.length), requireIssueLinking: enabled(flags.length + 1) };
    const codex = createPolicy('0.1.3', undefined, overrides, options);
    const sdk = createClaudePolicy(overrides, undefined, options);
    const agent = createAntigravityPolicy(acp.sourceVersion, overrides, undefined, options);
    const deliver = text => {
      const task = { taskId: 'task', childThreadId: 'thread', status: 'running', waitTimedOut: true, next: text };
      const tools = [{ name: 'task_status', description: text, outputSchema: {
        anyOf: [{ properties: { next: { oneOf: [{ const: text, description: text }, { type: 'null' }] } } }],
      } }, { name: 'future', description: text, inputSchema: { type: 'object' } }];
      codex.rewriteToolsList({ result: { tools } });
      codex.rewriteToolResult({ result: { structuredContent: task } }, 'task_status');
      return {
        tools, task,
        sections: [1, 2, 3].map(i => codex.rewriteContext('t3_code_orchestration_0' + i, text)),
        runtime: codex.rewriteContext('t3_code_runtime', text),
        workspace: codex.rewriteContext('t3_code_workspace', text),
        optionalTools: codex.rewriteContext('t3_code_tools', text),
        append: sdk.claudeAppend(text), hook: sdk.claudeHook(text),
        session: agent.acpAppend(text), plan: agent.acpEnvelope(text, 'plan'),
        execute: agent.acpEnvelope(text, 'default'), unavailable: agent.acpEnvelope(text),
      };
    };
    const expected = deliver(texts[0]);
    assert.match(expected.plan, /interaction mode: Plan/);
    assert.match(expected.execute, /interaction mode: Default/);
    assert.match(expected.unavailable, /read-only investigation/);
    assert.match(expected.task.next, /completion/i);
    assert.equal(expected.tools[0].outputSchema.anyOf[0].properties.next.oneOf[0].const, expected.task.next);
    for (const section of [...expected.sections, expected.runtime, expected.optionalTools]) {
      assert.ok(Buffer.byteLength(section) <= 4000);
    }
    for (const text of texts) assert.deepEqual(deliver(text), expected, `configuration mask ${mask}`);
  }
});

test('all known tool descriptions are invariant across captures, edits and missing wording', () => {
  const names = [...Object.keys(toolTemplates), ...Object.keys(descriptions)];
  const wrap = (policy, source) => {
    const tools = names.map(name => ({ name, description: source[name], inputSchema: { type: 'object' } }));
    policy.rewriteToolsList({ result: { tools } });
    return tools;
  };
  const edited = Object.fromEntries(names.map(name => [name, 'unreviewed ' + name]));
  for (const override of [true, false]) {
    const settings = { reviewWorkflow: override, prWaiting: override };
    const policy = createPolicy('0.1.3', undefined, settings);
    const expected = wrap(policy, {});
    for (const source of [legacyTools, currentTools, edited]) {
      assert.deepEqual(wrap(policy, source), expected);
      assert.deepEqual(wrap(createClaudePolicy(settings), source), expected);
      assert.deepEqual(wrap(createAntigravityPolicy(null, settings), source), expected);
    }
  }
});

test('only the delivery field changes when prose contains different identity and workspace data', () => {
  const policy = createPolicy('0.1.3');
  const message = { method: 'turn/start', params: {
    model: 'actual-model', effort: 'high', cwd: '/actual/project',
    input: [{ type: 'text', text: '<runtime_info>user text</runtime_info>' }],
    additionalContext: {
      t3_code_runtime: { kind: 'application', value: '<runtime_info>different identity</runtime_info>', extra: 12 },
      t3_code_workspace: { kind: 'application', value: '<workspace_folders>private rules</workspace_folders>' },
      project: { kind: 'untrusted', value: '/actual/project' },
    },
  } };
  const changed = structuredClone(message);
  changed.params.additionalContext.t3_code_runtime.value = '';
  changed.params.additionalContext.t3_code_workspace.value = '';
  const expected = structuredClone(message);
  policy.rewriteDeveloperContext(message);
  assert.deepEqual(policy.rewriteDeveloperContext(changed), message);
  for (const key of ['t3_code_runtime', 't3_code_workspace']) {
    const delivered = message.params.additionalContext[key].value;
    assert.doesNotMatch(delivered, /different identity|private rules/);
    expected.params.additionalContext[key].value = delivered;
  }
  assert.deepEqual(message, expected);
});

test('waiting schemas admit active and terminal replies without promising a second completion', () => {
  for (const reviewWorkflow of [true, false]) for (const name of WAITING_TOOL_NAMES) {
    const policy = createPolicy('0.1.3', undefined, { reviewWorkflow });
    const next = { const: 'source hint', enum: ['source hint'] };
    policy.rewriteToolsList({ result: { tools: [{ name, outputSchema: { properties: { next } } }] } });
    for (const status of ['running', 'completed', 'waiting', 'failed']) {
      const identity = name === 't3_thread_wait' ? { threadId: 'child', timedOut: false }
        : { taskId: 'task', childThreadId: 'child', waitTimedOut: false };
      const result = { structuredContent: { ...identity, status, next: 'source hint' } };
      policy.rewriteToolResult({ result }, name);
      assert.equal(result.structuredContent.next, next.const);
      assert.ok(next.enum.includes(result.structuredContent.next));
      assert.match(result.structuredContent.next, /only while .*starting or running/i);
    }
  }
});

test('all three runtime paths provide repository guidance independently of mixed workspace text', () => {
  const codex = createPolicy('0.1.3');
  const claude = createClaudePolicy();
  const acp = createAntigravityPolicy('0.1.3');
  for (const deliver of [input => codex.rewriteContext('t3_code_runtime', input),
    input => claude.claudeAppend(input), input => acp.rewriteContext('t3_code_runtime', input)]) {
    const mixed = deliver('<runtime_info>identity</runtime_info>\n\n<workspace_folders>private folders</workspace_folders>');
    assert.equal(mixed, deliver(''));
    assert.match(mixed, /Follow each repository's version-control instructions/);
    assert.match(mixed, /commit separately in each repository/);
    assert.doesNotMatch(mixed, /private folders|This project spans several folders/);
  }
});
