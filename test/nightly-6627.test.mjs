import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy } from '../src/policy.mjs';
import { createClaudePolicy } from '../src/claude.mjs';
import { createAntigravityPolicy } from '../src/antigravity.mjs';
import capture from './fixtures/t3-guidance-6627.json' with { type: 'json' };

const { sourceVersion, review, threads, visuals, tools } = capture;

test('6627 orchestration variants compare independently of delivered instructions', () => {
  const policy = createPolicy(sourceVersion);
  assert.equal(policy.diagnostics().tested, false);
  for (const [surface, key, variants] of [
    ['review', 't3_code_orchestration_01', Object.values(review)],
    ['threads', 't3_code_orchestration_02', Object.values(threads)],
    ['visuals', 't3_code_orchestration_03', [visuals]],
  ]) {
    const delivered = policy.rewriteContext(key, variants[0]);
    for (const input of variants) {
      assert.equal(policy.rewriteContext(key, input), delivered);
      assert.equal(policy.diagnostics().upstreamGuidance[surface], 'unchanged');
    }
    assert.equal(policy.rewriteContext(key, variants[0] + ' extra wording'), delivered);
    assert.equal(policy.diagnostics().upstreamGuidance[surface], 'changed');
  }
});

test('6627 tool snapshots preserve local descriptions and detect later changes on every adapter', () => {
  assert.equal(Object.keys(tools).length, 14);
  for (const policy of [createPolicy(sourceVersion), createClaudePolicy(), createAntigravityPolicy(sourceVersion)]) {
    for (const [name, description] of Object.entries(tools)) {
      const tool = { name, description };
      const response = { result: { tools: [tool] } };
      policy.rewriteToolsList(response);
      assert.equal(policy.diagnostics().upstreamGuidance['tool.' + name], 'unchanged', name);
      const delivered = tool.description;
      assert.ok(delivered);
      tool.description = description + ' extra wording';
      policy.rewriteToolsList(response);
      assert.equal(policy.diagnostics().upstreamGuidance['tool.' + name], 'changed', name);
      assert.equal(tool.description, delivered);
    }
  }
});
