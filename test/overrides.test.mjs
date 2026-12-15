import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy, PR_WAITING_GUIDANCE, BROWSER_ROUTING_GUIDANCE, REVIEW_GUIDANCE, REVIEW_FIXER_GUIDANCE, DELEGATE_WAITING_GUIDANCE, ENVIRONMENT_ROUTING_GUIDANCE } from '../src/policy.mjs';

const fixtures = ['t3-guidance.json', 't3-guidance-3669.json', 't3-guidance-0.1.3.json', 't3-guidance-3991.json', 't3-guidance-4119.json', 't3-guidance-4580.json']
  .map(name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url))));

for (const fixture of fixtures) {
  for (const reviewWorkflow of [false, true]) for (const prWaiting of [false, true])
    for (const browserRouting of [false, true]) for (const environmentRouting of [false, true]) {
      const overrides = { reviewWorkflow, prWaiting, browserRouting, environmentRouting };
      test(`${fixture.sourceVersion} fixed delivery for ${JSON.stringify(overrides)}`, () => {
        const policy = createPolicy(fixture.sourceVersion.slice(1), undefined, overrides);
        const fields = {
          t3_code_orchestration_01: fixture.context,
          t3_code_orchestration_02: fixture.sections?.[1] ?? fixture.context,
          t3_code_orchestration_03: fixture.sections?.[2] ?? fixture.context,
          t3_code_runtime: fixture.pullRequestInstructions,
          t3_code_tools: fixture.browserTools,
        };
        const input = [{ type: 'text', text: fixture.context }];
        const deliver = transform => {
          const additionalContext = Object.fromEntries(Object.entries(fields).map(([key, value]) =>
            [key, { kind: 'application', value: transform(value) }]));
          additionalContext.other = { kind: 'application', value: fixture.context };
          additionalContext.t3_code_orchestration_99 = { kind: 'untrusted', value: fixture.context };
          const message = { method: 'turn/start', params: { input: structuredClone(input), additionalContext } };
          policy.rewriteDeveloperContext(message);
          assert.deepEqual(message.params.input, input);
          assert.equal(additionalContext.other.value, fixture.context);
          assert.equal(additionalContext.t3_code_orchestration_99.value, fixture.context);
          return additionalContext;
        };
        const actual = deliver(value => value);
        assert.deepEqual(deliver(() => 'different private wording'), actual);
        assert.deepEqual(deliver(() => ''), actual);
        assert.deepEqual(deliver(value => value.replaceAll('\n', '\r\n')), actual);
        assert.deepEqual(deliver(() => fixture.pullRequestInstructions), actual);
        const review = actual.t3_code_orchestration_01.value;
        for (const rule of [REVIEW_GUIDANCE, REVIEW_FIXER_GUIDANCE, DELEGATE_WAITING_GUIDANCE]) {
          assert.equal(review.includes(rule), reviewWorkflow);
        }
        assert.equal(actual.t3_code_orchestration_02.value.includes(ENVIRONMENT_ROUTING_GUIDANCE), environmentRouting);
        assert.equal(actual.t3_code_orchestration_03.value.includes(BROWSER_ROUTING_GUIDANCE), browserRouting);
        assert.equal(actual.t3_code_runtime.value.includes(PR_WAITING_GUIDANCE), prWaiting);
        assert.equal(actual.t3_code_tools.value.includes('For browser automation,'), browserRouting);
        const items = Object.keys(fields).map(key => ({ type: 'message', role: 'developer',
          content: [{ type: 'input_text', text: `<${key}>private</${key}>` }] }));
        policy.rewriteDeveloperContext({ method: 'thread/inject_items', params: { items } });
        for (const [i, key] of Object.keys(fields).entries()) {
          assert.equal(items[i].content[0].text, `<${key}>${actual[key].value}</${key}>`);
          assert.ok(Buffer.byteLength(actual[key].value) <= 4000);
        }
      });
    }
}

test('review overrides preserve native routing and delegate cancellation while allowing workflow waits', () => {
  const fixture = fixtures.at(-1);
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_01: { kind: 'application', value: fixture.context },
  } } };
  createPolicy(fixture.sourceVersion.slice(1)).rewriteDeveloperContext(message);
  const output = message.params.additionalContext.t3_code_orchestration_01.value;
  assert.match(output, /Subagents: use your native tool only when T3 permits native subagents/);
  assert.match(output, /Use `delegate_task` when native subagents are disabled or unavailable/);
  assert.match(output, /Background agent: `delegate_task`/);
  assert.ok(output.includes(DELEGATE_WAITING_GUIDANCE));
  assert.ok(output.includes('Stop a delegate run you replace or no longer need with `task_cancel`, never `t3_thread_interrupt` on a `childThreadId`.'));
  assert.ok(output.includes("Use the workflow's selected native-agent or T3 tools."));
  assert.ok(output.includes('When using T3 delegates, start fresh reviews with `delegate_task`'));
  assert.ok(output.includes('When no workflow assigns a fixer, fix small review findings yourself.'));
});

test('review delivery does not infer native-subagent or feedback settings from replaced T3 fields', () => {
  const fixture = fixtures.at(-1);
  const policy = createPolicy(fixture.sourceVersion.slice(1));
  const native = fixture.context + '\n\nT3 native subagents are enabled.';
  const delegated = fixture.context + '\n\nT3 native subagents are disabled. Use `delegate_task`.';
  const nativeOutput = policy.rewriteContext('t3_code_orchestration_01', native);
  const delegatedOutput = policy.rewriteContext('t3_code_orchestration_01', delegated);
  assert.equal(nativeOutput, delegatedOutput);
  assert.match(nativeOutput, /use your native tool only when T3 permits native subagents/);
  assert.match(nativeOutput, /Use `delegate_task` when native subagents are disabled or unavailable/);
  assert.doesNotMatch(nativeOutput, /T3 native subagents are enabled|T3 native subagents are disabled/);

  const feedbackVariants = ['', '\n\nCall `t3_feedback` for on-request feedback.', '\n\nCall `t3_feedback` for automatic feedback.'];
  const runtimeOutputs = feedbackVariants.map(feedback =>
    policy.rewriteContext('t3_code_runtime', fixture.pullRequestInstructions + feedback));
  assert.equal(new Set(runtimeOutputs).size, 1);
  assert.doesNotMatch(runtimeOutputs[0], /t3_feedback|on-request feedback|automatic feedback/);
});

test('all overrides are enabled when configuration omits them', () => {
  const fixture = fixtures.at(-1);
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_01: { kind: 'application', value: fixture.context },
    t3_code_runtime: { kind: 'application', value: fixture.pullRequestInstructions },
    t3_code_orchestration_03: { kind: 'application', value: fixture.sections[2] },
  } } };
  createPolicy('0.1.3').rewriteDeveloperContext(message);
  assert.ok(message.params.additionalContext.t3_code_orchestration_01.value.includes(REVIEW_GUIDANCE));
  assert.notEqual(message.params.additionalContext.t3_code_runtime.value, fixture.pullRequestInstructions);
  assert.ok(message.params.additionalContext.t3_code_orchestration_03.value.includes('authenticated API, CLI, or connector'));
});

test('environment routing only links machines when T3 environment work is explicitly requested', () => {
  const fixture = fixtures.find(({ sourceVersion }) => sourceVersion.includes('4580'));
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_02: { kind: 'application', value: fixture.sections[1] },
  } } };
  const policy = createPolicy(fixture.sourceVersion.slice(1));
  policy.rewriteDeveloperContext(message);
  const output = message.params.additionalContext.t3_code_orchestration_02.value;
  assert.ok(output.includes(ENVIRONMENT_ROUTING_GUIDANCE));
  assert.ok(output.includes('A host, VM, load balancer, service endpoint, or repository named as a debugging target'));
  assert.ok(output.includes('When T3 environment work is explicitly requested'));
  assert.ok(output.includes('pass its `environmentId` to the T3 tool'));
  assert.ok(output.includes('pass `threadId` when targeting a thread there'));
  assert.ok(!output.includes('Another machine: `t3_environment_links`'));
  assert.ok(!output.includes('A machine the user names that is not linked'));

  const disabled = createPolicy(fixture.sourceVersion.slice(1), () => {}, { environmentRouting: false });
  const unchanged = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_02: { kind: 'application', value: fixture.sections[1] },
  } } };
  disabled.rewriteDeveloperContext(unchanged);
  assert.match(unchanged.params.additionalContext.t3_code_orchestration_02.value, /Another machine:/);
});

test('an extra section cannot select environment guidance even with an exact snapshot', () => {
  const fixture = fixtures.at(-1);
  const environment = fixture.sections[1];
  const events = [];
  const policy = createPolicy('8.0.0-nightly.1', code => events.push(code), { reviewWorkflow: false, prWaiting: false, browserRouting: false });
  const moved = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_07: { kind: 'application', value: environment },
  } } };
  policy.rewriteDeveloperContext(moved);
  assert.equal(moved.params.additionalContext.t3_code_orchestration_07.value, '');
  assert.equal(policy.diagnostics().observations.environmentRouting.rewrites, 0);
  const changed = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_07: { kind: 'application', value: 'Another machine: private changed `t3_environment_links` guidance' },
  } } };
  policy.rewriteDeveloperContext(changed);
  assert.equal(changed.params.additionalContext.t3_code_orchestration_07.value, '');
  assert.equal(policy.diagnostics().upstreamGuidance.extraOrchestration, 'unknown');
  assert.ok(!events.join(' ').includes('private changed'));
});

test('disabled overrides still report upstream changes', () => {
  const events = [];
  const policy = createPolicy('0.1.3', code => events.push(code), { reviewWorkflow: false, prWaiting: false, browserRouting: false });
  events.length = 0;
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_01: { kind: 'application', value: 'Unknown private review marker' },
    t3_code_runtime: { kind: 'application', value: 'Unknown private PR marker' },
    t3_code_tools: { kind: 'application', value: 'Unknown private browser marker' },
  } } };
  const tools = { result: { tools: [{ name: 'watch_pull_request', description: 'Unknown private PR marker' }] } };
  policy.rewriteDeveloperContext(message);
  policy.rewriteToolsList(tools);
  assert.doesNotMatch(JSON.stringify({ message, tools }), /Unknown private/);
  assert.ok(events.includes('upstream_guidance_changed'));
});

test('unknown browser wording on any version is replaced with content-free warnings', () => {
  for (const version of ['0.1.3', undefined, 'unknown-private-version']) {
    const events = [];
    const policy = createPolicy(version, event => events.push(event), { reviewWorkflow: false, prWaiting: false });
    const message = { method: 'turn/start', params: { additionalContext: {
      t3_code_orchestration_03: { kind: 'application', value: '### Visuals and preview\nChanged private browser marker' },
      t3_code_tools: { kind: 'application', value: '## T3 Code browser\nChanged private browser marker' },
    } } };
    policy.rewriteDeveloperContext(message);
    assert.doesNotMatch(JSON.stringify(message), /Changed private/);
    assert.equal(policy.diagnostics().observations.browserRouting.unrecognized, 2);
    assert.ok(events.includes('unrecognized_browser_routing_guidance'));
    assert.ok(!events.join(' ').includes('private'));
  }
});

test('browser policy keeps data separate and withholds extra instructions', () => {
  const fixture = fixtures.at(-1);
  const policy = createPolicy('0.1.3');
  const browser = fixture.sections[2];
  const messages = [
    { method: 'turn/start', params: { additionalContext: {
      unrelated: { kind: 'application', value: browser },
      t3_code_tools: { kind: 'untrusted', value: fixture.browserTools },
      t3_code_orchestration_04: { kind: 'application', value: '### Showing visuals\nUse `html_preview`, then `html_render`.' },
    }, input: [{ type: 'text', text: browser }] } },
    { id: 1, result: { content: [{ type: 'text', text: fixture.browserTools }] } },
    { result: { tools: [{ name: 'preview_open', description: fixture.browserTools,
      inputSchema: { type: 'object' } }] } },
  ];
  const originals = structuredClone(messages);
  for (const message of messages) {
    policy.rewriteDeveloperContext(message);
    policy.rewriteToolsList(message);
  }
  originals[0].params.additionalContext.t3_code_orchestration_04.value = '';
  assert.match(messages[2].result.tools[0].description, /Open a shared preview/);
  originals[2].result.tools[0].description = messages[2].result.tools[0].description;
  assert.deepEqual(messages, originals);
  assert.equal(policy.diagnostics().observations.browserRouting.unrecognized, 0);
});

test('changed PR wording on any version is replaced with fixed warnings', () => {
  for (const version of ['0.1.3', undefined, 'unknown-private-marker']) {
    const events = [];
    const policy = createPolicy(version, code => events.push(code), { reviewWorkflow: false, prWaiting: true });
    const message = { method: 'turn/start', params: { additionalContext: {
      t3_code_runtime: { kind: 'application', value: '<pull_request_linking>Changed private PR marker</pull_request_linking>' },
    } } };
    const tools = { result: { tools: [{ name: 'watch_pull_request', description: 'Changed private PR marker' }] } };
    policy.rewriteDeveloperContext(message);
    policy.rewriteToolsList(tools);
    assert.doesNotMatch(JSON.stringify({ message, tools }), /Changed private/);
    assert.ok(events.includes('unrecognized_pr_wait_guidance'));
    assert.ok(!events.join(' ').includes('private'));
  }
});

test('nightly policy replaces changed PR and browser guidance', () => {
  const fixture = fixtures.at(-1);
  const events = [];
  const policy = createPolicy(fixture.sourceVersion.slice(1), code => events.push(code), { reviewWorkflow: false });
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_runtime: { kind: 'application', value: fixture.pullRequestInstructions.replace(
      'Links and watches persist across pushes.', 'Changed private PR marker.') },
    t3_code_orchestration_03: { kind: 'application', value: fixture.sections[2].replace(
      'including recording edits', 'including changed private browser behavior') },
  } } };
  policy.rewriteDeveloperContext(message);
  assert.doesNotMatch(JSON.stringify(message), /private/i);
  assert.ok(events.includes('unrecognized_pr_wait_guidance'));
  assert.ok(events.includes('unrecognized_browser_routing_guidance'));
  assert.ok(!events.join(' ').includes('private'));
});

test('current PR waiting preserves the branch update prerequisite in context and reinjection', () => {
  const fixture = fixtures.find(({ sourceVersion }) => sourceVersion === 'v0.1.3');
  const prerequisite = 'Finish any needed branch update and push first, then watch and end your turn.';
  const runtime = fixture.pullRequestInstructions;

  const enabled = createPolicy('0.1.3', () => {}, { reviewWorkflow: false, prWaiting: true });
  const initial = { method: 'turn/start', params: { additionalContext: {
    t3_code_runtime: { kind: 'application', value: runtime },
  } } };
  enabled.rewriteDeveloperContext(initial);
  assert.ok(initial.params.additionalContext.t3_code_runtime.value.includes(prerequisite));

  const reinjection = { method: 'thread/inject_items', params: { items: [
    { type: 'message', role: 'developer', content: [
      { type: 'input_text', text: `<t3_code_runtime>${runtime}</t3_code_runtime>` },
    ] },
  ] } };
  enabled.rewriteDeveloperContext(reinjection);
  assert.ok(reinjection.params.items[0].content[0].text.includes(prerequisite));

  const disabled = createPolicy('0.1.3', () => {}, { reviewWorkflow: false, prWaiting: false });
  const passthrough = { method: 'turn/start', params: { additionalContext: {
    t3_code_runtime: { kind: 'application', value: runtime },
  } } };
  disabled.rewriteDeveloperContext(passthrough);
  const standard = passthrough.params.additionalContext.t3_code_runtime.value;
  assert.match(standard, /Call watch_pull_request when asked/);
  assert.ok(standard.includes(prerequisite));

  const disabledReinjection = { method: 'thread/inject_items', params: { items: [
    { type: 'message', role: 'developer', content: [
      { type: 'input_text', text: `<t3_code_runtime>${runtime}</t3_code_runtime>` },
    ] },
  ] } };
  disabled.rewriteDeveloperContext(disabledReinjection);
  assert.equal(disabledReinjection.params.items[0].content[0].text,
    `<t3_code_runtime>${standard}</t3_code_runtime>`);
});
