// Disposable multi-driver vendor fixture for settings & session-resume E2E tests.
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } = require('node:fs');
const { dirname, isAbsolute, join, resolve } = require('node:path');
const { createInterface } = require('node:readline');

if (process.argv.includes('--version')) {
  process.stdout.write('agy 1.5.27\n');
  process.exit(0);
}
if (process.argv[2] === 'usage') {
  process.stdout.write('{}');
  process.exit(0);
}

const isCodex = process.argv[2] === 'app-server';
const isAgy = process.argv[2] === 'acp';
const driver = isCodex ? 'codex' : isAgy ? 'agy' : 'claude';

function agyStateDir() {
  const idx = process.argv.indexOf('--app-data-dir');
  if (idx < 0) return process.cwd();
  const arg = process.argv[idx + 1];
  if (isAbsolute(arg)) {
    process.stderr.write('must not be absolute: ' + arg + '\n');
    process.exit(1);
  }
  return resolve(process.env.HOME, '.gemini', arg);
}

const stateDir = isCodex ? process.env.CODEX_HOME : isAgy ? agyStateDir() : process.env.CLAUDE_CONFIG_DIR;
const sessionsDir = join(stateDir, 'sessions');
mkdirSync(sessionsDir, { recursive: true });

const logLine = (file, data) => appendFileSync(join(stateDir, file), JSON.stringify({ pid: process.pid, ppid: process.ppid, ...data }) + '\n', { mode: 0o600 });
const frame = (kind, data) => logLine('frames.ndjson', { driver, kind, ...data });

function argVal(flag) {
  for (let i = 0; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === flag) return process.argv[i + 1];
    if (a.startsWith(flag + '=')) return a.slice(flag.length + 1);
  }
  return undefined;
}

logLine('launches.ndjson', { driver, cwd: process.cwd(), argv: process.argv });

function whenCleared(gateFile, onReady) {
  if (!existsSync(gateFile)) { onReady(); return; }
  let done = false;
  const check = () => {
    if (done || existsSync(gateFile)) return;
    done = true;
    watcher.close();
    onReady();
  };
  const watcher = watch(dirname(gateFile), { persistent: false }, check);
  check();
}

if (driver === 'claude') {
  const resumeId = argVal('--resume');
  const sessionId = argVal('--session-id');
  const modelName = argVal('--model') || 'fixture-model';
  const sid = resumeId || sessionId;
  const sessionFile = join(sessionsDir, sid);
  let sessionState = { resultIndex: 0, models: {} };
  if (resumeId) {
    if (!existsSync(sessionFile)) {
      frame('missingRefusal', { sessionId: resumeId });
      process.stderr.write('No conversation found with session ID: ' + resumeId + '\n');
      process.exit(1);
    }
    sessionState = JSON.parse(readFileSync(sessionFile, 'utf8'));
  } else if (sessionId) {
    writeFileSync(sessionFile, JSON.stringify(sessionState), { mode: 0o600 });
  }

  const send = body => process.stdout.write(JSON.stringify(body) + '\n');
  createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
      let response = {};
      if (msg.request.subtype === 'initialize') {
        frame('initialize', { appendSystemPrompt: msg.request.appendSystemPrompt, systemPromptSnapshot: msg.request.systemPromptSnapshot });
        response = { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: ['default'] };
      } else if (msg.request.subtype === 'mcp_set_servers') {
        frame('mcp_set_servers', { url: msg.request.servers?.rawdesk?.url });
        response = { added: ['rawdesk'], removed: [], errors: {} };
      }
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
      return;
    }
    if (msg.type !== 'user') return;
    frame('user', { sessionId: msg.session_id, uuid: msg.uuid, content: msg.message?.content });
    send({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: msg.session_id, model: modelName, tools: [], mcp_servers: [] });
    send({ ...msg, isReplay: true });
    const complete = () => {
      const turnIn = 11, turnCacheRead = 3, turnCacheCreate = 2, turnOut = 5, turnCost = 0.012;
      send({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: msg.session_id,
        user_message_uuid: msg.uuid,
        parent_tool_use_id: null,
        request_id: 'req_' + randomUUID(),
        message: {
          id: 'msg_' + randomUUID(),
          type: 'message',
          role: 'assistant',
          model: modelName,
          content: [{ type: 'text', text: 'ok ' + msg.uuid }],
          usage: {
            input_tokens: turnIn,
            cache_read_input_tokens: turnCacheRead,
            cache_creation_input_tokens: turnCacheCreate,
            output_tokens: turnOut,
          },
        },
      });
      const idx = sessionState.resultIndex++;
      const prev = sessionState.models[modelName] ?? {
        inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0,
      };
      sessionState.models[modelName] = {
        inputTokens: prev.inputTokens + turnIn,
        outputTokens: prev.outputTokens + turnOut,
        cacheReadInputTokens: prev.cacheReadInputTokens + turnCacheRead,
        cacheCreationInputTokens: prev.cacheCreationInputTokens + turnCacheCreate,
        costUSD: prev.costUSD + turnCost,
      };
      writeFileSync(sessionFile, JSON.stringify(sessionState), { mode: 0o600 });
      const totalCost = Object.values(sessionState.models).reduce((sum, entry) => sum + entry.costUSD, 0);
      frame('result', { sessionId: msg.session_id, uuid: msg.uuid, resultIndex: idx });
      send({
        type: 'result',
        subtype: 'success',
        uuid: randomUUID(),
        session_id: msg.session_id,
        user_message_uuid: msg.uuid,
        result_index: idx,
        is_error: false,
        result: 'ok ' + msg.uuid,
        total_cost_usd: totalCost,
        usage: {
          input_tokens: turnIn,
          cache_read_input_tokens: turnCacheRead,
          cache_creation_input_tokens: turnCacheCreate,
          output_tokens: turnOut,
        },
        modelUsage: sessionState.models,
        permission_denials: [],
      });
    };
    const gate = join(stateDir, 'hold-turn');
    if (existsSync(gate)) {
      writeFileSync(join(stateDir, 'in-turn'), JSON.stringify({ pid: process.pid, uuid: msg.uuid }), { mode: 0o600 });
      whenCleared(gate, complete);
    } else {
      complete();
    }
  });
} else {
  const send = obj => process.stdout.write(JSON.stringify(isCodex ? obj : { jsonrpc: '2.0', ...obj }) + '\n');
  let thread = '';
  let initialized = false;
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (!method) return;
    if (method === 'initialize') {
      initialized = true;
      return send({ id, result: isCodex ? { userAgent: 'fixture' } : {
        protocolVersion: 1,
        agentInfo: { version: '1.5.27' },
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      } });
    }
    if (!initialized) throw Error('Not initialized');
    if (method === 'account/read') {
      return send({ id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: stateDir + '@fixture' } } });
    }
    if (method === 'account/rateLimits/read') {
      return send({ id, result: { ordinaryUsageAllowed: true, rateLimits: {} } });
    }
    if (method === 'skills/extraRoots/set') {
      return send({ id, error: { code: -32601, message: 'Method not found' } });
    }
    if (method === 'thread/start') {
      thread = randomUUID();
      writeFileSync(join(sessionsDir, thread), 'active\n', { mode: 0o600 });
      frame('thread/start', { threadId: thread, params });
      return send({ id, result: { thread: { id: thread, path: join(sessionsDir, thread), cliVersion: 'fake-codex' }, model: params.model, cwd: params.cwd, sandbox: params.sandbox } });
    }
    if (method === 'thread/resume') {
      if (!existsSync(join(sessionsDir, params.threadId))) {
        frame('missingRefusal', { threadId: params.threadId, params });
        return send({ id, error: { code: -32000, message: 'Thread not found', data: { code: 'THREAD_NOT_FOUND', threadId: params.threadId } } });
      }
      thread = params.threadId;
      frame('thread/resume', { threadId: thread, params });
      return send({ id, result: { thread: { id: thread, path: join(sessionsDir, thread), cliVersion: 'fake-codex', turns: [] }, model: params.model, cwd: params.cwd, sandbox: params.sandbox } });
    }
    if (method === 'turn/start') {
      const turn = { id: randomUUID(), status: 'inProgress', items: [] };
      frame('turn/start', { threadId: params.threadId, turnId: turn.id, params });
      send({ id, result: { turn } });
      const usageFile = join(stateDir, 'codex-usage-' + thread + '.json');
      const prev = existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, 'utf8')) : { turns: 0, input: 0, cached: 0, output: 0 };
      const nextTurn = prev.turns + 1;
      const addIn = nextTurn === 1 ? 10 : 15;
      const addCached = nextTurn === 1 ? 2 : 3;
      const addOut = nextTurn === 1 ? 4 : 7;
      const total = { turns: nextTurn, input: prev.input + addIn, cached: prev.cached + addCached, output: prev.output + addOut };
      writeFileSync(usageFile, JSON.stringify(total), { mode: 0o600 });
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: thread,
          turnId: turn.id,
          tokenUsage: {
            total: {
              totalTokens: total.input + total.output,
              inputTokens: total.input,
              cachedInputTokens: total.cached,
              outputTokens: total.output,
            },
          },
        },
      });
      const item = { type: 'agentMessage', id: randomUUID(), text: 'codex-ok' };
      send({ method: 'item/started', params: { threadId: thread, turnId: turn.id, item } });
      send({ method: 'item/completed', params: { threadId: thread, turnId: turn.id, item } });
      const finishTurn = () => send({ method: 'turn/completed', params: { threadId: thread, turnId: turn.id, turn: { ...turn, status: 'completed' } } });
      const gate = join(stateDir, 'hold-turn');
      if (existsSync(gate)) {
        writeFileSync(join(stateDir, 'in-turn'), JSON.stringify({ pid: process.pid, turnId: turn.id }), { mode: 0o600 });
        whenCleared(gate, finishTurn);
      } else {
        finishTurn();
      }
      return;
    }
    if (method === 'session/new') {
      thread = randomUUID();
      writeFileSync(join(sessionsDir, thread), 'active\n', { mode: 0o600 });
      frame('session/new', { sessionId: thread, params });
      return send({
        id,
        result: {
          sessionId: thread,
          models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }, { modelId: 'fixture-model-v2' }] },
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
        },
      });
    }
    if (method === 'session/resume') {
      if (!existsSync(join(sessionsDir, params.sessionId))) {
        frame('missingRefusal', { sessionId: params.sessionId, params });
        return send({ id, error: { code: -32000, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND', sessionId: params.sessionId } } });
      }
      thread = params.sessionId;
      frame('session/resume', { sessionId: thread, params });
      return send({
        id,
        result: {
          sessionId: thread,
          models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }, { modelId: 'fixture-model-v2' }] },
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
        },
      });
    }
    if (method === 'session/set_model') {
      frame('session/set_model', { sessionId: params.sessionId, params });
      return send({ id, result: {} });
    }
    if (method === 'session/set_mode') {
      frame('session/set_mode', { sessionId: params.sessionId, params });
      return send({ id, result: {} });
    }
    if (method === 'session/prompt') {
      frame('session/prompt', { sessionId: params.sessionId, params });
      send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy-ok' } } } });
      const finishAgy = () => send({ id, result: { stopReason: 'end_turn' } });
      const gate = join(stateDir, 'hold-turn');
      if (existsSync(gate)) {
        writeFileSync(join(stateDir, 'in-turn'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
        whenCleared(gate, finishAgy);
      } else {
        finishAgy();
      }
    }
  });
}
