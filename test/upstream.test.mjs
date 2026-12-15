import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpstreamReview, upstreamComparison } from '../src/upstream.mjs';
import { createPolicy } from '../src/policy.mjs';
import { createClaudePolicy } from '../src/claude.mjs';
import { createAntigravityPolicy } from '../src/antigravity.mjs';
import codex from './fixtures/t3-guidance-5611.json' with { type: 'json' };
import claude from './fixtures/t3-claude-guidance-5611.json' with { type: 'json' };
import acp from './fixtures/t3-antigravity-guidance-5611.json' with { type: 'json' };

const capture6145 = {
  sourceVersion: '0.1.17-nightly.20261213.6145',
  sourceFile: 'apps/server/dist/server-C0vmCXZf.mjs',
  sourceSha256: '47ae1216c1d426479563a1b5e7f20be5e2e3273e981b96e75555fa932921681f',
  tools: {
    t3_background_wait: 'Keep thread Working for background shells/Monitors (not subagents, dev servers). `waiting=false` clears.',
    tool_search: 'Find T3 Code tools you do not have yet. If tool_call is available, pass it the returned tool\'s name and your arguments. Otherwise search loads the tools so you can call them by name. Search by name or purpose: threads (t3_thread_*), projects (t3_project_*), worktrees, preview_* browser, device_*, html_preview/html_render, schedule_task, pull requests and guides, attachments, request_secret, environment links. Exact names work too.',
    tool_call: 'Invoke any T3 Code MCP tool by exact name (find schemas with tool_search first).',
  },
};

test('comparison uses complete snapshots for the same field and retains no raw input', () => {
  const events = [];
  const review = createUpstreamReview(event => events.push(event));
  const result = () => upstreamComparison(review.diagnostics());
  assert.equal(result().label, '❓ Unknown — insufficient evidence to compare.');
  review.compare('review', codex.sections[0].replaceAll('\n', '\r\n'));
  review.compare('claudeAppend', claude.appendSystemPromptWithDevices);
  review.compare('acpAppend', acp.prLinking);
  review.compare('tool.device_open', codex.device_open);
  assert.equal(result().label, '✅ Unchanged — matches the reviewed snapshot.');
  review.compare('newTool', 'private source');
  assert.equal(result().status, 'unknown');
  review.compare('review', codex.sections[1]);
  review.compare('review', codex.sections[0]);
  review.compare('claudeAppend', claude.appendSystemPrompt + 'private source');
  assert.deepEqual(result(), { status: 'changed', label: '⚠️ Changed — upstream wording needs review.',
    compared: 4, changed: ['review', 'claudeAppend'], unknown: ['newTool'], unassessedMetadata: [],
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots' });
  assert.doesNotMatch(JSON.stringify([events, review.diagnostics()]), /private source/);
});

test('dynamic runtime fields cannot mask a change in the separate PR block', () => {
  const review = createUpstreamReview(() => {});
  const prefix = '<runtime_info>private identity</runtime_info>\n\n';
  const folders = '\n\n<workspace_folders>private paths</workspace_folders>';
  review.compareRuntime(prefix + codex.pullRequestInstructions + folders);
  assert.deepEqual(review.diagnostics(), { runtimeInfo: 'unassessed', workspace: 'unassessed', pr: 'unchanged' });
  assert.deepEqual(upstreamComparison(review.diagnostics()), { status: 'unknown',
    label: '❓ Unknown — insufficient evidence to compare.', changed: [], unknown: [],
    unassessedMetadata: ['runtimeInfo', 'workspace'],
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots', compared: 1 });
  review.compareRuntime(prefix + codex.pullRequestInstructions + 'changed' + folders);
  assert.equal(review.diagnostics().pr, 'changed');
  assert.equal(upstreamComparison(review.diagnostics()).status, 'changed');
  assert.doesNotMatch(JSON.stringify(review.diagnostics()), /private/);
});

test('only explicitly framed variable metadata has no comparison baseline', () => {
  const review = createUpstreamReview(() => {});
  review.compareRuntime('<runtime_info>private identity</runtime_info>');
  review.compareRuntime('<workspace_folders>private paths</workspace_folders>');
  assert.deepEqual(upstreamComparison(review.diagnostics()), { status: 'unknown',
    label: '❓ Unknown — insufficient evidence to compare.', changed: [], unknown: [],
    unassessedMetadata: ['runtimeInfo', 'workspace'],
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots', compared: 0 });
});

test('unframed workspace context remains unknown without a wording baseline', () => {
  const review = createUpstreamReview(() => {});
  review.compare('workspace', 'Your working directory: /private/path');
  assert.deepEqual(upstreamComparison(review.diagnostics()).unknown, ['workspace']);
  assert.equal(upstreamComparison(review.diagnostics()).status, 'unknown');
});

test('a framed Codex workspace field is unassessed metadata without changing delivery', () => {
  const runtime = '<runtime_info>private identity</runtime_info>\n\n' + codex.pullRequestInstructions;
  const workspace = '<workspace_folders>\n- Your working directory: /private/path\n</workspace_folders>';
  const policy = createPolicy('0.1.14');
  policy.rewriteContext('t3_code_runtime', runtime);
  const deliveredWorkspace = policy.rewriteContext('t3_code_workspace', workspace);
  assert.deepEqual(upstreamComparison(policy.diagnostics().upstreamGuidance), {
    status: 'unknown', label: '❓ Unknown — insufficient evidence to compare.', changed: [], unknown: [],
    unassessedMetadata: ['runtimeInfo', 'workspace'],
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots', compared: 1,
  });
  assert.equal(policy.rewriteContext('t3_code_workspace', workspace), deliveredWorkspace);

  for (const value of ['Your working directory: /private/path', '<workspace_folders>incomplete']) {
    const incomplete = createPolicy('0.1.14');
    incomplete.rewriteContext('t3_code_workspace', value);
    assert.deepEqual(upstreamComparison(incomplete.diagnostics().upstreamGuidance).unknown, ['workspace']);
    assert.deepEqual(upstreamComparison(incomplete.diagnostics().upstreamGuidance).unassessedMetadata, []);
  }
});

test('missing and malformed instruction evidence stays unknown while empty PR wording is compared', () => {
  const absent = createUpstreamReview(() => {});
  absent.compareRuntime(undefined);
  assert.deepEqual(upstreamComparison(absent.diagnostics()).unknown, ['pr']);

  const malformed = createUpstreamReview(() => {});
  malformed.compareRuntime('<runtime_info>private identity');
  malformed.compareRuntime('<workspace_folders>private paths');
  assert.deepEqual(upstreamComparison(malformed.diagnostics()).unknown, ['runtimeInfo', 'workspace']);

  const empty = createUpstreamReview(() => {});
  empty.compareRuntime('');
  assert.equal(upstreamComparison(empty.diagnostics()).status, 'changed');
});

test('a later changed observation overrides earlier unknown evidence for the same surface', () => {
  const review = createUpstreamReview(() => {});
  review.compare('review', undefined);
  review.compare('review', codex.sections[0]);
  assert.deepEqual(upstreamComparison(review.diagnostics()).unknown, ['review']);
  review.compare('review', codex.sections[1]);
  assert.deepEqual(upstreamComparison(review.diagnostics()).changed, ['review']);
  assert.deepEqual(upstreamComparison(review.diagnostics()).unknown, []);
});

test('the reviewed 6145 tool descriptions compare unchanged through every adapter', () => {
  assert.equal(capture6145.sourceVersion, '0.1.17-nightly.20261213.6145');
  assert.equal(capture6145.sourceFile, 'apps/server/dist/server-C0vmCXZf.mjs');
  assert.match(capture6145.sourceSha256, /^[a-f0-9]{64}$/);
  for (const policy of [createPolicy('0.1.14'), createClaudePolicy(), createAntigravityPolicy(capture6145.sourceVersion)]) {
    const tools = Object.entries(capture6145.tools).map(([name, description]) => ({ name, description }));
    policy.rewriteToolsList({ result: { tools } });
    const comparison = upstreamComparison(policy.diagnostics().upstreamGuidance);
    assert.deepEqual(comparison, { status: 'unchanged', label: '✅ Unchanged — matches the reviewed snapshot.',
      changed: [], unknown: [], unassessedMetadata: [],
      scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots', compared: 3 });
    const changed = [{ name: 'tool_search', description: capture6145.tools.tool_search + ' Changed.' }];
    policy.rewriteToolsList({ result: { tools: changed } });
    assert.deepEqual(upstreamComparison(policy.diagnostics().upstreamGuidance).changed, ['tool.tool_search']);
  }
  for (const policy of [createPolicy('0.1.14'), createClaudePolicy(), createAntigravityPolicy(capture6145.sourceVersion)]) {
    policy.rewriteToolsList({ result: { tools: [{ name: 'future_tool', description: 'unreviewed' }] } });
    assert.equal(upstreamComparison(policy.diagnostics().upstreamGuidance).status, 'unknown');
  }
});
