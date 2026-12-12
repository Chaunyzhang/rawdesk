import { sameInstance } from '@rawdesk/contracts/devices';
import { fault, note, processDiagnostics, span } from '@rawdesk/diagnostics/log';
import { rootCredentialReader } from './session.js';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { managedCliPathFromSearchPath } from '@rawdesk/process-platform/managed-cli';
import { readProcessSnapshot, socketPeerPid } from '@rawdesk/process-platform/process-identity';
import { stageTreeSkills, type RoleSkillRef } from './skills.js';
import { openAttachedPipe } from './reattach.js';
import { installedDriver } from './installed-runtime.js';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, type EngineEndpointRegistration } from '@rawdesk/contracts/base';
import type { FrameHeader, ResolvedWorkspace } from '@rawdesk/contracts/driver';
import type { VendorInvocation } from '@rawdesk/contracts/approval';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeChallenge, TreeOutput } from '@rawdesk/contracts/tree';
import { claudeAsksOwner } from '@rawdesk/driver-claude/events';
import { claudeDriverVersion, type TreeProcessPort } from '@rawdesk/driver-claude/sdk';
import type { ClaudeOpeningContext } from '@rawdesk/driver-claude/capabilities';
import { type DeclineVendorTurn, type ExecutionFrame, type HostOpen as HarnessOpen, type LiveExecution, type OpenRound } from '@rawdesk/contracts/harness';
import { CheckpointFile, claudeRequests } from './checkpoint.js';
import { childToolLive } from './child-observations.js';
import { markHostOpen } from './open-timing.js';
import type { EngineConnection } from './engine-link.js';
import { claudeAccountStatus } from './account-probe.js';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { claudeProtocol, HostedSessions, type SessionAuthority } from './sessions.js';
import { HostedSession } from './session.js';
import { roleMcpPlan, type RoleMcpConfig, type RoleMcpPlan } from './role-mcp.js';
import { claudeActionBinding, type ClaudeAdmission } from './permission.js';

export interface ClaudeBootstrap {
  id?: string;
  resume?: { vendorSessionId: string; generation: number };
  recovery?: {
    generation: number; header: FrameHeader; inventory: import('./sessions.js').TreeRecovery['inventory'];
    vendorConnectionGeneration?: number; vendorSessionId?: string;
    config?: import('./session.js').HolderConfig; launch?: ClaudeOpeningContext['launch']; environment: Record<string, string>;
  };
  method: 'open' | 'adoptLive'; open: HarnessOpen; challenge: TreeChallenge; registration: EngineEndpointRegistration;
  config: {
    accountRef: string; accountConfigVersion: string; executable: string; configDir: string; model: string;
    officialDefaultModel?: boolean; reasoningEffort?: string; permissionMode?: string;
    systemPrompt: string; settingsVersion: string; account?: RegisteredAccount; authMode?: 'subscription' | 'apiKey';
    skills?: readonly RoleSkillRef[];
  } & RoleMcpConfig; cwd: string; sockets: string; checkpoint: string; wrapperPath: string;
  workspaceIdentity: ResolvedWorkspace; credentialNames?: Record<string, string>;
}

// For the official default the permit still names the profile model, and the launch leaves it out so Claude
// uses its own default. A flag next to a model other than the permit's keeps that model; the session refuses it.
export function claudeLaunchConfig<Config extends ClaudeBootstrap['config']>(config: Config, permitModel: string) {
  const { model, officialDefaultModel, skills: _skills, mcpServers: _servers, mcpWithheld: _withheld, ...rest } = config;
  return officialDefaultModel === true && model === permitModel ? { ...rest, officialDefaultModel: true } : { ...rest, model };
}

// The launch evidence tells an official-default launch (no model) from any named model.
export function claudeConfigurationDigest(config: ClaudeBootstrap['config'], permitModel: string, args: readonly string[]) {
  const launched = claudeLaunchConfig(config, permitModel);
  return createHash('sha256').update(canonicalJson([config.executable, config.configDir, 'model' in launched ? launched.model : null,
    config.authMode, args])).digest('hex');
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
  // Claude refuses an unknown --resume handle by printing so and exiting before initialize. The SDK cannot see
  // that exit through the proxy, so the vendor's own output decides this one failure of the first open.
  let vendorText = '';
  const resumeRefused = Promise.withResolvers<never>();
  void resumeRefused.promise.catch(() => {});
  function send(message: object, done?: (error: Error | null) => void) {
    if (guardian) guardian.write(JSON.stringify(message) + '\n', error => done?.(error ?? null));
    else if (channel.connected()) channel.send(message, done);
    else done?.(new Error('Execution link closed'));
  }
  const attemptOf = (next: ClaudeBootstrap) => next.open?.permit?.binding?.round?.attemptId;
  // Every request to the supervisor is one operation line, joined to the round by its attempt id.
  async function call<T>(method: string, params?: unknown): Promise<T> {
    const id = randomUUID();
    const request = Promise.withResolvers<unknown>();
    pending.set(id, { ...request, method });
    const started = performance.now();
    let result = 'ok';
    send({ id, method, params }, error => { if (error) request.reject(error); });
    try { return await request.promise as T; }
    catch (error) {
      result = (error as { code?: string })?.code ?? 'EFFECT_UNKNOWN';
      throw error;
    } finally {
      pending.delete(id);
      processDiagnostics()?.op({ method: 'host.' + method, kind: 'internal', callId: id, attemptId: attemptOf(boot), result,
        durationMs: performance.now() - started });
    }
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
    // A turn the CLI started on its own still waits for the engine: the CLI is not idle.
    if (attached !== owner || retiring || connection !== owner || checkpoint.snapshot().active || !drained() ||
        claudeRequests(checkpoint.snapshot()).length || checkpoint.snapshot().vendorTurn) return;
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
      fault(error, { segment: 'driver-retire', category: 'vendor' });
      close(1);
    });
  }
  type Negotiated = { issued: NonNullable<Awaited<ReturnType<SessionAuthority['issuedOpen']>>>; open: HarnessOpen };
  const negotiated = new WeakMap<EngineConnection, Negotiated>();
  const connect = (open: Pick<HarnessOpen, 'header'>, delivery = 'report'): EngineConnection => ({
    local: open.header.receiver, peer: open.header.sender,
    engineLaunchId: open.header.engineLaunchId, generation: open.header.connectionGeneration,
    async deliver(frame) {
      const reply = await call<Partial<Negotiated> | undefined>(delivery, frame);
      if (frame.kind === 'driver.checkpoint' && reply?.issued && reply.open)
        negotiated.set(this, { issued: reply.issued, open: reply.open });
      lastAck = frame.header.requestId;
      reports.emit(lastAck);
      return reply;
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
  const proxy: TreeProcessPort = {
    tree: open.tree, header,
    async write(frame) { await verified; await pipe!.write(frame); },
    async acknowledge(frame) { await verified; await pipe!.acknowledge(frame); },
    launch({ command, args, cwd, env }) {
      const events = new EventEmitter();
      const managedCli = managedCliPathFromSearchPath(boot.wrapperPath);
      launchEnvironment = { ...env, PATH: boot.wrapperPath, ...(managedCli && { RAWDESK_CLI: managedCli }) };
      const vendor = span('vendor.process', { attemptId: attemptOf(boot) });
      verified = call<string>('launch', { command, args, cwd, env }).then(async url => {
        pipe = await openAttachedPipe(boot.sockets, open.tree, header);
        mcpReady.resolve(url);
      });
      void verified.catch(mcpReady.reject);
      async function* output() {
        await verified;
        const rejectIfRefused = () => {
          if (initial.resume && vendorText.includes('No conversation found with session ID: ' + initial.resume.vendorSessionId)) {
            resumeRefused.reject(new Error('Resume refused: missingSession'));
          }
        };
        try {
          for await (const frame of pipe!.output) {
            if (initial.resume && vendorText.length < 65536) {
              vendorText += Buffer.from(frame.bytesBase64, 'base64').toString('utf8');
              rejectIfRefused();
            }
            yield frame;
          }
        }
        finally {
          rejectIfRefused();
          vendor.end('eof');
          vendorEOF.resolve(); events.emit('exit', null, null);
        }
      }
      return { events, output: output(), killed: false, exitCode: null, kill: () => false,
        async endInput() { await verified; if (!handedOff) await pipe?.detach(); } };
    },
  };
  const checkpoint = await CheckpointFile.load(boot.checkpoint, open.tree,
    boot.recovery?.vendorConnectionGeneration ?? boot.resume?.generation ?? 1,
    boot.recovery?.vendorSessionId ?? boot.resume?.vendorSessionId);
  const driverLaunchId = pool?.driverLaunchId ?? randomUUID();
  const installed = installedDriver('claude');
  const hosts = pool ?? new HostedSessions('claude', claudeDriverVersion, driverLaunchId);
  const vendorInstanceId = checkpoint.snapshot().seat?.vendorInstanceId ?? randomUUID();
  const openings = new WeakMap<ClaudeBootstrap, ClaudeOpeningContext>();
  const readCredentials = rootCredentialReader(driverLaunchId, call);
  // A host that took over a live CLI keeps the servers that CLI was given.
  let roleMcp: RoleMcpPlan | undefined = initial.recovery?.config?.roleMcp &&
    { servers: [...initial.recovery.config.roleMcp.servers], withheld: [...initial.recovery.config.roleMcp.withheld] };
  const session = new HostedSession<OpenRound>(checkpoint, {
    async rawdeskMcpUrl() {
      const url = await mcpReady.promise;
      publishing = true;
      return url;
    },
    pipe: { hasUnreadOutput: () => !!pipe?.hasUnreadOutput(), async detach() { await pipe?.detach(); } },
    proxy, modelUsageDifferences, registration: async () => boot.registration,
    opening(launch) {
      if (!boot.config.authMode) return;
      const previous = openings.get(boot);
      if (previous) return previous;
      const { authMode } = boot.config;
      const configurationDigest = claudeConfigurationDigest(boot.config, boot.open.permit.binding.model, launch.args);
      const opening = { session: { tree: open.tree, driverLaunchId, vendorInstanceId }, launch,
        runtime: { execution: open.permit.binding.execution, driverId: 'claude', ...(installed.actualHostBuild && { actualHostBuild: installed.actualHostBuild }), platform: process.platform + '-' + process.arch, authMode, configurationDigest } };
      openings.set(boot, opening);
      return opening;
    },
    async resolve() {
      const { environment, systemPrompt, missing } = await readCredentials(boot.open, !!pipe || !!boot.recovery, boot.config.systemPrompt);
      const managedCli = managedCliPathFromSearchPath(boot.wrapperPath);
      // Settled once for this CLI: a later open of the same tree has the same servers and credentials.
      roleMcp ??= roleMcpPlan(boot.config, { environment, names: boot.credentialNames ?? {}, missing },
        { path: boot.wrapperPath ?? process.env.PATH, cwd: boot.cwd });
      const staged = stageTreeSkills({ treeDir: dirname(boot.checkpoint), skills: boot.config.skills, forClaude: true });
      return {
        ...claudeLaunchConfig(boot.config, boot.open.permit.binding.model), systemPrompt, ...((initial.resume || initial.recovery?.config?.resumeSession) && { resumeSession: true }),
        cwd: boot.cwd,
        environment: {
          ...(boot.wrapperPath ? { PATH: boot.wrapperPath } : process.env.PATH ? { PATH: process.env.PATH } : {}),
          ...(managedCli && { RAWDESK_CLI: managedCli }),
          ...environment,
        },
        ...(staged.claudePluginDir && { plugins: [{ type: 'local' as const, path: staged.claudePluginDir }] }),
        workspaceIdentity: boot.workspaceIdentity, roleMcp,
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
      const state = checkpoint.snapshot();
      const report = state.reports.find(({ report }) => report.kind === 'driver.approvalPending' &&
        report.vendorRequestId === action.request.vendorRequestId);
      // A subagent's card also needs the engine to have paired the request with that child.
      const child = action.child && state.extraReports?.find(({ report }) => report.kind === 'driver.subagent' &&
        report.event === 'approvalPending' && report.requestId === action.request.vendorRequestId);
      for (const entry of [child, report]) if (entry && lastAck !== entry.id) await once(reports, entry.id, { signal });
      signal.throwIfAborted();
      return call<ClaudeAdmission>('permission', { binding: claudeActionBinding(action), cwd: action.cwd,
        tool: action.tool, input: action.input, coverage: action.coverage, generation: connection.generation,
        ...(action.child && { child: true }) });
    },
    bindWrapperDispatch: (action, dispatch) => call<void | string>('bindDispatch', {
      actionId: action.actionId, consumptionId: dispatch.consumption.consumptionId }),
    // Only the world's own instance can open a round for this CLI's own turn; a remote execution records it on the ended round.
    adoptsVendorTurns: () => sameInstance(boot.open.header.sender, boot.open.permit.binding.execution),
  }, driverLaunchId);
  const executions = new Map<string, LiveExecution>();
  const seat = open.permit.binding.round;
  const endpoint = await hosts.bind(checkpoint, {
    execution: open.permit.binding.execution, role: seat.role, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration,
    driverId: hosts.driverId, driverVersion: hosts.driverVersion, vendorInstanceId,
  }, initial.recovery?.generation ?? 1, claudeProtocol(session, () =>
    claudeAsksOwner(boot.config.permissionMode ?? checkpoint.snapshot().admission?.permit.binding.permissionMode)), {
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
      const staged = stageTreeSkills({ treeDir: dirname(boot.checkpoint), skills: boot.config.skills, forClaude: true });
      const config = initial.recovery!.config ?? { ...claudeLaunchConfig(boot.config, boot.open.permit.binding.model), cwd: boot.cwd, tree: open.tree,
        ...(staged.claudePluginDir && { plugins: [{ type: 'local' as const, path: staged.claudePluginDir }] }),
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
    note({ kind: 'op', method: 'host.receive.' + message.method, type: 'internal', attemptId: attemptOf(boot), result: 'received' }, 'low');
    if (message.method === 'releaseSession') { close(0); return; }
    if (message.method === 'releaseAtSafePoint') {
      transferring = true;
      void endpoint.releaseAtSafePoint().then(async state => {
        released = true;
        await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
        const recovery = session.recoveryConfiguration();
        send({ method: 'safePointReleased', id: message.id, result: { generation: state.host!.generation, session: endpoint.address,
          vendorConnectionGeneration: state.vendorConnectionGeneration, vendorSessionId: state.vendorSessionId, ...recovery } });
      }).catch(error => { transferring = false; send({ method: 'safePointReleased', id: message.id, error: String(error) }); });
      return;
    }
    if (message.method === 'execute') {
      void executeFrame((message as HostMessage & { frame: ExecutionFrame }).frame).then(
        result => send({ method: 'controlled', id: message.id, result }),
        error => send({ method: 'controlled', id: message.id, error: String(error) }));
      return;
    }
    if (message.method === 'declineVendorTurn') {
      const { frame } = message as HostMessage & { frame: DeclineVendorTurn };
      void session.declineVendorTurn(connection, frame).then(
        result => send({ method: 'controlled', id: message.id, result }),
        error => send({ method: 'controlled', id: message.id, error: String(error) }));
      return;
    }
    if (message.method === 'probeTool') {
      const { header, request, pending: needsPending } = message as unknown as {
        header: FrameHeader; request: VendorInvocation; pending: boolean };
      try {
        session.engine.require(connection, header);
        const state = checkpoint.snapshot();
        const live = state.active?.live;
        const result = isDeepStrictEqual(live?.target, request.target) && (!needsPending ||
          live?.pendingRequests.some(p => p.vendorRequestId === request.vendorRequestId && p.toolCallId === request.toolCallId)) ||
          childToolLive(state, request, needsPending);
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
          // A held turn waits for this engine's decision. The engine that reconnected may never have heard of it.
          void session.announceHeld().catch(() => {});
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
    const opening = span('driver-host.open', { attemptId: attemptOf(next) });
    try {
      const result = await openRoundOnce(next);
      opening.end(result ?? 'opened');
    } catch (error) {
      opening.end('failed', { code: (error as { code?: string })?.code ?? 'EFFECT_UNKNOWN' });
      throw error;
    }
  }
  async function openRoundOnce(next: ClaudeBootstrap): Promise<string | undefined> {
    if (released) throw Error('Claude session released');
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
        isDeepStrictEqual(active.target.round, next.open.permit.binding.round)) return 'alreadyOpen';
    const negotiatedOpen = negotiated.get(connection);
    if (!negotiatedOpen) throw new Error('Claude requires negotiated driver open');
    const receipt = await endpoint.open(connection, negotiatedOpen.open);
    publishing = false;
    send({ method: receipt.state === 'notSent' ? 'openRejected' : 'opened' });
    if (receipt.state === 'notSent') close(0);
    return receipt.state === 'notSent' ? 'openRejected' : 'opened';
  }

  async function failed(error: unknown, openFailed: boolean) {
    // The proxy survives a host exit. Tell its owning supervisor when this open
    // failed so it can release this particular tree.
    // A refused handle exits before initialize: neither the input nor the RawDesk tools reached the vendor.
    const refused = openFailed && error instanceof Error && error.message === 'Resume refused: missingSession';
    const method = !refused && (publishing || error instanceof SyntaxError) ? 'invalidDriverReport' : 'unconfirmed';
    const reason = error instanceof Error ? error.message : String(error);
    fault(error, { segment: openFailed ? 'driver-host.open' : 'driver-host.round', attemptId: attemptOf(boot), category: 'vendor' });
    await new Promise<void>(done => send({ method, params: { reason, openFailed } }, () => done()));
    close(1);
  }
  if (initial.method === 'adoptLive') {
    if (!initial.recovery) { close(1); throw Error('Missing original tree evidence'); }
    send({ method: 'adopted', id: initial.id, result: endpoint.address });
  } else {
    await Promise.race([openRound(initial), resumeRefused.promise]).catch(error => failed(error, true));
    if (released) return;
  }
  try {
    await Promise.race([session.finished, vendorEOF.promise]);
    if (transferring || released) return;
    while (!drained()) await once(reports, 'drained');
    if (!handedOff && channel.connected()) close(0);
  } catch (error) { if (!released) await failed(error, false); }
}
