// A fake Codex app-server. Each vendor thread keeps its identification word and token totals on disk,
// so a cold resume of the same thread can answer from the first round and a new thread cannot.
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
if (process.argv[2] !== 'app-server') throw Error('Expected the Codex app-server');
const home = process.env.CODEX_HOME;
const threads = join(home, 'threads');
mkdirSync(threads, { recursive: true });
const log = value => appendFileSync(join(home, 'vendor-events'), JSON.stringify({ pid: process.pid, ...value }) + '\n');
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const memory = id => join(threads, id + '.json');
const read = id => JSON.parse(readFileSync(memory(id), 'utf8'));
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
let thread, initialized = false, interrupt;
log({ event: 'process' });
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (!method) return;
  const response = result => send({ id, result });
  if (method === 'initialize') {
    if (initialized) throw Error('Connection already initialized');
    initialized = true;
    return response({ userAgent: 'memory-fixture' });
  }
  if (!initialized) throw Error('Initialize this connection first');
  if (method === 'account/read') return response({ requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'memory@fixture' } });
  if (method === 'account/rateLimits/read') return response({ ordinaryUsageAllowed: true, rateLimits: {} });
  if (method === 'thread/start' || method === 'thread/resume') {
    const requested = method === 'thread/resume' ? params.threadId : randomUUID();
    if (method === 'thread/resume' && !existsSync(memory(requested))) {
      log({ event: 'refused', thread: requested });
      return send({ id, error: { code: -32000, message: 'thread not found', data: { code: 'THREAD_NOT_FOUND', threadId: requested } } });
    }
    thread = requested;
    const saved = existsSync(memory(thread)) ? read(thread) : { holders: [], total: { input: 0, cached: 0, output: 0 } };
    log({ event: method === 'thread/start' ? 'started' : 'resumed', thread,
      otherHolders: saved.holders.filter(pid => pid !== process.pid && alive(pid)), prompt: params.baseInstructions });
    writeFileSync(memory(thread), JSON.stringify({ ...saved, holders: [...saved.holders, process.pid] }));
    return response({ thread: { id: thread, path: join(home, thread), cliVersion: 'memory-fixture' }, model: params.model, cwd: params.cwd });
  }
  if (method === 'turn/interrupt') {
    if (!interrupt) throw Error('No active turn to interrupt');
    response({});
    interrupt();
    return;
  }
  if (method !== 'turn/start') return;
  if (params.threadId !== thread) throw Error('Input addressed another thread');
  const body = JSON.parse(params.input[0].text);
  const saved = read(thread);
  const texts = body.inputs.map(input => input.kind === 'occurrence' ? input.prompt : input.body);
  const taught = texts.map(text => /^remember (.+)$/.exec(text)?.[1]).find(Boolean);
  if (taught) saved.word = taught;
  const summary = body.inputs.some(input => input.kind === 'occurrence');
  const answer = taught ? 'noted' : summary ? 'summary: word ' + (saved.word ?? 'unknown') :
    texts.includes('recall') ? 'word: ' + (saved.word ?? 'unknown') : 'done';
  saved.total = { input: saved.total.input + 5, cached: saved.total.cached + 2, output: saved.total.output + 7 };
  writeFileSync(memory(thread), JSON.stringify(saved));
  log({ event: 'turn', thread, inputs: body.inputs.map(input => ({ kind: input.kind, messageId: input.messageId, text: input.kind === 'occurrence' ? input.prompt : input.body })), answer });
  const turn = { id: randomUUID(), status: 'inProgress', items: [] };
  response({ turn });
  const finish = (status, text) => {
    interrupt = undefined;
    if (text !== undefined) {
      const item = { type: 'agentMessage', id: randomUUID(), text, phase: 'final_answer' };
      turn.items.push(item);
      for (const event of ['item/started', 'item/completed']) send({ method: event, params: { threadId: thread, turnId: turn.id, item } });
    }
    const { total } = saved;
    send({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId: turn.id, tokenUsage: { total: {
      totalTokens: total.input + total.output, inputTokens: total.input, cachedInputTokens: total.cached, outputTokens: total.output } } } });
    send({ method: 'turn/completed', params: { threadId: thread, turnId: turn.id, turn: { ...turn, status } } });
  };
  if (texts.includes('hold')) {
    interrupt = () => finish('interrupted');
    return;
  }
  finish('completed', answer);
});
