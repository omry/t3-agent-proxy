import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy, PR_WAITING_GUIDANCE, PR_TOOL_ROUTING_GUIDANCE } from '../src/policy.mjs';
import { createClaudePolicy } from '../src/claude.mjs';
import { createAntigravityPolicy } from '../src/antigravity.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t3-pr-guidance-5851.json', import.meta.url)));
const version = fixture.sourceVersion.slice(1);
const source = fixture.pullRequestInstructions;
const originalRouting = 'For PRs and their checks, prefer pull_request_* tools, ci_logs and ci_rerun over forge CLIs; if the user asks for a CLI, use it. pull_request_create links for you.';
const prefix = '<runtime_info>In case you\'re asked: you are running in T3 Code through the Codex harness, as model-1 with high reasoning effort. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code\'s files viewer.</runtime_info>\n\n';
const adapters = {
  codex: (overrides, report) => createPolicy(version, report, overrides),
  claude: createClaudePolicy,
  antigravity: (overrides, report) => createAntigravityPolicy(version, overrides, report),
};

for (const [adapter, makePolicy] of Object.entries(adapters)) {
  for (const prWaiting of [false, true]) for (const prToolRouting of [false, true]) {
    test(`5851 ${adapter}: independent PR waiting=${prWaiting} and tool routing=${prToolRouting}`, () => {
      const events = [];
      const policy = makePolicy({ prWaiting, prToolRouting }, event => events.push(event));
      const output = policy.rewriteContext('t3_code_runtime', prefix + source);
      assert.equal(output.includes(PR_WAITING_GUIDANCE), prWaiting);
      assert.equal(output.includes('Call watch_pull_request when asked'), !prWaiting);
      assert.equal(output.includes('For PR waits, no sleep'), !prWaiting);
      assert.equal(output.includes(PR_TOOL_ROUTING_GUIDANCE), prToolRouting);
      assert.equal(output.includes(originalRouting), !prToolRouting);
      assert.ok(output.startsWith(prefix + source.split(' Call watch_pull_request')[0]));
      assert.ok(output.endsWith(source.slice(source.indexOf('\nIf available, call link_issue'))));
      for (const preserved of ['Finish any needed branch update and push first',
        'Delegated children never watch', 'Before handback, call unwatch_pull_request',
        'pull_request_create links for you.']) assert.ok(output.includes(preserved));
      if (!prWaiting) assert.equal(output, prefix + (prToolRouting
        ? source.replace(originalRouting, PR_TOOL_ROUTING_GUIDANCE) : source));
      assert.ok(Buffer.byteLength(output) <= 4000);
      assert.equal(policy.rewriteContext('t3_code_runtime', output), output);
      assert.ok(!events.includes('unrecognized_pr_wait_guidance'));
      assert.ok(!events.includes('unrecognized_pr_tool_routing_guidance'));
    });
  }

  test(`5851 ${adapter}: changed PR blocks use the local policy`, () => {
    for (const changed of [source.replace('Links and watches persist across pushes.', 'private changed linking rule'),
      source.replace('if the user asks for a CLI, use it.', 'private changed routing rule'),
      source.replace('If available, call link_issue', 'private changed issue rule')]) {
      const events = [];
      const policy = makePolicy({}, event => events.push(event));
      assert.equal(policy.rewriteContext('t3_code_runtime', changed), policy.rewriteContext('t3_code_runtime', source));
      assert.ok(events.includes('unrecognized_pr_wait_guidance'));
      assert.ok(events.includes('unrecognized_pr_tool_routing_guidance'));
      assert.ok(!events.join(' ').includes('private changed'));
    }
  });
}

test('5851 Codex rewrites only trusted runtime context and tagged developer reinjection', () => {
  const policy = createPolicy(version);
  const message = { method: 'turn/start', params: {
    additionalContext: {
      t3_code_runtime: { kind: 'application', value: prefix + source },
      other: { kind: 'application', value: source },
      t3_code_untrusted: { kind: 'untrusted', value: source },
    }, input: [{ type: 'text', text: source }],
  } };
  const before = structuredClone(message);
  policy.rewriteDeveloperContext(message);
  const output = message.params.additionalContext.t3_code_runtime.value;
  assert.ok(output.includes(PR_WAITING_GUIDANCE));
  assert.ok(output.includes(PR_TOOL_ROUTING_GUIDANCE));
  before.params.additionalContext.t3_code_runtime.value = output;
  assert.deepEqual(message, before);
  assert.deepEqual(policy.rewriteDeveloperContext(structuredClone(message)), message);

  const tagged = `<t3_code_runtime>${prefix + source}</t3_code_runtime>`;
  const injection = { method: 'thread/inject_items', params: { items: [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: tagged }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: tagged }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: prefix + source }] },
  ] } };
  policy.rewriteDeveloperContext(injection);
  assert.equal(injection.params.items[0].content[0].text, `<t3_code_runtime>${output}</t3_code_runtime>`);
  assert.equal(injection.params.items[1].content[0].text, tagged);
  assert.equal(injection.params.items[2].content[0].text, prefix + source);
});

test('5851 partial capture uses local policy without claiming version coverage', () => {
  const nightly = createPolicy(version);
  assert.equal(nightly.diagnostics().tested, false);
  assert.equal(createPolicy('0.1.15').rewriteContext('t3_code_runtime', source), nightly.rewriteContext('t3_code_runtime', source));
});
