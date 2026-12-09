const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { basename, dirname, isAbsolute, join, resolve } = require('node:path');
const { createInterface } = require('node:readline');

const driver = basename(process.argv[1]).split('.')[0];
const args = process.argv.slice(2);
appendFileSync('probe.log', JSON.stringify([process.pid, driver, ...args]) + '\n');
const matches = (...expected) => JSON.stringify(args) === JSON.stringify(expected);
const send = value => console.log(JSON.stringify(value));

const loginTest = existsSync('exercise-login');
const privateHome = join(process.cwd(), 'agent-homes', driver);
// Like agy 1.5.27: the data directory is named relative to $HOME/.gemini, and an absolute one is refused.
const dataArg = args.includes('--app-data-dir') ? args[args.indexOf('--app-data-dir') + 1] : undefined;
if (dataArg !== undefined && isAbsolute(dataArg)) { console.error('must not be absolute: ' + dataArg); process.exit(1); }
const dataDir = dataArg && resolve(process.env.HOME, '.gemini', dataArg);
const config = driver === 'claude' ? join(process.cwd(), '.claude') :
  driver === 'codex' ? join(privateHome, '.codex') : (dataDir && basename(dataDir) === 'official-data' && basename(dirname(dirname(dataDir))) === 'agy-subscription' ? dataDir : undefined);
const marker = join(driver === 'agy' ? privateHome : config, 'fixture-signed-in');

const interactive = matches('auth', 'login') || matches('login') || args.includes('--login');
if (loginTest) {
  if (process.env.HOME !== (driver === 'claude' || interactive ? process.cwd() : privateHome)) throw Error('Unexpected user home');
  if (driver !== 'claude') {
    const dirs = process.platform === 'win32' ? ['AppData/Roaming', 'AppData/Local'] : ['.config', '.local/share'];
    for (const dir of dirs) if (!existsSync(join(privateHome, dir))) throw Error('Missing work directory: ' + dir);
  }
  if (driver === 'codex' && process.env.CODEX_HOME !== config) throw Error('Unexpected Codex home');
}
if (loginTest && (driver === 'claude' && matches('auth', 'login') || driver === 'codex' && matches('login') ||
    driver === 'agy' && matches('acp', '--login', '--app-data-dir', dataArg) && dataDir && dataDir === config)) {
  writeFileSync(marker, 'interactive fixture');
} else if (matches('--version')) {
  if (driver === 'agy' && existsSync('version-unavailable')) process.exit(1);
  console.log({ claude: '2.1.316 (Claude Code)', codex: 'codex-cli 0.171.0', agy: 'agy 1.5.27' }[driver]);
} else if (driver === 'claude' && matches('auth', 'status', '--json')) {
  if ((process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude')) !== join(process.cwd(), '.claude')) throw Error('Unexpected Claude directory');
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
  if (process.env.CODEX_HOME !== join(process.cwd(), 'agent-homes', 'codex', '.codex')) throw Error('Unexpected Codex directory');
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
