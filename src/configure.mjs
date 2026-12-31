import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DEFAULT_OVERRIDES, PROVIDERS, findExecutable, normalizeConfig, writeConfig } from './config.mjs';
import { loadFolders, normalizeFolders, resolveFoldersFile, writeFolders } from './folders.mjs';

const MAX_CONFIG_BYTES = 32 * 1024;
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;

function headers(extra = {}, nonce = 'setup') {
  return { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`, ...extra };
}

function send(response, status, body, contentType = 'application/json', nonce) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  response.writeHead(status, headers({ 'content-type': contentType, 'content-length': Buffer.byteLength(data) }, nonce));
  response.end(data);
}

async function boundedBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_CONFIG_BYTES) throw new Error('request_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function page(nonce, provider) {
  const { label, key } = PROVIDERS[provider];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>T3 Agent Proxy: ${label} setup</title><style>
body{font:16px system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fafafa}
main{background:white;border:1px solid #ddd;border-radius:12px;padding:2rem;box-shadow:0 2px 12px #0001}
label{display:block;font-weight:600;margin-top:1rem}input,textarea{box-sizing:border-box;width:100%;font:inherit;padding:.6rem;margin-top:.35rem;border:1px solid #aaa;border-radius:6px}
textarea{min-height:6rem}fieldset{border:0;padding:0;margin:0}button{margin-top:1.5rem;padding:.65rem 1rem;font:inherit;font-weight:600}#status{min-height:1.5rem;margin-top:1rem}
</style></head><body><main><h1>T3 Agent Proxy: ${label} setup</h1>
<p>This page edits the local proxy configuration. It is available only from this machine and closes after a successful save.</p>
<form id="form"><label>${label} executable<input id="${key}" required autocomplete="off"></label>
<fieldset><legend>Extra folders for every agent</legend>
<p>Codex, Claude and Antigravity share this list.</p>
<label>Folders agents can write to<textarea id="write" placeholder="One absolute path per line"></textarea></label>
<label>Folders agents can read<textarea id="read" placeholder="One absolute path per line"></textarea></label></fieldset>
<label><input type="checkbox" id="requireCharts"> Require charts for trends and comparisons</label>
<label><input type="checkbox" id="requireIssueLinking"> Require linking issues you work on or file in T3</label>
<fieldset><legend>Guidance overrides</legend>
<label><input type="checkbox" id="reviewWorkflow"> Review workflow</label>
<label><input type="checkbox" id="prWaiting"> PR waiting</label>
<label><input type="checkbox" id="prToolRouting"> PR tool choice</label>
<label><input type="checkbox" id="browserRouting"> Browser routing</label>
<label><input type="checkbox" id="environmentRouting"> Environment routing</label>
<label><input type="checkbox" id="deviceRouting"> Device tool choice</label>
<label><input type="checkbox" id="sudoAuthentication"> Remove T3 sudo instructions</label></fieldset>
<button type="submit">Save configuration</button><p id="status" role="status"></p></form></main>
<script nonce="${nonce}">const $=id=>document.getElementById(id);const status=$('status');
async function load(){const r=await fetch(location.pathname+'/config',{cache:'no-store'});if(!r.ok)throw Error('load_failed');const c=await r.json();$('${key}').value=c.${key}||'';for(const k of ['requireCharts','requireIssueLinking'])$(k).checked=c[k]!==false;for(const k of ['write','read'])$(k).value=(c.folders?.[k]||[]).join('\\n');for(const k of ['reviewWorkflow','prWaiting','browserRouting','environmentRouting','prToolRouting','deviceRouting','sudoAuthentication'])$(k).checked=c.overrides?.[k]!==false;if(c.foldersInvalid)status.textContent='The shared folder list is invalid, so it is empty here. Saving replaces it.'}
$('form').addEventListener('submit',async e=>{e.preventDefault();status.textContent='Saving…';const c={${key}:$('${key}').value.trim(),requireCharts:$('requireCharts').checked,requireIssueLinking:$('requireIssueLinking').checked,folders:Object.fromEntries(['write','read'].map(k=>[k,$(k).value.split(/\\r?\\n/).map(x=>x.trim()).filter(Boolean)])),overrides:{reviewWorkflow:$('reviewWorkflow').checked,prWaiting:$('prWaiting').checked,browserRouting:$('browserRouting').checked,environmentRouting:$('environmentRouting').checked,prToolRouting:$('prToolRouting').checked,deviceRouting:$('deviceRouting').checked,sudoAuthentication:$('sudoAuthentication').checked}};const r=await fetch(location.pathname+'/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(c)});const b=await r.json().catch(()=>({}));status.textContent=r.ok?'Saved. You can close this page.':(b.error||'Save failed.')});load().catch(()=>status.textContent='Could not load the current configuration.');</script></body></html>`;
}

async function initialConfig(configFile, env, provider) {
  try {
    const { additionalWritableRoots, ...config } = normalizeConfig(JSON.parse(await readFile(configFile, 'utf8')), provider);
    // Saving moves the earlier Codex-only list into the shared one.
    return { ...config, folders: { write: additionalWritableRoots ?? [], read: [] } };
  } catch {
    const { key, executable } = PROVIDERS[provider];
    return { [key]: findExecutable(executable, env), requireCharts: true, requireIssueLinking: true, overrides: { ...DEFAULT_OVERRIDES } };
  }
}

function requestIsLocal(request, origin, host) {
  if (request.headers.host !== host) return false;
  const requestOrigin = request.headers.origin;
  return requestOrigin === undefined || requestOrigin === origin;
}

export async function runConfigurator({ configFile, env = process.env, input = process.stdin, output = process.stdout, provider = 'codex' } = {}) {
  const token = randomBytes(32).toString('hex');
  const foldersFile = resolveFoldersFile({ env });
  const config = { folders: { write: [], read: [] }, ...await initialConfig(configFile, env, provider) };
  // Keep the page available when the list is invalid, so that it can be corrected here.
  try { config.folders = await loadFolders({ foldersFile, env }) ?? config.folders; }
  catch { config.folders = { write: [], read: [] }; config.foldersInvalid = true; }
  let saved = false;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const server = http.createServer(async (request, response) => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const origin = `http://127.0.0.1:${port}`;
    const base = `/setup/${token}`;
    if (!requestIsLocal(request, origin, request.headers.host)) return send(response, 404, { error: 'not_found' });
    if (request.method === 'GET' && request.url === base) {
      const nonce = randomBytes(16).toString('hex');
      return send(response, 200, page(nonce, provider), 'text/html; charset=utf-8', nonce);
    }
    if (request.method === 'GET' && request.url === `${base}/config`) return send(response, 200, config);
    if (request.method !== 'POST' || request.url !== `${base}/config`) return send(response, 404, { error: 'not_found' });
    try {
      const { folders, foldersInvalid: _state, additionalWritableRoots: _moved, ...parsed } = JSON.parse(await boundedBody(request));
      const checked = normalizeFolders(folders ?? config.folders, { env });
      normalizeConfig(parsed, provider);
      // Write the shared list first. The earlier list is dropped after it moves.
      await writeFolders(foldersFile, checked, { env });
      const { additionalWritableRoots: _empty, ...next } = await writeConfig(configFile, parsed, { provider });
      Object.assign(config, next, { folders: checked });
      saved = true;
      send(response, 200, { ok: true });
      resolveDone();
    } catch (error) {
      send(response, error.message === 'request_too_large' ? 413 : 400,
        { error: error.message === 'request_too_large' ? 'request_too_large' : 'invalid_proxy_config' });
    }
  });
  server.requestTimeout = 15_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/setup/${token}`;
  output.write(`t3-${provider}-proxy: open ${url}\n`);
  const timer = setTimeout(resolveDone, SETUP_TIMEOUT_MS);
  timer.unref();
  const onSignal = () => resolveDone();
  input.once('close', onSignal);
  try { await done; } finally {
    clearTimeout(timer);
    input.off('close', onSignal);
    await new Promise(resolve => server.close(resolve));
  }
  return saved ? 0 : 1;
}
