import { createHash } from 'node:crypto';
import { MESSAGE_LINE_LIMIT, normalizeSenderNotice } from './message-formats.mjs';
import snapshots from './upstream-snapshots.json' with { type: 'json' };

const labels = {
  unchanged: '✅ Unchanged — matches the reviewed snapshot.',
  changed: '⚠️ Changed — upstream wording needs review.',
  unknown: '❓ Unknown — insufficient evidence to compare.',
};

// These are patterns in ordinary message text. Matching one cannot establish
// its origin. Snapshot comparisons never select a delivery rule.
const messageSurfaces = ['senderNotice', 'messageReference', 'taskReference'];

function observeMessage(text, compare) {
  if (typeof text !== 'string') return;
  // Inspect only the leading notice and/or reference, never search a body
  // for instructions. Limit work even for very long, unframed input.
  const limit = MESSAGE_LINE_LIMIT;
  const firstLine = value => value.slice(0, limit + 2).split(/\r?\n/, 1)[0];
  let line = firstLine(text);
  if (line.startsWith('[T3 Code:')) {
    if (line.length > limit) return compare('senderNotice', undefined);
    compare('senderNotice', normalizeSenderNotice(line));
    const body = text.slice(line.length);
    const separator = /^\r?\n\r?\n/.exec(body);
    if (!separator) return;
    line = firstLine(body.slice(separator[0].length));
  }
  const task = /^Delegated tasks? finished\./.test(line);
  if (!task && !line.startsWith('Read the message with t3_')) return;
  const surface = task ? 'taskReference' : 'messageReference';
  const start = line.search(/[\[{]/);
  if (start < 0 || line.length > limit) return compare(surface, undefined);
  const header = line.slice(0, start);
  let args;
  try { args = JSON.parse(line.slice(start)); } catch { return compare(surface, undefined); }
  const isId = id => typeof id === 'string' && id.length > 0;
  if (Array.isArray(args)) {
    if (!task || args.length < 2 || !args.every(isId)) return compare(surface, undefined);
    return compare(surface, header + '["ID"]');
  }
  const keys = task ? ['taskId'] : ['threadId', 'itemId'];
  if (!keys.every(key => isId(args?.[key]))) return compare(surface, undefined);
  for (const key of keys) args[key] = 'ID';
  compare(surface, header + JSON.stringify(args));
}

const claudeWorkspaceFrame = /(?:^|\n\n)<workspace_folders>(?:(?!<\/?workspace_folders)[\s\S])*<\/workspace_folders>(?=\n\n|$)/g;

function removeClaudeWorkspaceFrames(value) {
  const field = value.replaceAll('\r\n', '\n');
  let scanFrom = 0;
  if (field.startsWith('<runtime_info>')) {
    const runtime = /^<runtime_info>[\s\S]*?<\/runtime_info>(?:\n\n|$)/.exec(field);
    if (!runtime) return undefined;
    scanFrom = runtime[0].endsWith('\n\n') ? runtime[0].length - 2 : runtime[0].length;
  }

  const frames = [...field.matchAll(claudeWorkspaceFrame)].filter(match => match.index >= scanFrom);
  if (frames.length === 0) return undefined;

  const beginsWithWorkspaceFrame = frames[0].index === 0;
  const parts = [];
  let cursor = 0;
  for (const frame of frames) {
    if (frame.index < cursor) return undefined;
    parts.push(field.slice(cursor, frame.index));
    cursor = frame.index + frame[0].length;
  }
  parts.push(field.slice(cursor));
  let remaining = parts.join('');
  if (/<\/?workspace_folders/.test(remaining)) return undefined;
  if (beginsWithWorkspaceFrame) remaining = remaining.replace(/^\n\n/, '');
  return remaining;
}

export function upstreamComparison(guidance = {}) {
  const upstream = Object.entries(guidance);
  const formats = messageSurfaces.filter(key => Object.hasOwn(guidance, key));
  const unassessedMetadata = upstream.filter(([, status]) => status === 'unassessed').map(([name]) => name);
  const changed = upstream.filter(([, status]) => status === 'changed').map(([name]) => name);
  const unknown = upstream.filter(([, status]) => status === 'unknown').map(([name]) => name);
  const compared = upstream.filter(([, status]) => status !== 'unknown' && status !== 'unassessed').length;
  const status = changed.length ? 'changed' : !compared || unknown.length || unassessedMetadata.length ? 'unknown' : 'unchanged';
  return { status, label: labels[status], changed, unknown, unassessedMetadata,
    scope: 'observed instruction text, tool descriptions, tool titles and schema annotations with reviewed snapshots' +
      (formats.length ? ', plus observed message formats (' + formats.join(', ') + '). Format matches cannot verify authorship' : ''), compared };
}

// Accept only fixed surface names from the adapters. Never retain input text,
// model IDs, file paths or unreviewed tool names. The observer has no output
// channel to the instruction renderer.
export function createUpstreamReview(report) {
  const observations = new Map();
  function compare(surface, value) {
    let hasClaudeWorkspace = false;
    if (surface === 'claudeAppend' && typeof value === 'string') {
      const remaining = removeClaudeWorkspaceFrames(value);
      if (remaining !== undefined) {
        unassessed('workspace');
        hasClaudeWorkspace = true;
        value = remaining.length > 0 ? remaining : undefined;
      }
    }
    if (surface === 'workspace' && typeof value === 'string' && /^<workspace_folders>[\s\S]*<\/workspace_folders>$/.test(value)) {
      unassessed(surface);
      return;
    }
    const references = snapshots[surface];
    let status = 'unknown';
    if (Array.isArray(references) && typeof value === 'string') {
      const digest = createHash('sha256').update(value.replaceAll('\r\n', '\n')).digest('hex');
      status = references.includes(digest) ? 'unchanged' : 'changed';
    }
    if (hasClaudeWorkspace && status === 'unchanged') status = 'unknown';
    const previous = observations.get(surface);
    if (previous === 'changed' || (previous === 'unknown' && status !== 'changed')) return;
    observations.set(surface, status);
    if (status === 'changed') report('upstream_guidance_changed', surface);
  }
  function unassessed(surface) {
    if (!observations.has(surface)) observations.set(surface, 'unassessed');
  }
  // Runtime identity and folder lists can contain instance-specific data.
  // Their explicit wire tags delimit opaque blocks for comparison only.
  // Never extract a model, a path or a directive from their contents.
  function compareRuntime(value) {
    if (typeof value !== 'string') return compare('pr', undefined);
    let block = value.replaceAll('\r\n', '\n');
    let identity;
    if (block.startsWith('<runtime_info>')) {
      identity = /^<runtime_info>[\s\S]*?<\/runtime_info>(?:\n\n|$)/.exec(block);
      if (!identity) {
        compare('runtimeInfo', undefined);
        return;
      }
    }
    if (identity) {
      unassessed('runtimeInfo');
      block = block.slice(identity[0].length);
    }
    const folders = /(?:^|\n\n)(<workspace_folders>[\s\S]*<\/workspace_folders>)$/.exec(block);
    if (!folders && block.startsWith('<workspace_folders>')) {
      compare('workspace', undefined);
      return;
    }
    if (folders) {
      unassessed('workspace');
      block = block.slice(0, folders.index);
    }
    if (block || (!identity && !folders)) compare('pr', block);
  }
  return { compare, compareRuntime, observeMessage: text => observeMessage(text, compare),
    diagnostics: () => Object.fromEntries(observations) };
}
