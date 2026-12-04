const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const thread = randomUUID();
const codex = process.argv[2] === 'app-server';
const send = frame => process.stdout.write(JSON.stringify(codex ? frame : { jsonrpc: '2.0', ...frame }) + '\n');
let interrupt;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const response = result => send({ id, result });
  if (method === 'initialize') return response(codex ? { userAgent: 'fixture' } : { protocolVersion: 1, agentInfo: { version: 'fake-agy' },
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (method === 'thread/start') return response({ thread: { id: thread, cliVersion: 'fake-codex' }, model: params.model, cwd: params.cwd });
  if (method === 'session/new') return response({ sessionId: thread, models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }] } });
  if (method === 'turn/interrupt' || method === 'session/cancel') {
    if (codex) response({});
    interrupt(params);
    return;
  }
  if (!['turn/start','session/prompt'].includes(method)) return;
  const body = JSON.parse((codex ? params.input : params.prompt)[0].text);
  appendFileSync(join(process.cwd(), 'vendor-inputs'), JSON.stringify({ body, pid: process.pid, thread,
    config: codex ? process.env.CODEX_HOME : process.argv.at(-1) }) + '\n');
  if (codex) {
    const turn = { id: randomUUID(), status: 'completed', items: [] };
    response({ turn });
    const finish = status => send({ method: 'turn/completed', params: { threadId: thread, turnId: turn.id, turn: { ...turn, status } } });
    if (body.self.roleId === 'leader') interrupt = p => {
      if (p.threadId !== thread || p.turnId !== turn.id) throw Error('Wrong original Codex turn');
      finish('interrupted');
    };
    else finish('completed');
  } else {
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } } } });
    if (body.self.roleId === 'leader') interrupt = p => {
      if (p.sessionId !== thread) throw Error('Wrong original ACP session');
      response({ stopReason: 'cancelled' });
    };
    else response({ stopReason: 'end_turn' });
  }
});
