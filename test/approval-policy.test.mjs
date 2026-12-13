import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, REVIEW_GUIDANCE } from '../src/policy.mjs';
import { createClaudePolicy, rewriteClaudeAppend } from '../src/claude.mjs';
import { createAntigravityPolicy, rewriteAntigravityPrompt } from '../src/antigravity.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';
import { toolTemplates } from '../src/instructions.mjs';
import descriptions from '../src/tool-descriptions.json' with { type: 'json' };
import claude from './fixtures/t3-claude-guidance-5611.json' with { type: 'json' };
import acp from './fixtures/t3-antigravity-guidance-5611.json' with { type: 'json' };

const comparison = policy => proxyCheckResult(policy.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
const tool = name => ({
  name, description: 'private upstream rule',
  inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'argument text' } } },
  outputSchema: { type: 'object', properties: { next: { const: 'opaque value' } } },
  annotations: { readOnlyHint: true }, _meta: { preserve: true },
});

test('existing tools receive local descriptions and new tools retain every field except description', () => {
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
        expected.description = descriptions[entry.name]?.description ?? entry.description;
      } else delete expected.description;
      assert.deepEqual(entry, expected);
    }
    assert.equal(tools.length, names.length + 4);
    assert.deepEqual(policy.rewriteToolsList(structuredClone(message)), message);
    assert.ok(comparison(policy).changed.includes('newTool'));
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /future_tool|private upstream/);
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
  assert.deepEqual(comparison(policy), { status: 'unchanged', changed: [], unknown: [], compared: 1 });
  deliver(captured + ' private changed rule');
  deliver(captured);
  assert.deepEqual(comparison(policy), { status: 'changed', changed: ['tool.create_issue'], unknown: [], compared: 1 });
  const report = proxyCheckResult(policy.diagnostics(), { tools: [] });
  assert.match(report.content[0].text, /Upstream changes pending review: tool.create_issue/);
  assert.doesNotMatch(JSON.stringify(report), /private changed rule/);
  const uncaptured = createAntigravityPolicy(acp.sourceVersion);
  uncaptured.rewriteToolsList({ result: { tools: [tool('tool_search')] } });
  assert.deepEqual(comparison(uncaptured).unknown, ['tool.tool_search']);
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
  assert.deepEqual(comparison(policy).changed, ['newContext']);
});

test('provider envelopes discard new prose while preserving the interaction mode and user suffix', () => {
  for (const [policy, rewrite, input] of [
    [createClaudePolicy(), rewriteClaudeAppend, claude.appendSystemPrompt + '\n\nUSER_SENTINEL'],
    [createAntigravityPolicy(acp.sourceVersion), rewriteAntigravityPrompt, acp.instructionDevices],
  ]) {
    rewrite(input, policy);
    assert.equal(comparison(policy).status, 'unchanged');
    const changed = input.replace('Ordinary coding tasks', 'Private new instruction. Ordinary coding tasks');
    const output = rewrite(changed, policy);
    assert.doesNotMatch(output, /Private new instruction/);
    assert.ok(output.includes(REVIEW_GUIDANCE));
    assert.ok(output.endsWith(input.slice(input.indexOf('USER_SENTINEL'))));
    assert.equal(output.includes('interaction mode: Plan'), input.includes('interaction mode: Plan'));
    assert.deepEqual(comparison(policy).changed, ['providerInstructions']);
  }
});

test('ambiguous provider boundaries keep user text and make comparison evidence incomplete', () => {
  for (const [policy, rewrite, value, surface] of [
    [createClaudePolicy(), rewriteClaudeAppend,
      claude.appendSystemPrompt.replace('Text you write before', 'Changed ending before'), 'claudeEnvelope'],
    [createClaudePolicy(), rewriteClaudeAppend,
      claude.appendSystemPromptWithDevices.replace('When a task needs', 'Changed device text needs'), 'claudeDeviceBoundary'],
    [createAntigravityPolicy(acp.sourceVersion), rewriteAntigravityPrompt,
      acp.instructionDefault.replace('<user_request>', '<different_request>'), 'acpEnvelope'],
  ]) {
    const input = value + '\n\nPrivate user suffix';
    assert.ok(rewrite(input, policy).endsWith('Private user suffix'));
    assert.equal(comparison(policy).status, 'unknown');
    assert.deepEqual(comparison(policy).unknown, [surface]);
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /Private user suffix/);
  }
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
