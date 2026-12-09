#!/usr/bin/env node
// Stream-json peer for the real Claude SDK. Like Claude Code, it answers initialize with its model list.
// It refuses anything a model query must not send: a user message or any other control request.
const fs = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const log = entry => fs.appendFileSync(join(process.cwd(), 'claude-log.ndjson'), JSON.stringify(entry) + '\n');
log({ pid: process.pid, argv: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  autoUpdater: process.env.DISABLE_AUTOUPDATER ?? null });
const hang = fs.existsSync(join(process.cwd(), 'claude-hang'));
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  log({ received: msg.type, subtype: msg.request?.subtype ?? null });
  if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
    if (hang) return;
    const models = [
      { value: 'default', resolvedModel: 'claude-fixture-sonnet', displayName: 'Default (recommended)', description: '',
        supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'sonnet', resolvedModel: 'claude-fixture-sonnet', displayName: 'Fixture Sonnet', description: 'balanced',
        supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'claude-fixture-haiku', displayName: 'Fixture Haiku', description: 'fast', supportsEffort: false },
    ];
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
      response: { commands: [], agents: [], models, account: {}, output_style: 'default', available_output_styles: ['default'] } } }) + '\n');
    return;
  }
  log({ violation: msg.type + '/' + (msg.request?.subtype ?? '') });
  process.exit(3);
});
