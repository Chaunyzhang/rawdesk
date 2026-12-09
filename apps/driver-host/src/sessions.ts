import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { VendorInvocation } from '@rawdesk/contracts/approval';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { checkAdoptVendorTurn, checkExecutionFrame, checkOpenRound, isSpeechDraft, openRoundDigest, type AdoptVendorTurn, type ExecutionFrame,
  type HostOpen, type LiveExecution, type OpenRound, type SendEvidence, type SessionObservation } from '@rawdesk/contracts/harness';
import type { FrameHeader, ProcessIdentity, StreamACK, TreeChallenge, TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { verifyTreeIdentity, type TreeInventoryIdentity } from '@rawdesk/process-platform/process-identity';
import type { PreToolRound } from '@rawdesk/driver-claude/pre-tool';
import { CheckpointFile, claudeRequests, enqueue, enqueueHarnessReport, liveRound, waitingClaudeHook, type ProtocolMapping, type SeatBinding, type SessionCheckpoint } from './checkpoint.js';
import { checkHeader, EngineLink, type EngineConnection } from './engine-link.js';
import { HostedSession, openOnce, type PreparedOpen } from './session.js';
import { CodexResumeRefused } from '@rawdesk/driver-codex/app-server';
import { NativeResumeRefused } from './vendor-adapter.js';

type IssuedOpen = Parameters<typeof checkOpenRound>[2] | (Parameters<typeof checkAdoptVendorTurn>[2] & { kind: 'driver.adoptVendorTurn' });
type Command = Exclude<ExecutionFrame['intent']['kind'], 'submit'>;
type Encoder = (frame: ExecutionFrame, connection: EngineConnection) => Promise<SendEvidence>;

// All ports here are installed by the trusted holder. A translator gets observations
// and typed intents. It cannot provide the ledger lookup, an encoder or a pipe writer.
export interface SessionAuthority {
  // Read the original committed dispatch, including an already consumed reservation.
  issuedOpen(requestId: string): Promise<IssuedOpen | undefined>;
  consumePermit(permit: D.RoundPermit): Promise<'consumed' | 'alreadyUsed'>;
  execution(requestId: string): LiveExecution | undefined;
}

export interface ProtocolOutput {
  header(id: string): FrameHeader;
  map(frame: TreeOutput, mapping?: ProtocolMapping): { reports: readonly SessionObservation[]; mapping?: ProtocolMapping };
  acknowledge(ack: StreamACK): Promise<void>;
}

export interface SessionProtocol {
  engine: EngineLink;
  accountProbe?: boolean;
  identityAnchor?: boolean;
  // The permissionReply encoder takes only replies to requests this host reported with ownerAsk.
  // A function lets a session advertise ownerAskReply only when its chosen permission mode asks.
  ownerAskOnly?: boolean | (() => boolean);
  prepareOpen(frame: OpenRound, current: () => void): Promise<PreparedOpen>;
  // Open a round on a vendor turn this session holds. Only a protocol that holds such turns has it.
  prepareAdopt?(frame: AdoptVendorTurn, current: () => void): Promise<PreparedOpen>;
  encoders: Partial<Record<Command, Encoder>>;
  output?: ProtocolOutput;
  approvalChanged?(request: VendorInvocation): void;
  engineReconnected?(): void;
  io<T>(work: () => Promise<T>): Promise<T>;
  releaseAtSafePoint(): Promise<void>;
}

function protocolCapabilities(protocol: SessionProtocol): D.DriverCapabilities {
  const ownerAsk = typeof protocol.ownerAskOnly === 'function' ? protocol.ownerAskOnly() : !!protocol.ownerAskOnly;
  return {
    permissionReply: !!protocol.encoders.permissionReply && protocol.ownerAskOnly === undefined,
    ...(ownerAsk && protocol.encoders.permissionReply && { ownerAskReply: true }),
    formReply: !!protocol.encoders.formReply,
    interrupt: !!protocol.encoders.interrupt,
    intervene: !!protocol.encoders.intervene,
    stopSubagent: !!protocol.encoders.stopSubagent,
    accountProbe: !!protocol.accountProbe,
    accountIdentityAnchor: !!protocol.accountProbe && !!protocol.identityAnchor,
  };
}

export function claudeProtocol(session: HostedSession<OpenRound>, asksOwner?: boolean | (() => boolean)): SessionProtocol {
  return {
    engine: session.engine,
    accountProbe: true,
    identityAnchor: true,
    // Claude's own questions under a mode that asks; PreToolUse answers stay on the SDK callback.
    // When no asking mode is chosen, ownerAskReply is omitted so handshake capabilities stay unchanged.
    ownerAskOnly: asksOwner ?? (() => session.asksOwner()),
    prepareOpen: (frame, current) => session.prepareOpen(frame, current),
    prepareAdopt: (frame, current) => session.prepareOpen(frame, current),
    encoders: { async permissionReply(frame) {
      return session.answerOwner(frame);
    }, async stopSubagent(frame) {
      if (frame.intent.kind !== 'stopSubagent') throw Error('Expected original child stop');
      return session.stopTask(frame.intent.child.taskId, frame.header.requestId);
    }, async intervene(frame, connection) {
      if (frame.intent.kind !== 'intervene') throw new Error('Expected intervention');
      let enteredSdk = false;
      const id = frame.header.requestId;
      const uuid = (value: string): value is ReturnType<typeof randomUUID> =>
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
      try { await session.intervene(connection, frame.header, frame.target, frame.intent.inputs, () => { enteredSdk = true; },
        uuid(id) ? id : undefined); }
      catch (error) {
        if (enteredSdk) throw error;
        return { state: 'notSent', sourceRef: frame.header.requestId };
      }
      return { state: 'possiblySent', sourceRef: frame.header.requestId };
    } },
    approvalChanged: request => session.permissions.changed(request), engineReconnected: () => session.permissions.engineReconnected(),
    io: work => session.io(work), releaseAtSafePoint: () => session.releaseAtSafePoint(),
  };
}

export interface TreeRecovery {
  inventory: TreeInventoryIdentity;
  header: FrameHeader;
  processes(): Promise<ReadonlyMap<number, ProcessIdentity>>;
  challenge(request: TreeChallenge): Promise<TreeIdentityReport>;
  attach(verified: TreeIdentityReport): Promise<void>;
}

function treeKey(tree: D.TreeRef) {
  return JSON.stringify([tree.launchId, tree.treeId, tree.treeGeneration]);
}

const validReport = getValidator();
// The driver schema also validates commands and ACKs. Only the observation
// subset can enter the outbox from an output translator.
const observations = {
  'driver.roundOpenedV2': true, 'driver.subagent': true, 'driver.accountState': true,
  'driver.meterReading': true, 'driver.formPending': true, 'driver.accepted': true, 'driver.consumed': true,
  'driver.cancelReady': true, 'driver.approvalPending': true, 'driver.vendorReply': true, 'driver.activity': true,
  'driver.toolProgress': true, 'driver.toolResult': true, 'driver.usage': true, 'driver.terminal': true, 'driver.speechDraft': true,
  'driver.vendorTurn': true,
} satisfies Record<SessionObservation['kind'], true>;

export class HostedSessions {
  private readonly sessions = new Map<string, SessionEndpoint>();
  private readonly attaching = new Set<string>();
  private readonly checkpointFiles = new Set<string>();

  constructor(readonly driverId: string, readonly driverVersion: string, readonly driverLaunchId: string) {}

  // The supervisor supplies the seat and original vendor instance over its authenticated
  // channel. Each tree has a distinct checkpoint, MCP endpoint and data generation.
  async bind(store: CheckpointFile, seat: SeatBinding, generation: number, protocol: SessionProtocol,
    authority: SessionAuthority, recovery?: TreeRecovery) {
    const state = store.snapshot();
    const key = treeKey(state.tree);
    if (!Number.isSafeInteger(generation) || generation < 1 || this.sessions.has(key) || this.attaching.has(key) || this.checkpointFiles.has(store.file) ||
        seat.driverId !== this.driverId || seat.driverVersion !== this.driverVersion ||
        !protocol.engine.owns(store) || protocol.engine.driverLaunchId !== this.driverLaunchId || (state.seat && !equal(state.seat, seat)) ||
        (state.host && generation <= state.host.generation)) throw new Error('Host session binding mismatch');
    if (state.admission && !belongsToSeat(state.admission.permit.binding.round, seat)) throw new Error('Checkpoint seat mismatch');
    const live = liveRound(state);
    if (live && (!belongsToSeat(live.target.round, seat) || live.target.vendorSessionId !== state.vendorSessionId ||
        live.target.vendorConnectionGeneration !== state.vendorConnectionGeneration)) throw new Error('Checkpoint session mismatch');
    if ((state.host || state.contiguousThrough || live || state.admission) && !recovery) throw new Error('Original tree challenge required');
    this.attaching.add(key);
    this.checkpointFiles.add(store.file);
    try {
      if (recovery) {
        const header = { ...recovery.header, requestId: randomUUID() };
        if (header.protocolMajor !== 1 || !equal(header.receiver, seat.execution) || header.sender.deviceId !== seat.role.deviceId ||
            header.sender.instanceId !== seat.role.instanceId || !recovery.inventory.agent) throw new Error('Original tree address mismatch');
        const request: TreeChallenge = { kind: 'tree.challenge', header, tree: state.tree, challenge: randomUUID() };
        const reply = await recovery.challenge(request);
        const verified = verifyTreeIdentity(await recovery.processes(), recovery.inventory, request, reply);
        if (!verified?.agent || (live && !equal(verified.activeRound, live.target.round))) throw new Error('Original CLI or round mismatch');
        await recovery.attach(verified);
      }
      await store.update(next => { next.seat = structuredClone(seat); next.host = { driverLaunchId: this.driverLaunchId, generation }; });
      const session = new SessionEndpoint(store, structuredClone(seat), protocol, authority, () => {
        this.sessions.delete(key);
        this.checkpointFiles.delete(store.file);
      });
      this.sessions.set(key, session);
      return session;
    } catch (error) {
      this.checkpointFiles.delete(store.file);
      throw error;
    } finally { this.attaching.delete(key); }
  }

  session(address: D.HostSession) {
    const session = this.sessions.get(treeKey(address.tree));
    if (!session || !equal(session.address, address)) throw new Error('Unknown host session');
    return session;
  }

  get pendingPreToolUse(): D.HostSession[] {
    return [...this.sessions.values()].filter(session => session.hasPendingHook()).map(session => session.address);
  }
}

function belongsToSeat(round: D.RoundRef, seat: SeatBinding) {
  return equal(round.role, seat.role) && round.sessionId === seat.sessionId && round.occupancyGeneration === seat.occupancyGeneration;
}

// The vendor refused the original session before any input was sent. Name the
// refusal at this boundary so the executor can return it in a notSent receipt.
function resumeRefusal(error: unknown) {
  const kind = error instanceof NativeResumeRefused || error instanceof CodexResumeRefused ? error.reason : undefined;
  return kind ? new Error('Resume refused: ' + kind) : error;
}

class SessionEndpoint {
  readonly address: D.HostSession;

  constructor(private store: CheckpointFile, private seat: SeatBinding, private protocol: SessionProtocol,
    private authority: SessionAuthority, private remove: () => void) {
    this.address = { tree: store.snapshot().tree, vendorInstanceId: seat.vendorInstanceId, driverLaunchId: protocol.engine.driverLaunchId };
  }

  async handshake(connection: EngineConnection, request: D.DriverHandshake, continueEngine = false) {
    if (!equal(connection.local, this.seat.execution) || connection.peer.deviceId !== this.seat.role.deviceId ||
        connection.peer.instanceId !== this.seat.role.instanceId) throw new Error('Engine does not own this seat');
    return this.protocol.engine.handshake(connection, request, protocolCapabilities(this.protocol),
      () => this.protocol.engineReconnected?.(), continueEngine);
  }

  disconnect(connection: EngineConnection) { this.protocol.engine.disconnect(connection); }

  approvalChanged(connection: EngineConnection, header: FrameHeader, request: VendorInvocation) {
    this.protocol.engine.require(connection, header);
    const state = this.store.snapshot();
    const live = liveRound(state);
    // A background subagent's PreToolUse still waits on its ended round.
    const child = claudeRequests(state).some(([, entry]) => entry.kind === 'claudePreToolUse' && entry.state === 'waiting' &&
      equal(entry.target, request.target) && entry.vendorRequestId === request.vendorRequestId && entry.toolCallId === request.toolCallId);
    if (!this.protocol.approvalChanged || (!child && (!live || !equal(live.target, request.target) ||
        !live.pendingRequests.some(item => item.vendorRequestId === request.vendorRequestId && item.toolCallId === request.toolCallId)))) {
      throw new Error('No matching live permission callback');
    }
    // This is a wakeup. The original callback re-reads the world's decision.
    this.protocol.approvalChanged(request);
  }

  hasPendingHook() {
    const state = this.store.snapshot();
    const round: PreToolRound | undefined = state.active;
    // A subagent's answered PreToolUse can still be running its tool; only an unanswered callback holds the CLI.
    // A held vendor turn's callbacks wait for the engine's decision.
    return !!round?.preToolUse?.some(hook => round.live.pendingRequests.some(item => item.vendorRequestId === hook.vendorRequestId)) ||
      waitingClaudeHook(state) || !!state.vendorTurn?.calls.length;
  }

  open(connection: EngineConnection, input: HostOpen) {
    const frame = structuredClone(input);
    const current = () => this.protocol.engine.require(connection, frame.header);
    return this.protocol.io(async () => {
      current();
      if (frame.kind !== 'driver.openRoundV2' && (frame.kind !== 'driver.adoptVendorTurn' || !this.protocol.prepareAdopt))
        throw new Error('INVALID_ARGUMENT');
      const expected = await this.authority.issuedOpen(frame.header.requestId);
      current();
      if (!expected || !equal(frame.tree, this.address.tree) || !belongsToSeat(frame.permit.binding.round, this.seat) ||
          frame.permit.binding.driverVersion !== this.seat.driverVersion) throw new Error('No issued open for this host session');
      const link = { ...connection, connectionGeneration: connection.generation };
      const error = frame.kind === 'driver.adoptVendorTurn'
        ? ('kind' in expected && expected.kind === 'driver.adoptVendorTurn' ? checkAdoptVendorTurn(link, frame, expected) : 'ACCESS_DENIED')
        : ('inputs' in expected ? checkOpenRound(link, frame, expected) : 'ACCESS_DENIED');
      if (error) throw new Error(error);
      const prepare = () => frame.kind === 'driver.adoptVendorTurn' ? this.protocol.prepareAdopt!(frame, current) : this.protocol.prepareOpen(frame, current);

      const state = this.store.snapshot();
      const receipt = await openOnce(this.store, frame, current, permit => this.authority.consumePermit(permit),
        () => prepare().catch(error => { throw resumeRefusal(error); }));
      if (receipt.state === 'notSent') {
        const saved = this.store.snapshot().admission;
        if (saved?.requestId !== frame.header.requestId || !equal(saved.permit, frame.permit)) throw new Error('Original admission changed');
        if (saved.receipt.state !== 'notSent') return saved.receipt;
        await this.protocol.engine.replayRejected(connection, frame.header.requestId);
      } else if (state.admission?.requestId === frame.header.requestId) await this.protocol.engine.replayOpened(connection, frame.header);
      return receipt;
    });
  }

  execute(connection: EngineConnection, input: ExecutionFrame): Promise<SendEvidence> {
    const frame = structuredClone(input);
    const { header, intent } = frame;
    const childKey = JSON.stringify([frame.target.round.attemptId, frame.originalRequestId]);
    const retained = (state: SessionCheckpoint) => {
      if (intent.kind === 'stopSubagent') return Object.values(state.children ?? {}).find(entry => !entry.ended && entry.permit &&
        equal(entry.child, intent.child) && equal(entry.target, frame.target) && frame.originalRequestId === entry.child.taskId);
      const record = state.childPermissions?.[childKey];
      // Claude PreToolUse answers through its SDK callback, never through a reply frame.
      // A background subagent's can_use_tool under a mode that asks answers through permissionReply.
      const replyable = record && (record.kind === undefined ||
        (record.kind === 'claudeCanUseTool' && record.state === 'waiting' && record.ownerAsk === true));
      if (intent.kind !== 'permissionReply' || !replyable || !equal(intent.child, record.child) || !equal(frame.target, record.target) ||
          record.toolCallId !== intent.toolCallId || record.parameterDigest !== frame.parameterDigest) return;
      return record;
    };
    const authorize = (state: SessionCheckpoint) => {
      this.protocol.engine.require(connection, header);
      const live = liveRound(state);
      const allowed = this.authority.execution(header.requestId);
      if (!allowed || !equal(frame.session, this.address) || !equal(frame.permit, retained(state)?.permit ?? state.admission?.permit) ||
          !equal(frame.target, retained(state)?.target ?? live?.target)) throw new Error('No live execution for this request');
      const decision = allowed.permission;
      const checked = decision?.basis === 'ownerDecision'
        ? { ...allowed, permission: { ...decision, nowMs: Math.max(decision.nowMs, Date.now()) } } : allowed;
      const error = checkExecutionFrame({ ...connection, connectionGeneration: connection.generation }, frame, checked);
      if (error) throw new Error(error);
      return allowed;
    };
    const requirePending = (state: SessionCheckpoint, allowed: LiveExecution) => {
      const live = liveRound(state);
      if (intent.kind === 'permissionReply' && !retained(state) && !live?.pendingRequests.some(item => item.vendorRequestId === frame.originalRequestId &&
          item.toolCallId === intent.toolCallId && item.parameterDigest === frame.parameterDigest)) throw new Error('Permission request expired');
      if (intent.kind === 'formReply') {
        const form = state.forms?.find(item => item.vendorRequestId === frame.originalRequestId);
        // The engine and proxy headers name separate deliveries of the same vendor form.
        if (!form || !allowed.form || !equal({ ...form, header: allowed.form.header }, allowed.form)) throw new Error('Form request expired');
      }
    };
    return this.protocol.io(async () => {
      if (intent.kind === 'submit') {
        authorize(this.store.snapshot());
        const expected = await this.authority.issuedOpen(frame.originalRequestId);
        const latest = this.store.snapshot();
        authorize(latest);
        if (!expected || frame.originalRequestId !== latest.admission?.requestId ||
            openRoundDigest({ ...expected, inputs: intent.inputs }) !== latest.admission.digest) throw new Error('Input does not match the original open');
        return latest.admission.receipt;
      }
      const encoder = this.protocol.encoders[intent.kind];
      if (!encoder) throw new Error('Unregistered execution method');
      const reply = intent.kind === 'permissionReply' || intent.kind === 'formReply';
      const key = JSON.stringify([intent.kind, reply ? frame.originalRequestId : intent.kind === 'interrupt' ? frame.target.round.attemptId : header.requestId]);
      const digest = createHash('sha256').update(canonicalJson({ tree: frame.session.tree, vendor: frame.session.vendorInstanceId,
        target: frame.target, permit: frame.permit, originalRequestId: frame.originalRequestId, intent,
        ...(reply && { parameterDigest: frame.parameterDigest }) })).digest('hex');
      const prior = await this.store.update(next => {
        const allowed = authorize(next);
        // Older checkpoints may still contain a proven-unsent claim.
        const commands = next.commands = (next.commands ?? []).filter(cmd => cmd.receipt.state !== 'notSent');
        const found = commands.find(cmd => cmd.id === header.requestId || cmd.key === key);
        if (found) {
          if (found.key !== key || found.digest !== digest) throw new Error('Conflicting execution request');
          return found.receipt;
        }
        requirePending(next, allowed);
        commands.push({ id: header.requestId, key, digest, receipt: { state: 'possiblySent', sourceRef: header.requestId } });
      });
      if (prior) return prior;
      const finish = (evidence: SendEvidence) => this.store.update(next => {
        const claim = next.commands?.find(cmd => cmd.key === key && cmd.digest === digest);
        if (!claim) return;
        if (evidence.state === 'notSent') {
          next.commands = next.commands!.filter(cmd => cmd !== claim);
          return;
        }
        claim.receipt = evidence;
        if (intent.kind === 'permissionReply' && next.childPermissions?.[childKey]?.kind === undefined && next.childPermissions)
          delete next.childPermissions[childKey];
        const round = next.protocolRound;
        if (!round || !equal(round.target, frame.target)) return;
        if (intent.kind === 'permissionReply') round.pendingRequests = round.pendingRequests.filter(item => item.vendorRequestId !== frame.originalRequestId);
        if (intent.kind === 'formReply' && next.forms) next.forms = next.forms.filter(item => item.vendorRequestId !== frame.originalRequestId);
      });
      try {
        const current = this.store.snapshot();
        requirePending(current, authorize(current));
      } catch (error) {
        await finish({ state: 'notSent', sourceRef: header.requestId });
        throw error;
      }
      const evidence = await encoder(frame, connection);
      await finish(evidence);
      return evidence;
    });
  }

  // Source frames come from the bound proxy. Translation, request mappings and
  // the raw cursor share a commit. The host cannot ACK as the engine or archive.
  async record(frame: TreeOutput) {
    const output = this.protocol.output;
    if (!output) throw new Error('No registered output mapping');
    return this.protocol.io(async () => {
      const header = output.header(frame.header.requestId);
      checkHeader(frame.header, header);
      const status = await this.store.record(frame, next => {
        if (frame.stream === 'stderr') return;
        const batch = structuredClone(output.map(frame, structuredClone(next.mapping)));
        if ('mapping' in batch) next.mapping = batch.mapping;
        for (const report of batch.reports) this.observe(next, report);
      });
      await output.acknowledge({ kind: 'tree.ack', tree: this.address.tree, header, position: {
        stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: this.store.snapshot().contiguousThrough, gaps: [] } });
      this.protocol.engine.flush();
      return status;
    });
  }

  observe(state: SessionCheckpoint, report: SessionObservation) {
    const target = 'target' in report ? report.target : undefined;
    if (!Object.hasOwn(observations, report.kind) || !(report.kind === 'driver.speechDraft' ? isSpeechDraft(report) : validReport(report)) || ('session' in report && !equal(report.session, this.address)) ||
        ('tree' in report && !equal(report.tree, this.address.tree)) || (target && (!belongsToSeat(target.round, this.seat) ||
        target.vendorSessionId !== state.vendorSessionId || target.vendorConnectionGeneration !== state.vendorConnectionGeneration))) {
      throw new Error('Observation does not belong to this session');
    }
    if (report.kind === 'driver.roundOpenedV2' &&
        (!equal(report.target.round, state.admission?.permit.binding.round) ||
         report.openRequestId !== state.admission?.requestId)) {
      throw new Error('Opened report does not match the original request');
    }
    const live = state.protocolRound;
    if (live && target && equal(live.target.round, target.round)) {
      if (target.vendorRoundId !== undefined && live.target.vendorRoundId === undefined) live.target = target;
      if (target.vendorRoundId !== undefined && target.vendorRoundId !== live.target.vendorRoundId) throw new Error('Vendor round mismatch');
      if (report.kind === 'driver.formPending') {
        if (live.pendingRequests.some(item => item.vendorRequestId === report.vendorRequestId)) throw new Error('Request already identifies a permission');
        const forms = state.forms ??= [];
        const previous = forms.find(form => form.vendorRequestId === report.vendorRequestId);
        if (previous && !equal({ ...previous, header: report.header }, report)) throw new Error('Live form request changed');
        if (!previous) forms.push(report);
      } else if (report.kind === 'driver.approvalPending') {
        if (state.forms?.some(form => form.vendorRequestId === report.vendorRequestId)) throw new Error('Request already identifies a form');
        const pending = { vendorRequestId: report.vendorRequestId, toolCallId: report.toolCallId, parameterDigest: report.parameterDigest };
        const previous = live.pendingRequests.find(item => item.vendorRequestId === pending.vendorRequestId);
        if (previous && !equal(pending, previous)) throw new Error('Live permission request changed');
        if (!previous) live.pendingRequests.push(pending);
      } else if (report.kind === 'driver.vendorReply') {
        live.pendingRequests = live.pendingRequests.filter(item => item.vendorRequestId !== report.vendorRequestId);
        state.forms = state.forms?.filter(form => form.vendorRequestId !== report.vendorRequestId) ?? [];
      } else if (report.kind === 'driver.terminal') {
        delete state.protocolRound;
        delete state.forms;
      }
    }
    if ('session' in report) {
      const { header: _header, ...fact } = report;
      enqueueHarnessReport(state, fact);
    } else {
      const { header: _header, ...fact } = report;
      enqueue(state, [fact]);
    }
  }

  async releaseAtSafePoint() {
    await this.protocol.releaseAtSafePoint();
    return this.close();
  }

  async close() {
    this.protocol.engine.release();
    const state = await this.store.release();
    this.remove();
    return state;
  }
}

export type { SessionEndpoint };
