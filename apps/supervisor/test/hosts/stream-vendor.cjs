// Real stdio protocols. Per-round gates let the observer separate receipt, two bursts and completion.
const { randomUUID } = require('node:crypto');
const { existsSync, readFileSync, watch, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const root = join(__dirname, '..');
const codex = process.argv[2] === 'app-server';
const claude = process.argv.includes('--output-format') || process.argv.some(arg => arg.startsWith('--output-format='));
if (process.argv.slice(2).join(' ') === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' })); return; }
if (process.argv[2] === '--version') { console.log('1.5.22'); return; }
if (process.argv[2] === 'usage') { console.log(JSON.stringify({ credits: { balance: 100 } })); return; }
const acp = !claude && !codex;
let session = randomUUID();
const send = body => process.stdout.write(JSON.stringify(acp ? { jsonrpc: '2.0', ...body } : body) + '\n');
function gate(id, step) {
  const path = join(root, id + '-' + step);
  if (existsSync(path)) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const check = () => {
      if (done || !existsSync(path)) return;
      done = true;
      watcher.close();
      resolve();
    };
    const watcher = watch(root, { persistent: false }, check);
    check();
  });
}
let activeInterrupt;
async function turn(frame) {
  const id = readFileSync(join(root, 'current-mail'), 'utf8');
  const interruptMode = id.startsWith('interrupt-');
  const turnId = randomUUID(), itemId = randomUUID();
  let onInterrupt;
  const interrupted = interruptMode ? new Promise(resolve => { onInterrupt = resolve; }) : undefined;
  if (interruptMode) activeInterrupt = { turnId, resolve: () => onInterrupt?.() };
  const input = claude ? frame.message.content : (codex ? frame.params.input : frame.params.prompt)[0].text;
  if (!JSON.stringify(input).includes(id)) throw Error('Input does not contain the addressed opening mail');
  const refs = { threadId: session, turnId };
  const item = { type: 'agentMessage', id: itemId, phase: 'final_answer', text: '收到。' };
  const update = data => send({ method: 'session/update', params: { sessionId: session, update: data } });
  const sdk = data => send({ session_id: session, uuid: randomUUID(), parent_tool_use_id: null, ...data });
  const delta = text => {
    if (claude) sdk({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
    else if (codex) send({ method: 'item/agentMessage/delta', params: { ...refs, itemId, delta: text } });
    else update({ sessionUpdate: 'agent_message_chunk', messageId: itemId, content: { type: 'text', text } });
  };
  if (interruptMode) {
    writeFileSync(join(root, id + '-stdin'), '');
    await gate(id, 'ack');
  }
  if (claude) {
    if (!process.argv.includes('--replay-user-messages') || !process.argv.includes('--include-partial-messages')) throw Error('Missing stream flags');
    session = frame.session_id;
    sdk({ type: 'system', subtype: 'init', model: 'fixture-model', tools: [], mcp_servers: [] });
    send({ ...frame, isReplay: true });
  } else if (codex) {
    if (frame.params.threadId !== session) throw Error('Wrong thread');
    send({ id: frame.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
  } else {
    if (frame.params.sessionId !== session || frame.jsonrpc !== '2.0') throw Error('Wrong ACP session');
    update({ sessionUpdate: 'user_message_chunk', content: frame.params.prompt[0] });
  }
  await gate(id, 'write');
  writeFileSync(join(root, id + '-began'), String(Date.now()));
  if (interruptMode) {
    if (claude) sdk({ type: 'stream_event', event: { type: 'message_start', message: { id: itemId } } });
    delta('说了一半');
    await interrupted;
    activeInterrupt = undefined;
    if (claude) sdk({ type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_streaming',
      user_message_uuid: frame.uuid, num_turns: 0, is_error: true, errors: [], usage: {}, modelUsage: {}, permission_denials: [] });
    else if (codex) send({ method: 'turn/completed', params: { ...refs, turn: { id: turnId, status: 'interrupted', items: [] } } });
    else send({ id: frame.id, result: { stopReason: 'cancelled' } });
    return;
  }
  delta('收');
  await gate(id, 'more');
  delta('到');
  delta('。');
  await gate(id, 'speech');
  if (claude) sdk({ type: 'assistant', user_message_uuid: frame.uuid, message: { id: itemId, type: 'message',
    role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text: item.text }], usage: { input_tokens: 2, output_tokens: 3 } } });
  else if (codex) send({ method: 'item/completed', params: { ...refs, item } });
  else update({ sessionUpdate: 'plan', entries: [{ content: '完成', priority: 'low', status: 'completed' }] });
  await gate(id, 'finish');
  if (claude) sdk({ type: 'result', subtype: 'success', user_message_uuid: frame.uuid, num_turns: 1, is_error: false,
    result: item.text, usage: {}, modelUsage: {}, permission_denials: [] });
  else if (codex) send({ method: 'turn/completed', params: { ...refs, turn: { id: turnId, status: 'completed', items: [item] } } });
  else send({ id: frame.id, result: { stopReason: 'end_turn' } });
}
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line), { id, method, params } = frame;
  if (frame.type === 'control_request') {
    const response = frame.request.subtype === 'mcp_set_servers' ? { added: ['rawdesk'], removed: [], errors: {} }
      : frame.request.subtype === 'interrupt' ? { cancelled: [], still_queued: [] }
      : { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] };
    send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
    if (frame.request.subtype === 'interrupt') activeInterrupt?.resolve();
    return;
  }
  const reply = result => send({ id, result });
  if (method === 'turn/interrupt') {
    if (params?.threadId !== session || !activeInterrupt || params?.turnId !== activeInterrupt.turnId) throw Error('Wrong turn/interrupt');
    reply({});
    activeInterrupt.resolve();
    return;
  }
  if (method === 'session/cancel') { if (params.sessionId !== session) throw Error('Wrong cancel session'); activeInterrupt?.resolve(); return; }
  if (method === 'initialize') return reply(codex ? { userAgent: 'fixture' } : { protocolVersion: 1, agentInfo: { version: '1.5.22' },
    agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (method === 'account/read') return reply({ requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'fixture@example.test' } });
  if (method === 'account/rateLimits/read') return reply({ ordinaryUsageAllowed: true, rateLimits: {} });
  if (method === 'skills/extraRoots/set') return send({ id, error: { code: -32601, message: 'Method not found' } });
  if (method === 'thread/resume') session = params.threadId;
  if (method === 'thread/start' || method === 'thread/resume') return reply({ thread: { id: session, path: join(root, session), cliVersion: 'fixture' },
    model: params.model, cwd: params.cwd });
  if (method === 'session/resume') session = params.sessionId;
  if (method === 'session/new' || method === 'session/resume') return reply({ sessionId: session, models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }] } });
  if (frame.type === 'user' || method === 'turn/start' || method === 'session/prompt') void turn(frame);
});
