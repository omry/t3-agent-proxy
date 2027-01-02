import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

// Antigravity asks for approval before each shell command, but the folder rules
// let its file tools work without a question. So it tests shared folders with file
// tools: it writes one named file per write folder, and reads one existing file per
// read folder. It has no delete tool, so the proxy removes the written files.
const LIFETIME = 5 * 60 * 1000;

function firstFile(folder, depth = 3) {
  let entries;
  try { entries = readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return null; }
  for (const entry of entries) {
    const file = path.join(folder, entry.name);
    try { if (entry.isFile() && statSync(file).size > 0) return file; } catch { /* It is already gone. */ }
  }
  for (const entry of depth > 1 ? entries : []) {
    const file = entry.isDirectory() && firstFile(path.join(folder, entry.name), depth - 1);
    if (file) return file;
  }
  return null;
}

export function createFolderTest({ lifetime = LIFETIME } = {}) {
  // A slow agent can write its file after the timer. So every name stays known
  // until the session ends.
  const markers = new Map();
  const remove = file => {
    try { rmSync(file, { force: true }); } catch { /* The folder is not available any more. */ }
  };
  return {
    prepare: folders => ({ ...folders,
      entries: folders.entries.map(entry => {
        const marker = path.join(entry.path, `.t3-agent-proxy-check-${randomBytes(6).toString('hex')}`);
        markers.set(marker, setTimeout(remove, lifetime, marker).unref());
        return { ...entry, marker };
      }),
      readable: folders.readable.map(entry => ({ ...entry, sample: firstFile(entry.path) })) }),
    close: () => {
      for (const [file, timer] of markers) { clearTimeout(timer); remove(file); }
      markers.clear();
    },
  };
}
