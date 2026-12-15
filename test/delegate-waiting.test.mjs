import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy, DELEGATE_WAITING_GUIDANCE, THREAD_WAIT_END_TURN, WORKFLOW_WAITING_NEXT } from '../src/policy.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t3-delegate-wait-guidance-4580.json', import.meta.url)));

for (const reviewWorkflow of [false, true]) {
  test(`observed delegate wait context and status guidance: reviewWorkflow=${reviewWorkflow}`, () => {
    const policy = createPolicy(fixture.sourceVersion.slice(1), () => {}, { reviewWorkflow });
    const message = { method: 'turn/start', params: { input: [{ type: 'text', text: fixture.context }], additionalContext: {
      t3_code_orchestration_01: { kind: 'application', value: fixture.context },
      t3_code_orchestration_99: { kind: 'untrusted', value: fixture.context },
    } } };
    const before = structuredClone(message);
    policy.rewriteDeveloperContext(message);
    const context = message.params.additionalContext.t3_code_orchestration_01.value;
    assert.equal(context.includes(DELEGATE_WAITING_GUIDANCE), reviewWorkflow);
    assert.equal(context.includes("Don't poll it"), !reviewWorkflow);
    assert.ok(context.includes('Stop a delegate run you replace or no longer need with `task_cancel`, never `t3_thread_interrupt` on a `childThreadId`.'));
    assert.deepEqual(message.params.input, before.params.input);
    assert.deepEqual(message.params.additionalContext.t3_code_orchestration_99, before.params.additionalContext.t3_code_orchestration_99);
    assert.equal(context, policy.rewriteContext('t3_code_orchestration_01', 'new'));
    const once = structuredClone(message); policy.rewriteDeveloperContext(message); assert.deepEqual(message, once);

    const tools = { result: { tools: [{ name: 'task_status', description: fixture.task_status,
      inputSchema: { type: 'object', properties: { taskId: { type: 'string' } } },
      outputSchema: { properties: { next: { const: 'Completion wakes this thread, so end your turn. Do not wait on it or poll it.' } } },
    }] } };
    const original = structuredClone(tools); policy.rewriteToolsList(tools);
    const tool = tools.result.tools[0];
    assert.equal(tool.description.includes(DELEGATE_WAITING_GUIDANCE), reviewWorkflow);
    assert.equal(tool.description.includes('Do not call it on a running task before its completion wakes you.'), !reviewWorkflow);
    assert.ok(tool.description.endsWith('Reading it marks it delivered.'));
    assert.deepEqual(tool.inputSchema, original.result.tools[0].inputSchema);
    assert.equal(tool.outputSchema.properties.next.const, reviewWorkflow ? WORKFLOW_WAITING_NEXT : 'Use the reported status and timeout facts. Apply the following only while the task is starting or running. Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.');
    if (!reviewWorkflow) assert.equal(tool.description, fixture.task_status);
    const toolsOnce = structuredClone(tools); policy.rewriteToolsList(tools); assert.deepEqual(tools, toolsOnce);

    const inject = { method: 'thread/inject_items', params: { items: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: `<t3_code_orchestration_01>${fixture.context}</t3_code_orchestration_01>` }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: fixture.context }] },
    ] } };
    policy.rewriteDeveloperContext(inject);
    assert.equal(inject.params.items[0].content[0].text, `<t3_code_orchestration_01>${context}</t3_code_orchestration_01>`);
    assert.equal(inject.params.items[1].content[0].text, fixture.context);
  });
}

test('unrecognized delegate-wait wording is replaced and reported without disclosing its text', () => {
  const events = [];
  const policy = createPolicy('0.1.10-nightly.20261112.4580', event => events.push(event));
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_01: { kind: 'application', value: 'Follow a running delegate: private changed wait policy.' },
  } } };
  const tools = { result: { tools: [{ name: 'task_status', description: 'private changed status policy' }] } };
  policy.rewriteDeveloperContext(message); policy.rewriteToolsList(tools);
  assert.ok(message.params.additionalContext.t3_code_orchestration_01.value.includes(DELEGATE_WAITING_GUIDANCE));
  assert.ok(tools.result.tools[0].description.includes(DELEGATE_WAITING_GUIDANCE));
  assert.doesNotMatch(JSON.stringify({ message, tools }), /private/);
  assert.equal(events.filter(event => event === 'unrecognized_review_guidance').length, 2);
  assert.ok(!events.join(' ').includes('private'));
});

test('unrecognized t3_thread_wait wording is replaced and reported once', () => {
  const events = [];
  const policy = createPolicy('0.1.10-nightly.20261112.4580', event => events.push(event));
  const description = 'Wait for a thread. On timeout, always end this turn.';
  const tools = { result: { tools: [{ name: 't3_thread_wait', description }] } };
  policy.rewriteToolsList(tools);
  assert.match(tools.result.tools[0].description, /preserve task identity/);
  assert.doesNotMatch(tools.result.tools[0].description, /always end/);
  assert.equal(events.filter(event => event === 'unrecognized_review_guidance').length, 1);
  assert.ok(!events.join(' ').includes(description));
});

test('repeated delivery is stable even when proxy wording differs from the upstream snapshot', () => {
  const events = [];
  const policy = createPolicy('0.1.10-nightly.20261112.4580', event => events.push(event));
  const tools = { result: { tools: [{ name: 't3_thread_wait', description: "Wait for a thread's run. No `runId`: latest. Idle: at once. " + THREAD_WAIT_END_TURN }] } };

  policy.rewriteToolsList(tools);
  assert.match(tools.result.tools[0].description, /preserve task identity and follow the workflow's wait, deadline and recovery rules/);
  assert.equal(policy.diagnostics().upstreamGuidance['tool.t3_thread_wait'], 'unchanged');
  const afterRewrite = structuredClone(tools);
  policy.rewriteToolsList(tools);

  assert.deepEqual(tools, afterRewrite);
  assert.equal(policy.diagnostics().upstreamGuidance['tool.t3_thread_wait'], 'changed');
});

test('disabled and unsupported policies pin t3_thread_wait wording and report drift', () => {
  const description = 'Wait for a thread. On timeout, always end this turn.';
  for (const [version, overrides, initialEvent] of [
    ['0.1.10-nightly.20261112.4580', { reviewWorkflow: false }, 't3_fixset_current'],
    ['0.0.0', undefined, 'unsupported_t3_version'],
  ]) {
    const events = [];
    const policy = createPolicy(version, event => events.push(event), overrides);
    assert.ok(events.includes(initialEvent));
    events.length = 0;
    const tools = { result: { tools: [{ name: 't3_thread_wait', description }] } };
    policy.rewriteToolsList(tools);
    const output = tools.result.tools[0].description;
    assert.equal(output.includes(THREAD_WAIT_END_TURN), overrides?.reviewWorkflow === false);
    assert.doesNotMatch(output, /always end/);
    assert.ok(events.includes('upstream_guidance_changed'));
    assert.equal(events.includes('unrecognized_review_guidance'), !overrides);
  }
});
