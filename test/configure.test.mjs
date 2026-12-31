import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

for (const provider of ['codex', 'claude', 'antigravity']) test(`${provider} configure page is loopback-bound, origin-checked and writes private config`, { timeout: 10000 }, async t => {
  const label = provider === 'antigravity' ? 'Antigravity' : provider === 'claude' ? 'Claude' : 'Codex';
  const key = `real${label}`;
  const binary = fileURLToPath(new URL(provider === 'antigravity' ? '../bin/agy' : `../bin/t3-${provider}-proxy.mjs`, import.meta.url));
  const root = await mkdtemp(path.join(tmpdir(), 't3-proxy-configure-'));
  const config = path.join(root, 'config.json');
  const folders = path.join(root, 'shared', 'folders.json');
  if (provider === 'codex') await writeFile(config, JSON.stringify({ realCodex: '/bin/sh', additionalWritableRoots: ['/earlier'] }));
  const child = spawn(process.execPath, [binary, 'configure'], {
    env: { ...process.env, [`T3_${provider.toUpperCase()}_PROXY_CONFIG`]: config, T3_AGENT_PROXY_FOLDERS: folders }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let closed = false;
  child.once('close', () => { closed = true; });
  t.after(async () => {
    if (!closed) { child.kill('SIGKILL'); await new Promise(resolve => child.once('close', resolve)); }
    await rm(root, { recursive: true, force: true });
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`configure URL timeout: ${output}`)), 5000);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('\n')) { clearTimeout(timer); resolve(output.trim().replace(`t3-${provider}-proxy: open `, '')); }
    });
    child.once('error', reject);
  });
  const url = await ready;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/setup\/[0-9a-f]{64}$/);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /(?:^|;\s*)connect-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)default-src 'none'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)script-src 'nonce-[0-9a-f]+'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)base-uri 'none'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)frame-ancestors 'none'(?:;|$)/);
  const pageText = await page.text();
  assert.ok(pageText.includes(`T3 Agent Proxy: ${label} setup`));
  assert.ok(pageText.includes('id="requireCharts"'));
  assert.ok(pageText.includes('id="requireIssueLinking"'));
  assert.ok(pageText.includes('id="environmentRouting"'));
  assert.ok(pageText.includes('id="prToolRouting"'));
  assert.ok(pageText.includes('id="deviceRouting"'));
  assert.ok(pageText.includes('id="sudoAuthentication"'));
  assert.ok(pageText.includes('id="write"') && pageText.includes('id="read"'));
  const nodes = Object.fromEntries([key, 'form', 'status', 'requireCharts', 'requireIssueLinking', ...Object.keys({reviewWorkflow:1,prWaiting:1,browserRouting:1,environmentRouting:1,prToolRouting:1,deviceRouting:1,sudoAuthentication:1}), 'write', 'read'].map(id => [id, { value: '', checked: false }]));
  let submit;
  nodes.form.addEventListener = (_event, callback) => { submit = callback; };
  let posted;
  await new vm.Script(pageText.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1]).runInNewContext({
    document: { getElementById: id => nodes[id] ?? null }, location: { pathname: '/setup/test' },
    fetch: async (_url, options) => {
      if (options?.method === 'POST') posted = JSON.parse(options.body);
      return { ok: true, json: async () => ({ [key]: '/bin/sh', folders: { write: ['/first', '/second'], read: ['/third'] }, overrides: {} }) };
    },
  });
  assert.equal(nodes[key].value, '/bin/sh');
  assert.equal(nodes.write.value, '/first\n/second');
  assert.equal(nodes.read.value, '/third');
  assert.equal(nodes.requireCharts.checked, true);
  assert.equal(nodes.requireIssueLinking.checked, true);
  nodes.requireIssueLinking.checked = false;
  nodes.requireCharts.checked = false;
  await submit({ preventDefault() {} });
  assert.equal(posted.requireCharts, false);
  assert.equal(posted.requireIssueLinking, false);
  assert.equal(posted[key], '/bin/sh');
  assert.deepEqual(posted.folders, { write: ['/first', '/second'], read: ['/third'] });
  assert.equal('additionalWritableRoots' in posted, false);
  const forbidden = await fetch(url + '/config', { method: 'POST', headers: {
    origin: 'http://evil.invalid', 'content-type': 'application/json',
  }, body: JSON.stringify({ [key]: '/bin/sh' }) });
  assert.equal(forbidden.status, 404);
  const wrongToken = new URL(url);
  const tokenStart = wrongToken.pathname.lastIndexOf('/') + 1;
  const token = wrongToken.pathname.slice(tokenStart);
  wrongToken.pathname = wrongToken.pathname.slice(0, tokenStart) + token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
  assert.equal((await fetch(wrongToken)).status, 404);
  assert.equal((await fetch(new URL(`${wrongToken.pathname}/config`, wrongToken.origin))).status, 404);
  const current = await fetch(url + '/config');
  assert.equal(current.status, 200);
  // The setup page offers the earlier Codex-only list as the shared list.
  assert.deepEqual((await current.json()).folders, { write: provider === 'codex' ? ['/earlier'] : [], read: [] });
  const saved = await fetch(url + '/config', { method: 'POST', headers: {
    origin: new URL(url).origin, 'content-type': 'application/json',
  }, body: JSON.stringify({ [key]: '/bin/sh', folders: { write: ['/first/../first'], read: ['/third'] },
    requireCharts: false, requireIssueLinking: false, overrides: { reviewWorkflow: true, prWaiting: true, browserRouting: false, prToolRouting: false, deviceRouting: false, sudoAuthentication: false } }) });
  assert.equal(saved.status, 200);
  assert.equal((await new Promise(resolve => child.once('close', resolve))), 0);
  const stored = JSON.parse(await readFile(config));
  assert.equal(stored[key], '/bin/sh');
  assert.equal('additionalWritableRoots' in stored, false);
  assert.deepEqual(JSON.parse(await readFile(folders)), { write: ['/first'], read: ['/third'] });
  assert.equal(stored.requireCharts, false);
  assert.equal(stored.requireIssueLinking, false);
  assert.equal(stored.overrides.prToolRouting, false);
  assert.equal(stored.overrides.deviceRouting, false);
  assert.equal(stored.overrides.sudoAuthentication, false);
  assert.equal((await stat(config)).mode & 0o777, 0o600);
});
