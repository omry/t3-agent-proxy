import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy } from '../src/policy.mjs';
import { createClaudePolicy } from '../src/claude.mjs';
import { createAntigravityPolicy } from '../src/antigravity.mjs';
import { selectCompatibility } from '../src/compatibility.mjs';
import capture from './fixtures/t3-guidance-7032.json' with { type: 'json' };

const { sourceVersion, review, threads, pr, claudeAppend, acpEnvelope, tools } = capture;
const upstream = policy => policy.diagnostics().upstreamGuidance;

test('7032 instruction text is reviewed on every adapter and never delivered', () => {
  assert.deepEqual(selectCompatibility(sourceVersion), { fixSet: 'current', tested: false });
  const codex = createPolicy(sourceVersion), claude = createClaudePolicy(), acp = createAntigravityPolicy(sourceVersion);
  for (const [policy, surface, inputs, deliver] of [
    [codex, 'review', Object.values(review), value => codex.rewriteContext('t3_code_orchestration_01', value)],
    [codex, 'threads', Object.values(threads), value => codex.rewriteContext('t3_code_orchestration_02', value)],
    [codex, 'pr', [pr], value => codex.rewriteContext('t3_code_runtime', value)],
    [claude, 'claudeAppend', [claudeAppend], claude.claudeAppend],
    [acp, 'acpAppend', [pr], acp.acpAppend],
    [acp, 'acpEnvelope', [acpEnvelope], value => acp.acpEnvelope(value, 'default')],
  ]) {
    const delivered = new Set(inputs.map(deliver));
    assert.equal(delivered.size, 1, surface);
    assert.equal(upstream(policy)[surface], 'unchanged', surface);
    assert.ok(delivered.has(deliver(inputs[0] + ' extra wording')), surface);
    assert.equal(upstream(policy)[surface], 'changed', surface);
  }
});

test('7032 tool descriptions are reviewed on every adapter', () => {
  assert.equal(Object.keys(tools).length, 17);
  for (const policy of [createPolicy(sourceVersion), createClaudePolicy(), createAntigravityPolicy(sourceVersion)]) {
    for (const [name, description] of Object.entries(tools)) {
      const tool = { name, description };
      policy.rewriteToolsList({ result: { tools: [tool] } });
      assert.equal(upstream(policy)['tool.' + name], 'unchanged', name);
      assert.ok(tool.description && tool.description !== description, name);
    }
  }
});

test('behavior that 7032 introduced reaches agents with overrides on and off', () => {
  for (const enabled of [true, false]) {
    const overrides = Object.fromEntries(Object.keys(createPolicy(sourceVersion).diagnostics().overrides).map(key => [key, enabled]));
    const policy = createPolicy(sourceVersion, undefined, overrides);
    const context = Object.fromEntries([['t3_code_orchestration_01', review.native], ['t3_code_orchestration_02', threads.default], ['t3_code_runtime', pr]]
      .map(([key, value]) => [key, policy.rewriteContext(key, value)]));
    assert.match(context.t3_code_orchestration_01, /Send async `delegate_task` calls before any blocking `Agent`/);
    assert.match(context.t3_code_orchestration_02, /"Create a new worktree and do X there" moves this thread: `t3_worktree_handoff`/);
    assert.match(context.t3_code_orchestration_02, /look back past a compaction, `t3_thread_read` this thread/);
    assert.match(context.t3_code_orchestration_02, /bare URI as `\[title\]\(link\)`/);
    assert.match(context.t3_code_runtime, /If asked for no PR links, do not link PRs/);
    assert.match(context.t3_code_runtime, /settleThread:false on pull_request_merge/);
    for (const value of Object.values(context)) assert.ok(Buffer.byteLength(value) <= 4000);
  }
  const claude = createClaudePolicy().claudeAppend(claudeAppend);
  assert.match(claude, /"Manually backgrounded by user" means T3 Code moved the command/);
  const list = { result: { tools: ['html_preview', 'schedule_task', 't3_thread_organize', 't3_worktree_handoff'].map(name => ({ name, description: tools[name] })) } };
  createPolicy(sourceVersion).rewriteToolsList(list);
  for (const [i, fact] of [/viewport-height units/, /only when the user asks/, /archiving the current thread takes effect at turn end/, /`git worktree add` does not move it/].entries()) {
    assert.match(list.result.tools[i].description, fact);
  }
});
