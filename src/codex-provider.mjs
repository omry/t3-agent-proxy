import { LocalReply } from './framing.mjs';

function rejectTurn(message, reason) {
  if (message.id === undefined) return new LocalReply();
  return new LocalReply({ ...(message.jsonrpc === '2.0' ? { jsonrpc: '2.0' } : {}),
    id: message.id, error: { code: -32600, message: reason } });
}

// T3 reads effective configuration before resuming a native thread. Use that
// response, rather than a provider-instance name. Never retain the rest of
// the configuration (it can contain secrets).
export function createCodexProviderGuard(report = () => {}) {
  const requests = new Map();
  const providers = new Map();
  const reads = new Map();
  const threadCwds = new Map();
  const resumes = new Map();
  const rejected = new Set();
  const cwdKey = params => typeof params?.cwd === 'string' ? params.cwd : '';
  const provider = value => typeof value === 'string' && value.trim() ? value : undefined;
  return {
    async input(message) {
      const params = message?.params;
      if (message?.method === 'config/read' && message.id !== undefined) {
        const cwd = cwdKey(params);
        if (cwd) {
          providers.delete(cwd);
          reads.set(cwd, message.id);
          requests.set(message.id, { kind: 'config', cwd });
        }
      }
      if (message?.id !== undefined && ['thread/start', 'thread/fork', 'thread/read'].includes(message.method)) {
        requests.set(message.id, { kind: 'thread' });
      }
      if (message?.method === 'thread/resume' && message.id !== undefined && typeof params?.threadId === 'string') {
        // T3 can omit cwd when reloading a thread. Remember its directory,
        // not its old provider, so a new config/read takes effect.
        const cwd = cwdKey(params);
        // An explicit request override has precedence over effective startup
        // configuration, including CLI -c overrides.
        const intended = provider(params.modelProvider) ?? provider(params.config?.model_provider) ?? providers.get(cwd);
        const remembered = cwd ? undefined : threadCwds.get(params.threadId);
        const selected = intended ?? providers.get(remembered);
        if (selected) params.modelProvider = selected;
        const { promise: done, resolve } = Promise.withResolvers();
        // All queued frames share the same deadline, even when read serially.
        const timer = setTimeout(resolve, 60_000, false).unref();
        const request = { kind: 'resume', threadId: params.threadId, cwd, remembered, intended, done, resolve, timer };
        requests.set(message.id, request);
        resumes.set(params.threadId, request);
      }
      if (['turn/start', 'turn/steer'].includes(message?.method) && typeof params?.threadId === 'string') {
        const pending = resumes.get(params.threadId);
        if (pending && !await pending.done) return rejectTurn(message, 'Timed out waiting for the thread to resume.');
        if (rejected.has(params.threadId)) return rejectTurn(message, 'Cannot send input after a failed thread resume.');
      }
      return message;
    },
    output(message) {
      if (message?.method || message?.id === undefined) return message;
      const request = requests.get(message.id);
      if (!request) return message;
      requests.delete(message.id);
      if (request.kind === 'config') {
        if (reads.get(request.cwd) !== message.id) return message;
        reads.delete(request.cwd);
        // Codex 0.179.0 represents its built-in OpenAI default with null.
        // A configured provider (including a custom default or CLI override)
        // is returned as a string and must always take precedence.
        const value = message.result?.config?.model_provider;
        const selected = value === null ? 'openai' : provider(value);
        if (selected) providers.set(request.cwd, selected);
        else providers.delete(request.cwd);
        return message;
      }
      const thread = message.result?.thread;
      const cwd = cwdKey(thread);
      if (request.kind === 'thread') {
        if (!message.error && typeof thread?.id === 'string' && cwd) threadCwds.set(thread.id, cwd);
        return message;
      }
      // For inferred directories, the matching reply takes precedence over
      // a previous thread/read. Explicit request selections still win.
      const returnedCwd = thread?.id === request.threadId ? cwd : '';
      const intended = request.intended ?? providers.get(request.cwd || returnedCwd || request.remembered);
      const actual = provider(message.result?.modelProvider);
      if (!message.error && (!intended || actual !== intended || (thread?.id && thread.id !== request.threadId))) {
        report(intended ? 'codex_resume_provider_mismatch' : 'codex_resume_provider_unknown');
        delete message.result;
        message.error = { code: -32600, message: 'Cannot resume this thread on the selected model provider. Start a new native thread and hand off conversation context.' };
      }
      clearTimeout(request.timer);
      request.resolve(true);
      // A late response to an older resume cannot authorize a new turn.
      if (resumes.get(request.threadId) !== request) return message;
      resumes.delete(request.threadId);
      if (message.error) rejected.add(request.threadId);
      else {
        rejected.delete(request.threadId);
        if (returnedCwd || request.cwd) threadCwds.set(request.threadId, returnedCwd || request.cwd);
      }
      return message;
    },
    close() {
      for (const request of requests.values()) {
        if (request.kind !== 'resume') continue;
        clearTimeout(request.timer);
        rejected.add(request.threadId);
        request.resolve(true);
      }
      requests.clear(); reads.clear(); providers.clear(); threadCwds.clear(); resumes.clear();
    },
  };
}
