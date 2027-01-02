import { mkdir, readFile, rename, rm, writeFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const NO_FOLDERS = Object.freeze({ write: Object.freeze([]), read: Object.freeze([]) });

// One list serves every provider. It has no per-provider entries.
export function resolveFoldersFile({ env = process.env } = {}) {
  const configured = env.T3_AGENT_PROXY_FOLDERS;
  if (configured !== undefined) {
    if (!configured || !path.isAbsolute(configured)) throw new Error('absolute_folders_file_required');
    return configured;
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 't3-agent-proxy', 'folders.json');
}

function normalizePaths(paths, home) {
  if (!Array.isArray(paths)) throw new Error('invalid_folders');
  return [...new Set(paths.map(value => {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new Error('invalid_folders');
    const expanded = value === '~' || value.startsWith('~/') ? path.join(home, value.slice(1)) : value;
    if (!path.isAbsolute(expanded)) throw new Error('invalid_folders');
    const normalized = path.normalize(expanded);
    return normalized.length > path.parse(normalized).root.length ? normalized.replace(/[\\/]+$/, '') : normalized;
  }))];
}

export function normalizeFolders(value, { env = process.env } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(NO_FOLDERS, key))) throw new Error('invalid_folders');
  const home = env.HOME || os.homedir();
  const write = normalizePaths(value.write ?? [], home);
  // Write access includes read access.
  return { write, read: normalizePaths(value.read ?? [], home).filter(entry => !write.includes(entry)) };
}

// Returns undefined when the file does not exist, so that a caller can tell a
// missing list from an empty one.
export async function loadFolders({ foldersFile, env = process.env } = {}) {
  let text;
  try { text = await readFile(foldersFile ?? resolveFoldersFile({ env }), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error('invalid_folders');
  }
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('invalid_folders'); }
  return normalizeFolders(value, { env });
}

async function replaceFile(file, text) {
  // Keep a symlink in place and replace the file that it names.
  let target = file;
  try { target = await realpath(file); } catch { /* The file is new. */ }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeFolders(foldersFile, folders, { env = process.env } = {}) {
  const normalized = normalizeFolders(folders, { env });
  await replaceFile(foldersFile, JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [];
const merge = (existing, added) => [...new Set([...list(existing), ...added])];

// Claude anchors an absolute rule with //, and writes C:\\x as //c/x.
const claudeReadRule = entry => `Read(/${entry.replace(/^([A-Za-z]):/, (_match, drive) => '/' + drive.toLowerCase()).replaceAll('\\', '/')}/**)`;

// Settings grant file access only. The --add-dir flag would also load skills
// and subagents from each folder.
export async function applyClaudeFolders(args, { write, read }) {
  if (!write.length && !read.length) return args;
  const updated = [...args];
  // The last flag wins in Claude, so that is the one to extend.
  let index = updated.length - 1;
  while (index >= 0 && updated[index] !== '--settings' && !updated[index].startsWith('--settings=')) index--;
  const inline = index >= 0 && updated[index].startsWith('--settings=');
  const value = index < 0 ? '{}' : inline ? updated[index].slice('--settings='.length) : updated[index + 1];
  if (typeof value !== 'string') throw new Error('invalid_claude_settings');
  let settings;
  try { settings = JSON.parse(value.trimStart().startsWith('{') ? value : await readFile(value, 'utf8')); }
  catch { throw new Error('invalid_claude_settings'); }
  if (!object(settings)) throw new Error('invalid_claude_settings');
  const permissions = object(settings.permissions) ? settings.permissions : {};
  const sandbox = object(settings.sandbox) ? settings.sandbox : {};
  const filesystem = object(sandbox.filesystem) ? sandbox.filesystem : {};
  settings.permissions = { ...permissions,
    ...(write.length ? { additionalDirectories: merge(permissions.additionalDirectories, write) } : {}),
    ...(read.length ? { allow: merge(permissions.allow, read.map(claudeReadRule)) } : {}) };
  // This applies only when the user turns on Claude's own sandbox.
  if (write.length) settings.sandbox = { ...sandbox, filesystem: { ...filesystem, allowWrite: merge(filesystem.allowWrite, write) } };
  const text = JSON.stringify(settings);
  if (index < 0) updated.push('--settings', text);
  else if (inline) updated[index] = '--settings=' + text;
  else updated[index + 1] = text;
  return updated;
}

// The two read-only tools that a proxy check calls. Antigravity otherwise asks for
// approval in every mode except full access, so an unattended check waits forever.
const CHECK_TOOLS = ['mcp(t3-code/proxy-check)', 'mcp(t3-code/orchestrator_capabilities)'];

// T3 rewrites settings.json in its Antigravity profile at each launch. It only
// reads config/config.json, so the permission rules go there. A record of the
// rules added here lets a later launch remove those that left the list.
export async function applyAntigravityRules(args, { write, read }, report = () => {}) {
  const names = ['--gemini-dir', '--gemini_dir'];
  const index = args.findIndex(arg => names.includes(arg) || names.some(name => arg.startsWith(name + '=')));
  const profile = index < 0 ? undefined : names.includes(args[index]) ? args[index + 1] : args[index].slice(args[index].indexOf('=') + 1);
  const folders = [...write.map(entry => `write_file(${entry})`), ...read.map(entry => `read_file(${entry})`)];
  const rules = [...CHECK_TOOLS, ...folders];
  if (!profile || !path.isAbsolute(profile)) {
    if (folders.length) report('antigravity_folders_not_applied');
    return;
  }
  const file = path.join(profile, 'config', 'config.json');
  const record = path.join(profile, 'config', '.t3-agent-proxy-folders.json');
  const readJson = async name => {
    let text;
    try { text = await readFile(name, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    return text.trim() ? JSON.parse(text) : undefined;
  };
  try {
    const managed = list(await readJson(record));
    const config = await readJson(file) ?? {};
    if (!object(config)) throw new Error('invalid_antigravity_config');
    const user = object(config.userSettings) ? config.userSettings : {};
    const grants = object(user.globalPermissionGrants) ? user.globalPermissionGrants : {};
    const existing = list(grants.allow);
    const kept = existing.filter(rule => !managed.includes(rule));
    const added = rules.filter(rule => !kept.includes(rule));
    const allow = [...kept, ...added];
    // Record first. An interrupted launch then leaves a rule that can be removed.
    if (JSON.stringify(added) !== JSON.stringify(managed)) await replaceFile(record, JSON.stringify(merge(managed, added)) + '\n');
    if (JSON.stringify(allow) !== JSON.stringify(existing)) {
      config.userSettings = { ...user, globalPermissionGrants: { ...grants, allow } };
      await replaceFile(file, JSON.stringify(config, null, 2) + '\n');
    }
    if (JSON.stringify(added) !== JSON.stringify(managed)) await replaceFile(record, JSON.stringify(added) + '\n');
  } catch { report('antigravity_folders_not_applied'); }
}
