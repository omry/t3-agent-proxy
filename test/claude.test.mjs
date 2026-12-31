import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, writeFile, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createClaudePolicy, rewriteClaudeAppend, rewriteClaudeArgs, createClaudeRewriter, isClaudeSdkInvocation } from '../src/claude.mjs';
import { REVIEW_GUIDANCE, DELEGATE_WAITING_GUIDANCE, BROWSER_ROUTING_GUIDANCE, PR_WAITING_GUIDANCE, WORKFLOW_WAITING_NEXT } from '../src/policy.mjs';
import { DEFAULT_OVERRIDES, normalizeConfig, resolveConfigFile, loadConfig, writeConfig } from '../src/config.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';

// Keep the shared folder list of the machine out of these tests.
const NO_FOLDERS = { T3_AGENT_PROXY_FOLDERS: '/nonexistent/t3-agent-proxy/folders.json' };
const CLAUDE_DEVICE_TOOL_SEARCH = 'Load them with ToolSearch';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t3-claude-guidance-5611.json', import.meta.url)));
const codexFixture = JSON.parse(readFileSync(new URL('./fixtures/t3-guidance-5611.json', import.meta.url)));
const binary = fileURLToPath(new URL('../bin/t3-claude-proxy.mjs', import.meta.url));
const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const sdkArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print'];
const init = value => ({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize', appendSystemPrompt: value } });

for (const devices of [false, true]) test(`Claude replaces the entire SDK append; devices=${devices}`, () => {
  const policy = createClaudePolicy();
  const original = devices ? fixture.appendSystemPromptWithDevices : fixture.appendSystemPrompt;
  const result = rewriteClaudeAppend(original, policy);
  assert.equal(policy.diagnostics().upstreamGuidance.claudeAppend, 'unchanged');
  for (const required of [REVIEW_GUIDANCE, DELEGATE_WAITING_GUIDANCE, BROWSER_ROUTING_GUIDANCE, PR_WAITING_GUIDANCE,
    fixture.sendToUser]) assert.ok(result.includes(required), required);
  assert.match(result, /call `t3_background_wait` with `taskIds: \["<id>"\]` before ending your turn/);
  assert.match(result, /If only the user can unblock it, for example by signing in, add `needsUserAction: true`/);
  assert.match(result, /Do not mark work you leave running, or PRs\. Load deferred tools with ToolSearch first\./);
  assert.doesNotMatch(result, /sudo -S|sudo password|These rules override memory/);
  assert.ok(result.includes(CLAUDE_DEVICE_TOOL_SEARCH));
  assert.match(result, /only if the corresponding T3 tools are available/);
  assert.equal(rewriteClaudeAppend(result, policy), result);
  const baseline = rewriteClaudeAppend(fixture.appendSystemPrompt, policy);
  for (const input of ['private rule', 'private rule' + original, original + '\n\nprivate rule',
    original.replace('Text you write before a tool call', 'private rule'),
    original.replace('Claude Code harness.', 'private rule'),
    fixture.appendSystemPromptWithDevices.replace('When a task needs an iOS', 'private rule')]) {
    const changed = createClaudePolicy();
    assert.equal(rewriteClaudeAppend(input, changed), baseline);
    assert.equal(changed.diagnostics().upstreamGuidance.claudeAppend, 'changed');
    assert.doesNotMatch(JSON.stringify(changed.diagnostics()), /private rule/);
  }
});

test('Claude append comparison treats complete workspace frames as unassessed metadata', () => {
  const base = fixture.appendSystemPrompt;
  const section = '## T3 Code orchestration';
  const insertWorkspace = (value, directory, heading = section, newline = '\n') => {
    const marker = `${newline}${newline}${heading}`;
    const frame = [
      '<workspace_folders>',
      '- Your working directory: /work/main',
      `- shared (folder): ${directory}`,
      '</workspace_folders>',
    ].join(newline);
    assert.ok(value.includes(marker));
    return value.replace(marker, `${newline}${newline}${frame}${newline}${newline}${heading}`);
  };
  const workspaceOnly = '<workspace_folders>\n- shared (folder): /private/workspace\n</workspace_folders>';
  const expected = rewriteClaudeAppend(base, createClaudePolicy());
  const withOneFrame = insertWorkspace(base, '/private/workspace');
  const withSeveralFrames = insertWorkspace(
    insertWorkspace(base, '/private/first'), '/private/second', '### Visuals and preview',
  );
  const crlf = insertWorkspace(base.replaceAll('\n', '\r\n'), '/private/crlf', section, '\r\n');
  const prepended = '<workspace_folders>\nprivate workspace prose\n</workspace_folders>\n\n' + base;
  const appended = base + '\n\n<workspace_folders>\nprivate workspace prose\n</workspace_folders>';

  for (const input of [withOneFrame, withSeveralFrames, crlf, prepended, appended, workspaceOnly]) {
    const policy = createClaudePolicy();
    assert.equal(rewriteClaudeAppend(input, policy), expected);
    const comparison = proxyCheckResult(policy.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
    assert.equal(comparison.status, 'unknown');
    assert.deepEqual(comparison.changed, []);
    assert.deepEqual(comparison.unknown, ['claudeAppend']);
    assert.ok(comparison.unassessedMetadata.includes('workspace'));
    assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /private\/(?:workspace|first|second|crlf)/);
    const drift = proxyCheckResult(policy.diagnostics(), { tools: [] }).structuredContent.guidelineDrift;
    assert.equal(drift.surfaces.filter(surface => surface.includes('claudeAppend')).length, 0);
  }

  const changedText = base.replace('Ordinary coding tasks need no T3 tools.', 'Ordinary coding tasks need T3 tools.');
  assert.notEqual(changedText, base);
  const mixed = insertWorkspace(changedText, '/private/mixed');
  const changedPolicy = createClaudePolicy();
  assert.equal(rewriteClaudeAppend(mixed, changedPolicy), expected);
  const mixedComparison = proxyCheckResult(changedPolicy.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
  assert.equal(mixedComparison.status, 'changed');
  assert.deepEqual(mixedComparison.changed, ['claudeAppend']);
  assert.ok(mixedComparison.unassessedMetadata.includes('workspace'));
  assert.ok(proxyCheckResult(changedPolicy.diagnostics(), { tools: [] }).structuredContent.guidelineDrift.surfaces
    .some(surface => surface.includes('claudeAppend')));

  const changedRuntime = insertWorkspace(base.replace('Link every other file', 'Link no files'), '/private/runtime');
  const runtimePolicy = createClaudePolicy();
  assert.equal(rewriteClaudeAppend(changedRuntime, runtimePolicy), expected);
  const runtimeComparison = proxyCheckResult(runtimePolicy.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
  assert.equal(runtimeComparison.status, 'changed');
  assert.deepEqual(runtimeComparison.changed, ['claudeAppend']);
  assert.ok(runtimeComparison.unassessedMetadata.includes('workspace'));

  const malformedClose = insertWorkspace(base, '/private/malformed')
    .replace('</workspace_folders>', '</workspace_folders broken>');
  const malformedPolicy = createClaudePolicy();
  rewriteClaudeAppend(malformedClose, malformedPolicy);
  const malformedComparison = proxyCheckResult(malformedPolicy.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
  assert.equal(malformedComparison.status, 'changed');
  assert.deepEqual(malformedComparison.changed, ['claudeAppend']);
  assert.deepEqual(malformedComparison.unassessedMetadata, []);
});

test('disabled overrides still deliver local standard instructions for the full Claude append', () => {
  const policy = createClaudePolicy(Object.fromEntries(Object.keys(DEFAULT_OVERRIDES).map(key => [key, false])));
  const standard = rewriteClaudeAppend(fixture.appendSystemPromptWithDevices, policy);
  const changed = rewriteClaudeAppend('new upstream wording', policy);
  assert.equal(changed, rewriteClaudeAppend(fixture.appendSystemPrompt, policy));
  assert.equal(changed, standard);
  assert.ok(standard.includes(codexFixture.originalReviewText));
  assert.ok(standard.includes(CLAUDE_DEVICE_TOOL_SEARCH));
  assert.doesNotMatch(standard, /new upstream wording/);
});

test('Claude browser-only SubagentStart registration does not imply device access', () => {
  const policy = createClaudePolicy();
  const r = createClaudeRewriter(policy, { register: x => x });
  const first = init(fixture.appendSystemPrompt + '\n## T3 Code browser\nunknown browser text');
  first.request.hooks = { SubagentStart: [{ hookCallbackIds: ['browser'] }] };
  r.rewriteInput(first);
  assert.doesNotMatch(first.request.appendSystemPrompt, /unknown browser text/);
  r.rewriteOutput({ type: 'control_request', request_id: 'browser-hook', request: { subtype: 'hook_callback',
    callback_id: 'browser', input: { hook_event_name: 'SubagentStart' } } });
  const hook = { hookEventName: 'SubagentStart', additionalContext: '## T3 Code browser\nunknown browser text' };
  r.rewriteInput({ type: 'control_response', response: { subtype: 'success', request_id: 'browser-hook',
    response: { hookSpecificOutput: hook } } });
  assert.equal(hook.additionalContext, createClaudePolicy().claudeHook(fixture.devices));
  assert.match(hook.additionalContext, /only if the corresponding T3 tools are available/);
  assert.equal(policy.diagnostics().upstreamGuidance.claudeHook, 'changed');
  assert.doesNotMatch(JSON.stringify(policy.diagnostics()), /unknown browser text/);
});

test('Claude rewrites initialize only; user, assistant and custom system prompts stay intact', () => {
  const r = createClaudeRewriter(createClaudePolicy(), { register: x => x });
  const message = init(fixture.appendSystemPrompt);
  message.request.systemPrompt = [fixture.appendSystemPrompt];
  message.request.agents = { own: { prompt: fixture.appendSystemPrompt } };
  r.rewriteInput(message);
  assert.ok(message.request.appendSystemPrompt.includes(REVIEW_GUIDANCE));
  assert.deepEqual(message.request.systemPrompt, [fixture.appendSystemPrompt]);
  assert.equal(message.request.agents.own.prompt, fixture.appendSystemPrompt);
  for (const type of ['user', 'assistant', 'system']) {
    const value = { type, message: { content: fixture.appendSystemPrompt } };
    const before = structuredClone(value);
    assert.deepEqual(r.rewriteInput(value), before);
    assert.deepEqual(r.rewriteOutput(value), before);
  }
});

test('Claude routes only named T3 HTTP servers, preserving auth and unrelated settings', async t => {
  const config = { mcpServers: {
    't3-code': { type: 'http', url: 'http://upstream/mcp', headers: { Authorization: 'test-only' }, timeout: 3900000 },
    't3-code-direct': { type: 'http', url: 'http://upstream/direct', tools: ['delegate_task'] },
    other: { type: 'stdio', command: 'other', args: ['keep'] },
  } };
  const proxy = { register: url => 'http://proxy/'+new URL(url).pathname.slice(1) };
  for (const inline of [false, true]) {
    const args = [...sdkArgs, ...(inline ? ['--mcp-config='+JSON.stringify(config)] : ['--mcp-config', JSON.stringify(config)])];
    const result = await rewriteClaudeArgs(args, proxy);
    const transformed = JSON.parse(inline ? result.at(-1).slice('--mcp-config='.length) : result.at(-1));
    const expected = structuredClone(config);
    expected.mcpServers['t3-code'].url = 'http://proxy/mcp';
    expected.mcpServers['t3-code-direct'].url = 'http://proxy/direct';
    assert.deepEqual(transformed, expected);
    assert.equal(args.at(-1).includes('http://proxy'), false);
  }
  const root = await mkdtemp(path.join(tmpdir(), 'claude-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'mcp.json');
  const raw = JSON.stringify(config, null, 2);
  await writeFile(filename, raw);
  const result = await rewriteClaudeArgs(['--mcp-config', filename], proxy);
  assert.equal(JSON.parse(result[1]).mcpServers['t3-code'].url, 'http://proxy/mcp');
  assert.equal(await readFile(filename, 'utf8'), raw);
  await assert.rejects(rewriteClaudeArgs(['--mcp-config', JSON.stringify({ mcpServers: { 't3-code': { type: 'stdio', command: 'bad' } } })], proxy), /unsupported_t3_mcp_config/);
});

test('Claude handles MCP reconnection messages without touching unrelated requests', () => {
  const r = createClaudeRewriter(createClaudePolicy(), { register: url => 'http://proxy/'+new URL(url).pathname.slice(1) });
  r.rewriteInput(init(fixture.appendSystemPrompt));
  const message = { type: 'control_request', request_id: 'set', request: { subtype: 'mcp_set_servers', servers: {
    't3-code': { type: 'http', url: 'http://upstream/mcp', headers: { Authorization: 'test-only' } },
  } } };
  r.rewriteInput(message);
  assert.equal(message.request.servers['t3-code'].url, 'http://proxy/mcp');
});

test('only correlated SubagentStart device-hook responses are rewritten', () => {
  const r = createClaudeRewriter(createClaudePolicy(), { register: x => x });
  const start = init(fixture.appendSystemPromptWithDevices);
  start.request.hooks = { SubagentStart: [{ hookCallbackIds: ['device-hook'] }] };
  r.rewriteInput(start);
  const response = id => ({ type: 'control_response', response: { subtype: 'success', request_id: id,
    response: { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: fixture.devices } } } });
  const uncorrelated = response('unrelated');
  r.rewriteInput(uncorrelated);
  assert.equal(uncorrelated.response.response.hookSpecificOutput.additionalContext, fixture.devices);
  r.rewriteOutput({ type: 'control_request', request_id: 'hook-request', request: { subtype: 'hook_callback',
    callback_id: 'device-hook', input: { hook_event_name: 'SubagentStart' } } });
  const known = response('hook-request');
  r.rewriteInput(known);
  assert.ok(known.response.response.hookSpecificOutput.additionalContext.includes("Follow the user's selected workflow"));
  const replay = response('hook-request');
  r.rewriteInput(replay);
  assert.equal(replay.response.response.hookSpecificOutput.additionalContext, fixture.devices);
});

test('Claude SDK detection keeps CLI, ACP and version probes as passthrough', () => {
  assert.equal(isClaudeSdkInvocation(sdkArgs), true);
  assert.equal(isClaudeSdkInvocation(['--input-format=stream-json', '--output-format=stream-json']), true);
  for (const args of [[], ['--version'], ['--acp'], ['--print', 'hello'], [...sdkArgs, '--help']]) assert.equal(isClaudeSdkInvocation(args), false);
});

test('Claude configuration is separate, requires no Codex executable, and rejects Codex roots', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'claude-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configFile = path.join(root, 'claude.json');
  assert.equal(resolveConfigFile({ provider: 'claude', env: { HOME: root } }), path.join(root, '.config/t3-claude-proxy/config.json'));
  assert.throws(() => normalizeConfig({ realCodex: fake }, 'claude'), /absolute_real_claude_required/);
  assert.throws(() => normalizeConfig({ realClaude: fake, additionalWritableRoots: ['/tmp'] }, 'claude'), /claude_writable_roots_unsupported/);
  await writeConfig(configFile, { realClaude: fake, overrides: { reviewWorkflow: false } }, { provider: 'claude' });
  const result = await loadConfig({ configFile, provider: 'claude', env: NO_FOLDERS });
  assert.equal(result.realClaude, fake);
  assert.equal(result.overrides.reviewWorkflow, false);
  assert.equal('realCodex' in result, false);
  assert.equal((await stat(configFile)).mode & 0o777, 0o600);
});

test('Claude diagnostics disclose unavailable T3 version and preserve manual evidence requirements', () => {
  const report = proxyCheckResult(createClaudePolicy().diagnostics(), { tools: [] });
  assert.equal(report.structuredContent.t3Version, null);
  assert.equal(report.structuredContent.compatibility, 'content-guarded');
  assert.match(report.structuredContent.checklist, /compatibility as content-guarded/);
  assert.equal(report.structuredContent.provider, 'claude');
  assert.equal(report.structuredContent.tested, false);
  assert.equal(report.structuredContent.delegateWaitingEvidence.status, 'unknown');
  assert.ok(report.content[0].text.includes('T3 version is unavailable'));
  assert.equal(report.content[0].text.includes('assumed compatible through the latest matching version range'), false);
});

test('Claude executable forwards SDK traffic, repairs authenticated MCP metadata, and keeps user input', { timeout: 10000 }, async t => {
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'test-only');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw); received.push(request);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [
      { name: 'task_status', description: codexFixture.task_status, inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { next: { const: "Completion wakes this thread, so end your turn. Do not wait on it or poll it." } } } },
    ] } }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); }));
  const config = { mcpServers: { 't3-code': { type: 'http', url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: { Authorization: 'test-only' } } } };
  const child = spawn(process.execPath, [binary, ...sdkArgs, '--mcp-config', JSON.stringify(config)], {
    env: { ...process.env, ...NO_FOLDERS, T3_CLAUDE_PROXY_REAL_CLAUDE: fake, T3_CLAUDE_PROXY_CONFIG: '/tmp/nonexistent-claude-test-config.json' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  let output = '', stderr = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const user = { type: 'user', message: { role: 'user', content: codexFixture.originalReviewText }, parent_tool_use_id: null, session_id: '' };
  child.stdin.end(JSON.stringify(init(fixture.appendSystemPrompt + '\n\nprivate launch suffix'))+'\n'+JSON.stringify(user)+'\n');
  assert.equal((await closed)[0], 0, stderr);
  const messages = output.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(messages[0].response.response.received.appendSystemPrompt.includes(REVIEW_GUIDANCE));
  assert.doesNotMatch(messages[0].response.response.received.appendSystemPrompt, /private launch suffix/);
  const result = JSON.parse(messages[1].result);
  assert.deepEqual(result.message, user);
  assert.ok(result.tools.result.tools[0].description.includes(DELEGATE_WAITING_GUIDANCE));
  assert.equal(result.tools.result.tools[0].outputSchema.properties.next.const, WORKFLOW_WAITING_NEXT);
  assert.equal(received.length, 1);
  assert.equal(stderr.includes('test-only'), false);
  assert.equal(stderr.includes('http://'), false);
});
