import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy, BROWSER_ROUTING_GUIDANCE } from '../src/policy.mjs';
import { createClaudePolicy, rewriteClaudeAppend } from '../src/claude.mjs';
import { createAntigravityRewriter } from '../src/antigravity.mjs';
import { normalizeConfig, PROVIDERS } from '../src/config.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';

const capture = name => JSON.parse(readFileSync(new URL(`./fixtures/t3-${name}.json`, import.meta.url)));
const { sourceVersion, visuals, workspaceDirective } = capture('guidance-6106');
const version = sourceVersion.slice(1);
const workspace = [
  '<workspace_folders>', workspaceDirective, '- Your working directory: /work/main tree',
  '- main (Git repository): /work/main tree', '- shared (folder): /shared/東京',
  '- Not listed: 3 more', '</workspace_folders>',
].join('\n');
const neutral = workspace.replace(workspaceDirective,
  "This project spans several folders. Follow each repository's version-control instructions. When committing, commit separately in each repository.");
const optional = visuals.replace('Answer data with a trend or comparison with a chart and show', 'Show');
const orchestration = 't3_code_orchestration_03';
const policy = (requireCharts, browserRouting = false) => createPolicy(version, undefined, { browserRouting }, { requireCharts });

test('chart setting defaults on and accepts only booleans for each adapter', () => {
  for (const [provider, { key }] of Object.entries(PROVIDERS)) {
    const config = { [key]: '/bin/example' };
    assert.equal(normalizeConfig(config, provider).requireCharts, true);
    for (const requireCharts of [true, false]) {
      assert.equal(normalizeConfig({ ...config, requireCharts }, provider).requireCharts, requireCharts);
    }
    for (const requireCharts of [0, 'false', null, {}, []]) {
      assert.throws(() => normalizeConfig({ ...config, requireCharts }, provider), /invalid_require_charts/);
    }
  }
});

test('chart opt-out changes only the requirement and is independent of browser routing', () => {
  for (const browser of [true, false]) for (const setting of [undefined, true, false]) {
    const p = policy(setting, browser);
    const result = p.rewriteContext(orchestration, visuals);
    const expected = setting === false ? optional : visuals;
    assert.equal(result.split('\n')[2], expected.split('\n')[2]);
    assert.equal(result.includes(BROWSER_ROUTING_GUIDANCE), browser);
    if (!browser) assert.equal(result, expected);
    assert.equal(p.rewriteContext(orchestration, result), result);
    const check = proxyCheckResult(p.diagnostics(), { tools: [] });
    assert.equal(check.structuredContent.requireCharts, setting !== false);
    assert.equal(check.structuredContent.compatibilityChecks.length, 10);
  }
});

test('earlier chart variants retain explicit visual requests and separate flow guidance', () => {
  for (const name of ['0.1.3', '3991', '5611']) {
    const section = capture('guidance-' + name).sections[2];
    const result = policy(false).rewriteContext(orchestration, section);
    assert.doesNotMatch(result, /trends, comparisons|trend or comparison/);
    assert.ok(result.endsWith(section.slice(section.indexOf('any visual the user asks for'))));
    assert.equal(result.includes('flows as a chart or diagram'), name === '0.1.3');
  }
});

test('Codex rewrites trusted workspace and visual entries and tagged developer reinjection only', () => {
  const p = policy(false);
  for (const ending of ['\n', '\r\n']) {
    for (const [key, input, output] of [['t3_code_workspace', workspace, neutral], [orchestration, visuals, optional]]) {
      const value = input.replaceAll('\n', ending);
      const expected = output.replaceAll('\n', ending);
      const turn = { method: 'turn/start', params: { additionalContext: {
        [key]: { kind: 'application', value, extra: 1 }, other: { kind: 'application', value },
      }, input: [{ type: 'text', text: value }] } };
      const copy = structuredClone(turn);
      copy.params.additionalContext[key].value = expected;
      assert.deepEqual(p.rewriteDeveloperContext(structuredClone(turn)), copy);
      assert.deepEqual(p.rewriteDeveloperContext(structuredClone(copy)), copy);
      turn.params.additionalContext[key].kind = 'untrusted';
      assert.deepEqual(p.rewriteDeveloperContext(structuredClone(turn)), turn);
      const tagged = text => `<${key}>${text}</${key}>`;
      const inject = { method: 'thread/inject_items', params: { items: ['developer', 'user'].map(role => ({
        type: 'message', role, content: [{ type: 'input_text', text: tagged(value) }, { type: 'input_text', text: value }],
      })) } };
      const wanted = structuredClone(inject);
      wanted.params.items[0].content[0].text = tagged(expected);
      assert.deepEqual(p.rewriteDeveloperContext(inject), wanted);
    }
  }
});

test('unfamiliar guidance uses local wording and malformed workspace blocks are withheld', () => {
  const p = policy(false);
  assert.equal(p.rewriteContext('t3_code_workspace', workspace.replace('Each Git', 'Each local Git')), neutral);
  for (const value of [workspace.slice(0, -1), 'notes\n' + workspace]) {
    assert.equal(p.rewriteContext('t3_code_workspace', value), '');
  }
  const changed = visuals.replace('never `html_render`.', 'never `html_render`. New rule.');
  assert.equal(p.rewriteContext(orchestration, changed), optional);
  assert.equal(p.rewriteContext(orchestration, workspace), optional);
  assert.doesNotMatch(p.rewriteContext('t3_code_runtime', visuals), /Visuals and preview/);
  const unsupported = createPolicy('0.1.16', undefined, {}, { requireCharts: false });
  assert.equal(unsupported.rewriteContext(orchestration, visuals).split('\n')[2], optional.split('\n')[2]);
  assert.equal(unsupported.rewriteContext('t3_code_workspace', workspace), neutral);
});

test('Claude excludes mixed workspace and launch text while applying local chart settings', () => {
  const { appendSystemPrompt } = capture('claude-guidance-5611');
  const suffix = '\n\n' + visuals + '\n' + workspace;
  const input = appendSystemPrompt.replace('\n\n## T3 Code orchestration', '\n\n' + workspace + '\n\n## T3 Code orchestration');
  const result = rewriteClaudeAppend(input + suffix, createClaudePolicy({}, undefined, { requireCharts: false }));
  assert.doesNotMatch(result, /workspace_folders|main tree/);
  assert.ok(result.includes(optional.split('\n')[2]));
  assert.equal(result, rewriteClaudeAppend(appendSystemPrompt, createClaudePolicy({}, undefined, { requireCharts: false })));
});

test('Antigravity changes the leading instructions and final runtime, preserving user and attachment text', () => {
  const r = createAntigravityRewriter({ requireCharts: false });
  const send = (id, method, params) => r.rewriteInput({ jsonrpc: '2.0', id, method, params });
  send(1, 'initialize', { clientInfo: { name: 't3-code', version } });
  r.rewriteOutput({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
  send(2, 'session/new', { mcpServers: [] });
  r.rewriteOutput({ jsonrpc: '2.0', id: 2, result: { sessionId: 's' } });
  const user = visuals + '\n' + workspace;
  const input = capture('antigravity-guidance-5611').instructionDefault.replace('USER_SENTINEL', user);
  const runtime = "<runtime_info>In case you're asked: you are running in T3 Code through the Antigravity harness.</runtime_info>\n\n";
  const prompt = [input, user, runtime + workspace].map(text => ({ type: 'text', text }));
  send(3, 'session/prompt', { sessionId: 's', prompt });
  assert.ok(prompt[0].text.includes(optional.split('\n')[2]));
  assert.ok(prompt[0].text.endsWith(user + '\n</user_request>'));
  assert.equal(prompt[1].text, user);
  assert.ok(prompt[2].text.startsWith(runtime.split('</runtime_info>')[0]));
  assert.ok(prompt[2].text.endsWith('</runtime_info>\n\n' + neutral));
  assert.equal(r.diagnostics().upstreamGuidance.runtimeInfo, 'changed');
});
