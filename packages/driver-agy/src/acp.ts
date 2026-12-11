import { homedir } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import { isDirectRawdeskCommand } from '@rawdesk/contracts/base';
import type { HostSession, PreparedInputs, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { checkExecutionFrame, type AuthenticatedRoundLink, type ExecutionFrame, type LiveExecution,
  type SendEvidence, type TrustedExecutionPort } from '@rawdesk/contracts/harness';
import { negotiate, sessionParameters, type AgySessionConfig } from './capabilities.js';
import { nonEmptyString, object, permissionRequest, permissionResult, promptTerminal, type AgyPermission, type Fields,
  type Observation, type Prompt, type RpcId } from './events.js';
import { agyModeTable } from './models.js';

interface Session {
  models: string[];
  modes?: string[];
  active?: Prompt;
  changing?: number;
  recovery?: { id: number; responseSequence?: number };
  ambiguousTail?: boolean;
  tools: Map<string, { target: VendorRoundRef; subagent?: true }>;
}
function session(): Session { return { models: [], tools: new Map() }; }

function stripHome(text: string) {
  const home = homedir().replace(/[\\/]+$/, '');
  if (!home) return text;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(^|[\\s'"\`(=,:])${escaped}(?=$|[\\s'"\`),:;\\\\/])`, 'g'), '$1~');
}

// Keep what agy itself said when it refuses to start or open a session (e.g. 1.5.27 rejecting an absolute
// --app-data-dir). Without it the reason only says the response did not match, and nobody can tell why.
function vendorRefusal(prefix: string, error: unknown) {
  const said = object(error)?.message;
  return nonEmptyString(said) ? prefix + ': ' + stripHome(said.replace(/\s+/g, ' ').trim()).slice(0, 300) : prefix;
}

type Setup = 'initialize' | 'session/new' | 'session/resume' | 'session/load' | 'session/set_model' | 'session/set_mode';
type Pending = { method: Setup; sessionId?: string } | { method: 'session/prompt'; prompt: Prompt };
export interface AcpHost {
  resumeRefused?(id: RpcId, error: unknown, sourceRef: string): void;
  // A resume or load of one session was answered with another session ID.
  resumedOther?(id: RpcId, sourceRef: string): void;
  childSession?(id: string): VendorRoundRef | undefined;
  childTarget?(sessionId: string, callId: string): VendorRoundRef | undefined;
  session: HostSession;
  vendorConnectionGeneration: number;
  // A permission mode that asks was chosen for the role: agy's own questions go to the owner.
  ownerAsk?: boolean;
  managedCliPath?: string;
  // The host supplies its independently authenticated live state and consumed permit.
  authorize(frame: ExecutionFrame): { link: AuthenticatedRoundLink; live: LiveExecution };
  // Enqueue one complete frame on this exact managed pipe in the current serial turn.
  write(frame: Fields): void;
  disconnect(reason: string): void;
}

// Host-side ACP encoder and observer, installed once per authenticated vendor pipe.
// No subprocess, credential access or writer is exposed to a vendor translator.
export class AgyConnection implements TrustedExecutionPort {
  private closed = false;
  private nextId = 0;
  private sequence = 0;
  private partial: Buffer = Buffer.alloc(0);
  private negotiated?: ReturnType<typeof negotiate>;
  private sessions = new Map<string, Session>();
  private requests = new Map<RpcId, Pending>();
  private permissions = new Map<string, AgyPermission>();

  constructor(private readonly host: AcpHost) {}

  get handshake() { return this.negotiated; }

  private send(frame: Fields) {
    if (this.closed) throw new Error('ACP connection closed');
    this.host.write({ jsonrpc: '2.0', ...frame });
  }

  private request(pending: Pending, params: Fields) {
    const id = ++this.nextId;
    this.requests.set(id, pending);
    this.send({ id, method: pending.method, params });
    return id;
  }

  initialize() {
    if (this.nextId) throw new Error('ACP initialization already started');
    return this.request({ method: 'initialize' }, { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'RawDesk', version: '1' } });
  }

  // A restored session requires confirmation from the holder of the previous
  // connection. The old append cannot be withdrawn on the measured runtime.
  open(config: AgySessionConfig, restore?: { sessionId: string; confirmedIdle: boolean; withdrawOldPrompt: boolean }) {
    if (!this.negotiated) throw new Error('ACP initialize required');
    const params = sessionParameters(config, this.negotiated);
    if (!restore) return this.request({ method: 'session/new' }, params);
    const { sessionId } = restore;
    if (!nonEmptyString(sessionId)) throw new Error('Missing ACP restore sessionId');
    const s = this.sessions.get(sessionId) ?? session();
    if (!restore.confirmedIdle || s.active || s.recovery || s.changing || s.tools.size) throw new Error('Session is not idle');
    if (restore.withdrawOldPrompt) return this.request({ method: 'session/new' }, params);
    const method = this.negotiated.resume ? 'session/resume' : 'session/load';
    if (method === 'session/load' && !this.negotiated.load) throw new Error('ACP session recovery not negotiated');
    this.sessions.set(sessionId, s);
    s.recovery = { id: this.nextId + 1 }; // before the host can write or observe replay
    return this.request({ method, sessionId }, { ...params, sessionId });
  }

  // The host calls this at the old queue barrier after processing its buffered
  // output. A response alone (or a drain from another request) cannot unlock input.
  drained(sessionId: string, requestId: number, through: number) {
    const s = this.sessions.get(sessionId);
    const window = s?.recovery;
    if (!s || window?.id !== requestId || window.responseSequence === undefined ||
        through < window.responseSequence || through !== this.sequence || this.partial.length) return false;
    delete s.recovery;
    delete s.ambiguousTail;
    return true;
  }

  setModel(sessionId: string, modelId: string) {
    const s = this.sessions.get(sessionId);
    if (!s || s.active || s.recovery || s.changing || s.ambiguousTail || !s.models.includes(modelId)) throw new Error('ACP model not available at this boundary');
    s.changing = this.nextId + 1;
    return this.request({ method: 'session/set_model', sessionId }, { sessionId, modelId });
  }

  // ACP session modes: only modes retained in s.modes (filtered by models.ts) may be selected.
  setMode(sessionId: string, modeId: string) {
    const s = this.sessions.get(sessionId);
    if (!s || s.active || s.recovery || s.changing || s.ambiguousTail || !s.modes?.includes(modeId))
      throw new Error('ACP mode not available at this boundary');
    s.changing = this.nextId + 1;
    return this.request({ method: 'session/set_mode', sessionId }, { sessionId, modeId });
  }

  // media: see CodexAppServer.execute. Images are sent only when initialize advertised promptCapabilities.image.
  async execute(frame: ExecutionFrame, media?: PreparedInputs): Promise<SendEvidence> {
    const { link, live } = this.host.authorize(frame);
    const error = checkExecutionFrame(link, frame, live);
    if (error) throw new Error(error);
    const { target, intent } = frame;
    if (this.closed || !equal(frame.session, this.host.session) ||
        target.vendorConnectionGeneration !== this.host.vendorConnectionGeneration) throw new Error('Stale ACP connection');
    const sessionId = target.vendorSessionId;
    const s = this.sessions.get(sessionId);
    const sourceRef = frame.header.requestId;
    const notSent: SendEvidence = { state: 'notSent', sourceRef };
    if (!s) throw new Error('Unknown ACP session');
    if (intent.kind === 'permissionReply') {
      const pending = this.permissions.get(frame.originalRequestId);
      if (!pending || !equal(target, pending.report.target) || intent.toolCallId !== pending.report.toolCallId ||
          frame.parameterDigest !== pending.report.parameterDigest) return notSent;
      if (intent.basis === 'ownerAnswer' && !pending.report.ownerAsk) throw new Error('ACCESS_DENIED');
      const cancel = ['expired', 'cancelled', 'invalid'].includes(intent.basis);
      const result = permissionResult(pending, intent.decision, cancel);
      this.permissions.delete(frame.originalRequestId);
      this.send({ id: pending.id, result });
    } else if (intent.kind === 'submit') {
      if (s.active || s.recovery || s.changing || s.ambiguousTail) return notSent;
      const prompt: Prompt = { id: this.nextId + 1, target, seenUpdate: false, cancelled: false,
        consumptionId: frame.permit.consumptionId, originalRequestId: frame.originalRequestId };
      const [first, ...rest] = intent.inputs.flatMap(i => 'messageId' in i ? [i.messageId] : []);
      if (first) prompt.messageIds = [first, ...rest];
      s.active = prompt;
      this.request({ method: 'session/prompt', prompt }, { sessionId, prompt: [
        { type: 'text', text: JSON.stringify({ self: target.round.role, inputs: media?.inputs ?? intent.inputs }) },
        ...(this.negotiated?.image ? media?.images ?? [] : []).map(image => {
          if (image.data === undefined) throw new Error('ACP image input requires base64 data');
          return { type: 'image', mimeType: image.mediaType, data: image.data };
        }),
      ] });
    } else if (intent.kind === 'stopSubagent') {
      const childId = intent.child.taskId;
      if (childId === sessionId || !equal(this.host.childSession?.(childId), target)) return notSent;
      this.send({ method: 'session/cancel', params: { sessionId: childId } });
    } else if (intent.kind === 'interrupt') {
      const active = s.active;
      if (!active || !equal(target, active.target) || active.cancelled) return notSent;
      if (!active.seenUpdate || frame.permit.consumptionId !== active.consumptionId) return notSent;
      active.cancelled = true;
      this.send({ method: 'session/cancel', params: { sessionId } });
    } else {
      // The engine retains in-turn mail until the next prompt.
      return notSent;
    }
    return { state: 'possiblySent', sourceRef };
  }

  observe(output: TreeOutput): Observation[] {
    return Array.from(this.observeEach(output));
  }

  // Let the host act on one ACP message before the next message mutates its live requests.
  *observeEach(output: TreeOutput): Generator<Observation> {
    if (!equal(output.tree, this.host.session.tree)) throw new Error('Wrong ACP output tree');
    if (this.closed || output.sequence <= this.sequence) return;
    if (output.sequence !== this.sequence + 1) {
      yield* this.disconnect('Gap in ACP pipe sequences');
      return;
    }
    this.sequence = output.sequence;
    const bytes = Buffer.from(output.bytesBase64, 'base64');
    const source = JSON.stringify([this.host.session.vendorInstanceId, this.host.vendorConnectionGeneration, this.sequence]);
    if (output.stream === 'stderr') {
      yield { kind: 'diagnostic', text: bytes.toString(), sourceRef: source };
      return;
    }
    const buf = Buffer.concat([this.partial, bytes]);
    let start = 0;
    while (start < buf.length && !this.closed) {
      const newline = buf.indexOf(10, start);
      if (newline < 0 && output.continued) break;
      const end = newline < 0 ? buf.length : newline;
      const line = buf.toString('utf8', start, end).trim();
      const sourceRef = source + '/' + start;
      start = end + 1;
      if (!line) continue;
      if (!line.startsWith('{')) yield { kind: 'diagnostic', text: line, sourceRef };
      else {
        try { yield* this.receive(JSON.parse(line), sourceRef); }
        catch (error) { yield* this.disconnect(String(error)); }
      }
    }
    this.partial = buf.subarray(start);
  }

  private receive(frame: Fields, sourceRef: string): Observation[] {
    if (frame.jsonrpc !== '2.0') return [{ kind: 'diagnostic', text: JSON.stringify(frame), sourceRef }];
    const { id, method } = frame;
    if (typeof method === 'string') {
      const params = object(frame.params);
      if (method !== 'session/update' && method !== 'session/request_permission') return [{ kind: 'control', method, frame, sourceRef }];
      if (!params || !nonEmptyString(params.sessionId)) throw new Error('Ambiguous ACP sessionId');
      const sessionId = params.sessionId;
      const s = this.sessions.get(sessionId);
      const update = object(params.update);
      if (method === 'session/update') {
        if (!update || !nonEmptyString(update.sessionUpdate) || id !== undefined) throw new Error('Ambiguous ACP session/update');
        if (s?.recovery) return [{ kind: 'history', sessionId, sourceRef }];
        const child = !s && this.host.childSession?.(sessionId);
        if (child) return [{ kind: 'update', sessionId, target: child, update, sourceRef }];
        return this.update(s, sessionId, update, sourceRef);
      }
      if (!nonEmptyString(id) && typeof id !== 'number') throw new Error('Missing ACP control request id');
      const callId = object(params.toolCall)?.toolCallId;
      const owner = typeof callId === 'string' ? this.host.childTarget?.(sessionId, callId) ?? s?.tools.get(callId)?.target : undefined;
      if (!owner && !s?.active) {
        const control: Observation = { kind: 'control', method, frame, sourceRef };
        return s?.recovery ? [control, ...this.disconnect('Live ACP control interleaved with recovery')] : [control];
      }
      if (!owner && s?.ambiguousTail) throw new Error('Ambiguous permission after interrupted prompt');
      const req = permissionRequest(id, params, owner ?? s!.active!.target, sourceRef, this.host.ownerAsk);
      if (this.permissions.has(req.report.vendorRequestId)) throw new Error('Duplicate live ACP permission id');
      const tool = object(params.toolCall);
      const input = req.report.input;
      const commandText = input?.CommandLine ?? input?.commandLine ?? input?.command;
      if ((tool?.name === 'run_command' || tool?.name === 'Bash' || tool?.kind === 'execute') &&
          typeof commandText === 'string' && isDirectRawdeskCommand(commandText, this.host.managedCliPath)) {
        const result = permissionResult(req, 'allow', false);
        const accepted = s?.active && equal(s.active.target, req.report.target) ? this.accept(s.active, sourceRef) : [];
        this.send({ id, result });
        return [...accepted, { kind: 'control', method, frame, sourceRef }];
      }
      this.permissions.set(req.report.vendorRequestId, req);
      const tracked = s!.tools.get(req.report.toolCallId);
      s!.tools.set(req.report.toolCallId, { ...tracked, target: req.report.target });
      const accepted = s?.active && equal(s.active.target, req.report.target) ? this.accept(s.active, sourceRef) : [];
      return [...accepted, { kind: 'permission', request: req.report }];
    }
    if (!nonEmptyString(id) && typeof id !== 'number') throw new Error('Missing ACP response id');
    const pending = this.requests.get(id);
    if (!pending) return []; // duplicate terminal or unmatched response
    this.requests.delete(id);
    if (pending.method === 'session/prompt') {
      const prompt = pending.prompt;
      const s = this.sessions.get(prompt.target.vendorSessionId)!;
      delete s.active;
      const event = promptTerminal(prompt, frame, sourceRef);
      if (event.outcome === 'outcome_unknown' || (event.reason === 'cancelled' && !prompt.seenUpdate)) s.ambiguousTail = true;
      for (const [key, req] of this.permissions) if (equal(req.report.target, prompt.target) &&
          !equal(this.host.childTarget?.(prompt.target.vendorSessionId, req.report.toolCallId), prompt.target)) this.permissions.delete(key);
      return event.outcome === 'protocol_completed' && event.reason !== 'cancelled' ? [...this.accept(prompt, sourceRef), event] : [event];
    }
    const response: Observation = { kind: 'response', method: pending.method, id, frame, sourceRef };
    const result = object(frame.result);
    if (pending.method === 'initialize') {
      if (!result || frame.error) return [response, ...this.disconnect(vendorRefusal('ACP initialize failed', frame.error))];
      this.negotiated = negotiate(result);
    } else if (pending.method === 'session/set_model' || pending.method === 'session/set_mode') {
      delete this.sessions.get(pending.sessionId!)!.changing;
    } else {
      const sessionId = pending.sessionId ?? result?.sessionId;
      const other = result?.sessionId !== undefined && result.sessionId !== sessionId;
      if (!result || frame.error || !nonEmptyString(sessionId) || other) {
        const restore = pending.method === 'session/resume' || pending.method === 'session/load';
        if (restore && frame.error) this.host.resumeRefused?.(id, frame.error, sourceRef);
        else if (restore && other) this.host.resumedOther?.(id, sourceRef);
        return [response, ...this.disconnect(frame.error ? vendorRefusal('ACP ' + pending.method + ' failed', frame.error)
          : 'Cannot match ACP session response')];
      }
      const s = this.sessions.get(sessionId) ?? session();
      this.sessions.set(sessionId, s);
      if (result.models !== undefined) {
        const models = object(result.models)?.availableModels;
        s.models = Array.isArray(models) ? models.map(item => object(item)?.modelId).filter(nonEmptyString) : [];
      }
      if (result.modes !== undefined) {
        s.modes = (agyModeTable(result.modes, false) ?? []).map(row => row.mode);
      }
      if (s.recovery) {
        if (s.recovery.id !== id) return [response, ...this.disconnect('Overlapping ACP session responses')];
        s.recovery.responseSequence = this.sequence;
      }
    }
    return [response];
  }

  private accept(prompt: Prompt, evidenceRef: string): Observation[] {
    const { messageIds } = prompt;
    if (!messageIds) return [];
    delete prompt.messageIds;
    return [{ kind: 'driver.accepted', target: prompt.target, messageIds, vendorRequestId: prompt.originalRequestId, evidenceRef }];
  }

  private update(s: Session | undefined, sessionId: string, update: Fields, sourceRef: string): Observation[] {
    const kind = update.sessionUpdate;
    if (kind === 'usage_update') return [{ kind: 'contextUsage', sessionId, update, sourceRef }];
    const active = s?.active;
    if ((kind === 'tool_call' || kind === 'tool_call_update') && !nonEmptyString(update.toolCallId)) {
      throw new Error('Missing ACP toolCallId');
    }
    const callId = nonEmptyString(update.toolCallId) ? update.toolCallId : undefined;
    const known = callId ? s?.tools.get(callId) : undefined;
    if (kind === 'tool_call_update' && !known) throw new Error('ACP tool update has no original call');
    const activity = kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'user_message_chunk' ||
      kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan';
    if (activity && !known && s?.ambiguousTail) throw new Error('Cannot attribute ACP activity after unresolved prompt');
    const target = known?.target ?? (activity ? active?.target : undefined);
    const subagentTool = known?.subagent || update.name === 'invoke_subagent' || update.title === 'invoke_subagent';
    if (callId && s && target) {
      if (update.status === 'completed' || update.status === 'failed') {
        s.tools.delete(callId);
        for (const [id, req] of this.permissions) {
          if (req.report.toolCallId === callId && equal(req.report.target, target)) this.permissions.delete(id);
        }
      } else s.tools.set(callId, { target, ...(subagentTool && { subagent: true }) });
    }
    const event = { kind: 'update' as const, sessionId, ...(target ? { target } : {}), update, sourceRef,
      ...(subagentTool && { subagentTool: true as const }) };
    if (active && target === active.target && !active.seenUpdate) {
      active.seenUpdate = true;
      return [...this.accept(active, sourceRef), event, { kind: 'driver.cancelReady', target, evidenceRef: sourceRef }];
    }
    return [event];
  }

  disconnectPermissions(matches: (request: import('./events.js').PendingApproval) => boolean = () => true) {
    const closed = [];
    for (const [id, pending] of this.permissions) {
      if (!matches(pending.report)) continue;
      this.permissions.delete(id);
      this.send({ id: pending.id, result: permissionResult(pending, 'deny', true) });
      closed.push(pending.report);
    }
    return closed;
  }

  // EOF, timeout, missing scope or interleaving that cannot be attributed.
  disconnect(reason: string): Observation[] {
    if (this.closed) return [];
    this.closed = true;
    const events: Observation[] = [{ kind: 'reconcile', reason }];
    for (const s of this.sessions.values()) if (s.active) {
      events.push({ kind: 'missingTerminal', target: s.active.target, requestId: s.active.id, reason });
    }
    this.permissions.clear();
    this.requests.clear();
    this.sessions.clear();
    this.host.disconnect(reason);
    return events;
  }
}
