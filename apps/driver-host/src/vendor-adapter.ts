import type { PreparedInputs } from '@rawdesk/contracts/driver';
import { isDeepStrictEqual as equal } from 'node:util';
import { codexBatchSkillPath } from './skills.js';
import { codexAccountStatus } from './account-probe.js';
import { randomUUID } from 'node:crypto';
import type { ApprovalPending, HostSession, TerminalFailure, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { AgentModel, AgentPermissionMode, AuthenticatedRoundLink, ExecutionFrame, LiveExecution, MCPConnection, RoleMcpServer,
  SessionObservation } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { AgyConnection } from '@rawdesk/driver-agy/acp';
import { nonEmptyString, type Observation } from '@rawdesk/driver-agy/events';
import { agyAcpModes, agyAsksOwner, agyModeTable, agyModelTable } from '@rawdesk/driver-agy/models';
import { CodexAppServer, codexMcpStates, initializeCodex, openCodexThread, type CodexStdio } from '@rawdesk/driver-codex/app-server';
import { agyMcpServers } from '@rawdesk/driver-agy/capabilities';
import { fields, type Fields, type Evidence, type TurnBinding } from '@rawdesk/driver-codex/events';

interface Ports {
  generation?: number;
  meterCheckpoint?: import('@rawdesk/driver-codex/events').MeterCheckpoint | undefined;
  resume?: { vendorSessionId: string; generation: number };
  session: HostSession; accountRef: string; cwd: string; systemPrompt: string; model?: string; url: string;
  skillPaths?: readonly string[];
  skillRoots?: readonly string[];
  // The role's chosen MCP servers, credentials already in place. rawdesk always comes with them.
  mcpServers?: readonly RoleMcpServer[];
  shellEnv?: Record<string, string>;
  // Codex takes it on each turn. agy carries the effort in its model ID; a selection never sets one for agy.
  reasoningEffort?: string;
  // The Agent's own permission mode the role chose. Absent: the Agent's usual setup, and RawDesk answers its questions.
  permissionMode?: string;
  live(frame: ExecutionFrame): { link: AuthenticatedRoundLink; execution: LiveExecution };
  resolveCredential?(ref: string, frame: ExecutionFrame): string | undefined | Promise<string | undefined>;
  childSession?(id: string): VendorRoundRef | undefined;
  childCallId?(id: string): string | undefined;
  childTarget?(sessionId: string, callId: string): VendorRoundRef | undefined;
  write(message: Fields): Promise<void>; report(report: SessionObservation, modelActivity?: boolean, childTaskId?: string): void;
  permissionsClosed?(): 'cancelled' | 'disconnected' | undefined;
  rawdeskFault?(reason: 'connectionFailed' | 'missingDiscoveryTools' | 'statusUnavailable'): void;
  milestone(step: object): Promise<void>;
  // The model list agy reported while opening. Called before a model is set, so a wrong name still leaves the list.
  observedModels?(observed: { models: AgentModel[]; permissionModes?: AgentPermissionMode[]; sourceRef: string; executableVersion?: string }): void;
}
export class NativeResumeRefused extends Error {
  constructor(readonly reason: 'missingSession' | 'incompatible' | 'sessionMismatch', readonly sourceRef: string) { super(reason); }
}

type Answer = { result: Fields; evidence: Evidence };

export function vendorAdapter(driver: 'codex' | 'agy', p: Ports) {
  const pending = new Map<string | number, PromiseWithResolvers<Answer>>();
  let codex: CodexAppServer | undefined;
  let collaboration = false;
  let actualModel: string | undefined;
  let paragraph: { target: VendorRoundRef; segmentId: string; messageId?: string; chunks: string[] } | undefined;
  // Antigravity streams thinking as agent_thought_chunk; a run of them becomes one thinking record when anything else arrives.
  // Keyed by ACP sessionId so parent and subagent thoughts stay independent.
  const thoughts = new Map<string, { target: VendorRoundRef; segmentId: string; startedAtMs: number; chunks: string[];
    parentToolCallId?: string; taskId?: string }>();
  let turn: TurnBinding | undefined;
  let partial = Buffer.alloc(0);
  const turns = new Map<string, TurnBinding>();
  let fatal: Error | undefined;
  function fail(reason: unknown) {
    fatal = reason instanceof Error ? reason : Error(String(reason));
    for (const rpc of pending.values()) rpc.reject(fatal);
    pending.clear();
  }
  const request = (id: number | string) => {
    if (fatal) throw fatal;
    const rpc = Promise.withResolvers<Answer>();
    pending.set(id, rpc);
    return rpc.promise;
  };
  const resumeRequests = new Set<number | string>();
  function refused(id: number | string, raw: unknown, sourceRef: string) {
    if (!p.resume || !raw || typeof raw !== 'object') return;
    const error = raw as Fields, data = error.data as Fields | undefined;
    const same = data && (data.sessionId === p.resume.vendorSessionId || data.threadId === p.resume.vendorSessionId);
    const missing = same && (data.code === 'SESSION_NOT_FOUND' || data.code === 'THREAD_NOT_FOUND');
    if (missing || error.code === -32601) pending.get(id)?.reject(new NativeResumeRefused(missing ? 'missingSession' : 'incompatible', sourceRef));
  }
  function complete(id: unknown, message: Fields, evidence: Evidence) {
    if (typeof id !== 'number' && typeof id !== 'string') return;
    const rpc = pending.get(id);
    if (!rpc) return;
    if (resumeRequests.delete(id)) refused(id, message.error, evidence.sourceRef);
    pending.delete(id);
    if (message.error || !message.result) rpc.reject(Error(JSON.stringify(message.error ?? 'Missing RPC result')));
    else rpc.resolve({ result: fields(message.result), evidence });
  }
  const io: CodexStdio = {
    request(method, params, id = randomUUID()) {
      if (method === 'thread/resume') resumeRequests.add(id);
      const result = request(id);
      void p.write({ id, method, params }).catch(fail);
      if (method !== 'account/read' && method !== 'account/rateLimits/read') return result;
      const expiry = setTimeout(() => pending.get(id)?.reject(Error('Official account query timed out')), 5000).unref();
      return result.finally(() => { clearTimeout(expiry); pending.delete(id); });
    },
    initialized: () => p.write({ method: 'initialized' }),
    finishRequest(id, reply) { void p.write({ id, ...reply }).catch(fail); },
    async respond(id, result) { await p.write({ id, result }); return { state: 'possiblySent', sourceRef: String(id) }; },
  };
  const generation = p.generation ?? p.resume?.generation ?? 1;
  let outputSequence = 0;
  const agy = driver === 'agy' ? new AgyConnection({ session: p.session, vendorConnectionGeneration: generation, ...(agyAsksOwner(p.permissionMode) && { ownerAsk: true }), ...(p.childSession && { childSession: p.childSession }), ...(p.childTarget && { childTarget: p.childTarget }),
    resumeRefused: refused,
    resumedOther(id, sourceRef) { if (p.resume) pending.get(id)?.reject(new NativeResumeRefused('sessionMismatch', sourceRef)); },
    authorize(frame) { const { link, execution } = p.live(frame); return { link, live: execution }; },
    write(message) { void p.write(message).catch(fail); }, disconnect: fail }) : undefined;
  function disconnectPermissions(header: Evidence['header'], outcome: 'cancelled' | 'disconnected' = 'disconnected', original?: ApprovalPending | ExecutionFrame) {
    const matches = (request: Omit<ApprovalPending, 'header'>) => {
      if (!original) return true;
      if (original.kind === 'driver.approvalPending') return request.sourceRef === original.sourceRef &&
        request.vendorRequestId === original.vendorRequestId && equal(request.target, original.target);
      return original.intent.kind === 'permissionReply' && request.vendorRequestId === original.originalRequestId &&
        request.parameterDigest === original.parameterDigest && request.toolCallId === original.intent.toolCallId && equal(request.target, original.target);
    };
    for (const request of (agy ?? codex)?.disconnectPermissions(matches) ?? []) {
      const sourceRef = request.sourceRef + '/' + outcome;
      p.report({ kind: 'driver.vendorReply', target: request.target, vendorRequestId: request.vendorRequestId,
        sourceRef, outcome, header: { ...header, requestId: sourceRef } });
    }
  }
  function report(observation: SessionObservation, modelActivity?: boolean, childTaskId?: string) {
    p.report(observation, modelActivity, childTaskId);
    if (observation.kind === 'driver.approvalPending') {
      const outcome = p.permissionsClosed?.();
      if (outcome) disconnectPermissions(observation.header, outcome, observation);
    }
  }
  function acpObservation(event: Observation, e: Evidence) {
    const { header } = e;
    function finishThought(target: VendorRoundRef, sessionId?: string) {
      for (const [key, current] of thoughts) {
        if ((sessionId !== undefined && key !== sessionId) || !equal(current.target, target)) continue;
        report({ kind: 'driver.activity', target, header, sourceRef: current.segmentId + '/thinking',
          activity: { kind: 'thinking', durationMs: Math.max(0, e.observedAtMs - current.startedAtMs),
            ...(current.parentToolCallId && { parentToolCallId: current.parentToolCallId }),
            ...(current.taskId && { taskId: current.taskId }) },
          body: current.chunks.join('') }, true);
        thoughts.delete(key);
      }
    }
    function finishParagraph(target: VendorRoundRef) {
      if (!paragraph || !equal(paragraph.target, target)) return;
      report({ kind: 'driver.activity', target, header, sourceRef: paragraph.segmentId + '/speech',
        activity: { kind: 'speech' }, body: paragraph.chunks.join('') });
      paragraph = undefined;
    }
    switch (event.kind) {
      case 'response': complete(event.id, event.frame, e); break;
      case 'driver.accepted':
      case 'driver.cancelReady': report({ ...event, header }); break;
      case 'permission': finishThought(event.request.target, event.childSessionId ?? event.request.target.vendorSessionId); finishParagraph(event.request.target); report({ ...event.request, header }, false, event.childSessionId); break;
      case 'update': {
        const { target, sessionId, update, sourceRef } = event;
        if (!target) break;
        const { sessionUpdate, toolCallId } = update;
        const child = sessionId !== target.vendorSessionId;
        const content = sessionUpdate === 'agent_message_chunk' ? fields(update.content) : undefined;
        if (!child && content?.type !== 'text') finishParagraph(target);
        const thinking = sessionUpdate === 'agent_thought_chunk' ? fields(update.content) : undefined;
        if (sessionUpdate !== 'agent_thought_chunk') finishThought(target, sessionId);
        if (thinking?.type === 'text' && typeof thinking.text === 'string' && thinking.text) {
          const existing = thoughts.get(sessionId);
          if (existing && !equal(existing.target, target)) finishThought(existing.target, sessionId);
          let current = thoughts.get(sessionId);
          if (!current) {
            const parentToolCallId = child ? p.childCallId?.(sessionId) : undefined;
            current = { target, segmentId: sourceRef, startedAtMs: e.observedAtMs, chunks: [],
              ...(parentToolCallId && { parentToolCallId }), ...(child && { taskId: sessionId }) };
            thoughts.set(sessionId, current);
          }
          current.chunks.push(thinking.text);
        }
        const body = JSON.stringify(child ? { sessionId, update } : update);
        const startsTool = sessionUpdate === 'tool_call';
        const tool = (startsTool || sessionUpdate === 'tool_call_update') && typeof toolCallId === 'string' && toolCallId.length > 0;
        const isError = update.status === 'failed';
        const endsTool = tool && (update.status === 'completed' || isError);
        // The checkpoint's native subagent observer consumes these original envelopes.
        const retainChildEnvelope = child || event.subagentTool;
        if (retainChildEnvelope) report({ kind: 'driver.activity', target, header, sourceRef, activity: { kind: 'vendorEvent' }, body });
        if (tool && (startsTool || endsTool)) {
          const toolName = nonEmptyString(update.name) ? update.name : nonEmptyString(update.title) ? update.title : undefined;
          const detail = { toolCallId, ...(toolName && { toolName }),
            ...(child && { taskId: sessionId }) };
          const toolRef = retainChildEnvelope ? sourceRef + '/tool' : sourceRef;
          if (startsTool) report({ kind: 'driver.activity', target, header, sourceRef: toolRef, body,
            activity: { kind: 'toolCall', ...detail } }, true);
          if (endsTool) report({ kind: 'driver.toolResult', target, header, sourceRef: startsTool ? toolRef + '/result' : toolRef,
            toolCallId, body, activity: { kind: 'toolResult', ...detail, isError } });
          break;
        }
        if (retainChildEnvelope) break;
        const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : undefined;
        if (text !== undefined) {
          if (!text) break;
          const messageId = nonEmptyString(update.messageId) ? update.messageId : undefined;
          if (messageId && paragraph?.messageId !== messageId) finishParagraph(target);
          paragraph ??= { target, segmentId: sourceRef, ...(messageId && { messageId }), chunks: [] };
          paragraph.chunks.push(text);
          report({ kind: 'driver.speechDraft', target, header, segmentId: paragraph.segmentId,
            delta: text, sequence: e.sequence, observedAtMs: e.observedAtMs });
          break;
        }
        report({ kind: 'driver.activity', target, header, sourceRef,
          body, activity: { kind: 'vendorEvent' } },
          ['agent_message_chunk', 'agent_thought_chunk', 'plan', 'tool_call_update'].includes(String(sessionUpdate)));
        break;
      }
      case 'terminal': {
        if (event.outcome === 'outcome_unknown') throw Error('Unconfirmed ACP prompt outcome: ' + event.sourceRef);
        finishThought(event.target);
        finishParagraph(event.target);
        let error: TerminalFailure | undefined;
        if (event.outcome === 'provider_error') {
          const failure = fields(event.rawResponse.error);
          const reason = String(failure.message);
          const code = failure.code === 401 || /unauthenticated|not (?:logged|signed) in|(?:login|authentication) required/i.test(reason) ? 'ACCOUNT_LOGIN_REQUIRED' :
            /quota[ _-](?:exhausted|exceeded)|insufficient[ _-]quota/i.test(reason) ? 'ACCOUNT_QUOTA_EXHAUSTED' : 'VENDOR_ERROR';
          error = { code, ...(failure.code === 429 && { rateLimited: true }), evidenceLevel: 'direct', vendorRequestId: String(event.requestId), vendorReason: JSON.stringify(failure) };
        }
        report({ kind: 'driver.terminal', ...(error && { error }), target: event.target, header, sourceRef: event.sourceRef, activityVersion: 1,
          ...(event.usage && { reading: { sourceId: event.usage.sourceId, tokens: event.usage.tokens, consumptionId: event.usage.consumptionId, model: actualModel ?? 'unknown', basis: { kind: 'reported', sourceRef: event.sourceRef,
            observedAtMs: e.observedAtMs } } }),
          state: event.outcome === 'provider_error' ? 'failed' : event.reason === 'cancelled' ? 'interrupted' : 'completed' });
        break;
      }
      case 'missingTerminal': case 'reconcile': throw Error(event.reason);
    }
  }
  return {
    fail,
    disconnectPermissions,
    async accountStatus() {
      if (!codex) return;
      const identity = await io.request('account/read', { refreshToken: false });
      return codexAccountStatus(p.accountRef, identity, () => codex!.readRateLimits(false));
    },
    async initialize() {
      if (agy) {
        const init = await request(agy.initialize());
        await p.milestone({ phase: 'initialized', sourceRef: init.evidence.sourceRef });
        const resumeId = p.resume?.vendorSessionId;
        const openId = agy.open({ cwd: p.cwd, rolePrompt: p.systemPrompt, skillPaths: p.skillPaths ?? [],
          mcpServers: [{ name: 'rawdesk', type: 'http', url: p.url, headers: [] }, ...agyMcpServers(p.mcpServers)] },
          resumeId ? { sessionId: resumeId, confirmedIdle: true, withdrawOldPrompt: false } : undefined);
        const ready = await request(openId);
        const sessionId = resumeId ?? ready.result.sessionId;
        if (resumeId && !agy.drained(resumeId, openId, outputSequence)) throw Error('ACP restore boundary not confirmed');
        if (typeof sessionId !== 'string') throw Error('Missing ACP session id');
        await p.milestone({ phase: 'sessionReady', sourceRef: ready.evidence.sourceRef, vendorSessionId: sessionId });
        const models = agyModelTable(ready.result.models, !resumeId);
        const permissionModes = agyModeTable(ready.result.modes, !resumeId);
        const version = agy.handshake?.executableVersion;
        if (models) p.observedModels?.({ models, ...(permissionModes && { permissionModes }), sourceRef: ready.evidence.sourceRef, ...(version && { executableVersion: version }) });
        let model = ready.result.models && fields(ready.result.models).currentModelId;
        if (p.model && model !== p.model) { await request(agy.setModel(sessionId, p.model)); model = p.model; }
        const mode = ready.result.modes && fields(ready.result.modes).currentModeId;
        if (p.permissionMode === undefined || p.permissionMode === 'full-access') {
          if (mode !== 'default' && agyAcpModes(ready.result.modes).includes('default')) {
            await request(agy.setMode(sessionId, 'default'));
          }
        } else {
          if (mode !== p.permissionMode) await request(agy.setMode(sessionId, p.permissionMode));
        }
        actualModel = nonEmptyString(model) ? model : undefined;
        return { sessionId, resumable: !!(agy.handshake?.resume || agy.handshake?.load), version,
          model: actualModel, handshake: agy.handshake!, modes: ready.result.modes, configOptions: ready.result.configOptions, sourceRef: ready.evidence.sourceRef };
      }
      await initializeCodex(io);
      // Codex discovers skills natively via skills/extraRoots/set, keeping developerInstructions strictly equal to systemPrompt.
      const thread = await openCodexThread(io, { cwd: p.cwd, ...(p.model && { model: p.model }), ...(p.permissionMode && { permissionMode: p.permissionMode }), developerInstructions: p.systemPrompt,
        ...(p.skillRoots?.length && { skillRoots: p.skillRoots }),
        shellEnv: { ...p.shellEnv, RAWDESK_BATCH_SKILL: codexBatchSkillPath(p.skillRoots, p.skillPaths) },
        roleMcp: { name: 'rawdesk', url: p.url, source: 'treeProxy' }, mcpServers: p.mcpServers ?? [] },
        p.resume?.vendorSessionId);
      collaboration = thread.collaboration;
      codex = new CodexAppServer(io, { session: p.session, accountRef: p.accountRef, vendorConnectionGeneration: generation,
        live: p.live, claim: () => undefined, // SessionEndpoint persisted the claim before dispatch.
        bindTurn(binding) { turn = binding; if (binding.target.vendorRoundId) turns.set(binding.target.vendorRoundId, binding); },
        lookupTurn: (_thread, id) => turns.get(id), activeTurn: () => turn, report,
        sessionEvent() { /* Captured in the verified raw stream even when no turn owns this frame. */ },
        credential: (ref, frame) => frame && p.resolveCredential?.(ref, frame),
      }, thread.threadId, p.resume ? 'resume' : 'start', p.meterCheckpoint,
      typeof thread.model === 'string' && thread.model ? thread.model : undefined, p.reasoningEffort, p.permissionMode);
      return { sessionId: thread.threadId, resumable: thread.persisted, version: typeof thread.cliVersion === 'string' ? thread.cliVersion : undefined,
        model: thread.model, cwd: thread.cwd, sandbox: thread.sandbox, approvalPolicy: thread.approvalPolicy,
        approvalsReviewer: thread.approvalsReviewer, sourceRef: thread.evidence.sourceRef };
    },
    // agy's ACP reports no state for a server it was given, and starts its own global servers whatever RawDesk asks.
    // Codex lists each server's state for the thread; a server it does not list, or a list it refuses, reads unknown.
    async mcpStatus(): Promise<MCPConnection[]> {
      const handed = p.mcpServers ?? [];
      if (agy) return [...handed.map(({ name }): MCPConnection => ({ name, source: 'role', state: 'submitted' })),
        { name: '*', source: 'vendorGlobal', state: 'unknown', reason: 'cannotDisable' }];
      if (!codex) return [];
      const listed: Fields[] = [];
      try {
        // One deadline for all pages. Forget expired IDs so a late health
        // response cannot resolve a future request or pin a session forever.
        const deadline = performance.now() + 1500;
        const cursors = new Set<string>();
        let cursor: unknown;
        do {
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          const id = randomUUID();
          const resultPromise = io.request('mcpServerStatus/list', {
            threadId: codex.threadId, ...(typeof cursor === 'string' && { cursor }),
          }, id);
          const timer = setTimeout(() => pending.get(id)?.reject(Error('MCP status timed out')), remaining).unref();
          try {
            const { result } = await resultPromise;
            if (Array.isArray(result.data)) listed.push(...result.data.map(fields));
            cursor = result.nextCursor;
            if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) break;
            cursors.add(cursor);
          } finally { clearTimeout(timer); pending.delete(id); }
        } while (true);
      } catch { /* The vendor gave no state: each server reads unknown. */ }
      // Internal MCP is separate from the role's configurable servers. Never log vendor error text.
      const own = listed.find(entry => entry.name === 'rawdesk');
      if (!own) p.rawdeskFault?.('statusUnavailable');
      else if (own.toolsError || own.runtimeStatus === 'failed') p.rawdeskFault?.('connectionFailed');
      else if (own.runtimeStatus === 'connected' && !['tools_search', 'tools_describe', 'tools_call', ...(collaboration ? ['tools_collaborate'] : [])]
        .every(name => own.tools && Object.hasOwn(own.tools, name))) p.rawdeskFault?.('missingDiscoveryTools');
      return codexMcpStates(handed.map(server => server.name), listed);
    },
    execute(frame: ExecutionFrame, media?: PreparedInputs) { return (agy ?? codex!).execute(frame, media); },
    // Codex app-server takes image inputs; an ACP agent says so in initialize.
    acceptsImages() { return agy ? !!agy.handshake?.image : true; },
    meterCheckpoint() { return codex?.meter.checkpoint; },
    observe(output: TreeOutput, e: Evidence) {
      outputSequence = output.sequence;
      if (agy) { for (const event of agy.observeEach(output)) acpObservation(event, e); return; }
      if (output.stream !== 'stdout') return;
      partial = Buffer.concat([partial, Buffer.from(output.bytesBase64, 'base64')]);
      let start = 0;
      while (start < partial.length) {
        const index = start;
        const newline = partial.indexOf(10, start);
        if (newline < 0 && output.continued) break;
        const end = newline < 0 ? partial.length : newline;
        const line = partial.toString('utf8', start, end).trim();
        start = end + 1;
        if (!line.startsWith('{')) continue;
        let message: Fields;
        try { message = fields(JSON.parse(line)); } catch { continue; }
        const evidence = { ...e, sourceRef: e.sourceRef + '/' + index };
        if (message.method === undefined) complete(message.id, message, evidence);
        else if (codex) {
          const params = message.params as Fields | undefined;
          if (message.method === 'mcpServer/startupStatus/updated' && params?.threadId === codex.threadId &&
              params.name === 'rawdesk' && params.status === 'failed') p.rawdeskFault?.('connectionFailed');
          const child = typeof params?.threadId === 'string' && params.threadId !== codex.threadId ? p.childSession?.(params.threadId) : undefined;
          if (message.method === 'serverRequest/resolved') {
            for (const item of codex.observe(message, evidence, child || undefined)) report(item);
          } else if (params?.threadId != null && params.threadId !== codex.threadId) {
            if (child && ['item/completed', 'thread/tokenUsage/updated'].includes(String(message.method))) {
              report({ kind: 'driver.activity', target: child, header: evidence.header, sourceRef: evidence.sourceRef,
                activity: { kind: 'vendorEvent' }, body: JSON.stringify(message) });
            } else if (child) {
              for (const item of codex.observe(message, evidence, child)) report(item);
            } else if (typeof message.id === 'number' || typeof message.id === 'string') {
              for (const item of codex.rejectForeignRequest(message, evidence)) report(item);
            }
          } else {
            for (const item of codex.observe(message, evidence)) report(item);
          }
        } else if (typeof message.id === 'number' || typeof message.id === 'string') {
          io.finishRequest(message.id, { error: { code: -32601, message: 'No Codex thread is bound to this connection yet' } });
        }
      }
      partial = partial.subarray(start);
    },
  };
}
