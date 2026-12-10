// Disposable stream-json and auth-status endpoints share only this test's account directory.
const { existsSync, appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const dir = process.env.CLAUDE_CONFIG_DIR;
const log = (name, value) => appendFileSync(join(dir, name), JSON.stringify(value) + '\n');
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
if (process.argv[2] === 'auth') {
  if (process.argv.slice(2).join(' ') !== 'auth status --json') throw Error('Unexpected auth query');
  const loggedIn = !existsSync(join(dir, 'logged-out'));
  log('probes', { loggedIn, identityEnv: ['HOME','USER','LOGNAME','TMPDIR'].every(k => !!process.env[k]) });
  emit(loggedIn ? { loggedIn, email: 'fixture@example.invalid' } : { loggedIn });
  process.exitCode = loggedIn ? 0 : 1;
} else {
  let initialized = false;
  createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
      const response = msg.request.subtype === 'initialize'
        ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] }
        : { added: ['rawdesk'], removed: [], errors: {} };
      emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
      return;
    }
    if (msg.type !== 'user') return;
    const base = { session_id: msg.session_id };
    const frame = value => emit({ ...base, uuid: randomUUID(), ...value });
    const mode = existsSync(join(dir, 'mode')) ? readFileSync(join(dir, 'mode'), 'utf8') : 'ok';
    log('prompts', { mode, pid: process.pid, session: msg.session_id, init: !initialized });
    if (!initialized) frame({ type: 'system', subtype: 'init', model: 'fixture-model', tools: [], mcp_servers: [] });
    initialized = true;
    if (['cooldown','exhausted','timed'].includes(mode)) frame({ type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: mode === 'timed' ? (Date.now() + 1500) / 1000 : -1 } });
    emit({ ...msg, isReplay: true });
    frame({ type: 'result', subtype: 'success', user_message_uuid: msg.uuid, result: mode, usage: {}, modelUsage: {},
      permission_denials: [], is_error: ['login','exhausted'].includes(mode),
      ...(mode === 'login' && { api_error_status: 401 }), ...(mode === 'exhausted' && { api_error_status: 429 }) });
  });
}
