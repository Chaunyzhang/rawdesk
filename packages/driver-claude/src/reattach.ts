import type { ClaudeContent } from './sdk.js';
import { randomUUID, type UUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { query, type SDKControlRequest, type SDKControlResponse, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { PendingVendorRequest } from '@rawdesk/contracts/driver';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { parameterDigest } from './events.js';
import type { PreToolUseHooks } from './pre-tool.js';
import { writeSdkInput, type PermissionCall, type PermissionDecision, type SessionConfig, type TreeProcessPort } from './sdk.js';

export function listedPermissions(message: SDKControlResponse, initializeId: string | undefined) {
  const reply = message.response;
  if (!initializeId || reply.request_id !== initializeId || reply.subtype !== 'success') return;
  return (reply.pending_permission_requests ?? []).flatMap(({ request, request_id }: SDKControlRequest) => {
    if (request.subtype !== 'can_use_tool') return [];
    return [{ vendorRequestId: request_id, toolCallId: request.tool_use_id,
      parameterDigest: parameterDigest(request.tool_name, request.input) } satisfies PendingVendorRequest];
  });
}

export interface AttachedPipe extends Pick<TreeProcessPort, 'header' | 'tree' | 'write' | 'acknowledge'> {
  output: AsyncIterable<TreeOutput>;
  hasUnreadOutput(): boolean;
  detach(): Promise<void>;
}

interface Callbacks {
  hooks: PreToolUseHooks;
  // Return only complete, newly committed stdout lines (including a saved partial prefix).
  record(frame: TreeOutput, initializeId?: string): Promise<string[]>;
  permission(call: PermissionCall): Promise<PermissionDecision | null>;
  answered(id: string, ok: boolean): Promise<void>;
  disconnected(reason: unknown): void;
  // A planned handoff covers a whole write or record/ACK, including its checkpoint.
  io<T>(work: () => Promise<T>): Promise<T>;
}

export function attachClaude(config: Pick<SessionConfig, 'executable' | 'cwd' | 'model' | 'systemPrompt' | 'plugins' | 'testQuery'>,
  sessionId: string, pipe: AttachedPipe, callbacks: Callbacks) {
  const prompt = new PassThrough({ objectMode: true });
  const events = new EventEmitter();
  let initializeId: string | undefined;
  let closing: Promise<void> | undefined;
  function detach() {
    if (!closing) {
      closing = pipe.detach();
      prompt.end();
    }
    return closing;
  }
  async function write(bytes: Buffer) {
    const lines = bytes.toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    for (const msg of lines) {
      if (msg.type === 'control_request' && msg.request.subtype === 'initialize') initializeId = msg.request_id;
    }
    await writeSdkInput(pipe, bytes);
    for (const msg of lines) {
      if (msg.type === 'control_response') await callbacks.answered(msg.response.request_id, msg.response.subtype === 'success');
    }
  }
  async function* output() {
    let reason: unknown = new Error('Claude proxy output closed');
    try {
      for await (const frame of pipe.output) {
        const lines = await callbacks.io(async () => {
          const result = await callbacks.record(frame, initializeId);
          await pipe.acknowledge({ kind: 'tree.ack', tree: pipe.tree, header: pipe.header(randomUUID()),
            position: { consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: frame.sequence, gaps: [] } });
          return result;
        });
        for (const line of lines) yield Buffer.from(line + '\n');
      }
    } catch (error) {
      reason = error;
      throw error;
    } finally {
      callbacks.disconnected(reason);
      try { await detach(); }
      finally { events.emit('exit', 0, null); }
    }
  }

  const sdk = (config.testQuery ?? query)({ prompt, options: {
    sessionId, cwd: config.cwd, ...(config.model && { model: config.model }), pathToClaudeCodeExecutable: config.executable,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: config.systemPrompt },
    settingSources: ['user', 'project', 'local'], ...(config.plugins?.length && { plugins: [...config.plugins] }), hooks: callbacks.hooks,
    canUseTool: (tool, input, ctx) => callbacks.permission({ tool, input, toolUseId: ctx.toolUseID,
      requestId: ctx.requestId,
      ...(ctx.suggestions !== undefined && { suggestions: ctx.suggestions }),
      ...(ctx.blockedPath !== undefined && { blockedPath: ctx.blockedPath }),
      ...(ctx.decisionReason !== undefined && { decisionReason: ctx.decisionReason }),
      ...(ctx.title !== undefined && { title: ctx.title }),
      ...(ctx.displayName !== undefined && { displayName: ctx.displayName }),
      ...(ctx.description !== undefined && { description: ctx.description }),
      ...(ctx.suppressAlwaysAllowRule !== undefined && { suppressAlwaysAllowRule: ctx.suppressAlwaysAllowRule }),
      ...(ctx.agentID !== undefined && { agentId: ctx.agentID }),
      signal: ctx.signal }),
    // The proxy already owns both descriptors. SDK shutdown can release only this subscription.
    spawnClaudeCodeProcess: () => ({
      stdin: new Writable({ write(bytes: Buffer, _encoding, done) {
        callbacks.io(() => write(bytes)).then(() => done(), done);
      } }),
      stdout: Readable.from(output(), { objectMode: false }),
      get killed() { return !!closing; }, get exitCode() { return closing ? 0 : null; },
      kill() { void detach().catch(error => events.emit('error', error)); return true; },
      on: events.on.bind(events), once: events.once.bind(events), off: events.off.bind(events),
    }),
  } });
  const finished = (async () => { for await (const _message of sdk) { /* recorded before ACK */ } })();
  void finished.catch(() => {});
  return {
    initialized: sdk.initializationResult(), finished, detach,
    stopTask: (id: string) => sdk.stopTask(id),
    async interrupt() { await sdk.interrupt(); },
    send(uuid: UUID, body: ClaudeContent) {
      prompt.write({ type: 'user', uuid, session_id: sessionId, parent_tool_use_id: null,
        message: { role: 'user', content: body } } satisfies SDKUserMessage);
    },
  };
}
