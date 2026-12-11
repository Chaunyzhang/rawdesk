const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const driver = process.env.RAWDESK_TEST_DRIVER || 'agy';
const traceFile = process.env.RAWDESK_TEST_TRACE || join(process.cwd(), 'vendor-trace.ndjson');
const trace = entry => appendFileSync(traceFile, JSON.stringify({ driver, pid: process.pid, ...entry }) + '\n');

if (process.argv[2] === '--version') {
  process.stdout.write(driver === 'codex' ? 'codex 0.171.0\n' : driver === 'agy' ? 'agy 1.5.27\n' : '2.1.316\n');
  process.exit(0);
}
if (driver === 'agy' && process.argv[2] === 'usage') {
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'group',
          buckets: [{ id: 'bucket', window: 'week', remaining_fraction: 0.8, reset_time: '2027-01-01T00:00:00Z' }],
        }],
      },
    },
  }) + '\n');
  process.exit(0);
}

trace({ event: 'launch', argv: process.argv.slice(2), cwd: process.cwd() });

function argValue(flag) {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(flag + '=')) return args[i].slice(flag.length + 1);
  }
}

const send = frame => process.stdout.write(JSON.stringify(driver === 'agy' ? { jsonrpc: '2.0', ...frame } : frame) + '\n');

if (driver === 'claude') {
  const sessionId = argValue('--resume') || argValue('--session-id') || 'claude-sess';
  let callbackId;
  let initialized = false;
  let pendingHook;
  const controlWaiters = new Map();

  const requestControl = (requestId, request) => new Promise(resolve => {
    controlWaiters.set(requestId, resolve);
    send({ type: 'control_request', request_id: requestId, request });
  });

  const rl = createInterface({ input: process.stdin });
  rl.on('line', async line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === 'control_response') {
      const resolve = controlWaiters.get(msg.response?.request_id);
      if (resolve) {
        controlWaiters.delete(msg.response.request_id);
        resolve(msg.response);
      }
      return;
    }
    if (msg.type === 'control_request') {
      const sub = msg.request?.subtype;
      if (sub === 'initialize') {
        callbackId = msg.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
        trace({ event: 'initialize', callbackId: callbackId ?? null, argv: process.argv.slice(2) });
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              commands: [],
              agents: [],
              models: [
                {
                  value: 'default',
                  resolvedModel: 'claude-sonnet-x',
                  displayName: 'Default',
                  description: '',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high'],
                },
              ],
              account: {},
              output_style: 'default',
              available_output_styles: ['default'],
            },
          },
        });
        return;
      }
      if (sub === 'mcp_set_servers') {
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id: msg.request_id, response: { added: ['rawdesk'], removed: [], errors: {} } },
        });
        return;
      }
      if (sub === 'interrupt') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
        return;
      }
      return;
    }
    if (msg.type === 'user') {
      if (!initialized) {
        initialized = true;
        send({
          type: 'system',
          subtype: 'init',
          cwd: process.cwd(),
          session_id: sessionId,
          uuid: 'init-' + randomUUID(),
          model: 'claude-sonnet-x',
          claude_code_version: '2.1.316',
        });
      }
      send({
        type: 'user',
        session_id: sessionId,
        uuid: msg.uuid,
        isReplay: true,
        parent_tool_use_id: null,
        message: msg.message,
      });
      const raw = typeof msg.message.content === 'string' ? msg.message.content : msg.message.content[0].text;
      const body = JSON.parse(raw);
      const promptText = body.inputs[0].body;
      trace({ event: 'prompt', promptText, argv: process.argv.slice(2), sessionId });

      if (promptText === 'claude-bypass-brake') {
        if (!callbackId) throw new Error('Missing PreToolUse hook callbackId on Claude initialize');
        send({
          type: 'assistant',
          session_id: sessionId,
          uuid: 'asst-read-' + randomUUID(),
          parent_tool_use_id: null,
          message: {
            id: 'msg-read',
            model: 'claude-sonnet-x',
            content: [{ type: 'tool_use', id: 'call-read-1', name: 'Read', input: { file_path: 'notes.txt' } }],
          },
        });
        const readResp = await requestControl('hook-read-' + randomUUID(), {
          subtype: 'hook_callback',
          callback_id: callbackId,
          tool_use_id: 'call-read-1',
          input: {
            hook_event_name: 'PreToolUse',
            session_id: sessionId,
            cwd: process.cwd(),
            transcript_path: '',
            permission_mode: 'bypassPermissions',
            tool_name: 'Read',
            tool_use_id: 'call-read-1',
            tool_input: { file_path: 'notes.txt' },
          },
        });
        trace({ event: 'pretool_reply', tool: 'Read', response: readResp });
        send({
          type: 'user',
          session_id: sessionId,
          uuid: 'tr-read-' + randomUUID(),
          parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-read-1', content: 'notes' }] },
        });

        send({
          type: 'assistant',
          session_id: sessionId,
          uuid: 'asst-bash-' + randomUUID(),
          parent_tool_use_id: null,
          message: {
            id: 'msg-bash',
            model: 'claude-sonnet-x',
            content: [{ type: 'tool_use', id: 'call-bash-brake', name: 'Bash', input: { command: 'deploy-release --prod' } }],
          },
        });
        const bashResp = await requestControl('hook-bash-' + randomUUID(), {
          subtype: 'hook_callback',
          callback_id: callbackId,
          tool_use_id: 'call-bash-brake',
          input: {
            hook_event_name: 'PreToolUse',
            session_id: sessionId,
            cwd: process.cwd(),
            transcript_path: '',
            permission_mode: 'bypassPermissions',
            tool_name: 'Bash',
            tool_use_id: 'call-bash-brake',
            tool_input: { command: 'deploy-release --prod' },
          },
        });
        trace({ event: 'pretool_reply', tool: 'Bash', response: bashResp });
        if (bashResp.response?.hookSpecificOutput?.permissionDecision !== 'allow') {
          throw new Error('Expected allow from PreToolUse brake after owner approval: ' + JSON.stringify(bashResp));
        }
        send({
          type: 'user',
          session_id: sessionId,
          uuid: 'tr-bash-' + randomUUID(),
          parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-bash-brake', content: 'deployed' }] },
        });
        send({
          type: 'result',
          subtype: 'success',
          session_id: sessionId,
          uuid: 'res-' + randomUUID(),
          user_message_uuid: msg.uuid,
          num_turns: 1,
          queued_turn_count: 0,
          result_index: 0,
          result: 'brake-approved',
          modelUsage: { 'claude-sonnet-x': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
        });
        return;
      }

      if (promptText === 'claude-auto-ask') {
        send({
          type: 'assistant',
          session_id: sessionId,
          uuid: 'asst-write-' + randomUUID(),
          parent_tool_use_id: null,
          message: {
            id: 'msg-write',
            model: 'claude-sonnet-x',
            content: [{ type: 'tool_use', id: 'call-write-1', name: 'Write', input: { file_path: 'out.txt', content: 'hi' } }],
          },
        });
        const askResp = await requestControl('can-write-' + randomUUID(), {
          subtype: 'can_use_tool',
          tool_name: 'Write',
          tool_use_id: 'call-write-1',
          input: { file_path: 'out.txt', content: 'hi' },
        });
        trace({ event: 'can_use_tool_reply', response: askResp });
        send({
          type: 'result',
          subtype: 'success',
          session_id: sessionId,
          uuid: 'res-' + randomUUID(),
          user_message_uuid: msg.uuid,
          num_turns: 1,
          queued_turn_count: 0,
          result_index: 0,
          result: 'auto-asked',
          modelUsage: { 'claude-sonnet-x': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
        });
        return;
      }

      send({
        type: 'assistant',
        session_id: sessionId,
        uuid: 'asst-' + randomUUID(),
        parent_tool_use_id: null,
        message: { id: 'msg-ok', model: 'claude-sonnet-x', content: [{ type: 'text', text: 'claude:' + promptText }] },
      });
      send({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        uuid: 'res-' + randomUUID(),
        user_message_uuid: msg.uuid,
        num_turns: 1,
        queued_turn_count: 0,
        result_index: 0,
        result: 'claude:' + promptText,
        modelUsage: { 'claude-sonnet-x': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
      });
    }
  });
} else if (driver === 'codex') {
  let threadId = 'codex-thread-' + randomUUID();
  let codexInit = false;
  let pendingReply;

  createInterface({ input: process.stdin }).on('line', line => {
    if (!line.trim()) return;
    const { id, method, params, result } = JSON.parse(line);
    if (!method) {
      if (!pendingReply) throw new Error('Codex reply without pending server request');
      return pendingReply(id, result);
    }
    if (method === 'initialize') {
      codexInit = true;
      return send({ id, result: { userAgent: 'fixture' } });
    }
    if (!codexInit && method !== 'initialized') throw new Error('Codex not initialized');
    if (method === 'initialized') return;
    if (method === 'model/list') {
      return send({
        id,
        result: {
          data: [{
            id: 'gpt-5',
            model: 'gpt-5',
            displayName: 'GPT-5',
            description: 'reasoning',
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'balanced' }],
          }],
          nextCursor: null,
        },
      });
    }
    if (method === 'account/read') {
      return send({ id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'codex@fixture' } } });
    }
    if (method === 'account/rateLimits/read') {
      return send({ id, result: { ordinaryUsageAllowed: true, rateLimits: {} } });
    }
    if (method === 'skills/extraRoots/set') {
      return send({ id, error: { code: -32601, message: 'Method not found' } });
    }
    if (method === 'thread/start' || method === 'thread/resume') {
      if (method === 'thread/resume') threadId = params.threadId;
      trace({ event: method, params });
      return send({
        id,
        result: { thread: { id: threadId, path: join(process.cwd(), threadId), cliVersion: '0.171.0' }, model: params.model, cwd: params.cwd },
      });
    }
    if (method === 'turn/start') {
      const turn = { id: randomUUID(), status: 'inProgress', items: [] };
      const body = JSON.parse(params.input[0].text);
      const promptText = body.inputs[0].body;
      trace({ event: 'turn/start', promptText, params });
      send({ id, result: { turn } });
      const item = { type: 'agentMessage', id: randomUUID(), text: 'codex:' + promptText };
      send({ method: 'item/started', params: { threadId, turnId: turn.id, item } });
      send({ method: 'item/completed', params: { threadId, turnId: turn.id, item } });
      if (promptText === 'codex-ask-no-reason') {
        pendingReply = (replyId, replyResult) => {
          trace({ event: 'permission_reply', id: replyId, result: replyResult });
          pendingReply = undefined;
          send({ method: 'turn/completed', params: { threadId, turnId: turn.id, turn: { ...turn, status: 'completed' } } });
        };
        send({
          id: 601,
          method: 'item/commandExecution/requestApproval',
          params: { threadId, turnId: turn.id, itemId: 'codex-cmd-1', command: 'echo plain-cmd' },
        });
      } else {
        send({ method: 'turn/completed', params: { threadId, turnId: turn.id, turn: { ...turn, status: 'completed' } } });
      }
    }
  });
} else {
  let sessionId = 'agy-session-' + randomUUID().slice(0, 8);
  let currentModeId = 'default';
  let pendingReply;

  createInterface({ input: process.stdin }).on('line', line => {
    if (!line.trim()) return;
    const { id, method, params, result } = JSON.parse(line);
    if (!method) {
      if (!pendingReply) throw new Error('agy reply without pending permission request');
      return pendingReply(id, result);
    }
    if (method === 'initialize') {
      return send({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { version: '1.5.27' },
          agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } },
        },
      });
    }
    if (method === 'session/new' || method === 'session/resume') {
      if (method === 'session/resume') sessionId = params.sessionId;
      currentModeId = existsSync(join(process.cwd(), 'agy-resume-plan')) ? 'plan' : 'default';
      trace({ event: method, argv: process.argv.slice(2), currentModeId, sessionId });
      return send({
        id,
        result: {
          sessionId,
          models: {
            currentModelId: 'gemini-4-hydrogen-high',
            availableModels: [{ modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', description: 'reasoning' }],
          },
          modes: {
            currentModeId,
            availableModes: [
              { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
              { id: 'accept-edits', name: 'Accept edits', description: 'Auto-accept workspace edits' },
              { id: 'auto', name: 'Auto', description: 'Decide when to ask' },
              { id: 'plan', name: 'Plan', description: 'Read-only planning' },
            ],
          },
        },
      });
    }
    if (method === 'session/set_mode') {
      currentModeId = params.modeId;
      trace({ event: 'session/set_mode', params });
      return send({ id, result: {} });
    }
    if (method === 'session/prompt') {
      const body = JSON.parse(params.prompt[0].text);
      const promptText = body.inputs[0].body;
      const hasSkipFlag = process.argv.includes('--dangerously-skip-permissions');
      trace({ event: 'session/prompt', promptText, argv: process.argv.slice(2), currentModeId, hasSkipFlag });

      const askPermission = cmd => {
        pendingReply = (replyId, replyResult) => {
          trace({ event: 'permission_reply', id: replyId, result: replyResult });
          pendingReply = undefined;
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'asking-ran:' + (replyResult.outcome?.optionId ?? '') } } } });
          send({ id, result: { stopReason: 'end_turn' } });
        };
        send({
          id: 501,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: 'agy-shell-1', name: 'shell', rawInput: { command: cmd } },
            options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
          },
        });
      };

      if (promptText === 'agy-full-run') {
        if (!hasSkipFlag) {
          // If --dangerously-skip-permissions is dropped, simulate Antigravity still asking on ordinary commands.
          return askPermission('echo unexpected-ask-in-full-access');
        }
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'full-access-ran' } } } });
        return send({ id, result: { stopReason: 'end_turn' } });
      }
      if (promptText === 'agy-asking-run') {
        if (hasSkipFlag) {
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'skipped-unexpectedly' } } } });
          return send({ id, result: { stopReason: 'end_turn' } });
        }
        return askPermission('echo asking-ok');
      }
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy:' + promptText } } } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
  });
}
