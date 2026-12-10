#!/usr/bin/env node
// ACP peer for model probing. Accepts only initialize and session/new (no prompt, no system prompt, no MCP servers).
const fs = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const { createInterface } = require('node:readline');

const args = process.argv.slice(2);
const log = entry => fs.appendFileSync(join(process.cwd(), 'agy-log.ndjson'), JSON.stringify(entry) + '\n');
const dataIdx = args.indexOf('--app-data-dir');
const appDataDir = dataIdx >= 0 ? args[dataIdx + 1] : undefined;
log({ pid: process.pid, argv: args, home: process.env.HOME ?? null, appDataDir: appDataDir ?? null, cwd: process.cwd() });

const expectedPrefix = ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false', '--app-data-dir'];
if (args.length !== 6 || JSON.stringify(args.slice(0, 5)) !== JSON.stringify(expectedPrefix) || !appDataDir || isAbsolute(appDataDir)) {
  if (appDataDir && isAbsolute(appDataDir)) process.stderr.write('must not be absolute: ' + appDataDir + '\n');
  log({ violation: 'badArgs', args });
  process.exit(2);
}
if (!process.env.HOME) {
  log({ violation: 'missingHome' });
  process.exit(2);
}
// Verify relative --app-data-dir resolves under $HOME/.gemini without throwing.
resolve(process.env.HOME, '.gemini', appDataDir);

function waitForRelease(file) {
  return new Promise(resolveWait => {
    if (fs.existsSync(file)) { resolveWait(); return; }
    const watcher = fs.watch(process.cwd(), () => {
      if (fs.existsSync(file)) {
        watcher.close();
        resolveWait();
      }
    });
    if (fs.existsSync(file)) { watcher.close(); resolveWait(); }
  });
}

let initialized = false;
let opened = false;
// Keep the peer alive across stdin EOF just like a resident ACP server so tests verify explicit process-tree reaping.
fs.watch(process.cwd());
createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  log({ received: msg.method ?? null, id: msg.id ?? null, params: msg.params ?? null });
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.jsonrpc !== '2.0' || msg.id === undefined) {
    log({ violation: msg.method ?? 'invalidEnvelope' });
    process.exit(3);
  }
  if (msg.method === 'initialize' && !initialized && msg.params?.protocolVersion === 1) {
    initialized = true;
    return reply({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, load: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
    });
  }
  if (msg.method === 'session/new' && initialized && !opened) {
    const params = msg.params ?? {};
    if (!params.cwd || !Array.isArray(params.mcpServers) || params.mcpServers.length !== 0 || params._meta !== undefined) {
      log({ violation: 'badSessionNewParams', params });
      process.exit(3);
    }
    opened = true;
    if (fs.existsSync(join(process.cwd(), 'agy-hang'))) return;
    if (fs.existsSync(join(process.cwd(), 'agy-hold'))) {
      fs.writeFileSync(join(process.cwd(), 'agy-holding'), String(process.pid));
      await waitForRelease(join(process.cwd(), 'agy-release'));
    }
    if (fs.existsSync(join(process.cwd(), 'agy-fail'))) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Please sign in' } }) + '\n');
      return;
    }
    return reply({
      sessionId: 'agy-fixture-session',
      models: {
        currentModelId: 'gemini-4-hydrogen-high',
        availableModels: [
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', description: 'reasoning' },
          { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        ],
      },
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default', description: 'Ask before irreversible actions' },
          { id: 'plan', name: 'Plan', description: 'Read-only planning' },
          { id: 'auto', name: 'Auto', description: 'Unverified mode' },
        ],
      },
    });
  }
  log({ violation: msg.method ?? 'unknown' });
  process.exit(3);
});
