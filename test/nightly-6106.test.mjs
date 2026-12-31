import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy, ENVIRONMENT_ROUTING_GUIDANCE, PR_WAITING_GUIDANCE, PR_TOOL_ROUTING_GUIDANCE } from '../src/policy.mjs';
import { PR_LINK_EXCEPTIONS } from '../src/instructions.mjs';
import { createClaudePolicy } from '../src/claude.mjs';
import { createAntigravityPolicy } from '../src/antigravity.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t3-guidance-6106.json', import.meta.url)));
const version = fixture.sourceVersion.slice(1);
test('6106 thread variants and send description affect only the review report', () => {
  function observe(threads, description) {
    const policy = createPolicy(version);
    const text = policy.rewriteContext('t3_code_orchestration_02', threads);
    const tool = { name: 't3_thread_send', description };
    policy.rewriteToolsList({ result: { tools: [tool] } });
    return { delivered: { text, tool }, upstream: policy.diagnostics().upstreamGuidance };
  }
  const plain = observe(fixture.threads, fixture.t3_thread_send);
  const themed = observe(fixture.threadsWithTheme, fixture.t3_thread_send);
  const changed = observe('other thread guidance', 'other send guidance');
  assert.deepEqual(plain.upstream, { threads: 'unchanged', 'tool.t3_thread_send': 'unchanged' });
  assert.deepEqual(themed, plain);
  assert.deepEqual(changed.upstream, { threads: 'changed', 'tool.t3_thread_send': 'changed' });
  assert.deepEqual(changed.delivered, plain.delivered);
  assert.match(plain.delivered.tool.description, /readOnly.*message its parent/);
  assert.equal(plain.delivered.tool.description.includes('any thread'), false);
});

const source = fixture.pullRequestInstructions;
const routing = 'When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.';
const adapters = {
  codex: overrides => createPolicy(version, undefined, overrides),
  claude: createClaudePolicy,
  antigravity: overrides => createAntigravityPolicy(version, overrides),
};

for (const [adapter, makePolicy] of Object.entries(adapters)) {
  for (const prWaiting of [false, true]) for (const prToolRouting of [false, true]) {
    test(`6106 ${adapter} PR waiting=${prWaiting} and tool routing=${prToolRouting}`, () => {
      const policy = makePolicy({ prWaiting, prToolRouting });
      const output = policy.rewriteContext('t3_code_runtime', source);
      assert.equal(output.includes(PR_WAITING_GUIDANCE), prWaiting);
      assert.equal(output.includes('Call watch_pull_request when asked'), !prWaiting);
      assert.equal(output.includes('For PR waits, no sleep'), !prWaiting);
      assert.equal(output.includes(PR_TOOL_ROUTING_GUIDANCE), prToolRouting);
      assert.equal(output.includes(routing), !prToolRouting);
      assert.ok(output.includes(source.split(' Call watch_pull_request')[0]));
      assert.ok(output.endsWith(source.slice(source.indexOf('\nIf available, call link_issue'))));
      assert.ok(output.includes('Delegated children never watch'));
      assert.ok(output.includes('Before handback, call unwatch_pull_request'));
      assert.ok(output.includes(PR_LINK_EXCEPTIONS));
      if (!prWaiting) assert.equal(output.slice(output.indexOf('<pull_request_linking>')).replace(PR_LINK_EXCEPTIONS, ''), prToolRouting ? source.replace(routing, PR_TOOL_ROUTING_GUIDANCE) : source);
      assert.equal(policy.rewriteContext('t3_code_runtime', output), output);
      assert.equal(policy.diagnostics().tested, false);
    });
  }

  test(`6106 ${adapter} replaces unfamiliar PR and machine rules`, () => {
    const policy = makePolicy({});
    for (const phrase of [routing, 'If available, call link_issue', 'Links and watches persist across pushes.']) {
      const changed = source.replace(phrase, 'changed rule');
      assert.equal(policy.rewriteContext('t3_code_runtime', changed), policy.rewriteContext('t3_code_runtime', source));
    }
    const context = fixture.environmentContext;
    const key = 't3_code_orchestration_02';
    const changed = context.replace('Another machine:', 'Other machine:');
    assert.ok(policy.rewriteContext(key, changed).includes(ENVIRONMENT_ROUTING_GUIDANCE));
    assert.ok(policy.rewriteContext(key, context).includes(ENVIRONMENT_ROUTING_GUIDANCE));
  });
}
