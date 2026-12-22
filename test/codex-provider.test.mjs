import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalReply } from '../src/framing.mjs';
import { createCodexProviderGuard } from '../src/codex-provider.mjs';

async function expectBlocked(pending, id = 2) {
  const response = await pending;
  assert.ok(response instanceof LocalReply);
  assert.equal(response.message.id, id);
  assert.equal(response.message.error.code, -32600);
}

async function configured(value, cwd = '/work', report) {
  const guard = createCodexProviderGuard(report);
  await guard.input({ id: 'config', method: 'config/read', params: { cwd } });
  guard.output({ id: 'config', result: { config: { model_provider: value } } });
  return guard;
}
const resume = (id = 1, params = {}) => ({ id, method: 'thread/resume', params: { cwd: '/work', threadId: 'native', ...params } });
const turn = () => ({ id: 2, method: 'turn/start', params: { threadId: 'native' } });
const withoutCwd = (id, threadId = 'native') => ({
  id, method: 'thread/resume', params: { threadId, excludeTurns: true, config: { 'tools.update_plan.enabled': true } },
});

test('a first resume without cwd verifies the returned native thread directory before releasing a turn', async () => {
  for (const configuredProvider of [null, 'custom']) {
    const g = await configured(configuredProvider);
    const modelProvider = configuredProvider ?? 'openai';
    const message = await g.input(withoutCwd(1));
    assert.equal(message.params.modelProvider, undefined);
    const pending = g.input(turn());
    const result = { modelProvider, thread: { id: 'native', cwd: '/work' } };
    assert.deepEqual(g.output({ id: 1, result }), { id: 1, result });
    assert.equal((await pending).method, 'turn/start');
    assert.equal((await g.input(withoutCwd(3))).params.modelProvider, modelProvider);
    g.close();
  }
});

test('directory-less reloads use the native thread directory and current config across projects', async () => {
  for (const method of ['thread/read', 'thread/start', 'thread/fork']) {
    const g = await configured('old');
    await g.input({ id: 1, method, params: { threadId: method === 'thread/fork' ? 'parent' : 'native' } });
    g.output({ id: 1, result: { thread: { id: 'native', cwd: '/work', modelProvider: 'old' } } });
    await g.input({ id: 2, method: 'config/read', params: { cwd: '/other' } });
    await g.input({ id: 3, method: 'config/read', params: { cwd: '/work' } });
    g.output({ id: 3, result: { config: { model_provider: 'selected' } } });
    g.output({ id: 2, result: { config: { model_provider: 'unrelated' } } });
    assert.equal((await g.input(withoutCwd(4))).params.modelProvider, 'selected');
    assert.equal((await g.input(withoutCwd(5, 'parent'))).params.modelProvider, undefined);
    assert.equal((await g.input(resume(6, { cwd: '/other' }))).params.modelProvider, 'unrelated');
    g.close();
  }
});

test('a directory-less reply cannot substitute another thread, an unknown project or a mismatched provider', async () => {
  for (const [id, cwd, modelProvider] of [
    ['other', '/work', 'custom'], ['native', '/other', 'custom'], ['native', '/work', 'wrong'],
    ['native', undefined, 'custom'], ['native', '/work', undefined],
  ]) {
    const g = await configured('custom');
    await g.input(withoutCwd(1));
    const response = g.output({ id: 1, result: { modelProvider, thread: { id, cwd } } });
    assert.equal(response.error.code, -32600);
    await expectBlocked(g.input(turn()));
  }
});

test('matching providers preserve the native session and response', async () => {
  for (const name of ['openai', 't3_proxy', 'custom-default']) {
    const g = await configured(name);
    const request = await g.input(resume());
    assert.equal(request.params.modelProvider, name);
    const response = { id: 1, result: { modelProvider: name, thread: { id: 'native', turns: ['context'] } } };
    assert.equal(g.output(response), response);
    assert.equal(response.result.thread.id, 'native');
    assert.deepEqual(response.result.thread.turns, ['context']);
    assert.equal((await g.input(turn())).method, 'turn/start');
  }
});

test('loaded resumes on the wrong provider become errors before a queued turn', async () => {
  for (const [from, to] of [['openai', 't3_proxy'], ['t3_proxy', 'openai']]) {
    const events = [];
    const g = await configured(to, '/work', e => events.push(e));
    await g.input(resume());
    let passed = false;
    const pending = g.input(turn()).then(result => { passed = true; return result; });
    await Promise.resolve();
    assert.equal(passed, false);
    const response = g.output({ id: 1, result: { modelProvider: from, thread: { id: 'native' } } });
    assert.equal(response.error.code, -32600);
    assert.equal(response.result, undefined);
    await expectBlocked(pending);
    assert.deepEqual(events, ['codex_resume_provider_mismatch']);
    // Recovery uses a new native thread, which remains available.
    assert.equal((await g.input({ id: 3, method: 'turn/start', params: { threadId: 'replacement' } })).id, 3);
  }
});

test('an upstream resume failure remains unchanged and blocks that session', async () => {
  const g = await configured('t3_proxy');
  await g.input(resume());
  const error = { id: 1, error: { code: -32600, message: 'native resume failed' } };
  assert.equal(g.output(error), error);
  await expectBlocked(g.input(turn()));
});

test('explicit request selection overrides effective config and matching retry clears rejection', async () => {
  const g = await configured('custom');
  await g.input(resume(1, { modelProvider: 'selected' }));
  g.output({ id: 1, result: { modelProvider: 'wrong' } });
  const retry = await g.input(resume(3, { config: { model_provider: 'selected' } }));
  assert.equal(retry.params.modelProvider, 'selected');
  g.output({ id: 3, result: { modelProvider: 'selected' } });
  await g.input(turn());
});

test('effective configurations are scoped by cwd and read errors invalidate cached selection', async () => {
  const g = await configured('one');
  await g.input({ id: 'other', method: 'config/read', params: { cwd: '/other' } });
  g.output({ id: 'other', result: { config: { model_provider: 'two' } } });
  assert.equal((await g.input(resume(1))).params.modelProvider, 'one');
  assert.equal((await g.input(resume(2, { cwd: '/other' }))).params.modelProvider, 'two');
  await g.input({ id: 'failed-read', method: 'config/read', params: { cwd: '/work' } });
  g.output({ id: 'failed-read', error: { code: -1 } });
  assert.equal((await g.input(resume(3))).params.modelProvider, undefined);
  g.close();
});

test('Codex null default uses the native OpenAI default, custom defaults stay custom', async () => {
  const g = await configured(null);
  assert.equal((await g.input(resume())).params.modelProvider, 'openai');
  g.close();
});

test('notifications and unrelated replies retain exact object identity', async () => {
  const g = createCodexProviderGuard();
  const message = { method: 'thread/started', params: { thread: { modelProvider: 'other' } } };
  assert.equal(g.output(message), message);
  const response = { id: 'unknown', result: { modelProvider: 'other' } };
  assert.equal(g.output(response), response);
});

test('resume without a known effective provider fails before a turn instead of guessing', async () => {
  const g = createCodexProviderGuard();
  await g.input(resume());
  const response = g.output({ id: 1, result: { modelProvider: 'custom' } });
  assert.equal(response.error.code, -32600);
  await expectBlocked(g.input(turn()));
});

test('a global config cannot select the provider for a first resume without cwd', async () => {
  const g = await configured('project');
  await g.input({ id: 5, method: 'config/read', params: {} });
  g.output({ id: 5, result: { config: { model_provider: 'global' } } });
  assert.equal((await g.input(withoutCwd(1))).params.modelProvider, undefined);
  const thread = { id: 'native', cwd: '/work' };
  assert.ok(g.output({ id: 1, result: { modelProvider: 'global', thread } }).error);
  await expectBlocked(g.input(turn()));
  await g.input(withoutCwd(3));
  assert.ok(g.output({ id: 3, result: { modelProvider: 'project', thread } }).result);
  assert.equal((await g.input(turn())).method, 'turn/start');
});

test('late replies cannot overwrite newer config or change the latest resume decision', async () => {
  for (const matches of [true, false]) {
    const g = await configured('cached');
    for (const id of [4, 5]) await g.input({ id, method: 'config/read', params: { cwd: '/work' } });
    g.output({ id: 5, result: { config: { model_provider: 'new' } } });
    g.output({ id: 4, result: { config: { model_provider: 'old' } } });
    await g.input(resume(7, { modelProvider: 'old' }));
    assert.equal((await g.input(resume(8))).params.modelProvider, 'new');
    const actual = matches ? 'new' : 'old';
    g.output({ id: 8, result: { modelProvider: actual } });
    g.output({ id: 7, result: { modelProvider: actual } });
    if (matches) assert.equal((await g.input(turn())).method, 'turn/start');
    else await expectBlocked(g.input(turn()));
  }
});

test('steers wait for a pending resume and respect the result', async () => {
  for (const matches of [true, false]) {
    const g = await configured('custom');
    const steer = { ...turn(), method: 'turn/steer' };
    await g.input(resume());
    let completed = false;
    const pending = g.input(steer).then(value => { completed = true; return value; });
    await Promise.resolve();
    assert.equal(completed, false);
    g.output({ id: 1, result: { modelProvider: matches ? 'custom' : 'other' } });
    if (matches) assert.equal(await pending, steer);
    else {
      await expectBlocked(pending);
      await expectBlocked(g.input(steer));
    }
  }
});

test('all turns waiting on the same resume share one timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = await configured('custom');
  await g.input(resume());
  const pending = g.input(turn());
  t.mock.timers.tick(60_000);
  await expectBlocked(pending);
  await expectBlocked(g.input({ ...turn(), method: 'turn/steer' }));
  assert.equal((await g.input({ ...turn(), params: { threadId: 'replacement' } })).method, 'turn/start');
  g.output({ id: 1, result: { modelProvider: 'custom' } });
  assert.equal((await g.input(turn())).method, 'turn/start');
});

test('a resume reply corrects a stale inferred directory without overriding explicit selection', async () => {
  const g = await configured('old');
  await g.input({ id: 4, method: 'config/read', params: { cwd: '/new' } });
  g.output({ id: 4, result: { config: { model_provider: 'new' } } });
  await g.input({ id: 5, method: 'thread/read', params: { threadId: 'native' } });
  g.output({ id: 5, result: { thread: { id: 'native', cwd: '/work' } } });
  assert.equal((await g.input(withoutCwd(1))).params.modelProvider, 'old');
  const result = { thread: { id: 'native', cwd: '/new' }, modelProvider: 'old' };
  assert.ok(g.output({ id: 1, result }).error);
  await expectBlocked(g.input(turn()));
  await g.input(resume(3, { cwd: undefined, modelProvider: 'old' }));
  assert.ok(g.output({ id: 3, result }).result);
  assert.equal((await g.input(turn())).method, 'turn/start');
});
