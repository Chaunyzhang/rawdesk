#!/usr/bin/env node
// Codex app-server peer. It accepts only the handshake and model/list, and refuses a thread, a turn or any other method.
const fs = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const log = entry => fs.appendFileSync(join(process.cwd(), 'codex-log.ndjson'), JSON.stringify(entry) + '\n');
log({ pid: process.pid, argv: process.argv.slice(2), home: process.env.HOME, codexHome: process.env.CODEX_HOME ?? null });
const pages = {
  '': { data: [
    { id: 'fixture-a', model: 'gpt-fixture-a', displayName: 'Fixture A', description: 'a', hidden: false, isDefault: true,
      defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'medium', description: '' }] },
    { id: 'hidden', model: 'gpt-hidden', displayName: 'Hidden', description: '', hidden: true, isDefault: false,
      defaultReasoningEffort: 'low', supportedReasoningEfforts: [] },
  ], nextCursor: 'second' },
  second: { data: [
    { id: 'gpt-fixture-b', model: 'gpt-fixture-b', displayName: 'Fixture B', description: 'b', hidden: false, isDefault: false,
      defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }] },
  ], nextCursor: null },
};
if (fs.existsSync(join(process.cwd(), 'codex-banner'))) {
  process.stdout.write('\nStarting codex app-server...\n');
}
let initialized = false;
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  log({ received: msg.method });
  const reply = result => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\n');
  if (msg.method === 'initialize' && msg.id !== undefined) return reply({ userAgent: 'fixture' });
  if (msg.method === 'initialized' && msg.id === undefined) { initialized = true; return; }
  // The real server rejects requests before the initialized notification.
  if (msg.method === 'model/list' && initialized && msg.id !== undefined) {
    const page = pages[msg.params?.cursor ?? ''];
    if (page) return reply(page);
  }
  log({ violation: msg.method });
  process.exit(3);
});
