import { prepareAttachments } from './attachments.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, type EngineEndpointRegistration } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { hostOpenDigest, type DeclineVendorTurn, type ExecutionFrame, type HostOpen, type OpenRound, type SendEvidence } from '@rawdesk/contracts/harness';
import type { TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { claudeApprovalPresentation, claudeAsksOwner, parameterDigest, withdrawRequest, type AppliedConfig } from '@rawdesk/driver-claude/events';
import type { ClaudeLaunchEvidence } from '@rawdesk/driver-claude/capabilities';
import { selfTurnCause, selfTurnStart, sendClaudeMail, translateClaudeControlLine } from '@rawdesk/driver-claude/control';
import { claudeContent, type ClaudeContent, claudeDriverVersion, startClaude, type SessionConfig, type TreeProcessPort,
  type PermissionCall, type PermissionDecision, type PermissionUpdate } from '@rawdesk/driver-claude/sdk';
import type { PreToolRound } from '@rawdesk/driver-claude/pre-tool';
import type { AttachedPipe } from '@rawdesk/driver-claude/reattach';
import { CheckpointFile, childRequestKey, claudeRequests, dropApprovedPreToolUse, dropAttemptOwnerAnswers, dropOwnerAnswer,
  enqueue, enqueueHarnessReport, hasApprovedPreToolUse, liveRound, reconcileResultUsage, saveApprovalOptions, saveOwnerAnswer,
  type ClaudeOwnerAnswer, type HeldVendorTurn, type SessionCheckpoint, type ModelUsageDifferences } from './checkpoint.js';
import { answeredClaudeRequest, claudeControlRequest, claudeSelfWake, holdVendorLine, moveBackgroundRequests, reportSession,
  withdrawClaudeRequests } from './child-observations.js';
import { denialText, vendorTurnNotice } from './subagent-text.js';
import { checkHeader, EngineLink, type EngineConnection } from './engine-link.js';
import { ClaudePermissions } from './permission.js';
import { recordClaudeReports } from './child-observations.js';
import { reattachSession, SessionHandoff } from './reattach.js';

export type HolderConfig = SessionConfig & AppliedConfig & { grantVersion: number; officialDefaultModel?: boolean };

// An official-default launch carries no model; any other launch carries exactly the permit's model.
// A configuration that drops the model without the flag is refused, not let through.
export function launchModelMismatch(config: Pick<HolderConfig, 'model' | 'officialDefaultModel'>, permitModel: string) {
  return config.officialDefaultModel ? config.model !== undefined : config.model !== permitModel;
}

// A live query can serve several permits. A query-wide SDK limit cannot
// express their separate amounts. Each open still consumes its reservation.
function sharedQueryConfig(config: HolderConfig) {
  // CLAUDE_CODE_MCP_ALLOWLIST_ENV makes the CLI start each local MCP server with only the basic variables of its own
  // environment instead of all of it. The launcher every local server starts through (mcp-launcher.ts) keeps the rest out
  // as well. It comes after the credentials, so none of them can turn it off.
  const environment: Record<string, string> = { ...config.environment, CLAUDE_CODE_MCP_ALLOWLIST_ENV: '1' };
  // A later mail can spell the same JSON address in a different key order.
  if (config.environment.RAWDESK_ROLE) environment.RAWDESK_ROLE = canonicalJson(JSON.parse(config.environment.RAWDESK_ROLE));
  const launch = { ...config, environment };
  if ('apiBudget' in launch) delete launch.apiBudget;
  return launch;
}

type RootGrant = { credentialRef: string; version: number };
type RootBinding = Pick<OpenRound, 'permit' | 'tree' | 'header'>;

// One inventory per logical root in the shared driver host. A previous CLI with
// no witnessed grant handoff cannot be described as an empty process.
export function rootCredentialReader(driverLaunchId: string, call: <T>(method: string, params?: unknown) => Promise<T>) {
  let held: { placement: object; credentials: RootGrant[] } | undefined;
  return async (open: RootBinding, running: boolean, systemPrompt: string) => {
    const { header, permit: { binding }, tree } = open;
    if (isDeepStrictEqual(header.sender, header.receiver))
      return { environment: await call<Record<string,string>>('credentials'), systemPrompt, missing: [] };
    const { round, execution, scope, worldId, scopeId } = binding;
    const placement = { world: { ...header.sender, worldId: round.role.worldId }, tree, round, execution,
      scope, worldId, ...(scope === 'node' && scopeId !== undefined && { scopeId }) };
    const result = await call<{ environment: Record<string,string>; held: RootGrant[];
      missing: { credentialRef: string; resourceKind?: string; reason: string }[] }>('credentials', {
        driverLaunchId, resident: running ? held ?? 'unknown' : { placement, credentials: [] }
      });
    held = { placement, credentials: result.held };
    const missing = result.missing.map(({ credentialRef, resourceKind, reason }) => ({ credentialRef, resourceKind, reason }));
    return { environment: result.environment, missing,
      systemPrompt: missing.length ? systemPrompt + '\n本轮缺少的授权资源：' + JSON.stringify(missing) : systemPrompt };
  };
}

export interface PreparedOpen {
  record?(state: SessionCheckpoint, live: D.LiveRound): void;
  send(): Promise<SendEvidence>;
}

// Shared by the legacy open and the negotiated endpoints. The disk claim precedes
// the first byte. An uncertain send keeps its receipt across engine and host changes.
export async function openOnce(store: CheckpointFile, frame: HostOpen, requireCurrent: () => void,
  consume: (permit: D.RoundPermit) => Promise<'consumed' | 'alreadyUsed'>,
  prepare: () => Promise<PreparedOpen>) {
  requireCurrent();
  const { permit, header: { requestId } } = frame;
  const digest = hostOpenDigest(frame);
  const prior = store.snapshot().admission;
  if (prior?.requestId === requestId) {
    if (prior.digest !== digest || !isDeepStrictEqual(prior.permit, permit)) throw new Error('Conflicting open request');
    return prior.receipt;
  }
  return store.openingRound(async () => {
    if (liveRound(store.snapshot())) throw new Error('Session already has an active round');
    const writer = await prepare();
    requireCurrent();
    if (await consume(permit) !== 'consumed') throw new Error('Round permit already used');
    const receipt: SendEvidence = { state: 'possiblySent', sourceRef: requestId };
    await store.update(next => {
      const live = { target: { round: permit.binding.round, vendorSessionId: next.vendorSessionId,
        vendorConnectionGeneration: next.vendorConnectionGeneration }, consumptionId: permit.consumptionId, pendingRequests: [] };
      next.admission = { permit, requestId, digest, receipt };
      delete next.commands;
      if (writer.record) writer.record(next, live);
      else next.protocolRound = live;
    });
    const finish = (evidence: SendEvidence) => store.update(next => {
      if (next.admission?.requestId !== requestId) return;
      if (evidence.state === 'notSent') {
        delete next.protocolRound;
        delete next.active;
      }
      if (next.admission.receipt.state !== 'vendorAccepted') next.admission.receipt = evidence;
    });
    try { requireCurrent(); }
    catch (error) {
      await finish({ state: 'notSent', sourceRef: requestId });
      throw error;
    }
    const evidence = await writer.send();
    if (!isDeepStrictEqual(evidence, receipt)) await finish(evidence);
    return evidence;
  });
}

export interface SessionPorts<Frame extends OpenRound = OpenRound> {
  proxy: TreeProcessPort;
  // Supply the bound descriptors when the cold SDK tree can be handed off.
  pipe?: Pick<AttachedPipe, 'hasUnreadOutput' | 'detach'>;
  registration(): Promise<EngineEndpointRegistration>;
  // The holder resolves the workspace and selects this binding's authorized account,
  // settings and process environment. No path or credential is accepted from an open frame.
  resolve(open: Frame): Promise<HolderConfig>;
  opening?(launch: ClaudeLaunchEvidence): AppliedConfig['opening'];
  // On a new SDK session, resolve the holder's URL only after the listener is bound,
  // the tree identity is verified and the engine has committed the token digest.
  rawdeskMcpUrl?(open: Frame): Promise<string>;
  // Atomically verify the entire issued binding and consume the original one-use permit.
  consumePermit(permit: Frame['permit']): Promise<'consumed' | 'alreadyUsed'>;
  // Supply Task-7's pure modelUsageDifferences. The host only emits usage frames;
  // pricing and ledger writes stay on the world writer.
  modelUsageDifferences: ModelUsageDifferences;
  admit: ConstructorParameters<typeof ClaudePermissions>[2];
  bindWrapperDispatch: ConstructorParameters<typeof ClaudePermissions>[4];
  // A local session holds a turn the CLI starts on its own for the engine to adopt.
  // Otherwise the turn's speech stays on the ended round.
  adoptsVendorTurns?(): boolean;
}

const validOpen = getValidator('#/definitions/OpenRoundV2');
const validDecline = getValidator('#/definitions/DeclineVendorTurn');

function callOptions(call: PermissionCall): readonly D.ApprovalOption[] {
  return claudeApprovalPresentation({
    tool_name: call.tool,
    ...(call.suggestions && { permission_suggestions: call.suggestions }),
    ...(call.blockedPath && { blocked_path: call.blockedPath }),
    ...(call.decisionReason && { decision_reason: call.decisionReason }),
    ...(call.title && { title: call.title }),
    ...(call.displayName && { display_name: call.displayName }),
    ...(call.description && { description: call.description }),
  }).options;
}

function hasAdmittedChildPreToolUse(state: SessionCheckpoint, target: D.VendorRoundRef, toolCallId: string, digest: string) {
  return claudeRequests(state).some(([, entry]) => entry.kind === 'claudePreToolUse' && entry.state === 'admitted' &&
    isDeepStrictEqual(entry.target, target) && entry.toolCallId === toolCallId &&
    (entry.parameterDigest === digest || entry.updatedDigest === digest));
}

export function ownerAnswerDecision(answer: ClaudeOwnerAnswer, options?: readonly D.ApprovalOption[]): PermissionDecision {
  if (answer.decision === 'allow') {
    const selected = answer.optionId ? options?.find(item => item.optionId === answer.optionId) : undefined;
    const updatedPermissions = selected?.payload?.updatedPermissions as PermissionUpdate[] | undefined;
    return { behavior: 'allow', ...(updatedPermissions?.length && { updatedPermissions }) };
  }
  if (answer.basis === 'expired') return { behavior: 'deny', message: '等待老板答复已过期，未执行。' };
  if (answer.basis === 'cancelled') return { behavior: 'deny', message: '这次请求已取消，未执行。' };
  if (answer.basis === 'invalid') return { behavior: 'deny', message: '这次请求已失效，未执行。' };
  return { behavior: 'deny', message: answer.message !== undefined && answer.message.length > 0 ? answer.message : '老板没有同意这一步，未执行。' };
}

export class HostedSession<Frame extends OpenRound = OpenRound> {
  readonly engine: EngineLink;
  readonly permissions: ClaudePermissions;
  private config?: HolderConfig;
  private sdk?: Pick<ReturnType<typeof startClaude>, 'send'> & Partial<Pick<ReturnType<typeof startClaude>, 'stopTask' | 'interrupt'>>;
  private launchEvidence?: ReturnType<typeof startClaude>['launchEvidence'];
  private handoff?: SessionHandoff;
  private transfer?: Promise<SessionCheckpoint>;
  private readonly queuedInputs = new Set<string>();
  private readonly inputParts: Buffer[] = [];
  private writingFragments = false;
  private readonly disconnected = new AbortController();
  private initializing = false;
  private owner?: D.RoundRef;

  constructor(private store: CheckpointFile, private ports: SessionPorts<Frame>, driverLaunchId: string) {
    this.engine = new EngineLink(store, driverLaunchId, () => ports.registration(),
      () => this.vendorLive(), () => this.permissions.engineDetached());
    if (ports.pipe) {
      const pipe = ports.pipe;
      this.handoff = new SessionHandoff(store, {
        hasUnreadOutput: () => this.hasPendingIo(pipe),
        detach: () => pipe.detach(),
      });
    }
    this.permissions = new ClaudePermissions(store, this.disconnected.signal, ports.admit,
      () => { this.engine.flush(); this.handoff?.wake(); }, ports.bindWrapperDispatch);
  }

  async stopTask(taskId: string, sourceRef: string) {
    if (!this.sdk?.stopTask || !this.vendorLive()) return { state: 'notSent' as const, sourceRef };
    await this.sdk.stopTask(taskId);
    return { state: 'vendorAccepted' as const, sourceRef };
  }

  vendorLive() {
    return !!this.sdk && !this.initializing && !this.store.openInProgress && !this.disconnected.signal.aborted && !this.handoff?.signal.aborted;
  }

  private permissionMode(state = this.store.snapshot(), override?: string) {
    return override ?? this.config?.permissionMode ?? state.admission?.permit.binding.permissionMode;
  }

  asksOwner() {
    return claudeAsksOwner(this.permissionMode());
  }

  io<T>(work: () => Promise<T>) {
    return this.handoff ? this.handoff.io(work) : work();
  }

  async open(connection: EngineConnection, frame: Frame) {
    if (!validOpen(frame)) throw new Error('Invalid open frame');
    const current = () => this.engine.require(connection, frame.header);
    const wire = { ...frame, permit: { ...frame.permit, binding: { ...frame.permit.binding } } };
    const work = () => openOnce(this.store, wire, current, () => this.ports.consumePermit(frame.permit),
      () => this.prepareOpen(frame, current));
    const evidence = await (this.handoff ? this.handoff.io(work) : work());
    if (evidence.state === 'notSent') throw new Error('Claude input was not sent');
  }

  // The registered SDK encoder receives the holder's resolved configuration.
  // Other protocols can prepare their own encoder behind the same openOnce.
  async prepareOpen(frame: Frame | Extract<HostOpen, { kind: 'driver.adoptVendorTurn' }>, current: () => void): Promise<PreparedOpen> {
    const { binding } = frame.permit;
    const state = this.store.snapshot();
    const role = binding.round.role;
    if (this.disconnected.signal.aborted || this.handoff?.signal.aborted || (!this.sdk && state.contiguousThrough) ||
        !isDeepStrictEqual(frame.header.receiver, this.ports.proxy.header(frame.header.requestId).receiver) ||
        !isDeepStrictEqual(frame.header.sender, this.ports.proxy.header(frame.header.requestId).sender) ||
        !isDeepStrictEqual(frame.tree, this.ports.proxy.tree) || !isDeepStrictEqual(frame.tree, state.tree) ||
        !isDeepStrictEqual(binding.execution, frame.header.receiver) || frame.workspace.ownerDeviceId !== binding.execution.deviceId ||
        role.deviceId !== frame.header.sender.deviceId || role.instanceId !== frame.header.sender.instanceId ||
        (this.owner && (!isDeepStrictEqual(role, this.owner.role) || binding.round.sessionId !== this.owner.sessionId ||
          binding.round.occupancyGeneration !== this.owner.occupancyGeneration))) throw new Error('Round permit does not address this session');

    const adopt = frame.kind === 'driver.adoptVendorTurn' ? frame : undefined;
    // Only the running CLI holds the turn. A cold tree has no turn to adopt.
    if (adopt && (!this.sdk || state.vendorTurn?.vendorTurnId !== adopt.vendorTurnId ||
        state.vendorTurn.parent.target.vendorSessionId !== state.vendorSessionId)) throw new Error('No held vendor turn to adopt');
    const resolved = await this.ports.resolve(frame as Frame);
    const platformBudget = 'apiBudget' in resolved && resolved.apiBudget !== undefined;
    const config = sharedQueryConfig(resolved);
    if (!isDeepStrictEqual(config.workspaceIdentity.workspace, frame.workspace) || !isDeepStrictEqual(config.tree, frame.tree) ||
        config.accountRef !== binding.accountRef || config.accountConfigVersion !== binding.accountConfigVersion ||
        config.grantVersion !== binding.grantVersion || config.settingsVersion !== binding.settingsVersion ||
        config.driverVersion !== claudeDriverVersion || config.driverVersion !== binding.driverVersion ||
        launchModelMismatch(config, binding.model) || config.permissionMode !== binding.permissionMode ||
        (this.config && !isDeepStrictEqual(this.config, config))) {
      throw new Error('Resolved launch configuration does not match the permit or running CLI');
    }
    if (!this.sdk && (config.resumeSession || !isDeepStrictEqual(frame.header.sender, frame.header.receiver))) {
      this.initializing = true;
      this.config = config;
      this.owner = binding.round;
      try { await this.initializeSdk(config, frame as Frame, () => {}, current); }
      finally { this.initializing = false; }
    }
    const promptId = randomUUID();
    const previous = this.sdk && state.admission?.opened;
    if (adopt) return {
      record(next, live) {
        if (previous?.kind === 'driver.roundOpenedV2' && previous.target.vendorSessionId === live.target.vendorSessionId &&
            previous.target.vendorConnectionGeneration === live.target.vendorConnectionGeneration) {
          const { settings: _previousSettings, ...running } = previous;
          next.runningOpening = { ...running, session: { ...running.session, driverLaunchId: next.host?.driverLaunchId ?? running.session.driverLaunchId },
            openRequestId: frame.header.requestId, target: live.target, sourceRef: previous.sourceRef };
        }
        // The vendor started this turn itself: it has no input to accept or consume.
        next.active = { live, openRequestId: frame.header.requestId, promptId, messageIds: [], accepted: true, consumed: true,
          model: config.model ?? previous?.actualModel ?? binding.model, accountRef: config.accountRef, usage: {} };
        if (platformBudget && next.admission) next.admission.platformBudgetPending = true;
      },
      send: async () => {
        current();
        const adopted = await this.store.update(state => this.adoptHeld(state, adopt.vendorTurnId));
        this.permissions.heldReleased();
        this.engine.flush();
        return { state: adopted ? 'possiblySent' : 'notSent', sourceRef: frame.header.requestId };
      },
    };
    return {
      record(next, live) {
        if (previous?.kind === 'driver.roundOpenedV2' && previous.target.vendorSessionId === live.target.vendorSessionId &&
            previous.target.vendorConnectionGeneration === live.target.vendorConnectionGeneration) {
          const { settings: _previousSettings, ...running } = previous;
          next.runningOpening = { ...running, session: { ...running.session, driverLaunchId: next.host?.driverLaunchId ?? running.session.driverLaunchId }, openRequestId: frame.header.requestId, target: live.target,
            sourceRef: previous.sourceRef };
        }
        next.active = { live, openRequestId: frame.header.requestId, promptId,
          messageIds: (frame as Frame).inputs.flatMap(input => 'messageId' in input ? [input.messageId] : []),
          // Until Claude reports its model, an official-default round counts under the model this CLI last reported.
          accepted: false, consumed: false, model: config.model ?? previous?.actualModel ?? binding.model, accountRef: config.accountRef, usage: {} };
        if (platformBudget && next.admission) next.admission.platformBudgetPending = true;
      },
      send: async () => {
        let entered = false;
        const enter = () => {
          entered = true;
          this.config = config;
          this.owner = binding.round;
        };
        try {
          this.disconnected.signal.throwIfAborted();
          if (!this.sdk) {
            this.initializing = true;
            try {
              await this.initializeSdk(config, frame as Frame, enter, current);
            } finally { this.initializing = false; }
          }
          current();
          this.disconnected.signal.throwIfAborted();
          const media = await prepareAttachments(this.store.file, (frame as Frame).inputs, 'base64', {
            expected: { instance: binding.execution, worldId: role.worldId },
            sessionId: binding.round.sessionId,
            environment: config.environment,
          });
          const body = claudeContent(JSON.stringify({ self: role, inputs: media?.inputs ?? (frame as Frame).inputs }), media?.images);
          // A turn the CLI started on its own before this input runs first, on this round.
          if (this.store.snapshot().vendorTurn) {
            await this.store.update(state => this.joinHeld(state));
            this.permissions.heldReleased();
            this.engine.flush();
          }
          enter();
          this.send(promptId, body);
          return { state: 'possiblySent', sourceRef: frame.header.requestId };
        } catch (error) {
          if (entered) throw error;
          return { state: 'notSent', sourceRef: frame.header.requestId };
        }
      },
    };
  }

  private async initializeSdk(config: HolderConfig, frame: Frame, enter: () => void, current: () => void) {
    const sdk = startClaude(config, this.store.snapshot().vendorSessionId, this.coldPipe(enter), {
      hooks: this.permissions.hooks, record: frame => this.io(() => this.record(frame)), permission: call => this.permission(call),
      answered: id => this.io(() => this.answered(id)), disconnected: () => this.disconnectVendor(),
    });
    this.launchEvidence = sdk.launchEvidence;
    this.finished = sdk.finished.finally(() => this.vendorClosed());
    void this.finished.catch(() => {});
    if (this.ports.rawdeskMcpUrl) {
      const url = await this.ports.rawdeskMcpUrl(frame);
      current();
      await sdk.publishRawdeskMcp(url, config.roleMcp?.servers);
    }
    this.sdk = sdk;
    return sdk;
  }

  private coldPipe(beforeLaunch: () => void): TreeProcessPort {
    const port = this.ports.proxy;
    return { tree: port.tree, header: id => port.header(id),
      launch: options => { beforeLaunch(); return port.launch(options); },
      write: frame => this.io(() => this.writeInput(port, frame)),
      acknowledge: frame => this.io(() => port.acknowledge(frame)) };
  }

  private hasPendingIo(pipe: Pick<AttachedPipe, 'hasUnreadOutput'>) {
    return pipe.hasUnreadOutput() || this.writingFragments || this.queuedInputs.size > 0;
  }

  private async writeInput(port: Pick<TreeProcessPort, 'write'>, frame: Parameters<TreeProcessPort['write']>[0]) {
    await port.write(frame);
    // A queued SDK user message may span several proxy writes. Keep its writer
    // until the UUID's final fragment reaches the pipe, including after reattach.
    if (this.queuedInputs.size && (!this.writingFragments || this.inputParts.length)) {
      this.inputParts.push(Buffer.from(frame.bytesBase64, 'base64'));
    }
    this.writingFragments = !!frame.continued;
    if (this.writingFragments || !this.inputParts.length) return;
    for (const line of Buffer.concat(this.inputParts).toString('utf8').trim().split('\n')) {
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'user') this.queuedInputs.delete(msg.uuid);
    }
    this.inputParts.length = 0;
  }

  private send(id: ReturnType<typeof randomUUID>, body: ClaudeContent) {
    if (this.handoff) this.queuedInputs.add(id);
    try { this.sdk!.send(id, body); }
    catch (error) { this.queuedInputs.delete(id); throw error; }
  }

  // The supervisor has challenged the old tree and bound this host's data sockets.
  // Initialize on those descriptors. Reopening a live attempt never resends its prompt.
  recoveryConfiguration() {
    if (!this.config) throw Error('Missing original SDK configuration');
    const launch = this.launchEvidence?.();
    return { config: this.config, ...(launch && { launch }) };
  }

  async reattach(verified: TreeIdentityReport, resolved: HolderConfig, pipe: AttachedPipe, launch?: ClaudeLaunchEvidence) {
    if (this.sdk || this.initializing) throw new Error('Session already attached');
    const config = sharedQueryConfig(resolved);
    const state = this.store.snapshot();
    const binding = state.admission?.permit.binding;
    if (state.active && config.accountRef !== state.active.accountRef) throw new Error('Original account mismatch');
    if (binding && (config.accountRef !== binding.accountRef || config.accountConfigVersion !== binding.accountConfigVersion ||
        config.grantVersion !== binding.grantVersion || config.settingsVersion !== binding.settingsVersion ||
        launchModelMismatch(config, binding.model) || config.permissionMode !== binding.permissionMode))
      throw new Error('Original session configuration mismatch');
    // SDK initialization can surface a callback before the successor's engine
    // handshake. Keep PreToolUse on its original request until that link is live.
    this.permissions.engineDetached();
    this.initializing = true;
    try {
      if (launch) this.launchEvidence = () => launch;
      const attached = reattachSession(this.store, verified, config, { ...pipe,
        write: frame => this.writeInput(pipe, frame), hasUnreadOutput: () => this.hasPendingIo(pipe),
      }, { hooks: this.permissions.hooks,
        opening: () => launch && this.ports.opening?.(launch),
        hold: (state, line, sequence, observedAtMs) => this.holdLine(state, line, sequence, observedAtMs),
        whileHeld: (toolUseId, signal) => this.permissions.whileHeld(toolUseId, AbortSignal.any([signal, this.disconnected.signal])),
        decide: (target, call) => this.decidePermission(target, call, config.permissionMode),
        modelUsageDifferences: this.ports.modelUsageDifferences, flush: () => this.engine.flush() });
      this.handoff = attached.handoff;
      const signal = attached.handoff.signal;
      if (signal.aborted) this.disconnected.abort(signal.reason);
      else signal.addEventListener('abort', () => this.disconnected.abort(signal.reason), { once: true });
      this.finished = attached.finished.finally(() => this.vendorClosed());
      void this.finished.catch(() => {});
      await attached.initialized;
      this.config = config;
      const owner = state.active?.live.target.round ?? binding?.round;
      if (owner) this.owner = owner;
      this.sdk = attached;
      await this.announceHeld();
    } finally { this.initializing = false; }
  }

  // The engine may have decided on a held turn while no host could hear it, or may not know the turn at all after its restart.
  // Announcing it again lets the engine decide, or send its decision again.
  async announceHeld() {
    const launch = this.launchEvidence?.();
    const announced = await this.store.update(next => {
      const held = next.vendorTurn, from = reportSession(next, launch && this.ports.opening?.(launch)?.session);
      if (!held || !from || next.extraReports?.some(({ report }) => report.kind === 'driver.vendorTurn' &&
          report.vendorTurnId === held.vendorTurnId && report.event === 'started')) return false;
      enqueueHarnessReport(next, { kind: 'driver.vendorTurn', session: from, target: held.parent.target,
        vendorTurnId: held.vendorTurnId, event: 'started', cause: held.cause, sourceRef: held.vendorTurnId });
      return true;
    });
    if (announced) this.engine.flush();
  }

  async releaseAtSafePoint() {
    if (!this.handoff) throw new Error('Session has no bound handoff pipe');
    this.transfer ??= this.handoff.releaseAtSafePoint();
    await this.transfer;
  }

  intervene(connection: EngineConnection, header: D.FrameHeader, target: D.VendorRoundRef,
    inputs: Parameters<typeof sendClaudeMail>[3]['inputs'], beforeSend?: () => void, promptId: ReturnType<typeof randomUUID> = randomUUID()) {
    let registered = false, enteredSdk = false;
    const handleFor: Parameters<typeof sendClaudeMail>[1] = (h, t) => {
      const handle = this.handle(connection, h, t, () => { enteredSdk = true; beforeSend?.(); });
      return { send(id, body) { registered = true; handle.send(id, body); } };
    };
    // A queued CLI result must see either a dispatched batch or its completed rollback.
    return this.store.exclusive(async writer => {
      try {
        const media = await prepareAttachments(this.store.file, inputs, 'base64', {
          expected: { instance: this.store.snapshot().seat?.execution ?? header.receiver, worldId: target.round.role.worldId },
          sessionId: target.round.sessionId,
          ...(this.config && { environment: this.config.environment }),
        });
        await sendClaudeMail(writer, handleFor, header, { target, promptId, inputs }, media);
      }
      catch (error) {
        if (registered && !enteredSdk) await writer.update(state => {
          const round: Parameters<typeof translateClaudeControlLine>[0] = state.active;
          const mail = round?.interventionMail;
          if (mail && isDeepStrictEqual(round?.live.target, target)) mail.batches = mail.batches.filter(batch => batch.promptId !== promptId);
        });
        throw error;
      }
    });
  }

  finished?: Promise<void>;

  // Expose operations bound to this exact live attempt to the trusted control path.
  handle(connection: EngineConnection, header: D.FrameHeader, target: D.VendorRoundRef, beforeSend?: () => void) {
    const check = () => {
      this.engine.require(connection, header);
      if (!this.sdk || !this.vendorLive() || !isDeepStrictEqual(target, this.store.snapshot().active?.live.target)) {
        throw new Error('Vendor round is no longer live');
      }
      return this.sdk;
    };
    check();
    return {
      send: (id: ReturnType<typeof randomUUID>, body: ClaudeContent) => {
        check();
        beforeSend?.();
        this.send(id, body);
      }
    };
  }

  private async record(frame: TreeOutput): Promise<'new' | 'replayed'> {
    checkHeader(frame.header, this.ports.proxy.header(frame.header.requestId));
    const observedAtMs = Date.now();
    const result = await this.store.record(frame, state => {
      if (frame.stream === 'stdout') {
        const bytes = Buffer.concat([Buffer.from(state.partialLine, 'base64'), Buffer.from(frame.bytesBase64, 'base64')]);
        let start = 0;
        for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
          const line = bytes.toString('utf8', start, end).trim();
          start = end + 1;
          if (!line) continue;
          this.processLine(state, line, frame.sequence, observedAtMs);
        }
        state.partialLine = bytes.subarray(start).toString('base64');
      }
    }, () => this.engine.flush());
    this.engine.flush();
    return result;
  }

  // One complete stdout line in the raw-frame checkpoint, before the SDK sees it. Replay of held output uses it too.
  // A line of a turn the CLI started on its own waits for the engine's decision. The first line of such a turn starts the wait.
  holdLine(state: SessionCheckpoint, line: string, sequence: number, observedAtMs: number, declinedTurn?: string) {
    const held = state.vendorTurn;
    if (held) { holdVendorLine(held, line, sequence, observedAtMs); return true; }
    const launch = this.launchEvidence?.();
    const from = reportSession(state, launch && this.ports.opening?.(launch)?.session);
    const parent = state.selfWake?.parent;
    // With the vendor gone there is no engine decision left to wait for: a later turn in replayed output stays on the ended round.
    if (state.active || !parent || !from || !this.ports.adoptsVendorTurns?.() || this.disconnected.signal.aborted) return false;
    const start = selfTurnStart(state, line);
    if (!start || start.id === declinedTurn) return false;
    const cause = selfTurnCause(state.selfWake, start.keys);
    state.vendorTurn = { vendorTurnId: start.id, parent, cause, lines: [], calls: [] };
    holdVendorLine(state.vendorTurn, line, sequence, observedAtMs);
    enqueueHarnessReport(state, { kind: 'driver.vendorTurn', session: from, target: parent.target, vendorTurnId: start.id,
      event: 'started', cause, sourceRef: start.id });
    return true;
  }

  private processLine(state: SessionCheckpoint, line: string, sequence: number, observedAtMs: number,
    declined?: { vendorTurnId: string; notice: string }) {
    if (this.holdLine(state, line, sequence, observedAtMs, declined?.vendorTurnId)) return;
    const launch = this.launchEvidence?.();
    const opening = launch && this.ports.opening?.(launch);
    const consumptionId = state.active?.live.consumptionId;
    const asks = claudeAsksOwner(this.config?.permissionMode ?? state.admission?.permit.binding.permissionMode);
    // A background subagent's callback, or one with no open round, is not this round's request.
    if (claudeControlRequest(state, JSON.parse(line), observedAtMs, reportSession(state, opening?.session), asks)) return;
    const hadActive = !!state.active, turn = state.selfWake?.turn?.id;
    const baseConfig = opening ? { ...this.config!, opening, accountState: (report: Omit<D.AccountReport, 'header'>) =>
      enqueueHarnessReport(state, report) } : this.config!;
    const config = state.active ? { ...baseConfig, ownerApproved: (toolCallId: string, digest: string) =>
      hasApprovedPreToolUse(state, state.active!.live.target.round.attemptId, toolCallId, digest) } : baseConfig;
    const reports = translateClaudeControlLine(state.active, config, line, sequence, observedAtMs,
      consumptionId ? snapshot => reconcileResultUsage(state, consumptionId, snapshot, this.ports.modelUsageDifferences) : undefined, state);
    for (const report of reports) {
      if (report.kind === 'driver.approvalPending' && report.options?.length) {
        saveApprovalOptions(state, childRequestKey(report.target, report.vendorRequestId), report.options);
      }
    }
    if (reports.some(report => report.kind === 'driver.terminal')) moveBackgroundRequests(state, opening?.session, asks);
    recordClaudeReports(state, reports, line, sequence, opening?.session);
    if (reports.some(report => report.kind === 'driver.terminal')) delete state.active;
    if (!hadActive) claudeSelfWake(state, line, turn, sequence, observedAtMs, this.ports.modelUsageDifferences, opening?.session,
      declined && { turnId: declined.vendorTurnId, notice: declined.notice });
  }

  private replayHeld(state: SessionCheckpoint, held: HeldVendorTurn, declined?: { vendorTurnId: string; notice: string }) {
    for (const { line, sequence, observedAtMs } of held.lines) this.processLine(state, line, sequence, observedAtMs, declined);
  }

  // The engine opened a round for the held turn. Its output so far, and what follows, belongs to that round.
  private adoptHeld(state: SessionCheckpoint, vendorTurnId: string) {
    const held = state.vendorTurn;
    const round = state.active;
    if (!held || held.vendorTurnId !== vendorTurnId || !round) return false;
    delete state.vendorTurn;
    const target = round.live.target;
    (state.selfWake ??= {}).turn = { id: held.vendorTurnId, keys: held.cause.runIds, adopted: target.round.attemptId };
    const opening = state.runningOpening;
    if (opening && isDeepStrictEqual(opening.target, target)) {
      enqueueHarnessReport(state, opening);
      delete state.runningOpening;
    }
    // The turn is running: the owner can interrupt the adopted round at once.
    enqueue(state, [{ kind: 'driver.cancelReady', target, evidenceRef: held.vendorTurnId }]);
    this.replayHeld(state, held);
    return true;
  }

  // A round opened while a held turn waited for the engine. The turn runs on that round before its input.
  private joinHeld(state: SessionCheckpoint) {
    const held = state.vendorTurn;
    const round = state.active;
    if (!held || !round) return;
    delete state.vendorTurn;
    // The held frames run on this round before its input, whether or not they name the notification they answer.
    (state.selfWake ??= {}).turn = { id: held.vendorTurnId, keys: held.cause.runIds, joined: round.live.target.round.attemptId };
    const joined: Parameters<typeof translateClaudeControlLine>[0] = round;
    (joined!.interventionMail ??= { batches: [], originalFinished: false, results: [] }).joined = true;
    const from = reportSession(state);
    if (from) enqueueHarnessReport(state, { kind: 'driver.vendorTurn', session: from, target: held.parent.target,
      vendorTurnId: held.vendorTurnId, event: 'joined', joinedRound: round.live.target.round, cause: held.cause,
      sourceRef: held.vendorTurnId + '/joined' });
    this.replayHeld(state, held);
  }

  // The engine opens no round for the held turn. Its speech stays on the ended round, as with no engine to ask.
  async declineVendorTurn(connection: EngineConnection, frame: DeclineVendorTurn) {
    if (!validDecline(frame)) throw new Error('Invalid decline frame');
    this.engine.require(connection, frame.header);
    const declined = await this.io(() => this.store.update(state => {
      const held = state.vendorTurn;
      if (!held || held.vendorTurnId !== frame.vendorTurnId || !isDeepStrictEqual(held.parent.target, frame.target) ||
          !isDeepStrictEqual(frame.tree, state.tree)) return false;
      delete state.vendorTurn;
      // The turn runs on the ended round from here, even when nothing of it was kept yet (only stream increments so far):
      // later frames continue it instead of starting another, and an interrupt finds it running.
      (state.selfWake ??= {}).turn = { id: held.vendorTurnId, keys: [...held.cause.runIds], declined: frame.reason };
      enqueue(state, [{ kind: 'driver.activity', target: held.parent.target, sourceRef: held.vendorTurnId + '/selfWake',
        activity: { kind: 'vendorEvent' }, body: vendorTurnNotice(frame.reason) }]);
      this.replayHeld(state, held, { vendorTurnId: held.vendorTurnId, notice: vendorTurnNotice(frame.reason) });
      return true;
    }));
    this.permissions.heldReleased();
    this.engine.flush();
    // Another tree or occupant now serves the seat: stop the old session's turn. A failed interrupt lets it run out.
    const running = this.store.snapshot().selfWake?.turn?.id === frame.vendorTurnId;
    let interrupted = false;
    if (declined && running && (frame.reason === 'treeChanged' || frame.reason === 'roleChanged') && this.sdk?.interrupt && this.vendorLive()) {
      try { await this.sdk.interrupt(); interrupted = true; } catch { /* The turn runs to its end; its speech is on the ended round. */ }
    }
    return { declined, interrupted };
  }

  private async permission(call: PermissionCall): Promise<PermissionDecision> {
    const signal = AbortSignal.any([call.signal, this.disconnected.signal]);
    await this.permissions.whileHeld(call.toolUseId, signal);
    const state = this.store.snapshot();
    const round = state.active;
    const request = round?.live.pendingRequests.find(item => item.vendorRequestId === call.requestId);
    if (!request) return this.childPermission(call, signal);
    const digest = parameterDigest(call.tool, call.input);
    if (!round || !request || request.toolCallId !== call.toolUseId ||
        request.parameterDigest !== digest) throw new Error('Permission request mismatch');
    const key = childRequestKey(round.live.target, call.requestId);
    const ask = claudeAsksOwner(this.permissionMode(state)) &&
      !hasApprovedPreToolUse(state, round.live.target.round.attemptId, call.toolUseId, digest);
    try {
      let decision: PermissionDecision;
      if (!ask) {
        if (!hasApprovedPreToolUse(state, round.live.target.round.attemptId, call.toolUseId, digest)) {
          throw new Error('Unexpected Claude permission request without PreToolUse approval');
        }
        decision = { behavior: 'allow' };
      } else {
        decision = await this.awaitOwner(round.live.target, call.requestId, signal, callOptions(call));
      }
      signal.throwIfAborted();
      const latest = this.store.snapshot();
      const live = latest.active?.live;
      const stillActive = isDeepStrictEqual(live?.target, round.live.target) &&
        live?.pendingRequests.some(item => isDeepStrictEqual(item, request));
      const movedChild = claudeRequests(latest).some(([, entry]) => entry.kind === 'claudeCanUseTool' &&
        entry.state === 'waiting' && entry.vendorRequestId === request.vendorRequestId &&
        entry.toolCallId === request.toolCallId && entry.parameterDigest === request.parameterDigest &&
        isDeepStrictEqual(entry.target, round.live.target));
      if (!stillActive && !movedChild) throw new Error('Permission request expired');
      return decision;
    } catch (error) {
      if (signal.aborted && !await this.transferred()) {
        const outcome = this.disconnected.signal.aborted ? 'disconnected' :
          signal.reason?.name === 'TimeoutError' ? 'timedOut' : 'cancelled';
        await this.store.update(next => {
          if (next.active?.live.target.round.attemptId === round.live.target.round.attemptId) {
            enqueue(next, withdrawRequest(next.active, call.requestId, outcome));
          }
          withdrawClaudeRequests(next, outcome === 'timedOut' ? 'cancelled' : outcome,
            entry => entry.kind === 'claudeCanUseTool' && entry.vendorRequestId === call.requestId &&
              isDeepStrictEqual(entry.target, round.live.target));
          dropOwnerAnswer(next, key);
        });
        this.engine.flush();
      }
      throw error;
    }
  }

  // The owner's answers (and closing denials) to Claude's own questions, by [attemptId, vendorRequestId].
  // Answers are also persisted in the checkpoint so a restarted host still delivers them after reattach.
  private ownerAnswers = new Map<string, PromiseWithResolvers<ClaudeOwnerAnswer>>();

  private async raceAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try { return await Promise.race([work(), aborted.promise]); }
    finally { signal.removeEventListener('abort', onAbort); }
  }

  private async awaitOwner(target: D.VendorRoundRef, requestId: string, signal: AbortSignal,
    options?: readonly D.ApprovalOption[]): Promise<PermissionDecision> {
    signal.throwIfAborted();
    const key = childRequestKey(target, requestId);
    const state = this.store.snapshot();
    const resolvedOptions = state.pendingApprovalOptions?.[key] ?? options;
    const saved = state.ownerAnswers?.[key];
    if (saved) return ownerAnswerDecision(saved, resolvedOptions);
    try {
      const answer = await this.raceAbort(signal, () => {
        let waiting = this.ownerAnswers.get(key);
        if (!waiting) this.ownerAnswers.set(key, waiting = Promise.withResolvers<ClaudeOwnerAnswer>());
        return waiting.promise;
      });
      return ownerAnswerDecision(answer, this.store.snapshot().pendingApprovalOptions?.[key] ?? resolvedOptions);
    } finally {
      this.ownerAnswers.delete(key);
    }
  }

  private async decidePermission(target: D.VendorRoundRef, call: PermissionCall, permissionMode?: string): Promise<PermissionDecision> {
    const state = this.store.snapshot();
    const digest = parameterDigest(call.tool, call.input);
    const child = claudeRequests(state).find(([, entry]) => entry.kind === 'claudeCanUseTool' &&
      entry.state === 'waiting' && entry.vendorRequestId === call.requestId &&
      isDeepStrictEqual(entry.target, target))?.[1];
    if (child) {
      if (child.ownerAsk) return this.awaitOwner(target, call.requestId, call.signal, callOptions(call));
      if (hasApprovedPreToolUse(state, target.round.attemptId, call.toolUseId, digest) ||
          hasAdmittedChildPreToolUse(state, target, call.toolUseId, digest)) return { behavior: 'allow' };
      throw new Error('Unexpected Claude permission request without PreToolUse approval');
    }
    if (hasApprovedPreToolUse(state, target.round.attemptId, call.toolUseId, digest)) return { behavior: 'allow' };
    if (claudeAsksOwner(this.permissionMode(state, permissionMode))) {
      return this.awaitOwner(target, call.requestId, call.signal, callOptions(call));
    }
    throw new Error('Unexpected Claude permission request without PreToolUse approval');
  }

  // The engine's ownerAnswer or closing denial (expired/invalid/cancelled) for a pending ownerAsk request.
  async answerOwner(frame: ExecutionFrame): Promise<SendEvidence> {
    const { intent } = frame;
    if (intent.kind !== 'permissionReply') throw new Error('Expected an owner answer or closing denial');
    const basis = intent.basis === 'ownerAnswer' ? 'ownerAnswer'
      : intent.decision === 'deny' && (intent.basis === 'expired' || intent.basis === 'invalid' || intent.basis === 'cancelled')
        ? intent.basis : undefined;
    if (!basis) throw new Error('Expected an owner answer or closing denial');
    const answer: ClaudeOwnerAnswer = {
      decision: intent.decision,
      basis,
      ...(intent.optionId !== undefined && { optionId: intent.optionId }),
      ...(intent.message !== undefined && { message: intent.message }),
    };
    const key = childRequestKey(frame.target, frame.originalRequestId);
    const outcome = await this.store.update(next => {
      const storedOptions = next.pendingApprovalOptions?.[key];
      if (intent.optionId !== undefined && storedOptions && !storedOptions.some(item => item.optionId === intent.optionId)) {
        return 'denied' as const;
      }
      const live = next.active?.live;
      const activeMatch = live && isDeepStrictEqual(live.target, frame.target) &&
        live.pendingRequests.some(item => item.vendorRequestId === frame.originalRequestId &&
          item.toolCallId === intent.toolCallId && item.parameterDigest === frame.parameterDigest);
      if (activeMatch) {
        const isPreToolUse = !!(next.active as PreToolRound | undefined)?.preToolUse?.some(h => h.vendorRequestId === frame.originalRequestId);
        const isAsk = !isPreToolUse && claudeAsksOwner(this.permissionMode(next)) &&
          !hasApprovedPreToolUse(next, frame.target.round.attemptId, intent.toolCallId, frame.parameterDigest);
        if (!isAsk) return 'denied' as const;
        saveOwnerAnswer(next, key, answer);
        return 'saved' as const;
      }
      const childMatch = claudeRequests(next).find(([, entry]) => entry.kind === 'claudeCanUseTool' &&
        entry.state === 'waiting' && isDeepStrictEqual(entry.target, frame.target) &&
        entry.vendorRequestId === frame.originalRequestId && entry.toolCallId === intent.toolCallId &&
        entry.parameterDigest === frame.parameterDigest)?.[1];
      if (childMatch) {
        if (!childMatch.ownerAsk) return 'denied' as const;
        saveOwnerAnswer(next, key, answer);
        return 'saved' as const;
      }
      return 'notFound' as const;
    });
    if (outcome === 'denied') throw new Error('ACCESS_DENIED');
    if (outcome === 'notFound') return { state: 'notSent', sourceRef: frame.header.requestId };
    let waiting = this.ownerAnswers.get(key);
    if (!waiting) this.ownerAnswers.set(key, waiting = Promise.withResolvers<ClaudeOwnerAnswer>());
    waiting.resolve(answer);
    return { state: 'possiblySent', sourceRef: frame.header.requestId };
  }

  // can_use_tool after a background subagent's or live self-wake's PreToolUse was allowed, or direct ownerAsk.
  private async childPermission(call: PermissionCall, signal: AbortSignal): Promise<PermissionDecision> {
    const digest = parameterDigest(call.tool, call.input);
    const find = () => claudeRequests(this.store.snapshot()).find(([, entry]) =>
      entry.kind === 'claudeCanUseTool' && entry.vendorRequestId === call.requestId)?.[1];
    const entry = find();
    if (!entry || entry.toolCallId !== call.toolUseId || entry.parameterDigest !== digest)
      throw new Error('Permission request mismatch');
    if (entry.state === 'denied') return { behavior: 'deny', message: denialText(entry.reason ?? 'parentEnded') };
    const stillWaiting = () => {
      const current = find();
      return !!current && current.state === 'waiting' && current.toolCallId === entry.toolCallId &&
        current.parameterDigest === entry.parameterDigest && isDeepStrictEqual(current.target, entry.target);
    };
    if (!entry.ownerAsk) {
      signal.throwIfAborted();
      const snap = this.store.snapshot();
      if (!hasApprovedPreToolUse(snap, entry.target.round.attemptId, call.toolUseId, digest) &&
          !hasAdmittedChildPreToolUse(snap, entry.target, call.toolUseId, digest)) {
        throw new Error('Unexpected Claude permission request without PreToolUse approval');
      }
      if (!stillWaiting()) throw new Error('Permission request expired');
      return { behavior: 'allow' };
    }
    const key = childRequestKey(entry.target, call.requestId);
    try {
      const decision = await this.awaitOwner(entry.target, call.requestId, signal, callOptions(call));
      signal.throwIfAborted();
      if (!stillWaiting()) throw new Error('Permission request expired');
      return decision;
    } catch (error) {
      if (signal.aborted && !await this.transferred()) {
        const outcome = this.disconnected.signal.aborted ? 'disconnected' : 'cancelled';
        await this.store.update(next => {
          withdrawClaudeRequests(next, outcome, item => item.kind === 'claudeCanUseTool' &&
            item.vendorRequestId === call.requestId && isDeepStrictEqual(item.target, entry.target));
          dropOwnerAnswer(next, key);
        });
        this.engine.flush();
      }
      throw error;
    }
  }

  private async answered(id: string) {
    await this.store.update(state => {
      if (state.active) {
        const removed = state.active.live.pendingRequests.find(item => item.vendorRequestId === id);
        state.active.live.pendingRequests = state.active.live.pendingRequests.filter(item => item.vendorRequestId !== id);
        dropOwnerAnswer(state, childRequestKey(state.active.live.target, id));
        if (removed) dropApprovedPreToolUse(state, item => item.attemptId === state.active!.live.target.round.attemptId &&
          item.toolCallId === removed.toolCallId);
      }
      answeredClaudeRequest(state, id);
    });
    this.engine.flush();
  }

  // A requested transfer can still fail while waiting on a hook or an active write.
  // Only a successfully fenced and detached writer leaves requests to its successor.
  private async transferred() {
    if (!this.handoff?.signal.aborted || !this.transfer) return false;
    try { await this.transfer; return true; } catch { return false; }
  }

  private disconnectVendor() {
    this.handoff?.disconnect(new Error('Vendor connection closed'));
    this.disconnected.abort();
  }

  private async vendorClosed() {
    this.disconnectVendor();
    if (await this.transferred()) return;
    await this.store.update(state => {
      const held = state.vendorTurn;
      if (held) {
        // The vendor exited before the engine decided. What the turn said stays on the ended round.
        delete state.vendorTurn;
        const from = reportSession(state);
        if (from) enqueueHarnessReport(state, { kind: 'driver.vendorTurn', session: from, target: held.parent.target,
          vendorTurnId: held.vendorTurnId, event: 'ended', cause: held.cause, sourceRef: held.vendorTurnId + '/ended', vendorClosed: true });
        this.replayHeld(state, held, { vendorTurnId: held.vendorTurnId, notice: vendorTurnNotice('vendorClosed') });
      }
      const round = state.active;
      if (round) {
        for (const request of [...round.live.pendingRequests]) {
          enqueue(state, withdrawRequest(round, request.vendorRequestId, 'disconnected'));
        }
        dropAttemptOwnerAnswers(state, round.live.target.round.attemptId);
        dropApprovedPreToolUse(state, item => item.attemptId === round.live.target.round.attemptId);
      }
      withdrawClaudeRequests(state, 'disconnected');
    });
    this.permissions.heldReleased();
    this.engine.flush();
  }
}
