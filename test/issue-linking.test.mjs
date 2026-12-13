import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPolicy } from '../src/policy.mjs';
import { createClaudePolicy } from '../src/claude.mjs';
import { createAntigravityPolicy } from '../src/antigravity.mjs';
import { normalizeConfig, PROVIDERS } from '../src/config.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';

const capture = name => JSON.parse(readFileSync(new URL(`./fixtures/t3-${name}.json`, import.meta.url)));
const { sourceVersion, pullRequestInstructions } = capture('guidance-6106');
const version = sourceVersion.slice(1);
const line = '\nIf available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.';
const description = 'Link an issue to a thread so T3 Code shows it beside the thread.';
const mandatory = description + ' Link every issue you work on or file.';
const adapters = {
  codex: (overrides, options) => createPolicy(version, undefined, overrides, options),
  claude: (overrides, options) => createClaudePolicy(overrides, undefined, options),
  antigravity: (overrides, options) => createAntigravityPolicy(version, overrides, undefined, options),
};

for (const [provider, makePolicy] of Object.entries(adapters)) {
  test(`${provider} issue linking defaults on and accepts only booleans`, () => {
    const config = { [PROVIDERS[provider].key]: '/bin/example' };
    assert.equal(normalizeConfig(config, provider).requireIssueLinking, true);
    for (const requireIssueLinking of ['false', 0, null, [], {}]) {
      assert.throws(() => normalizeConfig({ ...config, requireIssueLinking }, provider), /invalid_require_issue_linking/);
    }
    for (const requireIssueLinking of [undefined, true, false]) {
      const policy = makePolicy({}, normalizeConfig({ ...config, requireIssueLinking }, provider));
      const required = requireIssueLinking !== false;
      const result = policy.rewriteContext('t3_code_runtime', pullRequestInstructions);
      assert.equal(result.includes(line), required);
      const tools = [{ name: 'link_issue', description: mandatory, inputSchema: { type: 'object' } },
        { name: 'create_issue', description: mandatory }, { name: 'link_issue', description: mandatory + ' Changed.' }];
      const expected = structuredClone(tools);
      expected[1].description = "Create an issue in a project's configured tracker.";
      expected[0].description = expected[2].description = required ? mandatory : description;
      policy.rewriteToolsList({ result: { tools } });
      assert.deepEqual(tools, expected);
      const check = proxyCheckResult(policy.diagnostics(), { tools });
      assert.equal(check.structuredContent.requireIssueLinking, required);
      assert.ok(check.content[0].text.includes(`Require issue linking: ${required ? 'on' : 'off'}.`));
      assert.doesNotMatch(check.structuredContent.expected.prToolRouting, /issue linking/);
    }
  });

  test(`${provider} opt-out removes only the issue line across PR settings and versions`, () => {
    for (const fixture of ['pr-guidance-4928', 'pr-guidance-5851', 'guidance-6106']) {
      const source = capture(fixture).pullRequestInstructions;
      const previouslyFiltered = makePolicy({ prWaiting: false, prToolRouting: false }, { requireIssueLinking: false })
        .rewriteContext('t3_code_runtime', source);
      for (const prWaiting of [true, false]) for (const prToolRouting of [true, false]) {
        const overrides = { prWaiting, prToolRouting };
        const policy = makePolicy(overrides, { requireIssueLinking: false });
        const original = makePolicy(overrides).rewriteContext('t3_code_runtime', source);
        const result = policy.rewriteContext('t3_code_runtime', source);
        assert.ok(original.includes(line));
        assert.equal(result, original.replace(line, ''));
        assert.equal(policy.rewriteContext('t3_code_runtime', previouslyFiltered), result);
        assert.equal(policy.rewriteContext('t3_code_runtime', result), result);
        const { observations } = policy.diagnostics();
        assert.equal(observations.prWaiting.unrecognized, 0);
        assert.equal(observations.prToolRouting.unrecognized, 0);
        for (const phrase of ['link_issue', 'Link each PR']) {
          const changed = source.replace(phrase, 'unknown');
          assert.doesNotMatch(policy.rewriteContext('t3_code_runtime', changed), /unknown|link_issue/);
          assert.equal(policy.diagnostics().upstreamGuidance.pr, 'changed');
        }
      }
    }
  });
}

test('issue linking preserves untrusted inputs and enforces local policy on unsupported versions', () => {
  const options = { requireIssueLinking: false };
  const policy = adapters.codex({}, options);
  const message = { method: 'turn/start', params: {
    additionalContext: { t3_code_runtime: { kind: 'untrusted', value: pullRequestInstructions } },
    input: [{ type: 'text', text: pullRequestInstructions }],
  } };
  assert.deepEqual(policy.rewriteDeveloperContext(structuredClone(message)), message);
  const unsupported = createPolicy('0.1.16', undefined, {}, options);
  assert.doesNotMatch(unsupported.rewriteContext('t3_code_runtime', pullRequestInstructions), /link_issue/);
  const tools = [{ name: 'link_issue', description: mandatory }];
  unsupported.rewriteToolsList({ result: { tools } });
  assert.equal(tools[0].description, description);
});
