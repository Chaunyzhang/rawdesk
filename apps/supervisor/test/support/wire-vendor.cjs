const { createInterface } = require('node:readline');
const { createHash, randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, watch, writeFileSync } = require('node:fs');
const { dirname, isAbsolute, join, resolve } = require('node:path');
function whenGate(file, expectedExists, onReady) {
  const ready = () => existsSync(file) === expectedExists;
  if (ready()) { onReady(); return; }
  let done = false;
  const check = () => {
    if (done || !ready()) return;
    done = true;
    watcher.close();
    onReady();
  };
  const watcher = watch(dirname(file), { persistent: false }, check);
  check();
}
// Like agy 1.5.27: --app-data-dir is named relative to $HOME/.gemini, and an absolute one is refused.
const agyData = () => {
  const at = process.argv.indexOf('--app-data-dir');
  if (at < 0) return;
  const arg = process.argv[at + 1];
  if (isAbsolute(arg)) { console.error('must not be absolute: ' + arg); process.exit(1); }
  return resolve(process.env.HOME, '.gemini', arg);
};
let thread = randomUUID();
const orgIdFor = (worldId, reqId) => createHash('sha256').update(JSON.stringify(['organization.org', worldId, reqId, 'company'])).digest('hex');
const roleIdFor = (worldId, reqId, key) => createHash('sha256').update(JSON.stringify(['organization.role', worldId, orgIdFor(worldId, reqId), key])).digest('hex');
const isLeaderRole = self => ['mailbox-proof-org', 'wakeups-org'].some(reqId => self.roleId === roleIdFor(self.worldId, reqId, 'lead'));
const interruptRoles = new Set((process.env.RAWDESK_INTERRUPT_ROLES ?? '').split(',').filter(Boolean));
const isInterruptRole = self => isLeaderRole(self) || interruptRoles.has('*') || interruptRoles.has(self.roleId);
const grants = () => [process.env.SOURCE_ALLOWED === 'fixture-allowed', process.env.SOURCE_DENIED !== undefined];
const codex = process.argv[2] === 'app-server';
const send = frame => process.stdout.write(JSON.stringify(codex ? frame : { jsonrpc: '2.0', ...frame }) + '\n');
const log = (name, value) => appendFileSync(join(process.cwd(), name), JSON.stringify(value) + '\n');
if (process.argv[2] === 'usage') {
  if (process.argv.includes('--app-data-dir')) { console.error('Error: flags provided but not defined: -app-data-dir'); process.exit(2); }
  if (process.argv.slice(2).join(' ') !== 'usage --json') throw Error('Expected zero-turn usage');
  const home = process.env.HOME;
  log('agy-usage', { home });
  if (existsSync(join(home, 'logged-out'))) { console.error('not logged in'); process.exit(1); }
  process.stdout.write(readFileSync(join(home, 'usage.json')));
  return;
}
if (process.argv[2] === '--version') { process.stdout.write('agy 1.5.27'); return; }
let interrupt, steer, permission;
let initialized = false, childSession;
const agyProbe = !codex && !['usage', '--version'].includes(process.argv[2]) && existsSync(join(process.cwd(), 'agy-probe'));
if (agyProbe) {
  const args = process.argv.slice(2);
  const dataIdx = args.indexOf('--app-data-dir');
  const appDataDir = dataIdx >= 0 ? args[dataIdx + 1] : undefined;
  log('agy-log.ndjson', { pid: process.pid, argv: args, home: process.env.HOME ?? null, appDataDir: appDataDir ?? null, cwd: process.cwd() });
  const expectedPrefix = ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false', '--app-data-dir'];
  if (args.length !== 6 || JSON.stringify(args.slice(0, 5)) !== JSON.stringify(expectedPrefix) || !appDataDir || !process.env.HOME) {
    log('agy-log.ndjson', { violation: 'badArgs', args });
    process.exit(2);
  }
  agyData();
  // Keep alive across stdin EOF like a resident ACP server so model-probe reaping is exercised.
  watch(process.cwd());
}
function callbacks(turnId, finish) {
  const ask = id => {
    const operation = id === 101 ? 'inspect' : 'publish';
    if (codex) send({ id, method: 'item/commandExecution/requestApproval', params: { threadId: thread, turnId, itemId: 'tool-' + id, command: operation } });
    else send({ id, method: 'session/request_permission', params: { sessionId: thread, toolCall: { toolCallId: 'tool-' + id,
      name: 'shell', rawInput: { command: operation } }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
  };
  let expected = 101;
  permission = (id, result) => {
    if (id !== expected) throw Error('Permission reply belongs to another call');
    if (id === 101) expected = 102;
    else permission = undefined;
    log('permission-replies', { id, result, thread });
    if (id === 101) ask(102);
    else finish();
  };
  ask(101);
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (agyProbe) log('agy-log.ndjson', { received: method ?? null, id: id ?? null, params: params ?? null });
  if (!method) {
    if (!permission) throw Error('Reply without a pending server request');
    return permission(id, result);
  }
  if (method === 'initialize') {
    if (initialized) throw Error('Connection already initialized');
    initialized = true;
  } else if (!initialized) throw Error('Initialize this connection first');
  const response = result => send({ id, result });
  if (codex && method) appendFileSync(join(process.env.CODEX_HOME, 'codex-protocol'),
    JSON.stringify({ pid: process.pid, method, attached: !!process.env.RAWDESK_ROLE }) + '\n');
  if (method === 'initialize') return response(codex ? { userAgent: 'fixture' } : { protocolVersion: 1, agentInfo: { version: process.env.HOME && existsSync(join(process.env.HOME, 'usage.json')) ? '1.5.27' : 'fake-agy' },
    agentCapabilities: { ...(require('node:fs').existsSync('load-only') ? { loadSession: true } : { sessionCapabilities: { resume: {} } }), _meta: { antigravity: { systemPrompt: { append: true } } } } });
  if (method === 'account/read') {
    const file = join(process.env.CODEX_HOME, 'fixture-login');
    const reply = () => response({ requiresOpenaiAuth: true, account: require('node:fs').existsSync(file) ? null :
      { type: 'chatgpt', email: process.env.CODEX_HOME + '@fixture' } });
    const gate = join(process.env.CODEX_HOME, 'hold-identity');
    whenGate(gate, false, reply);
    return;
  }
  if (method === 'account/rateLimits/read') {
    const file = join(process.env.CODEX_HOME, 'fixture-status');
    const gate = join(process.env.CODEX_HOME, 'hold-rates');
    if (existsSync(gate)) {
      send({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
      whenGate(gate, false, () => response({ ordinaryUsageAllowed: false, rateLimits: { credits: { hasCredits: true, unlimited: false, balance: '1' } } }));
      return;
    }
    return response(require('node:fs').existsSync(file) ? JSON.parse(require('node:fs').readFileSync(file)) :
      { ordinaryUsageAllowed: true, rateLimits: {} });
  }
  if (method === 'skills/extraRoots/set') return send({ id, error: { code: -32601, message: 'Method not found' } });
  if (method === 'thread/start' || method === 'session/new') log('session-settings', { thread, params });
  if (method === 'thread/resume') thread = params.threadId;
  if (method === 'thread/resume' && existsSync(join(process.cwd(), 'old-effect'))) {
    const original = JSON.parse(readFileSync(join(process.cwd(), 'old-effect'), 'utf8'));
    let oldAlive = true;
    try { process.kill(original.pid, 0); } catch (error) { if (error.code === 'ESRCH') oldAlive = false; else throw error; }
    log('resume-ownership', { oldAlive, old: original.pid, current: process.pid, thread, grants: grants(), prompt: params.developerInstructions });
  }
  if (method === 'thread/start' || method === 'thread/resume') return response({ thread: { id: thread, path: join(process.cwd(), thread), cliVersion: 'fake-codex' }, model: params.model, cwd: params.cwd });
  if (method === 'session/resume' || method === 'session/load') {
    if (existsSync(join(process.cwd(), 'missing-native'))) return send({ jsonrpc: '2.0', id, error: {
      code: -32000, data: { code: 'SESSION_NOT_FOUND', sessionId: params.sessionId } } });
    thread = params.sessionId;
    log('restores', { method, thread, pid: process.pid });
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history' } } } });
  }
  if (method === 'session/new' && agyProbe) {
    if (!params?.cwd || !Array.isArray(params.mcpServers) || params.mcpServers.length !== 0 || params._meta !== undefined) {
      log('agy-log.ndjson', { violation: 'badSessionNewParams', params });
      process.exit(3);
    }
    if (existsSync(join(process.cwd(), 'agy-hang'))) return;
    const payload = {
      sessionId: thread,
      models: {
        currentModelId: 'gemini-4-hydrogen-high',
        availableModels: [
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', description: 'reasoning' },
          { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        ],
      },
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default', description: 'Ask before irreversible actions' },
          { id: 'plan', name: 'Plan', description: 'Read-only planning' },
          { id: 'auto', name: 'Auto', description: 'Unverified mode' },
        ],
      },
    };
    if (existsSync(join(process.cwd(), 'agy-hold'))) {
      writeFileSync(join(process.cwd(), 'agy-holding'), String(process.pid));
      whenGate(join(process.cwd(), 'agy-release'), true, () => response(payload));
      return;
    }
    return response(payload);
  }
  if (method === 'session/new' && existsSync(join(process.cwd(), 'missing-native'))) log('carry-settings', { params, thread });
  if (['session/new','session/resume','session/load'].includes(method)) return response({ sessionId: thread, models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }] } });
  if (method === 'session/cancel' && childSession && params.sessionId === childSession) {
    log('child-stops', { child: params.sessionId, parent: thread });
    return;
  }
  if (method === 'turn/interrupt' || method === 'session/cancel') {
    if (!interrupt) throw Error('No active input to interrupt');
    interrupt(params, response);
    interrupt = undefined;
    return;
  }
  if (method === 'turn/steer') { steer(params); response({}); return; }
  if (!['turn/start','session/prompt'].includes(method)) return;
  if ((codex ? params.threadId : params.sessionId) !== thread) throw Error('Input addressed another session');
  const body = JSON.parse((codex ? params.input : params.prompt)[0].text);
  appendFileSync(join(process.cwd(), 'vendor-inputs'), JSON.stringify({ body, pid: process.pid, thread, grants: grants(),
    identity: ['HOME','USER','LOGNAME','TMPDIR'].every(name => !!process.env[name]),
    config: codex ? process.env.CODEX_HOME : agyData() }) + '\n');
  if (codex) {
    const turn = { id: randomUUID(), status: 'inProgress', items: [] };
    response({ turn });
    if (existsSync(join(process.env.CODEX_HOME, 'meter-recycle')) ||
        isLeaderRole(body.self) && existsSync(join(process.cwd(), 'meter-wait'))) {
      const outputTokens = body.inputs.some(input => input.body === 'same-binding' || input.messageId === 'first') ? 3 : 7;
      send({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId: turn.id,
        tokenUsage: { total: { totalTokens: 5 + outputTokens, inputTokens: 5, cachedInputTokens: 2, outputTokens } } } });
    }
    if (body.inputs.some(input => input.body === 'sample-new-quota')) {
      require('node:fs').renameSync(join(process.env.CODEX_HOME, 'fixture-next-status'), join(process.env.CODEX_HOME, 'fixture-status'));
      send({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
    }
    const item = isLeaderRole(body.self) && body.inputs[0].body === 'mail-' + body.self.roleId
      ? { type: 'userMessage', id: randomUUID(), content: params.input }
      : { type: 'agentMessage', id: randomUUID(), text: 'reviewed' };
    // #18: Codex includes a completed final_answer in the terminal turn for these wakeups.
    if (body.inputs[0].kind === 'occurrence') {
      item.phase = 'final_answer';
      turn.items.push(item);
    }
    for (const method of ['item/started', 'item/completed']) send({ method, params: { threadId: thread, turnId: turn.id, item } });
    if (['start-child','finish-child'].includes(body.inputs[0].body)) {
      const start = body.inputs[0].body === 'start-child';
      if (!start) for (const n of [3, 8, 8]) send({ method: 'thread/tokenUsage/updated', params: { threadId: 'native-child', turnId: 'native-child-turn',
        tokenUsage: { total: { totalTokens: n, inputTokens: 1, cachedInputTokens: 0, outputTokens: n - 1 } } } });
      send({ method: 'item/completed', params: { threadId: thread, turnId: turn.id,
        item: { type: 'collabAgentToolCall', id: randomUUID(), tool: start ? 'spawnAgent' : 'wait',
          senderThreadId: thread, receiverThreadIds: ['native-child'], agentsStates: { 'native-child': {
            status: start ? 'running' : 'completed', message: start ? 'working' : 'finished' } } } } });
    }
    const finish = status => {
      steer = undefined;
      interrupt = undefined;
      send({ method: 'turn/completed', params: { threadId: thread, turnId: turn.id, turn: { ...turn, status } } });
    };
    steer = params => {
      if (params.expectedTurnId !== turn.id || params.threadId !== thread) throw Error('Steer addressed another turn');
      log('steered', { turn: turn.id, text: params.input[0].text });
    };
    if (body.inputs[0].prompt === 'one loop') {
      whenGate(join(process.cwd(), 'finish-loop'), true, () => finish('completed'));
    } else if (body.inputs[0].body === 'secret form') {
      permission = (id, result) => {
        if (id !== 310 || JSON.stringify(result) !== JSON.stringify({ answers: { key: { answers: ['fixture-allowed'] } } }))
          throw Error('Unexpected Codex form response');
        permission = undefined;
        log('form-replies', id);
        send({ method: 'serverRequest/resolved', params: { threadId: thread, requestId: id } });
        finish('completed');
      };
      send({ id: 310, method: 'item/tool/requestUserInput', params: { threadId: thread, turnId: turn.id,
        questions: [{ id: 'key', header: 'Credential', question: 'Key', isSecret: true, isOther: false, options: null }] } });
    } else if (body.inputs[0].body === 'meter sample') {
      for (let n = 0; n < 2; n++) send({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId: turn.id,
        tokenUsage: { total: { totalTokens: 8, inputTokens: 5, cachedInputTokens: 2, cacheWriteInputTokens: 1, outputTokens: 3 } } } });
      finish('completed');
    } else if (body.inputs[0].body === 'same-binding') {
      const gate = join(process.env.CODEX_HOME, 'in-turn');
      require('node:fs').writeFileSync(gate, '');
      if (existsSync(join(process.env.CODEX_HOME, 'version-test'))) {
        permission = (id, result) => {
          if (id !== 410 || result.decision !== 'decline') throw Error('Wrong original permission');
          permission = undefined;
          log('old-effect', { pid: process.pid, decision: result.decision });
          require('node:fs').unlinkSync(gate);
        };
        send({ id: 410, method: 'item/commandExecution/requestApproval', params: { threadId: thread, turnId: turn.id, itemId: 'old-tool', command: 'publish' } });
      }
      whenGate(gate, false, () => finish('completed'));
    } else if (body.inputs[0].body === 'callbacks') callbacks(turn.id, () => finish('completed'));
    else if (isInterruptRole(body.self) && body.inputs[0].kind !== 'occurrence') interrupt = (p, acknowledge) => {
      if (p.threadId !== thread || p.turnId !== turn.id) throw Error('Wrong original Codex turn');
      acknowledge({});
      log('interrupts', { thread, status: 'interrupted' });
      finish('interrupted');
    };
    else if (body.inputs[0].body === 'ordinary') send({ method: 'turn/completed', params: { threadId: thread, turnId: turn.id,
      turn: { ...turn, status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'fixture ordinary quota exhausted' } } } });
    else if (process.env.RAWDESK_FINISH_GATE === '1') {
      whenGate(join(process.cwd(), 'finish-replay'), true, () => {
        send({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId: turn.id,
          tokenUsage: { total: { totalTokens: 12, inputTokens: 5, cachedInputTokens: 2, outputTokens: 7 } } } });
        finish('completed');
      });
    } else finish('completed');
  } else {
    if (body.inputs[0].body === 'start-child') {
      childSession = 'native-child';
      const toolCallId = randomUUID();
      for (const update of [{ sessionUpdate: 'tool_call', title: 'invoke_subagent', status: 'in_progress', toolCallId },
        { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId, rawOutput: { conversationId: 'native-child' } }])
        send({ method: 'session/update', params: { sessionId: thread, update } });
    }
    if (body.inputs[0].body === 'finish-child') {
      let expected = 222;
      permission = (id, result) => {
        if (id !== expected) throw Error('Reply belongs to another child permission');
        if (id === 222) expected = 223;
        else permission = undefined;
        log('late-permission', { id, result });
        if (id === 222) send({ id: 223, method: 'session/request_permission', params: { sessionId: thread,
          toolCall: { toolCallId: 'native-child/publish', name: 'shell', rawInput: { command: 'publish' } },
          options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
      };
      send({ id: 222, method: 'session/request_permission', params: { sessionId: thread, toolCall: { toolCallId: 'native-child/inspect',
        name: 'shell', rawInput: { command: 'inspect' } }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] } });
      for (const update of [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late child output' } },
        { sessionUpdate: 'tool_call', toolCallId: 'nested', title: 'invoke_subagent', status: 'in_progress' },
        { sessionUpdate: 'tool_call_update', toolCallId: 'nested', status: 'completed', rawOutput: { conversationId: 'nested-child' } }])
        send({ method: 'session/update', params: { sessionId: 'native-child', update } });
    }
    if (body.inputs[0].body === 'resident') {
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe','ignore','ignore'] });
      require('node:fs').writeFileSync('resident-pid', String(child.pid));
      process.once('exit', () => child.kill());
    }
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } } } });
    if (body.inputs[0].body === 'agy-login') send({ id, error: { code: 401, message: 'login required' } });
    else if (body.inputs[0].body === 'agy-exhausted') send({ id, error: { code: 429, message: 'quota exhausted' } });
    else if (body.inputs[0].body === 'provider error') send({ id, error: { code: 400, message: 'Invalid argument at fixture.field' } });
    else if (body.inputs[0].body === 'callbacks') callbacks(undefined, () => response({ stopReason: 'end_turn' }));
    else if (isInterruptRole(body.self) && body.inputs[0].messageId !== 'resume-mail' && body.inputs[0].kind !== 'occurrence') interrupt = p => {
      if (p.sessionId !== thread) throw Error('Wrong original ACP session');
      log('interrupts', { thread, status: 'cancelled' });
      response({ stopReason: 'cancelled' });
    };
    else response({ stopReason: 'end_turn' });
  }
});
