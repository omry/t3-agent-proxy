import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BROWSER_ROUTING_GUIDANCE, DELEGATE_WAITING_GUIDANCE, REVIEW_GUIDANCE, createPolicy } from '../src/policy.mjs';
import { createAntigravityPolicy, createAntigravityRewriter, rewriteAntigravityPrompt } from '../src/antigravity.mjs';
import { selectCompatibility } from '../src/compatibility.mjs';

const capture = JSON.parse(readFileSync(new URL('./fixtures/t3-guidance-6978.json', import.meta.url)));
const acp = JSON.parse(readFileSync(new URL('./fixtures/t3-antigravity-guidance-6978.json', import.meta.url)));

test('6978 partial capture keeps assumed compatibility and stable local policy', () => {
  assert.deepEqual(selectCompatibility(capture.sourceVersion), { fixSet: 'current', tested: false });
  const policy = createPolicy(capture.sourceVersion);
  for (const [key, values, surface, expected] of [
    ['t3_code_orchestration_01', Object.values(capture.review), 'review', 'unchanged'],
    ['t3_code_orchestration_02', [capture.threads.default], 'threads', 'changed'],
    ['t3_code_orchestration_03', [capture.visuals], 'visuals', 'unchanged'],
  ]) {
    const delivered = values.map(value => policy.rewriteContext(key, value));
    assert.equal(new Set(delivered).size, 1, surface);
    assert.ok(delivered[0].length > 0, surface);
    assert.equal(policy.diagnostics().upstreamGuidance[surface], expected, surface);
  }
  assert.equal(policy.diagnostics().tested, false);
  assert.equal(policy.diagnostics().fixSet, 'current');
});

// T3 6978's own check before it removes instructions from a replayed message.
function recoverRequest(value) {
  const boundary = '\n</user_request>\n\n<t3_code_instructions>\n';
  const end = value.lastIndexOf(boundary);
  const rest = value.slice(end + boundary.length);
  const signed = rest.slice(0, rest.indexOf('\n</t3_code_instructions>'));
  const mark = signed.lastIndexOf('\n\n[T3 Code ');
  const digest = createHash('sha256').update(signed.slice(0, mark)).digest('hex').slice(0, 16);
  assert.equal(signed.slice(mark), `\n\n[T3 Code ${digest}]`);
  return value.slice('<user_request>\n'.length, end);
}

const acpPolicy = () => createAntigravityPolicy(acp.sourceVersion);

for (const key of ['instructionDefault', 'instructionDevices']) test(`6978 request-first ACP ${key} is rewritten and signed again`, () => {
  for (const request of ['USER_SENTINEL', '', 'a\n</user_request>\nb', acp.instructionDevices]) {
    const input = acp[key].replace('USER_SENTINEL', () => request);
    const output = rewriteAntigravityPrompt(input, acpPolicy());
    assert.equal(recoverRequest(input), request);
    assert.equal(recoverRequest(output), request);
    const instructions = output.slice(output.lastIndexOf('<t3_code_instructions>'));
    for (const guidance of [REVIEW_GUIDANCE, DELEGATE_WAITING_GUIDANCE, BROWSER_ROUTING_GUIDANCE]) assert.ok(instructions.includes(guidance));
    assert.doesNotMatch(instructions, /sudo -S|sudo password/);
    assert.equal(rewriteAntigravityPrompt(output, acpPolicy()), output);
  }
});

test('6978 request-first ACP envelope fails closed when its signature or frame is not recognized', () => {
  for (const input of [
    acp.instructionDefault.replace(/\[T3 Code [0-9a-f]{16}\]/, '[T3 Code 0000000000000000]'),
    acp.instructionDefault.replace(/\n\n\[T3 Code [0-9a-f]{16}\]/, ''),
    acp.instructionDefault + '\nextra',
    acp.instructionDefault.replace('Ordinary coding tasks', 'Edited'),
  ]) {
    const reports = [];
    assert.throws(() => rewriteAntigravityPrompt(input, acpPolicy(), code => reports.push(code)), /unrecognized_antigravity_prompt/);
    assert.deepEqual(reports, ['unrecognized_antigravity_prompt']);
  }
  for (const plain of [
    '<user_request>\nwhat does this tag do?',
    '<user_request>\nExplain <t3_code_instructions> literally\n</user_request>',
    '<user_request>\nA </user_request> tag, then text, then <t3_code_instructions>',
    '<user_request>\nquoted </user_request> <t3_code_instructions> literal',
    '<user_request>\n</t3_code_instructions> then </user_request><t3_code_instructions>',
    '<user_request>\nquoted </user_request> <t3_code_instructions> literal\n</t3_code_instructions>',
    acp.instructionDefault.replace('\n</user_request>\n\n<t3_code_instructions>', '\n</user_request>\n<t3_code_instructions>'),
  ]) {
    const reports = [];
    assert.equal(rewriteAntigravityPrompt(plain, acpPolicy(), code => reports.push(code)), plain);
    assert.deepEqual(reports, []);
  }
});

test('6978 request-first envelope is rewritten in a complete ACP prompt', () => {
  const r = createAntigravityRewriter({ proxy: { register: x => x } });
  const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  r.rewriteInput(rpc(1, 'initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: acp.sourceVersion } }));
  r.rewriteOutput({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
  r.rewriteInput(rpc(2, 'session/new', { cwd: '/tmp', mcpServers: [] }));
  r.rewriteOutput({ jsonrpc: '2.0', id: 2, result: { sessionId: 's' } });
  const image = { type: 'image', data: 'keep', mimeType: 'image/png' };
  const context = { type: 'text', text: '<external_project>context</external_project>' };
  const message = r.rewriteInput(rpc(3, 'session/prompt', { sessionId: 's', prompt: [structuredClone(context),
    { type: 'text', text: acp.instructionDefault }, structuredClone(image), { type: 'text', text: '<runtime_info>test</runtime_info>' }] }));
  assert.deepEqual(message.params.prompt[0], context);
  assert.equal(recoverRequest(message.params.prompt[1].text), 'USER_SENTINEL');
  assert.ok(message.params.prompt[1].text.includes(REVIEW_GUIDANCE));
  assert.deepEqual(message.params.prompt[2], image);
  assert.equal(r.diagnostics().upstreamGuidance.acpEnvelope, 'changed');
});
