// A fake vendor for the Codex app-server, Claude stream-json and agy ACP protocols. Each vendor session keeps its
// identification word and token totals on disk, so a cold resume of the same session can answer from the first
// round and a new session cannot. A `mode` file in the account directory selects one fault:
//   mismatch      a resume answers with another session (Codex, agy)
//   other-session after the input is taken, the reply arrives under another session (Claude)
//   die-on-input  the process exits after receiving the input, without any answer
//   hold          a summary or `hold` turn shows activity, then waits for a `release` file or an interrupt
// Each session open logs the instructions the vendor received with it.
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } = require('node:fs');
const { connect } = require('node:net');
const { basename, isAbsolute, join, resolve } = require('node:path');

const args = process.argv.slice(2);
const option = name => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
};
const driver = args[0] === 'app-server' || basename(process.argv[1]) === 'codex' || !!process.env.CODEX_HOME
  ? 'codex' : args[0] === 'acp' || args.includes('--app-data-dir') ? 'agy' : 'claude';
// Like agy 1.5.27: its data directory is named relative to $HOME/.gemini, and an absolute one is refused.
const agyData = option('--app-data-dir') ?? 'antigravity-cli';
if (driver === 'agy' && isAbsolute(agyData)) { console.error('must not be absolute: ' + agyData); process.exit(1); }
const home = driver === 'codex' ? (process.env.CODEX_HOME ?? join(process.env.HOME, '.codex'))
  : driver === 'claude' ? (process.env.CLAUDE_CONFIG_DIR ?? (process.env.HOME && join(process.env.HOME, '.claude')))
  : resolve(process.env.HOME, '.gemini', agyData);
const configuredModels = driver === 'claude' && home && existsSync(join(home, 'models.json'))
  ? JSON.parse(readFileSync(join(home, 'models.json'), 'utf8')) : undefined;
if (args[0] === '--version') {
  console.log(driver === 'agy' ? '1.5.22' : configuredModels?.version ? configuredModels.version + ' (Claude Code)'
    : driver === 'codex' ? '0.171.0' : '2.1.0 (Claude Code)');
  process.exit(0);
}
if (args.join(' ') === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true, email: 'memory@fixture.test' })); process.exit(0); }
if (driver === 'agy' && args[0] !== 'acp') { console.log('{}'); process.exit(0); }

let exitSocket;
const exitSocketPathFile = join(home, 'exit.sock.path');
if (existsSync(exitSocketPathFile)) {
  exitSocket = connect(readFileSync(exitSocketPathFile, 'utf8').trim());
  exitSocket.on('error', err => {
    if (err && (err.code === 'ENOENT' || err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.code === 'ECONNREFUSED')) return;
    throw err;
  });
  exitSocket.write(JSON.stringify({ pid: process.pid }) + '\n');
  exitSocket.unref();
}

const threads = join(home, 'threads');
mkdirSync(threads, { recursive: true });
const memory = id => join(threads, id + '.json');
const load = id => JSON.parse(readFileSync(memory(id), 'utf8'));
const save = (id, value) => writeFileSync(memory(id), JSON.stringify(value));
const log = value => {
  appendFileSync(join(home, 'vendor-events'), JSON.stringify({ pid: process.pid, driver, ...value }) + '\n');
  if (exitSocket && !exitSocket.destroyed && exitSocket.writable) exitSocket.write('e\n');
};
const mode = () => existsSync(join(home, 'mode')) ? readFileSync(join(home, 'mode'), 'utf8').trim() : '';
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
// Record this process as a holder of the session and report the other live holders at that moment.
function hold(id, event) {
  const saved = existsSync(memory(id)) ? load(id) : { holders: [], total: { input: 0, cached: 0, output: 0 } };
  log({ event, thread: id, otherHolders: saved.holders.filter(pid => pid !== process.pid && alive(pid)) });
  save(id, { ...saved, holders: [...saved.holders, process.pid] });
}
function released() {
  const path = join(home, 'release');
  return new Promise(resolve => {
    if (existsSync(path)) { resolve(); return; }
    const watcher = watch(home, (_event, name) => {
      if ((!name || name === 'release') && existsSync(path)) {
        watcher.close();
        resolve();
      }
    });
    if (existsSync(path)) { watcher.close(); resolve(); }
  });
}
// Decide the reply from the round inputs and the session's memory. Every turn bills five input and seven output tokens.
function answer(id, inputs) {
  const saved = load(id);
  const texts = inputs.map(input => input.kind === 'occurrence' ? input.prompt : input.body);
  const taught = texts.map(text => /^remember (.+)$/.exec(text)?.[1]).find(Boolean);
  if (taught) saved.word = taught;
  const summary = inputs.some(input => input.kind === 'occurrence');
  const text = taught ? 'noted' : summary ? 'summary: word ' + (saved.word ?? 'unknown') :
    texts.includes('recall') ? 'word: ' + (saved.word ?? 'unknown') : 'done';
  saved.total = { input: saved.total.input + 5, cached: saved.total.cached + 2, output: saved.total.output + 7 };
  save(id, saved);
  log({ event: 'turn', thread: id, inputs: inputs.map(input => ({ kind: input.kind, messageId: input.messageId,
    text: input.kind === 'occurrence' ? input.prompt : input.body })), answer: text });
  return { text, total: saved.total, held: mode() === 'hold' && (summary || texts.includes('hold')) };
}
let interrupt;
// Wait for the test's release or an interrupt. Resolves true when interrupted.
function held() {
  return Promise.race([released().then(() => false), new Promise(resolve => { interrupt = () => resolve(true); })])
    .finally(() => { interrupt = undefined; });
}
function inputOf(text) {
  log({ event: 'input' });
  if (mode() === 'die-on-input') { log({ event: 'died' }); process.exit(1); }
  return JSON.parse(text).inputs;
}

const send = frame => process.stdout.write(JSON.stringify(driver === 'agy' ? { jsonrpc: '2.0', ...frame } : frame) + '\n');
let session;
log({ event: 'process' });

if (driver === 'claude') {
  const resume = option('--resume');
  if (resume && !existsSync(memory(resume))) {
    // The Claude CLI's own refusal of an unknown --resume handle.
    log({ event: 'refused', thread: resume });
    process.stderr.write('No conversation found with session ID: ' + resume + '\n', () => process.exit(1));
  } else {
    session = resume ?? option('--session-id');
    // Account/model probes initialize the SDK without a conversation. They
    // must not create an undefined.json session or count as a fresh turn.
    if (!session && args.includes('--no-session-persistence')) log({ event: 'probe' });
    else hold(session, resume ? 'resumed' : 'started');
  }
}

async function codexTurn(id, params) {
  if (params.threadId !== session) throw Error('Input addressed another thread');
  const reply = answer(session, inputOf(params.input[0].text));
  const turn = { id: randomUUID(), status: 'inProgress', items: [] };
  send({ id, result: { turn } });
  const refs = { threadId: session, turnId: turn.id };
  const item = { type: 'agentMessage', id: randomUUID(), text: reply.text, phase: 'final_answer' };
  if (reply.held) {
    send({ method: 'item/agentMessage/delta', params: { ...refs, itemId: item.id, delta: '…' } });
    if (await held()) {
      send({ method: 'turn/completed', params: { ...refs, turn: { ...turn, status: 'interrupted' } } });
      return;
    }
  }
  turn.items.push(item);
  for (const event of ['item/started', 'item/completed']) send({ method: event, params: { ...refs, item } });
  const { total } = reply;
  send({ method: 'thread/tokenUsage/updated', params: { ...refs, tokenUsage: { total: {
    totalTokens: total.input + total.output, inputTokens: total.input, cachedInputTokens: total.cached, outputTokens: total.output } } } });
  send({ method: 'turn/completed', params: { ...refs, turn: { ...turn, status: 'completed' } } });
}

async function claudeTurn(frame) {
  const sdk = (fields, id = session) => send({ session_id: id, uuid: randomUUID(), parent_tool_use_id: null, ...fields });
  const requested = option('--model');
  const activeModel = configuredModels ? (configuredModels.aliases?.[requested] ?? requested ?? configuredModels.defaultModel ?? 'remote-model') : 'remote-model';
  sdk({ type: 'system', subtype: 'init', model: activeModel, tools: [], mcp_servers: [] });
  send({ ...frame, isReplay: true });
  const reply = answer(session, inputOf(frame.message.content));
  const message = text => ({ id: randomUUID(), type: 'message', role: 'assistant', model: activeModel,
    content: [{ type: 'text', text }], usage: { input_tokens: 5, output_tokens: 7 } });
  if (mode() === 'other-session') {
    // The input is taken in this session; the reply that follows names another one.
    sdk({ type: 'assistant', user_message_uuid: frame.uuid, message: message('…') });
    const other = randomUUID();
    log({ event: 'otherSession', thread: other });
    sdk({ type: 'assistant', user_message_uuid: frame.uuid, message: message(reply.text) }, other);
    sdk({ type: 'result', subtype: 'success', user_message_uuid: frame.uuid, num_turns: 1, is_error: false, result: reply.text,
      usage: { input_tokens: 5, output_tokens: 7 }, modelUsage: {}, permission_denials: [] }, other);
    return;
  }
  if (reply.held) {
    sdk({ type: 'stream_event', event: { type: 'message_start', message: { id: randomUUID() } } });
    if (await held()) {
      sdk({ type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', user_message_uuid: frame.uuid,
        num_turns: 0, is_error: true, errors: [], usage: {}, modelUsage: {}, permission_denials: [] });
      return;
    }
  }
  sdk({ type: 'assistant', user_message_uuid: frame.uuid, message: message(reply.text) });
  sdk({ type: 'result', subtype: 'success', user_message_uuid: frame.uuid, num_turns: 1, is_error: false, result: reply.text,
    usage: { input_tokens: 5, output_tokens: 7 }, modelUsage: {}, permission_denials: [] });
}

async function agyTurn(id, params) {
  if (params.sessionId !== session) throw Error('Prompt addressed another ACP session');
  const update = data => send({ method: 'session/update', params: { sessionId: session, update: data } });
  update({ sessionUpdate: 'user_message_chunk', content: params.prompt[0] });
  const reply = answer(session, inputOf(params.prompt[0].text));
  const messageId = randomUUID();
  if (reply.held) {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '…' } });
    if (await held()) { send({ id, result: { stopReason: 'cancelled' } }); return; }
  }
  update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: reply.text } });
  send({ id, result: { stopReason: 'end_turn' } });
}

const models = { currentModelId: 'remote-model', availableModels: ['remote-model', 'local-model', 'other-model'].map(modelId => ({ modelId })) };
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line), { id, method, params } = frame;
  const reply = result => send({ id, result });
  if (driver === 'claude') {
    if (frame.type === 'control_request') {
      const subtype = frame.request.subtype;
      if (subtype === 'initialize') log({ event: 'instructions', thread: session, model: option('--model') ?? null,
        text: frame.request.appendSystemPrompt ?? option('--append-system-prompt') });
      const response = subtype === 'initialize' ? { commands: [], agents: [], models: configuredModels?.models ?? [], account: {}, output_style: 'default',
        available_output_styles: ['default'], claude_code_version: configuredModels?.version ?? '2.1.0' } :
        subtype === 'mcp_set_servers' ? { added: ['rawdesk'], removed: [], errors: {} } : {};
      send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
      if (subtype === 'interrupt') interrupt?.();
    } else if (frame.type === 'user') void claudeTurn(frame);
    return;
  }
  if (!method) return;
  if (driver === 'codex') {
    if (method === 'initialize') return reply({ userAgent: 'memory-fixture' });
    if (method === 'account/read') return reply(mode() === 'loginRequired'
      ? { requiresOpenaiAuth: true, account: null }
      : { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'memory@fixture.test' } });
    if (method === 'account/rateLimits/read') return reply({ ordinaryUsageAllowed: true, rateLimits: {} });
    if (method === 'skills/extraRoots/set') return reply({});
    if (method === 'thread/start' || method === 'thread/resume') {
      const requested = method === 'thread/resume' ? params.threadId : randomUUID();
      if (method === 'thread/resume' && !existsSync(memory(requested))) {
        log({ event: 'refused', thread: requested });
        return send({ id, error: { code: -32000, message: 'thread not found', data: { code: 'THREAD_NOT_FOUND', threadId: requested } } });
      }
      session = method === 'thread/resume' && mode() === 'mismatch' ? randomUUID() : requested;
      hold(session, method === 'thread/start' ? 'started' : session === requested ? 'resumed' : 'mismatched');
      log({ event: 'instructions', thread: session, text: params.developerInstructions });
      return reply({ thread: { id: session, path: join(home, session), cliVersion: 'memory-fixture' }, model: params.model, cwd: params.cwd });
    }
    if (method === 'turn/interrupt') { reply({}); interrupt?.(); return; }
    if (method === 'turn/start') { void codexTurn(id, params); return; }
    if (id !== undefined) return send({ id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (method === 'initialize') return reply({ protocolVersion: 1, agentInfo: { version: '1.5.22' },
    agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (method === 'session/new' || method === 'session/resume') {
    const requested = method === 'session/resume' ? params.sessionId : randomUUID();
    if (method === 'session/resume' && !existsSync(memory(requested))) {
      log({ event: 'refused', thread: requested });
      return send({ id, error: { code: -32002, message: 'session not found', data: { code: 'SESSION_NOT_FOUND', sessionId: requested } } });
    }
    session = method === 'session/resume' && mode() === 'mismatch' ? randomUUID() : requested;
    hold(session, method === 'session/new' ? 'started' : session === requested ? 'resumed' : 'mismatched');
    log({ event: 'instructions', thread: session, text: params._meta?.antigravity?.systemPrompt?.append });
    return reply({ sessionId: session, models });
  }
  if (method === 'session/set_model') return reply({});
  if (method === 'session/cancel') { interrupt?.(); return; }
  if (method === 'session/prompt') void agyTurn(id, params);
});
