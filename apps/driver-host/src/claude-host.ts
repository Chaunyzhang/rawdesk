import { compareResumeEvidence, type ResumeComparisonInput, legacyConfigurationDigest, resumeEvidenceReportVersion, type ResumeEvidence } from '@rawdesk/contracts/session-resume';
import { claudeLaunchSemantics, claudeResumeEvidence } from '@rawdesk/driver-claude/capabilities';
import { sameInstance } from '@rawdesk/contracts/devices';
import { rootCredentialReader } from './session.js';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { readProcessSnapshot, socketPeerPid } from '@rawdesk/process-platform/process-identity';
import { readFile } from 'node:fs/promises';
import { openAttachedPipe } from './reattach.js';
import { installedDriver } from './installed-runtime.js';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { type EngineEndpointRegistration } from '@rawdesk/contracts/base';
import type { DriverHandshakeACK, FrameHeader, ResolvedWorkspace } from '@rawdesk/contracts/driver';
import type { VendorInvocation } from '@rawdesk/contracts/approval';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeChallenge, TreeOutput } from '@rawdesk/contracts/tree';
import { claudeDriverVersion, type TreeProcessPort } from '@rawdesk/driver-claude/sdk';
import type { ClaudeOpeningContext } from '@rawdesk/driver-claude/capabilities';
import { type ExecutionFrame, type OpenRound as HarnessOpen, type LiveExecution } from '@rawdesk/contracts/harness';
import type { sendClaudeMail } from '@rawdesk/driver-claude/control';
import { CheckpointFile } from './checkpoint.js';
import { markHostOpen } from './open-timing.js';
import type { EngineConnection } from './engine-link.js';
import { claudeAccountStatus } from './account-probe.js';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { claudeProtocol, HostedSessions, type SessionAuthority } from './sessions.js';
import { HostedSession } from './session.js';
import { claudeActionBinding, type ClaudeAdmission } from './permission.js';

export interface ClaudeBootstrap {
  id?: string;
  boundary?: { original?: ResumeComparisonInput; resumeEvidenceVersion?: number; checkpoint: string; target: import('@rawdesk/contracts/driver').VendorRoundRef; sessionId: string; generation: number };
  positions?: import('@rawdesk/contracts/driver').StreamPosition[];
  resume?: { vendorSessionId: string; generation: number };
  recovery?: {
    generation: number; header: FrameHeader; inventory: import('./sessions.js').TreeRecovery['inventory'];
    vendorConnectionGeneration?: number; vendorSessionId?: string;
    config?: import('./session.js').HolderConfig; launch?: ClaudeOpeningContext['launch']; environment: Record<string, string>;
  };
  method: 'open' | 'prepareResume' | 'adoptLive'; open: HarnessOpen; challenge: TreeChallenge; registration: EngineEndpointRegistration;
  config: {
    accountRef: string; accountConfigVersion: string; executable: string; configDir: string; model: string;
    systemPrompt: string; settingsVersion: string; account?: RegisteredAccount; authMode?: 'subscription' | 'apiKey'
  }; cwd: string; sockets: string; checkpoint: string; wrapperPath: string;
  workspaceIdentity: ResolvedWorkspace; credentialNames?: Record<string, string>;
}

type HostMessage = { remoteApproval?: boolean; id?: string; method?: string; result?: unknown; error?: string };

export interface ClaudeChannel {
  connected(): boolean;
  send(message: object, done?: (error: Error | null) => void): void;
  messages(receive: (message: HostMessage) => void): void;
  disconnected(receive: () => void): void;
  close(code: number): void;
}

export async function runClaudeHost(initial: ClaudeBootstrap, channel: ClaudeChannel, pool?: HostedSessions) {
  function checkInstance(header: FrameHeader, registration: EngineEndpointRegistration) {
    const receiver = initial.open.header.receiver;
    if ([process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== receiver.instanceId) ||
        !isDeepStrictEqual(header.receiver, receiver) || registration.instanceId !== header.sender.instanceId ||
        registration.deviceId !== header.sender.deviceId) throw new Error('INSTANCE_MISMATCH');
  }
  function checkOpen(next: ClaudeBootstrap) {
    checkInstance(next.open.header, next.registration);
    checkInstance(next.challenge.header, next.registration);
  }
  checkOpen(initial);
  let boot = initial;
  const { open, challenge } = initial;
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>> & { method: string }>();
  let handlePacket: ((message: HostMessage) => void) | undefined;
  const waiting: HostMessage[] = [];
  channel.messages(message => {
    const response = message.id && pending.get(message.id);
    if (response) {
      if (message.error) response.reject(Error(message.error)); else response.resolve(message.result);
    } else if (handlePacket) handlePacket(message);
    else waiting.push(message);
  });
  let guardian: Socket | undefined;
  let launchEnvironment: NodeJS.ProcessEnv = {};
  function send(message: object, done?: (error: Error | null) => void) {
    if (guardian) guardian.write(JSON.stringify(message) + '\n', error => done?.(error ?? null));
    else if (channel.connected()) channel.send(message, done);
    else done?.(new Error('Execution link closed'));
  }
  async function call<T>(method: string, params?: unknown): Promise<T> {
    const id = randomUUID();
    const request = Promise.withResolvers<unknown>();
    pending.set(id, { ...request, method });
    send({ id, method, params }, error => { if (error) request.reject(error); });
    try { return await request.promise as T; } finally { pending.delete(id); }
  }

  const header = (requestId: string) => ({
    ...open.header, ...(initial.recovery && { connectionGeneration: initial.recovery.generation }), requestId
  });
  const reports = new EventEmitter();
  let lastAck: string | undefined;
  const vendorEOF = Promise.withResolvers<void>();
  let publishing = false;
  let handedOff = false;
  let retiring = false;
  let attached: EngineConnection | undefined;
  function drained() {
    const { reports, extraReports } = checkpoint.snapshot();
    return reports.length === 0 && !extraReports?.length;
  }
  async function retireIfDrained(owner: EngineConnection) {
    if (attached !== owner || retiring || connection !== owner || checkpoint.snapshot().active || !drained()) return;
    retiring = true;
    await call('retire');
    await (initial.recovery ? session.finished : vendorEOF.promise);
    await pipe?.detach();
    const peer = createConnection(localIpcPath(initial.sockets, 'seal.sock'));
    try {
      let reply = '';
      peer.end(JSON.stringify({ tree: initial.open.tree, header: { ...initial.challenge.header, ...(initial.recovery && { connectionGeneration: initial.recovery.generation }), requestId: randomUUID() },
        retire: true }) + '\n');
      for await (const chunk of peer) reply += chunk.toString();
      if (reply !== 'ok') throw new Error('Proxy did not confirm retirement');
    } finally { peer.destroy(); }
    close(0);
  }
  function checkRetirement(owner: EngineConnection) {
    void retireIfDrained(owner).catch(error => {
      console.error('Retiring driver', error.message);
      close(1);
    });
  }
  type Negotiated = { issued: NonNullable<Awaited<ReturnType<SessionAuthority['issuedOpen']>>>; open: HarnessOpen };
  const negotiated = new WeakMap<EngineConnection, Negotiated>();
  const v2Peers = new WeakSet<EngineConnection>();
  const connect = (open: Pick<HarnessOpen, 'header'>, delivery = 'report'): EngineConnection => ({
    local: open.header.receiver, peer: open.header.sender,
    engineLaunchId: open.header.engineLaunchId, generation: open.header.connectionGeneration,
    async deliver(frame) {
      const reply = await call<({ handshake?: DriverHandshakeACK } & Partial<Negotiated>) | undefined>(delivery, frame);
      if (frame.kind === 'driver.commandCapabilities' && reply?.issued && reply.open)
        negotiated.set(this, { issued: reply.issued, open: reply.open });
      lastAck = frame.header.requestId;
      reports.emit(lastAck);
      if (frame.kind === 'driver.checkpoint' && reply?.handshake?.reportVersions?.['driver.roundOpenedV2']) v2Peers.add(this);
      if (frame.kind === 'driver.checkpoint') return reply?.handshake;
    },
    skipped(id) {
      lastAck = id;
      reports.emit(id);
    },
    drained() {
      reports.emit('drained');
      checkRetirement(this);
    }
  });
  let connection = connect(open);
  let verified: Promise<void>;
  const mcpReady = Promise.withResolvers<string>();
  void mcpReady.promise.catch(() => {});
  let pipe: Awaited<ReturnType<typeof openAttachedPipe>> | undefined;
  let released = false;
  let transferring = false;
  let resumeLaunch = initial.recovery?.launch?.resume;
  const proxy: TreeProcessPort = {
    tree: open.tree, header,
    async write(frame) { await verified; await pipe!.write(frame); },
    async acknowledge(frame) { await verified; await pipe!.acknowledge(frame); },
    launch({ command, args, cwd, env }) {
      const events = new EventEmitter();
      resumeLaunch = claudeLaunchSemantics(boot.config, boot.workspaceIdentity, cwd, args, session.permissions.hooks);
      launchEnvironment = { ...env, PATH: boot.wrapperPath };
      verified = call<string>('launch', { command, args, cwd, env }).then(async url => {
        pipe = await openAttachedPipe(boot.sockets, open.tree, header);
        mcpReady.resolve(url);
      });
      void verified.catch(mcpReady.reject);
      async function* output() {
        await verified;
        try { yield* pipe!.output; }
        finally { vendorEOF.resolve(); events.emit('exit', null, null); }
      }
      return { events, output: output(), killed: false, exitCode: null, kill: () => false,
        async endInput() { await verified; if (!handedOff) await pipe?.detach(); } };
    },
  };
  const checkpoint = await CheckpointFile.load(boot.checkpoint, open.tree,
    boot.recovery?.vendorConnectionGeneration ?? boot.boundary?.generation ?? boot.resume?.generation ?? 1,
    boot.recovery?.vendorSessionId ?? boot.resume?.vendorSessionId);
  const driverLaunchId = pool?.driverLaunchId ?? randomUUID();
  const installed = installedDriver('claude');
  const hosts = pool ?? new HostedSessions('claude', claudeDriverVersion, driverLaunchId);
  const vendorInstanceId = checkpoint.snapshot().seat?.vendorInstanceId ?? randomUUID();
  const openings = new WeakMap<ClaudeBootstrap, ClaudeOpeningContext>();
  const readCredentials = rootCredentialReader(driverLaunchId, call);
  let preparedEnvironment: Record<string, string> | undefined;
  const session = new HostedSession<HarnessOpen>(checkpoint, {
    async rawdeskMcpUrl() {
      const url = await mcpReady.promise;
      publishing = true;
      return url;
    },
    pipe: { hasUnreadOutput: () => !!pipe?.hasUnreadOutput(), async detach() { await pipe?.detach(); } },
    proxy, modelUsageDifferences, registration: async () => boot.registration,
    opening(launch) {
      if (!boot.config.authMode || (!initial.recovery?.launch && !initial.boundary && !v2Peers.has(connection))) return;
      const previous = openings.get(boot);
      if (previous) return previous;
      const { executable, configDir, model, authMode } = boot.config;
      const configurationDigest = legacyConfigurationDigest([executable, configDir, model, authMode, launch.args]);
      const opening = { session: { tree: open.tree, driverLaunchId, vendorInstanceId },
        launch: resumeLaunch ? { ...launch, resume: resumeLaunch } : launch,
        runtime: { execution: open.permit.binding.execution, driverId: 'claude', ...(installed.actualHostBuild && { actualHostBuild: installed.actualHostBuild }), platform: process.platform + '-' + process.arch, authMode, configurationDigest } };
      openings.set(boot, opening);
      return opening;
    },
    async resolve() {
      const { environment, systemPrompt } = preparedEnvironment ? { environment: preparedEnvironment, systemPrompt: boot.config.systemPrompt } :
        await readCredentials(boot.open, !!pipe || !!boot.recovery || !!boot.boundary, boot.config.systemPrompt);
      if (initial.boundary) preparedEnvironment = environment;
      return {
        ...boot.config, systemPrompt, ...((initial.resume || initial.recovery?.config?.resumeSession) && { resumeSession: true }),
        cwd: boot.cwd, environment: { ...(process.env.PATH && { PATH: process.env.PATH }), ...environment }, workspaceIdentity: boot.workspaceIdentity,
        tree: open.tree, driverVersion: claudeDriverVersion, grantVersion: boot.open.permit.binding.grantVersion
      };
    },
    async consumePermit(permit) {
      const result = await call<'consumed' | 'alreadyUsed'>('consume', permit);
      if (result === 'consumed' && boot !== initial) await call('resume');
      return result;
    },
    async admit(action, signal) {
      // The writer must already have the original vendor evidence before it can open a card.
      const report = checkpoint.snapshot().reports.find(({ report }) => report.kind === 'driver.approvalPending' &&
        report.vendorRequestId === action.request.vendorRequestId);
      if (report && lastAck !== report.id) await once(reports, report.id, { signal });
      signal.throwIfAborted();
      return call<ClaudeAdmission>('permission', { binding: claudeActionBinding(action), cwd: action.cwd,
        tool: action.tool, input: action.input, coverage: action.coverage, generation: connection.generation });
    },
    bindWrapperDispatch: (action, dispatch) => call<void | string>('bindDispatch', {
      actionId: action.actionId, consumptionId: dispatch.consumption.consumptionId }),
    // PreToolUse has already checked the owner's rules. This is Claude's later canUseTool question.
    async decide() {
      return { behavior: 'allow' };
    },
  }, driverLaunchId);
  const executions = new Map<string, LiveExecution>();
  const seat = open.permit.binding.round;
  const endpoint = await hosts.bind(checkpoint, {
    execution: open.permit.binding.execution, role: seat.role, sessionId: initial.boundary?.sessionId ?? seat.sessionId, occupancyGeneration: seat.occupancyGeneration,
    driverId: hosts.driverId, driverVersion: hosts.driverVersion, vendorInstanceId,
  }, initial.recovery?.generation ?? 1, claudeProtocol(session), {
    async issuedOpen(id) {
      const original = negotiated.get(connection)?.issued;
      return original?.originalRequestId === id ? original : undefined;
    },
    async consumePermit(permit) {
      const result = await call<'consumed' | 'alreadyUsed'>('consume', permit);
      if (result === 'consumed' && boot !== initial) await call('resume');
      return result;
    },
    execution: id => executions.get(id),
  }, initial.recovery && {
    inventory: initial.recovery.inventory, header: initial.recovery.header,
    processes: () => readProcessSnapshot(dirname(dirname(process.argv[1]!))),
    challenge: request => call('challengeOriginal', request),
    async attach(identity) {
      pipe = await openAttachedPipe(initial.sockets, open.tree, header);
      launchEnvironment = initial.recovery!.environment;
      const config = initial.recovery!.config ?? { ...boot.config, cwd: boot.cwd, tree: open.tree,
        ...(initial.resume && { resumeSession: true }), workspaceIdentity: boot.workspaceIdentity, environment: initial.recovery!.environment,
        driverVersion: claudeDriverVersion, grantVersion: boot.open.permit.binding.grantVersion };
      try { await session.reattach(identity, config, pipe, initial.recovery!.launch); }
      catch (error) { await pipe.detach(); throw error; }
    },
  });
  function detach(supervisorClosed = false) {
    if (supervisorClosed && !sameInstance(open.header.sender, open.permit.binding.execution)) session.permissions.remoteDisconnected();
    session.permissions.engineDetached();
    endpoint.disconnect(connection);
    for (const request of pending.values()) {
      if (supervisorClosed || (request.method !== 'permission' && request.method !== 'bindDispatch'))
        request.reject(new Error('Execution link closed'));
    }
  }
  channel.disconnected(() => detach(true));
  type Mail = { id: string; method: 'mail'; header: FrameHeader; batch: Parameters<typeof sendClaudeMail>[3] };

  async function sendMail(message: Mail) {
    const current = connection;
    let enteredSdk = false;
    try {
      await session.intervene(current, message.header, message.batch.target, message.batch.inputs, () => { enteredSdk = true; }, message.batch.promptId);
    } catch (error) {
      if (enteredSdk) throw error;
      return { notSent: true };
    }
  }
  async function executeFrame(frame: ExecutionFrame) {
    const current = connection;
    const id = frame.header.requestId;
    try {
      session.engine.require(current, frame.header);
      const authority = await call<LiveExecution>('issuedIntervention', id);
      session.engine.require(current, frame.header);
      executions.set(id, authority);
      return await hosts.session(frame.session).execute(current, frame);
    } catch (error) {
      // execute persists its claim before calling the encoder. Never requeue a possibly written input.
      if (!checkpoint.snapshot().commands?.some(command =>
        command.id === id && command.receipt.state !== 'notSent')) return { state: 'notSent', sourceRef: id };
      throw error;
    } finally { executions.delete(id); }
  }
  function receive(message: HostMessage) {
    if (message.method === 'releaseSession') { close(0); return; }
    if (message.method === 'resumeStatus') {
      const result = !released && session.vendorLive() && prepared;
      send({ method: 'resumedStatus', id: message.id, ...(result ? { result } : { error: 'Original SDK connection unavailable' }) });
      return;
    }
    if (message.method === 'releaseAtSafePoint') {
      transferring = true;
      void endpoint.releaseAtSafePoint().then(async state => {
        released = true;
        await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
        const recovery = session.recoveryConfiguration();
        if (recovery.launch && resumeLaunch) recovery.launch = { ...recovery.launch, resume: resumeLaunch };
        send({ method: 'safePointReleased', id: message.id, result: { generation: state.host!.generation, session: endpoint.address,
          vendorConnectionGeneration: state.vendorConnectionGeneration, vendorSessionId: state.vendorSessionId, ...recovery } });
      }).catch(error => { transferring = false; send({ method: 'safePointReleased', id: message.id, error: String(error) }); });
      return;
    }
    if (message.method === 'sealSession') {
      const { target, positions, through } = message as HostMessage & NonNullable<ClaudeBootstrap['boundary']> & {
        through: number; positions: NonNullable<ClaudeBootstrap['positions']> };
      released = true;
      void session.sealBoundary(target, positions, through).then(result => {
        released = result;
        send({ id: message.id, method: 'sessionSealed', result });
      }, error => { released = false; send({ id: message.id, method: 'sessionSealed', error: String(error) }); });
      return;
    }
    if (message.method === 'execute') {
      void executeFrame((message as HostMessage & { frame: ExecutionFrame }).frame).then(
        result => send({ method: 'controlled', id: message.id, result }),
        error => send({ method: 'controlled', id: message.id, error: String(error) }));
      return;
    }
    if (message.method === 'probeTool') {
      const { header, request, pending: needsPending } = message as unknown as {
        header: FrameHeader; request: VendorInvocation; pending: boolean };
      try {
        session.engine.require(connection, header);
        const live = checkpoint.snapshot().active?.live;
        const result = isDeepStrictEqual(live?.target, request.target) && (!needsPending ||
          live?.pendingRequests.some(p => p.vendorRequestId === request.vendorRequestId && p.toolCallId === request.toolCallId));
        send({ method: 'toolProbed', id: message.id, result });
      } catch (error) { send({ method: 'toolProbed', id: message.id, error: String(error) }); }
      return;
    }
    if (message.method === 'approvalChanged') {
      const { header, request } = message as unknown as { header: FrameHeader; request: VendorInvocation };
      try {
        session.engine.require(connection, header);
        session.permissions.changed(request);
      } catch { /* A replacement link rechecks pending requests after its handshake. */ }
      return;
    }
    if (message.method === 'accountProbe') {
      const { config, cwd } = boot;
      const account = config.account;
      const read = account?.registration.authMode === 'subscription' ? claudeAccountStatus(config, cwd) : Promise.resolve(undefined);
      void read.then(sample => send({ method: 'accountProbed', id: message.id, result: sample &&
        { ...sample, account, tree: boot.open.tree, vendorSessionId: checkpoint.snapshot().vendorSessionId,
          resumable: checkpoint.snapshot().resumableSession === checkpoint.snapshot().vendorSessionId } }),
        () => send({ method: 'accountProbed', id: message.id }));
      return;
    }
    if (message.method === 'mail') {
      void sendMail(message as Mail).then(result => send({ id: message.id, method: 'controlled', result }),
        error => send({ id: message.id, method: 'controlled', error: String(error) }));
      return;
    }
    if (message.method === 'resumeReports' && initial.recovery) {
      void endpoint.handshake(connection, { ...boot.challenge, kind: 'driver.handshake' }, true).then(
        () => send({ method: 'reportsResumed', id: message.id, result: true }),
        error => send({ method: 'reportsResumed', id: message.id, error: String(error) }));
      return;
    }
    if (message.method === 'reattach') {
      const { registration, challenge } = message as unknown as {
        registration: EngineEndpointRegistration; challenge: Parameters<typeof session.engine.handshake>[1] };
      try { checkInstance(challenge.header, registration); }
      catch (error) { send({ method: 'attached', id: challenge.challenge, error: String(error) }); return; }
      detach();
      boot = { ...boot, registration };
      handedOff = true;
      const owner = connection = connect(challenge, 'handoffReport');
      void endpoint.handshake(owner, challenge).then(
        () => {
          send({ method: 'attached', id: challenge.challenge }, error => {
            if (!error) { attached = owner; checkRetirement(owner); }
          });
        },
        error => send({ method: 'attached', id: challenge.challenge, error: String(error) }));
      return;
    }
    if (message.method === 'open') {
      void openRound(message as ClaudeBootstrap).catch(error => failed(error, true));
      return;
    }
    if (message.method === 'disconnect') {
      detach(message.remoteApproval === true);
      return;
    }
  }

  const listener = createServer(socket => {
    socket.on('error', () => socket.destroy());
    async function accept() {
      const service = createConnection(localIpcPath(dirname(initial.sockets), 's.sock'));
      service.on('error', () => service.destroy());
      try {
        await once(service, 'connect');
        const versionRoot = dirname(dirname(process.argv[1]!));
        const [caller, registered] = await Promise.all([socketPeerPid(versionRoot, socket), socketPeerPid(versionRoot, service)]);
        if (service.destroyed) throw new Error('Guardian disconnected');
        if (caller !== registered || channel.connected() || guardian || socket.destroyed) throw new Error('Wrong guardian');
      } finally { service.destroy(); }
      guardian = socket;
      socket.once('close', () => { if (guardian === socket) { guardian = undefined; detach(true); } });
      const lines = createInterface({ input: socket });
      send({ method: 'retained', params: { tree: open.tree, round: boot.open.permit.binding.round,
        environment: launchEnvironment, credentialNames: boot.credentialNames ?? {}, sharedHost: !!pool } });
      for await (const line of lines) {
        const packet = JSON.parse(line);
        markHostOpen(packet);
        receive(packet);
      }
    }
    void accept().catch(() => socket.destroy());
  });
  try {
    listener.listen(localIpcPath(initial.sockets, 'sdk.sock'));
    await once(listener, 'listening');
    listener.unref();
    handlePacket = receive;
    for (const packet of waiting.splice(0)) receive(packet);
  } catch (error) {
    listener.close();
    try { await pipe?.detach(); } finally { await endpoint.close(); }
    throw error;
  }
  function close(code: number) {
    released = true;
    detach(true);
    listener.close();
    guardian?.destroy();
    void pipe?.detach().catch(() => {});
    void endpoint.close().finally(() => channel.close(code));
  }

  async function openRound(next: ClaudeBootstrap) {
    if (released || checkpoint.snapshot().sealedCut) throw Error('Claude session released');
    if (next !== initial) {
      checkOpen(next);
      detach();
      boot = next;
      connection = connect(next.open);
    }
    await endpoint.handshake(connection, {
      kind: 'driver.handshake', tree: next.open.tree,
      header: next.challenge.header, challenge: next.challenge.challenge
    });
    const active = checkpoint.snapshot().active?.live;
    if (next !== initial && active?.consumptionId === next.open.permit.consumptionId &&
        isDeepStrictEqual(active.target.round, next.open.permit.binding.round)) return;
    const negotiatedOpen = negotiated.get(connection);
    if (negotiatedOpen) {
      const receipt = await endpoint.open(connection, negotiatedOpen.open);
      if (receipt.state === 'notSent') throw new Error('Claude input was not sent');
    } else {
      if (next.open.kind !== 'driver.openRound') throw new Error('Occurrence input requires a negotiated open');
      await session.open(connection, next.open);
    }
    publishing = false;
    send({ method: 'opened' });
  }

  async function failed(error: unknown, openFailed: boolean) {
    // The proxy survives a host exit. Tell its owning supervisor when this open
    // failed so it can release this particular tree.
    const method = publishing || error instanceof SyntaxError ? 'invalidDriverReport' : 'unconfirmed';
    const reason = error instanceof Error ? error.message : String(error);
    await new Promise<void>(done => send({ method, params: { reason, openFailed } }, () => done()));
    close(1);
  }
  let prepared: { resumeEvidence?: ResumeEvidence; session: import('@rawdesk/contracts/driver').HostSession; runtime: import('@rawdesk/contracts/driver').RuntimeIdentity;
    vendorSessionId: string; generation: number; sourceRef: string; positions: NonNullable<ClaudeBootstrap['positions']> } | undefined;
  if (initial.method === 'adoptLive') {
    if (!initial.recovery) { close(1); throw Error('Missing original tree evidence'); }
    send({ method: 'adopted', id: initial.id, result: endpoint.address });
  } else if (initial.method === 'prepareResume') {
    try {
      const { boundary, positions } = initial;
      if (!boundary || !positions || !initial.id) throw Error('Missing original Claude cut');
      const source = JSON.parse(await readFile(boundary.checkpoint, 'utf8')) as import('./checkpoint.js').SessionCheckpoint;
      if (!isDeepStrictEqual(source.sealedCut, { target: boundary.target, positions })) throw Error('Original Claude cut differs');
      const state = checkpoint.snapshot();
      const native = await session.prepareNative(initial.open);
      publishing = false;
      if (!native || native.sessionId !== state.vendorSessionId || !native.cliVersion)
        throw Error('Claude did not identify the initialized native session and version');
      const opening = openings.get(boot);
      if (!opening) throw Error('Missing SDK launch evidence');
      const resumeEvidence = boundary.resumeEvidenceVersion === resumeEvidenceReportVersion
        ? claudeResumeEvidence(opening, undefined, native.sourceRef) : undefined;
      prepared = { ...(resumeEvidence && { resumeEvidence }), session: opening.session, vendorSessionId: state.vendorSessionId, generation: state.vendorConnectionGeneration,
        runtime: { ...opening.runtime, actualDriverVersion: opening.launch.sdkVersion, actualExecutableVersion: native.cliVersion,
          accountRef: initial.config.accountRef, accountConfigVersion: initial.config.accountConfigVersion }, positions, sourceRef: native.sourceRef };
      if (boundary.original && (!prepared.resumeEvidence || compareResumeEvidence(boundary.original, prepared) !== 'compatible'))
        throw Error('Original Claude execution or authorization changed');
      await checkpoint.update(next => { next.previousCut = positions; });
      send({ id: initial.id, method: 'preparedResume', result: prepared });
    } catch (error) {
      await pipe?.detach();
      released = true;
      send({ id: initial.id, method: 'preparedResume', result: { state: 'failed', reason: 'incompatible',
        sourceRef: open.tree.launchId + '/' + String(error), relinquished: { tree: open.tree, driverLaunchId, vendorInstanceId } } });
      return;
    }
  } else {
    await openRound(initial).catch(error => failed(error, true));
    if (released) return;
  }
  try {
    await Promise.race([session.finished, vendorEOF.promise]);
    if (transferring || released || checkpoint.snapshot().sealedCut) return;
    while (!drained()) await once(reports, 'drained');
    if (!handedOff && channel.connected()) close(0);
  } catch (error) { if (!released) await failed(error, false); }
}
