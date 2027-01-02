import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAntigravityRules, applyClaudeFolders, loadFolders, normalizeFolders, resolveFoldersFile } from '../src/folders.mjs';
import { createFolderTest } from '../src/folder-test.mjs';
import { inspectFolders, loadConfig } from '../src/config.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';
import { createPolicy } from '../src/policy.mjs';

async function temporary(t) {
  const root = await mkdtemp(path.join(tmpdir(), 't3-proxy-folders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const json = async file => JSON.parse(await readFile(file, 'utf8'));

test('the list is found by explicit path, then in the user configuration', () => {
  assert.equal(resolveFoldersFile({ env: { T3_AGENT_PROXY_FOLDERS: '/explicit.json', XDG_CONFIG_HOME: '/xdg' } }), '/explicit.json');
  assert.equal(resolveFoldersFile({ env: { XDG_CONFIG_HOME: '/xdg', HOME: '/home/me' } }), path.join('/xdg', 't3-agent-proxy', 'folders.json'));
  assert.equal(resolveFoldersFile({ env: { HOME: '/home/me' } }), path.join('/home/me', '.config', 't3-agent-proxy', 'folders.json'));
  assert.throws(() => resolveFoldersFile({ env: { T3_AGENT_PROXY_FOLDERS: 'relative' } }), /absolute_folders_file_required/);
});

test('folder lists expand home, normalize, deduplicate and reject anything unexpected', () => {
  const env = { HOME: '/home/me' };
  assert.deepEqual(normalizeFolders({ write: ['~/a', '/home/me/a/', '/b/../c'], read: ['/c', '~/r'] }, { env }),
    { write: ['/home/me/a', '/c'], read: ['/home/me/r'] });
  assert.deepEqual(normalizeFolders({}, { env }), { write: [], read: [] });
  for (const value of [null, [], 'x', { deny: ['/a'] }, { write: '/a' }, { write: ['relative'] }, { write: ['~other/a'] },
    { read: [3] }, { read: ['/a\nb'] }, { read: [''] }]) assert.throws(() => normalizeFolders(value, { env }), /invalid_folders/);
});

test('every provider loads the same list, which replaces the earlier Codex-only list', async t => {
  const root = await temporary(t);
  const foldersFile = path.join(root, 'folders.json');
  for (const [provider, key] of [['codex', 'realCodex'], ['claude', 'realClaude'], ['antigravity', 'realAntigravity']]) {
    const configFile = path.join(root, `${provider}.json`);
    await writeFile(configFile, JSON.stringify({ [key]: '/fake', ...(provider === 'codex' ? { additionalWritableRoots: ['/earlier'] } : {}) }));
    await rm(foldersFile, { force: true });
    const before = await loadConfig({ provider, configFile, foldersFile, env: {} });
    assert.deepEqual(before.additionalWritableRoots, provider === 'codex' ? ['/earlier'] : []);
    await writeFile(foldersFile, JSON.stringify({ write: ['/w'], read: ['/r'] }));
    const after = await loadConfig({ provider, configFile, foldersFile, env: {} });
    assert.deepEqual([after.additionalWritableRoots, after.additionalReadableRoots], [['/w'], ['/r']]);
    // A mistake in the list opens nothing, and the agent still starts.
    await writeFile(foldersFile, '{"write":["relative"]}');
    const invalid = await loadConfig({ provider, configFile, foldersFile, env: {} });
    assert.deepEqual([invalid.additionalWritableRoots, invalid.additionalReadableRoots, invalid.foldersInvalid], [[], [], true]);
  }
  await writeFile(foldersFile, '{"write":[]}');
  assert.deepEqual((await loadConfig({ configFile: path.join(root, 'codex.json'), foldersFile, env: {} })).additionalWritableRoots, []);
  assert.equal(await loadFolders({ foldersFile: path.join(root, 'none.json') }), undefined);
});

test('the setup page opens with an invalid shared list and can replace it', { timeout: 10000 }, async t => {
  const root = await temporary(t);
  const foldersFile = path.join(root, 'folders.json');
  await writeFile(foldersFile, '{broken');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/t3-claude-proxy.mjs', import.meta.url)), 'configure'], { stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, T3_CLAUDE_PROXY_CONFIG: path.join(root, 'config.json'), T3_AGENT_PROXY_FOLDERS: foldersFile } });
  t.after(() => child.kill('SIGKILL'));
  const url = await new Promise((resolve, reject) => {
    child.stdout.once('data', chunk => resolve(chunk.toString().trim().split(' ').at(-1)));
    child.once('close', () => reject(new Error('configure exited')));
  });
  const current = await (await fetch(url + '/config')).json();
  assert.deepEqual([current.folders, current.foldersInvalid], [{ write: [], read: [] }, true]);
  assert.ok((await (await fetch(url)).text()).includes('Saving replaces it.'));
  const saved = await fetch(url + '/config', { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/json' },
    body: JSON.stringify({ realClaude: '/bin/sh', folders: { write: ['/fixed'], read: [] } }) });
  assert.equal(saved.status, 200);
  assert.deepEqual(await json(foldersFile), { write: ['/fixed'], read: [] });
});

test('Claude settings gain folder access and keep every existing setting', async t => {
  const folders = { write: ['/w'], read: ['/r'] };
  const expected = { permissions: { additionalDirectories: ['/w'], allow: ['Read(//r/**)'] }, sandbox: { filesystem: { allowWrite: ['/w'] } } };
  const none = await applyClaudeFolders(['--verbose'], folders);
  assert.deepEqual([none.slice(0, 2), JSON.parse(none[2])], [['--verbose', '--settings'], expected]);
  const existing = { showThinkingSummaries: true, permissions: { allow: ['Bash(ls)'], deny: ['Read(/x)'], additionalDirectories: ['/w', '/kept'] },
    sandbox: { enabled: true, filesystem: { denyRead: ['/y'] } } };
  const merged = { showThinkingSummaries: true, permissions: { allow: ['Bash(ls)', 'Read(//r/**)'], deny: ['Read(/x)'], additionalDirectories: ['/w', '/kept'] },
    sandbox: { enabled: true, filesystem: { denyRead: ['/y'], allowWrite: ['/w'] } } };
  const text = JSON.stringify(existing);
  assert.deepEqual(JSON.parse((await applyClaudeFolders(['--settings', text, '-x'], folders))[1]), merged);
  assert.deepEqual(JSON.parse((await applyClaudeFolders(['--settings=' + text], folders))[0].slice('--settings='.length)), merged);
  const file = path.join(await temporary(t), 'settings.json'); await writeFile(file, text);
  assert.deepEqual(JSON.parse((await applyClaudeFolders(['--settings', file], folders))[1]), merged);
  assert.equal(await readFile(file, 'utf8'), text);
  const last = await applyClaudeFolders(['--settings', '{"a":1}', '--settings', text], folders);
  assert.equal(last[1], '{"a":1}');
  assert.deepEqual(JSON.parse(last[3]), merged);
  const args = ['--settings', 'not json'];
  assert.equal(await applyClaudeFolders(args, { write: [], read: [] }), args);
  await assert.rejects(applyClaudeFolders(args, folders), /invalid_claude_settings/);
  const windows = await applyClaudeFolders([], { write: [], read: ['C:\\Users\\me'] });
  assert.deepEqual(JSON.parse(windows[1]).permissions.allow, ['Read(//c/Users/me/**)']);
});

test('Antigravity rules follow the list and leave the rules of the user alone', async t => {
  const profile = await temporary(t);
  const file = path.join(profile, 'config', 'config.json');
  await mkdir(path.dirname(file));
  const original = { plugins: { swarm: { enabled: true } }, userSettings: { theme: 'x', globalPermissionGrants: { allow: ['command(ls)', 'write_file(/mine)'], deny: ['read_file(/secret)'] } } };
  await writeFile(file, JSON.stringify(original));
  const allow = async () => (await json(file)).userSettings.globalPermissionGrants.allow;
  const tools = ['mcp(t3-code/proxy-check)', 'mcp(t3-code/orchestrator_capabilities)'];
  const args = ['acp', '--gemini-dir', profile];
  await applyAntigravityRules(args, { write: ['/w', '/mine'], read: ['/r'] });
  assert.deepEqual(await allow(), ['command(ls)', 'write_file(/mine)', ...tools, 'write_file(/w)', 'read_file(/r)']);
  const once = await readFile(file, 'utf8');
  await applyAntigravityRules(['acp', '--gemini-dir=' + profile], { write: ['/w', '/mine'], read: ['/r'] });
  assert.equal(await readFile(file, 'utf8'), once);
  await applyAntigravityRules(args, { write: ['/w2'], read: [] });
  assert.deepEqual(await allow(), ['command(ls)', 'write_file(/mine)', ...tools, 'write_file(/w2)']);
  // Without a list, only the two read-only tools of the proxy check stay allowed.
  await applyAntigravityRules(args, { write: [], read: [] });
  original.userSettings.globalPermissionGrants.allow.push(...tools);
  assert.deepEqual(await json(file), original);
  const fresh = path.join(profile, 'new'), events = [];
  await applyAntigravityRules(['acp', '--gemini-dir', fresh], { write: [], read: [] });
  assert.deepEqual(await json(path.join(fresh, 'config', 'config.json')), { userSettings: { globalPermissionGrants: { allow: tools } } });
  await applyAntigravityRules(['acp'], { write: [], read: [] }, code => events.push(code));
  assert.deepEqual(events, []);
});

test('Antigravity keeps a linked config file, and never edits a profile that it cannot identify', async t => {
  const root = await temporary(t);
  await mkdir(path.join(root, 'profile', 'config'), { recursive: true });
  const target = path.join(root, 'target.json'), link = path.join(root, 'profile', 'config', 'config.json');
  await writeFile(target, '{}'); await symlink(target, link);
  await applyAntigravityRules(['acp', '--gemini-dir', path.join(root, 'profile')], { write: ['/w'], read: [] });
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.deepEqual((await json(target)).userSettings.globalPermissionGrants.allow, ['mcp(t3-code/proxy-check)', 'mcp(t3-code/orchestrator_capabilities)', 'write_file(/w)']);
  const events = [];
  await applyAntigravityRules(['acp'], { write: ['/w'], read: [] }, code => events.push(code));
  await writeFile(target, 'broken');
  await applyAntigravityRules(['acp', '--gemini-dir', path.join(root, 'profile')], { write: ['/other'], read: [] }, code => events.push(code));
  assert.deepEqual(events, ['antigravity_folders_not_applied', 'antigravity_folders_not_applied']);
  assert.equal(await readFile(target, 'utf8'), 'broken');
});

test('Antigravity tests the folders with file tools, and the proxy removes the files', async t => {
  const root = await temporary(t), write = path.join(root, 'w'), read = path.join(root, 'r'), empty = path.join(root, 'e');
  for (const folder of [write, path.join(read, 'sub'), empty]) await mkdir(folder, { recursive: true });
  await writeFile(path.join(read, 'sub', 'a.txt'), 'private text');
  const folderTest = createFolderTest({ lifetime: 50 });
  const check = () => {
    const writableRoots = folderTest.prepare(inspectFolders({ additionalWritableRoots: [write], additionalReadableRoots: [read, empty] }));
    return [writableRoots.entries[0].marker, proxyCheckResult({ ...createPolicy('0.1.3').diagnostics(), provider: 'antigravity', writableRoots }).content[0].text];
  };
  const [marker, text] = check();
  assert.equal(path.dirname(marker), write); assert.ok(text.includes(`- create ${marker} with the text ok`));
  assert.ok(text.includes(`read ${path.join(read, 'sub', 'a.txt')}`)); assert.ok(text.includes(`- ${empty}: it has no file to read`));
  assert.doesNotMatch(text, /mktemp|ls -A|private text/);
  await writeFile(marker, 'ok'); await writeFile(path.join(write, 'mine'), 'keep');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(await readdir(write), ['mine']);
  const [second] = check(); assert.notEqual(second, marker);
  // The first file comes back after its timer, as with a slow agent.
  await writeFile(marker, 'late'); await writeFile(second, 'ok'); folderTest.close(); assert.deepEqual(await readdir(write), ['mine']);
});

test('proxy-check asks every provider to test the shared folders', async t => {
  const root = await temporary(t);
  const check = folders => proxyCheckResult({ ...createPolicy('0.1.3').diagnostics(), provider: 'claude', writableRoots: inspectFolders(folders) });
  const text = check({ additionalWritableRoots: [root], additionalReadableRoots: [root, path.join(root, 'missing')] }).content[0].text;
  assert.ok(text.includes('agent turn pending marker test'));
  assert.ok(text.includes(`- ❓ [${root}](<${root}>): proxy readable; agent turn pending list test`));
  assert.ok(text.includes('proxy process cannot read'));
  assert.ok(text.includes('READ PASS'));
  assert.equal(text.includes('Codex turn pending'), false);
  const invalid = check({ additionalWritableRoots: [], foldersInvalid: true });
  assert.equal(invalid.structuredContent.writableRoots.status, 'invalid_list');
  assert.ok(invalid.content[0].text.includes('The shared folder list is invalid'));
});

for (const provider of ['claude', 'antigravity']) test(`the ${provider} binary applies the shared list at launch`, { timeout: 10000, skip: process.platform === 'win32' }, async t => {
  const root = await temporary(t);
  const fake = path.join(root, 'fake.mjs'), folders = path.join(root, 'folders.json'), profile = path.join(root, 'profile');
  await writeFile(fake, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2) }) + "\\n"); process.exit(0);\n', { mode: 0o755 });
  await writeFile(folders, JSON.stringify({ write: ['/w'], read: ['/r'] }));
  const binary = fileURLToPath(new URL(provider === 'claude' ? '../bin/t3-claude-proxy.mjs' : '../bin/agy', import.meta.url));
  const args = provider === 'claude' ? ['--input-format', 'stream-json', '--output-format', 'stream-json'] : ['acp', '--gemini-dir', profile];
  const child = spawn(process.execPath, [binary, ...args], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, T3_AGENT_PROXY_FOLDERS: folders,
    [`T3_${provider.toUpperCase()}_PROXY_CONFIG`]: path.join(root, 'none.json'), [`T3_${provider.toUpperCase()}_PROXY_REAL_${provider.toUpperCase()}`]: fake } });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; });
  await new Promise(resolve => child.once('close', resolve));
  if (provider === 'claude') {
    const received = JSON.parse(output.trim()).args;
    assert.deepEqual(JSON.parse(received[received.indexOf('--settings') + 1]).permissions, { additionalDirectories: ['/w'], allow: ['Read(//r/**)'] });
  } else {
    assert.deepEqual((await json(path.join(profile, 'config', 'config.json'))).userSettings.globalPermissionGrants.allow,
      ['mcp(t3-code/proxy-check)', 'mcp(t3-code/orchestrator_capabilities)', 'write_file(/w)', 'read_file(/r)']);
  }
});
