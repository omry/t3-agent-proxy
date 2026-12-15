import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy, ENVIRONMENT_ROUTING_GUIDANCE } from '../src/policy.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t3-environment-guidance-4774.json', import.meta.url)));
const version = fixture.sourceVersion.slice(1);
const originalBullets = fixture.context.split('\n').filter(line => /^- (Another machine:|Unlinked \()/.test(line));
for (const enabled of [false, true]) {
  test(`4774 environment routing ${enabled ? 'enabled' : 'disabled'}: initial context and reinjection`, () => {
    const policy = createPolicy(version, undefined, {
      reviewWorkflow: false, prWaiting: false, browserRouting: false, sudoAuthentication: false, environmentRouting: enabled,
    });
    const message = { method: 'turn/start', params: { additionalContext: {
      t3_code_orchestration_02: { kind: 'application', value: fixture.context },
      t3_code_orchestration_99: { kind: 'untrusted', value: fixture.context },
      other: { kind: 'application', value: fixture.context },
    }, input: [{ type: 'text', text: fixture.context }] } };
    const before = structuredClone(message);
    policy.rewriteDeveloperContext(message);
    const output = message.params.additionalContext.t3_code_orchestration_02.value;
    assert.equal(output.includes(ENVIRONMENT_ROUTING_GUIDANCE), enabled);
    assert.equal(output.includes('Another machine:'), !enabled);
    assert.equal(output.includes('Unlinked ("delegate this to my vps")'), !enabled);
    assert.equal(policy.diagnostics().upstreamGuidance.threads, 'unchanged');
    if (enabled) {
      assert.ok(output.includes('When T3 environment work is explicitly requested'));
      assert.ok(output.includes('pass its `environmentId` to the T3 tool'));
      assert.ok(output.includes('pass `threadId` when targeting a thread there'));
      assert.ok(output.includes('Never ask for a pairing code in chat.'));
      assert.ok(Buffer.byteLength(output) <= 4000);
    }
    before.params.additionalContext.t3_code_orchestration_02.value = output;
    assert.deepEqual(message, before);
    assert.deepEqual(policy.rewriteDeveloperContext(structuredClone(message)), message);

    const tag = `<t3_code_orchestration_02>${fixture.context}</t3_code_orchestration_02>`;
    const injection = { method: 'thread/inject_items', params: { items: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: tag }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: tag }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: fixture.context }] },
    ] } };
    policy.rewriteDeveloperContext(injection);
    assert.equal(injection.params.items[0].content[0].text, `<t3_code_orchestration_02>${output}</t3_code_orchestration_02>`);
    assert.equal(injection.params.items[1].content[0].text, tag);
    assert.equal(injection.params.items[2].content[0].text, fixture.context);
    assert.deepEqual(policy.rewriteDeveloperContext(structuredClone(injection)), injection);
    assert.doesNotMatch(output, /Settings → Labs/);
  });
}

test('4774 environment routing replaces the whole section when a bullet changes', () => {
  for (const bullet of originalBullets) {
    for (const changed of [fixture.context.replace(bullet, ''), fixture.context.replace(bullet, `${bullet} private changed rule`)]) {
      const events = [];
      const policy = createPolicy(version, event => events.push(event), {
        reviewWorkflow: false, prWaiting: false, browserRouting: false, sudoAuthentication: false,
      });
      const message = { method: 'turn/start', params: { additionalContext: {
        t3_code_orchestration_02: { kind: 'application', value: changed },
      } } };
      policy.rewriteDeveloperContext(message);
      assert.ok(message.params.additionalContext.t3_code_orchestration_02.value.includes(ENVIRONMENT_ROUTING_GUIDANCE));
      assert.doesNotMatch(JSON.stringify(message), /private changed/);
      assert.equal(policy.diagnostics().observations.environmentRouting.unrecognized, 1);
      assert.ok(events.includes('unrecognized_environment_routing_guidance'));
      assert.ok(!events.join(' ').includes('private changed rule'));
    }
  }
});

test('4774 environment routing stays independent of other overrides and unsupported stable releases', () => {
  for (const reviewWorkflow of [false, true]) for (const prWaiting of [false, true])
    for (const browserRouting of [false, true]) for (const environmentRouting of [false, true]) {
      const message = { method: 'turn/start', params: { additionalContext: {
        t3_code_orchestration_02: { kind: 'application', value: fixture.context },
      } } };
      createPolicy(version, () => {}, { reviewWorkflow, prWaiting, browserRouting, environmentRouting })
        .rewriteDeveloperContext(message);
      assert.equal(message.params.additionalContext.t3_code_orchestration_02.value.includes(ENVIRONMENT_ROUTING_GUIDANCE), environmentRouting);
    }
  const message = { method: 'turn/start', params: { additionalContext: {
    t3_code_orchestration_02: { kind: 'application', value: fixture.context },
  } } };
  createPolicy('0.1.4').rewriteDeveloperContext(message);
  assert.ok(message.params.additionalContext.t3_code_orchestration_02.value.includes(ENVIRONMENT_ROUTING_GUIDANCE));
});

const oldFixture = JSON.parse(readFileSync(new URL('./fixtures/t3-guidance-4580.json', import.meta.url)));
const nightly6106 = JSON.parse(readFileSync(new URL('./fixtures/t3-guidance-6106.json', import.meta.url)));
const environmentCases = [
  {
    name: '4580',
    version: oldFixture.sourceVersion.slice(1),
    context: oldFixture.sections.find(section => section.includes('Another machine: `t3_environment_links`')),
  },
  { name: '4774', version, context: fixture.context },
  { name: '5611', version: '0.1.14-nightly.20261202.5611', context: JSON.parse(readFileSync(
    new URL('./fixtures/t3-guidance-5611.json', import.meta.url))).sections[1] },
  { name: '6106', version: nightly6106.sourceVersion.slice(1), context: nightly6106.environmentContext },
];
const routingBullet = line => /^- (?:Another machine:|A machine the user names|Unlinked \()/.test(line);
const routingBullets = text => text.split(/\r?\n/).filter(routingBullet);
const withLineEnding = (text, ending) => text.replaceAll('\n', ending);

for (const environment of environmentCases) {
  for (const ending of ['\n', '\r\n']) for (const enabled of [false, true]) {
    test(`${environment.name} environment routing ${ending === '\n' ? 'LF' : 'CRLF'} enabled=${enabled}`, () => {
      const policy = createPolicy(environment.version, undefined, { environmentRouting: enabled });
      const context = withLineEnding(environment.context, ending);
      const key = 't3_code_orchestration_02';
      const output = policy.rewriteContext(key, context);
      assert.equal(output, policy.rewriteContext(key, 'unknown'));
      assert.equal(output.includes(ENVIRONMENT_ROUTING_GUIDANCE), enabled);
      assert.equal(output.includes('Another machine:'), !enabled);
      assert.ok(output.includes('t3_thread_handoff'));
      assert.equal(policy.rewriteContext('t3_code_orchestration_07', context), '');
      const items = ['developer', 'user'].map(role => ({ type: 'message', role,
        content: [{ type: 'input_text', text: `before<${key}>${context}</${key}>after` }] }));
      policy.rewriteDeveloperContext({ method: 'thread/inject_items', params: { items } });
      assert.equal(items[0].content[0].text, `before<${key}>${output}</${key}>after`);
      assert.equal(items[1].content[0].text, `before<${key}>${context}</${key}>after`);
    });
  }
}

for (const environment of environmentCases) {
  for (const ending of ['\n', '\r\n']) {
    test(`${environment.name} environment routing ${ending === '\n' ? 'LF' : 'CRLF'} rejects missing or appended changed bullets`, () => {
      const context = withLineEnding(environment.context, ending);
      for (const bullet of routingBullets(context)) {
        for (const changed of [context.replace(bullet, ''), context.replace(bullet, `${bullet} private changed rule`)]) {
          const events = [];
          const policy = createPolicy(environment.version, event => events.push(event), {
            reviewWorkflow: false, prWaiting: false, browserRouting: false, sudoAuthentication: false, environmentRouting: true,
          });
          const message = { method: 'turn/start', params: { additionalContext: {
            t3_code_orchestration_02: { kind: 'application', value: changed },
          } } };
          policy.rewriteDeveloperContext(message);
          assert.ok(message.params.additionalContext.t3_code_orchestration_02.value.includes(ENVIRONMENT_ROUTING_GUIDANCE));
          assert.doesNotMatch(JSON.stringify(message), /private changed/);
          assert.equal(policy.diagnostics().observations.environmentRouting.unrecognized, 1);
          assert.ok(events.includes('unrecognized_environment_routing_guidance'));
          assert.ok(!events.join(' ').includes('private changed rule'));
        }
      }
    });
  }
}
