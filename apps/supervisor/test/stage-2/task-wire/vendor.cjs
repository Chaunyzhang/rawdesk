const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
let thread = randomUUID();
const codex = process.argv[2] === 'app-server';
const send = frame => process.stdout.write(JSON.stringify(codex ? frame : { jsonrpc: '2.0', ...frame }) + '\n');
const log = (name, value) => appendFileSync(join(process.cwd(), name), JSON.stringify(value) + '\n');
let interrupt, steer, permission;
function callbacks(turnId, finish) {
  const ask = id => {
    const operation = id === 101 ? 'inspect' : 'publish';
    if (codex) send({ id, method: 'item/commandExecution/requestApproval', params: { threadId: thread, turnId, itemId: 'tool-' + id, command: operation } });
    else send({ id, method: 'session/request_permission', params: { sessionId: thread, toolCall: { toolCallId: 'tool-' + id,
      name: 'shell', rawInput: { command: operation } }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
  };
  permission = (id, result) => {
    log('permission-replies', { id, result, thread });
    if (id === 101) ask(102);
    else finish();
  };
  ask(101);
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method && permission) return permission(id, result);
  const response = result => send({ id, result });
  if (method === 'initialize') return response(codex ? { userAgent: 'fixture' } : { protocolVersion: 1, agentInfo: { version: 'fake-agy' },
    agentCapabilities: { ...(require('node:fs').existsSync('load-only') ? { loadSession: true } : { sessionCapabilities: { resume: {} } }), _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (method === 'account/read') {
    const file = join(process.env.CODEX_HOME, 'fixture-login');
    return response({ requiresOpenaiAuth: true, account: require('node:fs').existsSync(file) ? null :
      { type: 'chatgpt', email: process.env.CODEX_HOME + '@fixture' } });
  }
  if (method === 'account/rateLimits/read') {
    const file = join(process.env.CODEX_HOME, 'fixture-status');
    return response(require('node:fs').existsSync(file) ? JSON.parse(require('node:fs').readFileSync(file)) :
      { ordinaryUsageAllowed: true, rateLimits: {} });
  }
  if (method === 'thread/start' || method === 'session/new') log('session-settings', { thread, params });
  if (method === 'thread/resume') thread = params.threadId;
  if (method === 'thread/start' || method === 'thread/resume') return response({ thread: { id: thread, path: join(process.cwd(), thread), cliVersion: 'fake-codex' }, model: params.model, cwd: params.cwd });
  if (method === 'session/resume' || method === 'session/load') {
    thread = params.sessionId;
    log('restores', { method, thread, pid: process.pid });
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history' } } } });
  }
  if (['session/new','session/resume','session/load'].includes(method)) return response({ sessionId: thread, models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }] } });
  if (method === 'turn/interrupt' || method === 'session/cancel') {
    if (codex) response({});
    interrupt(params);
    return;
  }
  if (method === 'turn/steer') { steer(params); response({}); return; }
  if (!['turn/start','session/prompt'].includes(method)) return;
  const body = JSON.parse((codex ? params.input : params.prompt)[0].text);
  appendFileSync(join(process.cwd(), 'vendor-inputs'), JSON.stringify({ body, pid: process.pid, thread,
    identity: ['HOME','USER','LOGNAME','TMPDIR'].every(name => !!process.env[name]),
    config: codex ? process.env.CODEX_HOME : process.argv.at(-1) }) + '\n');
  if (codex) {
    const turn = { id: randomUUID(), status: 'inProgress', items: [] };
    response({ turn });
    if (body.inputs.some(input => input.body === 'sample-new-quota')) {
      require('node:fs').renameSync(join(process.env.CODEX_HOME, 'fixture-next-status'), join(process.env.CODEX_HOME, 'fixture-status'));
      send({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
    }
    const item = body.inputs[0].body === 'mail-leader' ? { type: 'userMessage', id: randomUUID(), content: params.input }
      : { type: 'agentMessage', id: randomUUID(), text: 'reviewed' };
    for (const method of ['item/started', 'item/completed']) send({ method, params: { threadId: thread, turnId: turn.id, item } });
    const finish = status => send({ method: 'turn/completed', params: { threadId: thread, turnId: turn.id, turn: { ...turn, status } } });
    steer = params => {
      if (params.expectedTurnId !== turn.id || params.threadId !== thread) throw Error('Steer addressed another turn');
      log('steered', { turn: turn.id, text: params.input[0].text });
    };
    if (body.inputs[0].prompt === 'one loop') {
      const fs = require('node:fs');
      const timer = setInterval(() => { if (fs.existsSync(join(process.cwd(), 'finish-loop'))) { clearInterval(timer); finish('completed'); } }, 10);
    } else if (body.inputs[0].body === 'callbacks') callbacks(turn.id, () => finish('completed'));
    else if (body.self.roleId === 'leader' && body.inputs[0].kind !== 'occurrence') interrupt = p => {
      if (p.threadId !== thread || p.turnId !== turn.id) throw Error('Wrong original Codex turn');
      log('interrupts', { thread, status: 'interrupted' });
      finish('interrupted');
    };
    else finish('completed');
  } else {
    if (body.inputs[0].body === 'resident') {
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe','ignore','ignore'] });
      require('node:fs').writeFileSync('resident-pid', String(child.pid));
      process.once('exit', () => child.kill());
    }
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } } } });
    if (body.inputs[0].body === 'provider error') send({ id, error: { code: 400, message: 'Invalid argument at fixture.field' } });
    else if (body.inputs[0].body === 'callbacks') callbacks(undefined, () => response({ stopReason: 'end_turn' }));
    else if (body.self.roleId === 'leader' && body.inputs[0].kind !== 'occurrence') interrupt = p => {
      if (p.sessionId !== thread) throw Error('Wrong original ACP session');
      log('interrupts', { thread, status: 'cancelled' });
      response({ stopReason: 'cancelled' });
    };
    else response({ stopReason: 'end_turn' });
  }
});
