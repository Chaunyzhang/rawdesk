#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const { createInterface } = require('node:readline');

const driver = basename(process.argv[1]).split('.')[0];
const args = process.argv.slice(2);
appendFileSync('probe.log', JSON.stringify([process.pid, driver, ...args]) + '\n');
const matches = (...expected) => JSON.stringify(args) === JSON.stringify(expected);
const send = value => console.log(JSON.stringify(value));

const loginTest = existsSync('exercise-login');
const config = join(process.cwd(), { claude: '.claude', codex: '.codex', agy: '.gemini/antigravity-cli' }[driver]);
const marker = join(config, 'fixture-signed-in');
if (process.env.HOME !== process.cwd()) throw Error('Unexpected user home');
if (process.env.CODEX_HOME || process.env.CLAUDE_CONFIG_DIR) throw Error('Expected the default Agent directory');
if (loginTest && (driver === 'claude' && matches('auth', 'login') || driver === 'codex' && matches('login') ||
    driver === 'agy' && matches('acp', '--login'))) {
  mkdirSync(config, { recursive: true });
  writeFileSync(marker, 'interactive fixture');
} else if (matches('--version')) {
  if (driver === 'agy' && existsSync('version-unavailable')) process.exit(1);
  console.log({ claude: '2.1.316 (Claude Code)', codex: 'codex-cli 0.171.0', agy: 'agy 1.5.27' }[driver]);
} else if (driver === 'claude' && matches('auth', 'status', '--json')) {
  const loggedIn = existsSync(loginTest ? marker : 'signed-in');
  send({ loggedIn, ...(loggedIn && { email: 'fixture@example.invalid' }) });
  process.exitCode = loggedIn ? 0 : 1;
} else if (driver === 'agy' && args[0] === 'usage') {
  if (args.includes('--app-data-dir')) { console.error('Error: flags provided but not defined: -app-data-dir'); process.exit(2); }
  if (!matches('usage', '--json')) throw Error('Unexpected Agent invocation');
  if (loginTest && !existsSync(marker)) { console.error('not logged in'); process.exit(1); }
  if (existsSync('usage-unavailable')) process.exit(1);
  send({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [{ name: 'group',
    buckets: [{ id: 'bucket', window: 'week', remaining_fraction: loginTest && !existsSync('fixture-exhausted') ? 0.80 : 0, reset_time: '2027-01-01T00:00:00Z' }] }] } } });
} else if (driver === 'codex' && matches('app-server', '--stdio')) {
  const methods = ['initialize', 'initialized', 'account/read', 'account/rateLimits/read'];
  createInterface({ input: process.stdin }).on('line', line => {
    const { method, params, id } = JSON.parse(line);
    if (methods.shift() !== method) throw Error('Unexpected account query');
    switch (method) {
      case 'initialize': return send({ id, result: { userAgent: 'fixture' } });
      case 'initialized': return;
      case 'account/read':
        if (params.refreshToken !== false) throw Error('Expected read-only account check');
        if (loginTest && !existsSync(marker)) return send({ id, result: { account: null, requiresOpenaiAuth: true } });
        return send({ id, result: { account: { type: 'chatgpt', email: 'fixture@example.invalid' } } });
      case 'account/rateLimits/read':
        if (existsSync('hold-status')) {
          writeFileSync('status-pid', String(process.pid));
          return;
        }
        return send({ id, result: { ordinaryUsageAllowed: true,
          rateLimits: { primary: existsSync('empty-windows') ? null : { usedPercent: 33 }, secondary: null } } });
    }
  });
} else throw Error('Unexpected Agent invocation');
