const { createInterface } = require('node:readline');
const { appendFileSync, readFileSync } = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const { randomUUID } = require('node:crypto');

const codex = process.argv[2] === 'app-server';
// Like agy 1.5.27: --app-data-dir is named relative to $HOME/.gemini, and an absolute one is refused.
const agyData = () => {
  const at = process.argv.indexOf('--app-data-dir');
  if (at < 0) return process.argv.at(-1);
  const arg = process.argv[at + 1];
  if (isAbsolute(arg)) { console.error('must not be absolute: ' + arg); process.exit(1); }
  return resolve(process.env.HOME, '.gemini', arg);
};
const config = codex ? process.env.CODEX_HOME : agyData();
const session = randomUUID(), turn = randomUUID(), permissionId = 101;
const emit = frame => process.stdout.write(JSON.stringify(codex ? frame : { jsonrpc: '2.0', ...frame }) + '\n');
let prompt, pending = false;
if (process.argv[2] === '--version') { process.stdout.write('agy 1.5.22'); return; }
if (process.argv[2] === 'usage') {
  process.stdout.write('{"credits":{"balance":100}}');
  return;
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => emit({ id, result });
  switch (method) {
    case 'initialize': return reply(codex ? { userAgent: 'fixture' } : { protocolVersion: 1, agentInfo: { version: '1.5.22' },
      agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
    case 'account/read': return reply({ requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'fixture@example.invalid' } });
    case 'account/rateLimits/read': return reply({ ordinaryUsageAllowed: true, rateLimits: {} });
    case 'skills/extraRoots/set': return emit({ id, error: { code: -32601, message: 'Method not found' } });
    case 'thread/start': return reply({ thread: { id: session, path: join(process.cwd(), session), cliVersion: 'fixture' }, model: params.model, cwd: params.cwd });
    case 'session/new': return reply({ sessionId: session, models: { currentModelId: 'remote-model', availableModels: [{ modelId: 'remote-model' }] } });
    case 'turn/start': case 'session/prompt':
      if (pending) throw Error('Duplicate input');
      pending = true;
      prompt = id;
      if (codex) {
        if (params.threadId !== session) throw Error('Wrong thread');
        reply({ turn: { id: turn, status: 'inProgress', items: [] } });
        emit({ id: permissionId, method: 'item/commandExecution/requestApproval',
          params: { threadId: session, turnId: turn, itemId: 'commit', command: 'count' } });
      } else {
        if (params.sessionId !== session) throw Error('Wrong session');
        emit({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } });
        emit({ id: permissionId, method: 'session/request_permission', params: { sessionId: session,
          toolCall: { toolCallId: 'commit', name: 'shell', rawInput: { command: 'count' } },
          options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
      }
      return;
    case undefined: {
      if (!pending || id !== permissionId) throw Error('Wrong original permission');
      pending = false;
      const allow = codex ? result.decision === 'accept' : result.outcome.outcome === 'selected' && result.outcome.optionId === 'yes';
      const denied = codex ? result.decision === 'decline' : result.outcome.outcome === 'cancelled';
      if (!allow && !denied) throw Error('Unexpected permission reply');
      if (allow) appendFileSync('count', 'effect\n');
      appendFileSync(join(config, 'answer'), JSON.stringify({ decision: allow ? 'allow' : 'deny', pid: process.pid }) + '\n');
      require('node:net').createConnection(readFileSync(join(config, 'listener'), 'utf8')).end();
      if (codex && allow && readFileSync(join(config, 'scenario'), 'utf8') === 'codex result')
        emit({ method: 'item/completed', params: { threadId: session, turnId: turn,
          item: { id: 'commit', type: 'commandExecution', status: 'completed', exitCode: 0 } } });
      if (codex) emit({ method: 'turn/completed', params: { threadId: session, turnId: turn, turn: { id: turn, status: 'completed', items: [] } } });
      else emit({ id: prompt, result: { stopReason: 'end_turn' } });
    }
  }
});
