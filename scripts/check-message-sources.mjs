// Offline upgrade check. Never load or execute code from the inspected build.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import fixture from '../test/fixtures/t3-message-formats-6627.json' with { type: 'json' };

const root = process.argv[2];
if (!root) throw new Error('Supply the extracted T3 app directory containing package.json and apps/server/dist.');
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
let review = version !== fixture.sourceVersion;
console.log(`T3 ${version}. Reviewed message sources for ${fixture.sourceVersion}.`);
for (const [name, expected] of Object.entries(fixture.sources)) {
  const file = join(root, 'apps/server/dist', name);
  const data = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const status = !data ? 'missing or renamed' :
    createHash('sha256').update(data).digest('hex') === expected ? 'matches' : 'changed';
  if (status !== 'matches') review = true;
  console.log(`${name} — ${status}`);
}
if (review) {
  console.error('Review withMessageSenderNote, codexTurnTrigger, turn/start, threadMessageReference and delegatedCompletionText before updating fixtures.');
  process.exitCode = 1;
}
