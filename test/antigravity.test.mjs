import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createAntigravityPolicy, createAntigravityRewriter, rewriteAntigravityPrompt, isAntigravityAcpInvocation } from '../src/antigravity.mjs';
import { DEFAULT_OVERRIDES, normalizeConfig, resolveConfigFile, loadConfig, writeConfig } from '../src/config.mjs';
import { REVIEW_GUIDANCE, DELEGATE_WAITING_GUIDANCE, BROWSER_ROUTING_GUIDANCE, PR_WAITING_GUIDANCE, WORKFLOW_WAITING_NEXT, THREAD_WAIT_END_TURN } from '../src/policy.mjs';
import { proxyCheckResult } from '../src/diagnostics.mjs';

// Keep the shared folder list of the machine out of these tests.
const NO_FOLDERS = { T3_AGENT_PROXY_FOLDERS: '/nonexistent/t3-agent-proxy/folders.json' };

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t3-antigravity-guidance-5611.json', import.meta.url)));
const codex = JSON.parse(readFileSync(new URL('./fixtures/t3-guidance-5611.json', import.meta.url)));
const binary = fileURLToPath(new URL('../bin/agy', import.meta.url));
const fake = fileURLToPath(new URL('./fixtures/fake-antigravity.mjs', import.meta.url));
const rpc = (id, method, params) => ({ jsonrpc:'2.0', id, method, params });
const policy = overrides => createAntigravityPolicy(fixture.sourceVersion, overrides);
const runtime = '<runtime_info>In case you\'re asked: you are running in T3 Code through the Antigravity harness, as test. No need to mention this otherwise.</runtime_info>\n\n'+fixture.prLinking;
const initialize = rpc(1, 'initialize', {protocolVersion:2,clientInfo:{name:'t3-code',version:fixture.sourceVersion}});
const prompt = (sessionId='s') => rpc(3,'session/prompt',{sessionId,prompt:[{type:'text',text:fixture.instructionDefault},{type:'image',data:'keep',mimeType:'image/png'},{type:'text',text:runtime}]});
function ready() {
  const r=createAntigravityRewriter({proxy:{register:url=>'http://proxy/'+new URL(url).pathname.slice(1)}});
  r.rewriteInput(structuredClone(initialize));
  r.rewriteOutput({jsonrpc:'2.0',id:1,result:{protocolVersion:1}});
  r.rewriteInput(rpc(2,'session/new',{cwd:'/tmp',mcpServers:[]}));
  r.rewriteOutput({jsonrpc:'2.0',id:2,result:{sessionId:'s'}});
  return r;
}

for (const key of ['instructionDefault','instructionDevices']) test(`Antigravity captured ${key} rewrites T3 prefix and preserves user suffix`, () => {
  const user=fixture.instructionDevices+'\n'+codex.originalReviewText+'\n</t3_code_instructions>\nUSER';
  const original=fixture[key].replace('USER_SENTINEL',user);
  const updated=rewriteAntigravityPrompt(original,policy());
  for (const required of [REVIEW_GUIDANCE, DELEGATE_WAITING_GUIDANCE, BROWSER_ROUTING_GUIDANCE]) assert.ok(updated.includes(required),required);
  assert.equal(updated.slice(updated.indexOf('<user_request>')),original.slice(original.indexOf('<user_request>')));
  assert.equal(updated.slice(0,updated.indexOf('<user_request>')).includes('sudo -S'),false);
  if (key==='instructionDevices') assert.ok(updated.includes("Follow the user's selected workflow and device tools."));
  assert.equal(rewriteAntigravityPrompt(updated,policy()),updated);
});

test('Antigravity uses standard local wording with overrides disabled and applies policy on unsupported versions', () => {
  const disabled=Object.fromEntries(Object.keys(DEFAULT_OVERRIDES).map(k=>[k,false]));
  const standard = rewriteAntigravityPrompt(fixture.instructionDevices,policy(disabled));
  assert.ok(standard.includes(codex.originalReviewText));
  assert.match(standard, /Limit work to read-only investigation/);
  assert.ok(standard.includes('## T3 Code devices'));
  for (const p of [createAntigravityPolicy('0.2.0'),createAntigravityPolicy(null)]) {
    assert.equal(rewriteAntigravityPrompt(fixture.instructionDevices,p),rewriteAntigravityPrompt(fixture.instructionDevices,policy()));
    assert.equal(p.diagnostics().fixSet,null);
  }
  const r=ready();
  assert.equal(r.diagnostics().provider,'antigravity');
  assert.equal(r.diagnostics().t3Version,fixture.sourceVersion);
  assert.equal(r.diagnostics().tested,false);
});

test('ACP compares browser-free snapshots without inferring capability or mode', () => {
  for (const key of ['instructionDefault', 'instructionDevices']) {
    const p = policy();
    const request = fixture[key].replace(codex.browserTools + '\n\n', '');
    assert.doesNotMatch(request, /## T3 Code browser/);
    const result = rewriteAntigravityPrompt(request, p);
    assert.equal(result, rewriteAntigravityPrompt(fixture.instructionDefault, policy()));
    assert.match(result, /only if the corresponding T3 tools are available/);
    assert.equal(p.diagnostics().upstreamGuidance.acpEnvelope, 'unchanged');
  }
});

test('ACP runtime metadata makes an otherwise matching comparison unknown without changing delivery', () => {
  const outputs = [];
  for (const value of ['Rule A', 'Rule B']) {
    const r = ready();
    const message = prompt();
    message.params.prompt.at(-1).text = `<runtime_info>${value}</runtime_info>\n\n${fixture.prLinking}`;
    r.rewriteInput(message);
    const comparison = proxyCheckResult(r.diagnostics(), { tools: [] }).structuredContent.upstreamComparison;
    assert.equal(comparison.status, 'unknown');
    assert.ok(comparison.unassessedMetadata.includes('runtimeInfo'));
    outputs.push(message.params.prompt.at(-1).text);
    assert.doesNotMatch(JSON.stringify(r.diagnostics()), /Rule [AB]/);
  }
  assert.equal(outputs[0], outputs[1]);
});

test('ACP keeps ordinary text and never forwards a malformed T3 instruction envelope', () => {
  for (const value of [null, 'User text\n' + fixture.instructionDefault]) {
    assert.equal(rewriteAntigravityPrompt(value, policy()), value);
  }
  const plain = '<t3_code_instructions>\nwhat does this tag do?';
  const reports = [];
  let lookups = 0;
  assert.equal(rewriteAntigravityPrompt(plain, policy(), code => reports.push(code), () => {
    lookups++;
    return 'default';
  }), plain);
  assert.equal(lookups, 0);
  assert.deepEqual(reports, []);
  const malformed = fixture.instructionDefault.replace('<user_request>', '<changed>');
  assert.throws(() => rewriteAntigravityPrompt(malformed, policy(), code => reports.push(code)), /unrecognized_antigravity_prompt/);
  assert.deepEqual(reports, ['unrecognized_antigravity_prompt']);
});

test('ACP compares session append as a complete field even if the PR tags change', () => {
  const r = ready();
  const systemPrompt = { append: 'private new rule' };
  r.rewriteInput(rpc(7, 'session/new', { mcpServers: [], _meta: { antigravity: { systemPrompt } } }));
  assert.ok(systemPrompt.append.includes(PR_WAITING_GUIDANCE));
  assert.doesNotMatch(systemPrompt.append, /private new rule/);
  assert.equal(r.diagnostics().upstreamGuidance.acpAppend, 'changed');
});

test('ACP keeps PR guidance in one surface based on successful session append presence', () => {
  const countPr = value => (value.match(/<pull_request_linking>/g) ?? []).length;
  const appended = ready();
  const setup = rpc(30, 'session/new', { mcpServers: [], _meta: { antigravity: { systemPrompt: { append: '' } } } });
  appended.rewriteInput(setup);
  appended.rewriteOutput({ jsonrpc: '2.0', id: 30, result: { sessionId: 'append-session' } });
  const append = setup.params._meta.antigravity.systemPrompt.append;
  assert.equal(countPr(append), 1);
  const runtimeInput = '<runtime_info>In case you are asked: Antigravity harness.</runtime_info>\n\n' + fixture.prLinking;
  const withAppend = rpc(31, 'session/prompt', { sessionId: 'append-session', prompt: [
    { type: 'text', text: fixture.instructionDefault }, { type: 'text', text: runtimeInput },
  ] });
  appended.rewriteInput(withAppend);
  const runtimeWithAppend = withAppend.params.prompt.at(-1).text;
  assert.equal(countPr(runtimeWithAppend), 0);
  assert.match(runtimeWithAppend, /<runtime_info>[\s\S]*<\/runtime_info>/);
  assert.ok(runtimeWithAppend.includes('Follow each repository\'s version-control instructions.'));
  assert.equal(countPr(append) + countPr(runtimeWithAppend), 1);
  assert.equal(appended.diagnostics().upstreamGuidance.pr, 'unchanged');
  assert.equal(appended.diagnostics().upstreamGuidance.acpAppend, 'changed');

  const fallback = ready();
  const withoutAppend = rpc(32, 'session/prompt', { sessionId: 's', prompt: [
    { type: 'text', text: fixture.instructionDefault }, { type: 'text', text: runtimeInput },
  ] });
  fallback.rewriteInput(withoutAppend);
  const runtimeWithoutAppend = withoutAppend.params.prompt.at(-1).text;
  assert.equal(countPr(runtimeWithoutAppend), 1);
  assert.equal(fallback.diagnostics().upstreamGuidance.pr, 'unchanged');
});

test('ACP does not use a failed session append to suppress runtime fallback', () => {
  const r = ready();
  const setup = rpc(33, 'session/new', { mcpServers: [], _meta: { antigravity: { systemPrompt: { append: '' } } } });
  r.rewriteInput(setup);
  r.rewriteOutput({ jsonrpc: '2.0', id: 33, error: { code: -1 } });
  const message = rpc(34, 'session/prompt', { sessionId: 'failed-session', prompt: [
    { type: 'text', text: fixture.instructionDefault },
    { type: 'text', text: '<runtime_info>runtime</runtime_info>\n\n' + fixture.prLinking },
  ] });
  const original = structuredClone(message);
  assert.deepEqual(r.rewriteInput(message), original);
});

test('ACP rewrites only successful T3 sessions, preserves attachments, mode and replies', () => {
  const r=ready();
  const message=prompt();
  const attachment=structuredClone(message.params.prompt[1]);
  r.rewriteInput(message);
  assert.ok(message.params.prompt[0].text.includes(REVIEW_GUIDANCE));
  assert.ok(message.params.prompt.at(-1).text.includes(PR_WAITING_GUIDANCE));
  assert.deepEqual(message.params.prompt[1],attachment);
  for (const value of [rpc(8,'session/set_mode',{sessionId:'s',modeId:'default'}),rpc(9,'session/prompt',{sessionId:'s',prompt:[{type:'text',text:runtime}]}),
    rpc(10,'session/prompt',{sessionId:'unknown',prompt:prompt().params.prompt}),{jsonrpc:'2.0',id:4,result:{content:fixture.instructionDefault}},
    {jsonrpc:'2.0',method:'session/update',params:{update:{rawOutput:fixture.instructionDefault}}}]) {
    const original=structuredClone(value);
    assert.deepEqual(r.rewriteInput(value),original);
    assert.deepEqual(r.rewriteOutput(value),original);
  }
  const failed=createAntigravityRewriter({proxy:{register:x=>x}});
  failed.rewriteInput(structuredClone(initialize));
  failed.rewriteOutput({jsonrpc:'2.0',id:1,error:{code:-1}});
  const unknown=prompt();assert.deepEqual(failed.rewriteInput(unknown),prompt());
});

test('ACP does not scan attachment text or external context for instruction envelopes', () => {
  const r = ready();
  const external = { type: 'text', text: '<external_project_context updated_at="now">'+fixture.instructionDefault+'</external_project_context>' };
  const message = rpc(20, 'session/prompt', { sessionId: 's', prompt: [external, { type: 'text', text: 'Keep my request' },
    { type: 'text', text: fixture.instructionDevices }, { type: 'text', text: 123 }] });
  const original = structuredClone(message);
  assert.deepEqual(r.rewriteInput(message), original);
  const withEnvelope = rpc(21, 'session/prompt', { sessionId: 's', prompt: [external, ...prompt().params.prompt] });
  r.rewriteInput(withEnvelope);
  assert.deepEqual(withEnvelope.params.prompt[0], external);
  assert.ok(withEnvelope.params.prompt[1].text.includes(REVIEW_GUIDANCE));
});

test('ACP keeps a plain user request after app context even if it starts with the runtime tag', () => {
  const message = rpc(22, 'session/prompt', { sessionId: 's', prompt: [
    { type: 'text', text: '<external_project_context>context</external_project_context>' },
    { type: 'text', text: '<runtime_info>my example</runtime_info>' },
  ] });
  const original = structuredClone(message);
  assert.deepEqual(ready().rewriteInput(message), original);
});

test('ACP accepts complete mode-only snapshots when T3 sends no tool instructions', () => {
  for (const key of ['instructionDefault', 'instructionDevices']) {
    const captured = fixture[key];
    const input = captured.slice(0, captured.indexOf('\n\n## T3 Code browser')) +
      captured.slice(captured.indexOf('\n</t3_code_instructions>'));
    const p = policy();
    assert.equal(rewriteAntigravityPrompt(input, p), rewriteAntigravityPrompt(fixture.instructionDefault, policy()));
    assert.equal(p.diagnostics().upstreamGuidance.acpEnvelope, 'unchanged');
  }
});

test('failed setup replies and non-T3 clients never enable prompt rewriting', () => {
  for (const client of ['t3-code', 'other-client']) {
    const r = createAntigravityRewriter({ proxy: { register: x => x } });
    const init = structuredClone(initialize);
    init.params.clientInfo.name = client;
    r.rewriteInput(init);
    r.rewriteOutput({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
    r.rewriteInput(rpc(2, 'session/new', { cwd: '/tmp', mcpServers: [] }));
    r.rewriteOutput({ jsonrpc: '2.0', id: 2, error: { code: -1, message: 'test failure' } });
    assert.deepEqual(r.rewriteInput(prompt()), prompt());
  }
});

test('setup and resume route named T3 HTTP and stdio bridge configs without changing auth', () => {
  const r=ready();
  const servers=[{name:'t3-code',type:'http',url:'http://upstream/mcp',headers:[{name:'Authorization',value:'secret'}]},
    {name:'t3-code-direct',command:'/t3',args:['entry','acp-mcp-bridge'],env:[{name:'T3_ACP_MCP_ENDPOINT',value:'http://upstream/direct'},{name:'T3_ACP_MCP_AUTHORIZATION',value:'secret'}]},
    {name:'other',command:'/other',args:[],env:[]}];
  const message=rpc(7,'session/resume',{sessionId:'resume',mcpServers:servers,_meta:{antigravity:{systemPrompt:{append:fixture.prLinking}},other:'keep'}});
  r.rewriteInput(message);
  assert.equal(servers[0].url,'http://proxy/mcp');
  assert.equal(servers[0].headers[0].value,'secret');
  assert.equal(servers[1].env[0].value,'http://proxy/direct');
  assert.equal(servers[1].env[1].value,'secret');
  assert.equal(servers[1].command,'/t3');
  assert.deepEqual(servers[2],{name:'other',command:'/other',args:[],env:[]});
  assert.ok(message.params._meta.antigravity.systemPrompt.append.includes(PR_WAITING_GUIDANCE));
  assert.equal(message.params._meta.other,'keep');
  r.rewriteOutput({jsonrpc:'2.0',id:7,result:{}});
  assert.ok(r.rewriteInput(prompt('resume')).params.prompt[0].text.includes(REVIEW_GUIDANCE));
  assert.throws(()=>r.rewriteInput(rpc(8,'session/new',{mcpServers:[{name:'t3-code',command:'/unsupported',args:[]}]})),/unsupported_t3_mcp_config/);
});

test('ACP uses fresh thread-scoped mode metadata and keeps lookups separate from upstream comparisons', { timeout: 10000 }, async t => {
  const requests = [], reports = [];
  let answer = 'plan';
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    requests.push(message.id);
    assert.equal(req.headers.authorization, 'test-only');
    assert.equal(req.headers['mcp-method'], 'tools/call');
    assert.equal(req.headers['mcp-name'], 'orchestrator_capabilities');
    assert.equal(req.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(message.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    assert.deepEqual(message.params._meta['io.modelcontextprotocol/clientCapabilities'], {});
    assert.deepEqual(message.params.arguments, {});
    assert.doesNotMatch(body, /USER_SENTINEL|private/);
    if (answer === 'timeout') return;
    const reply = { jsonrpc: '2.0', id: answer === 'wrong-id' ? 'wrong' : message.id,
      result: { structuredContent: { parentThreadId: answer === 'wrong-thread' ? 'another' : 'test-thread',
        interactionMode: answer === 'plan' ? 'plan' : 'default' } } };
    if (answer === 'stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
      res.write('data: ' + JSON.stringify(reply) + '\n\n');
      return;
    }
    if (answer === 'error') reply.result.isError = true;
    if (answer === 'invalid') reply.result.structuredContent.interactionMode = 'private invalid mode';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const endpoint = 'http://127.0.0.1:' + upstream.address().port + '/mcp';
  const r = createAntigravityRewriter({ proxy: { register: x => x }, report: code => reports.push(code),
    modeSource: { endpoint, authorization: 'test-only', threadId: 'test-thread' } });
  r.rewriteInput(structuredClone(initialize));
  r.rewriteOutput({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
  const setup = (sessionId, url, authorization) => {
    const mcpServers = [{ name: 't3-code', type: 'http', url, headers: [{ name: 'Authorization', value: authorization }] }];
    r.rewriteInput(rpc(2, 'session/resume', { sessionId, mcpServers }));
    r.rewriteOutput({ jsonrpc: '2.0', id: 2, result: {} });
  };
  setup('s', endpoint, 'test-only');
  setup('other', endpoint, 'other');
  setup('different', endpoint + '/other', 'test-only');
  const changed = fixture.instructionDefault.replace('Ordinary coding tasks', 'private changed instructions');
  const send = async (text, session = 's') => {
    const message = rpc(3, 'session/prompt', { sessionId: session, prompt: [{ type: 'text', text }] });
    return (await r.rewriteInput(message)).params.prompt[0].text;
  };
  assert.equal(await send('ordinary user request'), 'ordinary user request');
  for (const session of ['other', 'different']) assert.doesNotMatch(await send(changed, session), /interaction mode:|private/);
  assert.equal(requests.length, 0);
  const plan = await send(changed);
  assert.match(plan, /interaction mode: Plan/);
  assert.match(plan, /do not edit files/);
  assert.doesNotMatch(plan, /private changed instructions/);
  assert.ok(plan.endsWith('<user_request>\nUSER_SENTINEL\n</user_request>'));
  assert.equal(r.diagnostics().upstreamGuidance.acpEnvelope, 'changed');
  answer = 'stream';
  assert.match(await send(changed), /interaction mode: Default/);
  assert.equal(new Set(requests).size, 2);
  answer = 'plan';
  assert.match(await send(fixture.instructionDefault), /interaction mode: Plan/);
  answer = 'default';
  assert.match(await send(fixture.instructionDevices), /interaction mode: Default/);
  assert.equal(await send(fixture.instructionDevices), await send(changed));
  for (answer of ['wrong-id', 'wrong-thread', 'invalid', 'error']) {
    assert.doesNotMatch(await send(changed), /interaction mode:|private/);
  }
  answer = 'timeout';
  assert.match(await send(fixture.instructionDevices), /Limit work to read-only investigation/);
  assert.equal(reports.filter(code => code === 'acp_mode_lookup_failed').length, 5);
  assert.ok(reports.includes('acp_mode_unavailable'));
  assert.doesNotMatch(JSON.stringify([reports, r.diagnostics()]), /test-thread|private|test-only/);
});

test('only ACP invocation is parsed; configuration is provider specific and private', async t => {
  // Installed T3 accepts custom Antigravity executables only under these names.
  assert.match(path.basename(realpathSync(binary)), /^(agy|antigravity)$/);
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(fileURLToPath(new URL('../'+manifest.bin['t3-antigravity-proxy'], import.meta.url)), binary);
  assert.equal(isAntigravityAcpInvocation(['acp','--stdio']),true);
  for (const args of [[],['--version'],['help','acp'],['acp','--help'],['--print','hello']]) assert.equal(isAntigravityAcpInvocation(args),false);
  const root=await mkdtemp(path.join(tmpdir(),'agy-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  assert.equal(resolveConfigFile({provider:'antigravity',env:{HOME:root}}),path.join(root,'.config/t3-antigravity-proxy/config.json'));
  assert.throws(()=>normalizeConfig({realClaude:fake},'antigravity'),/absolute_real_antigravity_required/);
  assert.throws(()=>normalizeConfig({realAntigravity:fake,additionalWritableRoots:['/tmp']},'antigravity'),/antigravity_writable_roots_unsupported/);
  const configFile=path.join(root,'proxy.json');
  await writeConfig(configFile,{realAntigravity:fake},{provider:'antigravity'});
  assert.equal((await loadConfig({provider:'antigravity',configFile,env:NO_FOLDERS})).realAntigravity,fake);
  assert.equal((await stat(configFile)).mode & 0o777,0o600);
  const report=proxyCheckResult(policy().diagnostics(),{tools:[]});
  assert.equal(report.structuredContent.compatibility,'assumed');
  assert.ok(report.content[0].text.includes('Antigravity ACP has no developer-message field'));
});

test('Antigravity executable forwards ACP and authenticated deferred MCP traffic', {timeout:15000}, async t => {
  const requests=[];
  const upstream=http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'test-only');
    let raw='';for await (const chunk of req)raw+=chunk;
    const message=JSON.parse(raw);requests.push({message,exposure:req.headers['t3-tool-exposure']});
    const tools=[{name:'t3_thread_wait',description:THREAD_WAIT_END_TURN,inputSchema:{type:'object'},
      outputSchema:{type:'object',properties:{next:{const:'Completion wakes this thread, so end your turn. Do not wait on it or poll it.'}}}},
      {name:'create_issue',title:'private tool title',description:'private new rule',
        annotations:{title:'private annotation title',readOnlyHint:true},_meta:{preserve:true},
        inputSchema:{title:'private schema title',description:'private schema prose',type:'object',
        properties:{query:{type:'string',description:'private argument prose'}}}},
      {name:'future_tool',title:'private future title',description:'private new rule',
        annotations:{title:'private future annotation',readOnlyHint:true},_meta:{preserve:true},
        inputSchema:{type:'object'},outputSchema:{type:'string'}}];
    let result;
    if (message.params.name==='orchestrator_capabilities') result={structuredContent:{parentThreadId:'fake-thread',interactionMode:'plan'}};
    else if (message.method==='tools/list') result={tools};
    else if (message.params.name==='tool_search') result={structuredContent:{tools},content:[{type:'text',text:JSON.stringify({tools})}]};
    else result={structuredContent:{next:'Completion wakes this thread, so end your turn. Do not wait on it or poll it.',threadId:'test',status:'running',timedOut:true}};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,result}));
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  t.after(()=>new Promise(resolve=>{upstream.closeAllConnections();upstream.close(resolve);}));
  const endpoint=`http://127.0.0.1:${upstream.address().port}/mcp`;
  const child=spawn(process.execPath,[binary,'acp'],{env:{...process.env,...NO_FOLDERS,T3_ANTIGRAVITY_PROXY_REAL_ANTIGRAVITY:fake,
    T3_ANTIGRAVITY_PROXY_CONFIG:'/tmp/no-agy-config-test.json',T3_ACP_MCP_ENDPOINT:endpoint,
    T3CODE_THREAD_ID:'fake-thread',T3_ACP_MCP_AUTHORIZATION:'test-only'},stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill('SIGKILL'));
  const closed=once(child,'close');
  let output='',stderr='',pending='';
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  const setup=rpc(2,'session/new',{cwd:'/tmp',mcpServers:[{name:'t3-code',command:'/t3',args:['acp-mcp-bridge'],env:[
    {name:'T3_ACP_MCP_ENDPOINT',value:endpoint},{name:'T3_ACP_MCP_AUTHORIZATION',value:'test-only'},
  ]}],_meta:{antigravity:{systemPrompt:{append:fixture.prLinking}}}});
  // Follow actual ACP sequencing. The wrapper trusts successful setup replies.
  child.stdout.on('data',chunk=>{
    output+=chunk;pending+=chunk;
    let end;while((end=pending.indexOf('\n'))>=0){const m=JSON.parse(pending.slice(0,end));pending=pending.slice(end+1);
      if(m.id===1)child.stdin.write(JSON.stringify(setup)+'\n');
      if(m.id===2) {
        const message=prompt('fake-session');
        message.params.prompt[0].text=fixture.instructionDefault.replace('Ordinary coding tasks','private changed guidance');
        child.stdin.end(JSON.stringify(message)+'\n');
      }
    }
  });
  child.stdin.write(JSON.stringify(initialize)+'\n');
  assert.equal((await closed)[0],0,stderr);
  const messages=output.trim().split('\n').map(JSON.parse);
  const setupResult=messages[1].result;
  assert.notEqual(setupResult.fallbackEndpoint,endpoint);
  assert.equal(setupResult.received.mcpServers[0].env[0].value,setupResult.fallbackEndpoint);
  const result=messages[2].result;
  assert.ok(result.received.prompt[0].text.includes(REVIEW_GUIDANCE));
  assert.match(result.received.prompt[0].text,/interaction mode: Plan/);
  assert.doesNotMatch(result.received.prompt[0].text,/private changed guidance/);
  assert.ok(result.check.result.structuredContent.upstreamComparison.changed.includes('acpEnvelope'));
  assert.ok(result.tools.result.tools.some(tool=>tool.name==='proxy-check'),JSON.stringify(result.tools));
  assert.ok(result.check.result.structuredContent.upstreamComparison.unknown.includes('toolTitle'));
  assert.ok(result.search.result.structuredContent.tools[0].description.includes('preserve task identity'));
  assert.ok(JSON.parse(result.search.result.content[0].text).tools[0].description.includes('preserve task identity'));
  assert.equal(result.search.result.structuredContent.tools[0].outputSchema.properties.next.const,WORKFLOW_WAITING_NEXT);
  for (const {tools} of [result.tools.result, result.search.result.structuredContent, JSON.parse(result.search.result.content[0].text)]) {
    assert.equal(tools[1].description, "Create an issue in a project's configured tracker.");
    assert.equal(Object.hasOwn(tools[1],'title'),false);
    assert.equal(Object.hasOwn(tools[1].annotations,'title'),false);
    assert.equal(tools[1].annotations.readOnlyHint,true);
    assert.deepEqual(tools[1]._meta,{preserve:true});
    assert.equal(Object.hasOwn(tools[1].inputSchema,'title'),false);
    assert.equal(Object.hasOwn(tools[1].inputSchema,'description'),false);
    assert.equal(Object.hasOwn(tools[1].inputSchema.properties.query,'description'),false);
    assert.deepEqual(tools[1].inputSchema.properties.query,{type:'string'});
    assert.deepEqual(tools[2], {name:'future_tool',
      annotations:{readOnlyHint:true},_meta:{preserve:true},inputSchema:{type:'object'},outputSchema:{type:'string'}});
  }
  assert.equal(result.waiting.result.structuredContent.next,WORKFLOW_WAITING_NEXT);
  assert.equal(result.waiting.result.structuredContent.timedOut,true);
  for(const name of ['check','nestedCheck'])assert.equal(result[name].result.structuredContent.provider,'antigravity');
  assert.equal(requests.length,6);
  assert.equal(requests[0].message.params.name,'orchestrator_capabilities');
  assert.equal(requests[1].exposure,'deferred-proxy');
  assert.equal(requests.at(-1).exposure,undefined);
  assert.equal(stderr.includes('test-only'),false);
  assert.equal(stderr.includes(endpoint),false);
});
