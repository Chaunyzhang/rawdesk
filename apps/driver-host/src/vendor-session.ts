import { compareResumeEvidence, type ResumeComparisonInput, legacyConfigurationDigest, resumeEvidenceReportVersion, type ResumeEvidence } from '@rawdesk/contracts/session-resume';
import { prepareSpeechDrafts } from '@rawdesk/contracts/harness';
import { sameInstance } from '@rawdesk/contracts/devices';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { installedDriver } from './installed-runtime.js';
import { agyChildren, childForTool, codexChildNotification, codexChildren, observeChild } from './child-observations.js';
import { agyAccountStatus } from './account-probe.js';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import type { EngineEndpointRegistration } from '@rawdesk/contracts/base';
import type { DriverHandshake, DriverHandshakeACK, FrameHeader, HostSession, ResolvedWorkspace } from '@rawdesk/contracts/driver';
import { checkExecutionFrame, executionDigest, officialEnvironment, type ExecutionFrame, type LiveExecution, type OpenRound as HarnessOpen, type RegisteredAccount,
  type SessionObservation } from '@rawdesk/contracts/harness';
import type { TreeChallenge, TreeOutput } from '@rawdesk/contracts/tree';
import { agyArguments, agyResumeEvidence } from '@rawdesk/driver-agy/capabilities';
import { codexLaunchArgs, codexResumeEvidence } from '@rawdesk/driver-codex/capabilities';
import { writeSdkInput } from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from './checkpoint.js';
import { EngineLink, type EngineConnection } from './engine-link.js';
import { rootCredentialReader } from './session.js';
import { HostedSessions, type SessionAuthority } from './sessions.js';
import { vendorAdapter, NativeResumeRefused } from './vendor-adapter.js';

export interface VendorBoot {
  legacySettings?: { settingsVersion: string; systemPrompt: string };
  boundary?: { original?: ResumeComparisonInput; resumeEvidenceVersion?: number; legacySettings?: { settingsVersion: string; systemPrompt: string }; checkpoint: string; target: import('@rawdesk/contracts/driver').VendorRoundRef; sessionId: string; generation: number };
  meterSource?: { tree: TreeChallenge['tree']; checkpoint: string };
  resume?: { vendorSessionId: string; generation: number };
  open: Pick<HarnessOpen, 'tree' | 'header' | 'permit'>; challenge: TreeChallenge; registration: EngineEndpointRegistration; checkpoint: string; cwd: string;
  workspaceIdentity: ResolvedWorkspace; sockets: string;
  config: { account: RegisteredAccount; executable: string; configDir: string; driverVersion: string; model: string;
    settingsVersion: string; systemPrompt: string; officialDefaultModel?: boolean };
}
type Call = <T>(method: string, params?: unknown) => Promise<T>;
type Reply = { remoteApprovalVersion?: number; handshake?: DriverHandshakeACK; open?: HarnessOpen; issued?: Awaited<ReturnType<SessionAuthority['issuedOpen']>> };

function immutableConfig({ systemPrompt: _prompt, settingsVersion: _settings, ...identity }: VendorBoot['config']) {
  return identity;
}

export async function vendorSession(initial: VendorBoot, hosts: HostedSessions, call: Call, lost: (error: unknown) => void,
  engineDetached?: () => void) {
  let boot = initial;
  const instanceRoot = resolve(dirname(initial.checkpoint), '..', '..');
  let permissionsClosed: 'cancelled' | 'disconnected' | undefined;
  const { tree } = initial.open;
  const store = await CheckpointFile.load(initial.checkpoint, tree, initial.boundary?.generation ?? initial.resume?.generation ?? 1, initial.resume?.vendorSessionId);
  const config = initial.config;
  const driver = config.account.registration.driverId;
  if (driver !== 'codex' && driver !== 'agy') throw Error('Unregistered vendor protocol');
  const installed = installedDriver(driver);
  const binding = initial.open.permit.binding;
  if (driver === 'codex' && initial.resume && initial.meterSource && !store.snapshot().codexMeter) {
    const source = JSON.parse(await readFile(initial.meterSource.checkpoint, 'utf8')) as import('./checkpoint.js').SessionCheckpoint;
    const thread = initial.resume.vendorSessionId;
    const meter = source.codexMeter;
    if (isDeepStrictEqual(source.tree, initial.meterSource.tree) && isDeepStrictEqual(source.seat?.role, binding.round.role) &&
        (!source.admission || source.admission.permit.binding.accountRef === binding.accountRef) &&
        source.vendorSessionId === thread && source.vendorConnectionGeneration + 1 === initial.resume.generation && meter?.threadId === thread) {
      await store.update(next => { next.codexMeter = meter; });
    }
  }
  const address: HostSession = { tree, driverLaunchId: hosts.driverLaunchId, vendorInstanceId: randomUUID() };
  let input: Socket | undefined, output: Socket | undefined;
  let closed = false, lostReported = false;
  let adapter: ReturnType<typeof vendorAdapter> | undefined;
  let resumeEvidence: ResumeEvidence | undefined;
  let runtime: Awaited<ReturnType<ReturnType<typeof vendorAdapter>['initialize']>> | undefined;
  prepareSpeechDrafts();
  const engine = new EngineLink(store, hosts.driverLaunchId, async () => boot.registration, () => !!input && !input.destroyed, engineDetached);
  let issued: Reply['issued'], negotiated: Reply['open'];
  const connect = (header: FrameHeader, delivery: string): EngineConnection => ({
    local: header.receiver, peer: header.sender, engineLaunchId: header.engineLaunchId, generation: header.connectionGeneration,
    async deliver(frame) {
      const reply = await call<Reply>(delivery, frame);
      if (frame.kind === 'driver.commandCapabilities') {
        issued = reply.issued;
        negotiated = reply.open;
        if (delivery === 'report' && !sameInstance(initial.open.header.sender, binding.execution) && reply.remoteApprovalVersion !== 1)
          permissionsClosed ??= 'cancelled';
      }
      if (frame.kind === 'driver.checkpoint') return reply.handshake;
    },
  });
  let connection = connect(initial.open.header, 'report');
  const proxyHeader = (requestId: string) => ({ ...initial.challenge.header, requestId });
  const replyHeader = (id: string) => ({ ...initial.challenge.header, sender: initial.challenge.header.receiver,
    receiver: initial.challenge.header.sender, requestId: id });
  const write = (frame: object) => new Promise<void>((resolve, reject) => {
    if (!input || input.destroyed) { reject(Error('Vendor pipe closed')); return; }
    input.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve());
  });
  const executions = new Map<string, LiveExecution>();
  let buffered: SessionObservation[] | undefined;
  let sampling: Promise<unknown> | undefined;
  const fail = (error: unknown) => {
    adapter?.fail(error);
    if (!closed && !lostReported) { lostReported = true; lost(error); }
  };
  function sample(phase: 'hot' | 'idle' | 'finished') {
    return call('resource', { phase, version: runtime?.version }).catch(error => {
      console.error('Vendor resource sample', tree.launchId, phase, String(error));
    });
  }
  function cancelUnsentAllow(frame: ExecutionFrame) {
    if (!sameInstance(initial.open.header.sender, binding.execution) && frame.intent.kind === 'permissionReply' &&
        frame.intent.decision === 'allow' && isDeepStrictEqual(frame.session, address))
      adapter?.disconnectPermissions(replyHeader(frame.header.requestId), 'cancelled', frame);
  }
  let writes = Promise.resolve(), operations = Promise.resolve();
  function io<T>(work: () => Promise<T>) {
    const next = operations.then(work);
    operations = next.then(() => {}, () => {});
    return next;
  }
  let firstResponse = true;
  let opening: { consumed: boolean; attemptId: string; vendorRequestId: string; messageIds: [string, ...string[]] } | undefined;
  function persist(reports: SessionObservation[]) {
    if (buffered) buffered.push(...reports);
    else void store.update(next => { for (const item of reports) endpoint.observe(next, item); }).then(() => engine.flush()).catch(fail);
  }
  function received(report: SessionObservation, modelActivity = false) {
    const batch: SessionObservation[] = [];
    if (opening && 'target' in report && opening.attemptId === report.target.round.attemptId) {
      const { target, header } = report;
      const { vendorRequestId, messageIds } = opening;
      const executing = report.kind === 'driver.speechDraft' || report.kind === 'driver.toolResult' || report.kind === 'driver.approvalPending' || report.kind === 'driver.formPending' ||
        (report.kind === 'driver.activity' && (modelActivity || ['speech', 'command', 'fileChange', 'subagent', 'toolCall'].includes(report.activity.kind)));
      if (executing && !opening.consumed) {
        batch.push({ kind: 'driver.consumed', target, header, vendorRequestId, messageIds,
          evidenceRef: report.kind === 'driver.speechDraft' ? header.requestId : report.sourceRef });
        opening.consumed = true;
      }
    }
    persist(report.kind === 'driver.speechDraft' ? [report, ...batch] : [...batch, report]);
    if (!sampling && (report.kind === 'driver.cancelReady' || report.kind === 'driver.terminal')) {
      sampling = sample('hot').then(() => {
        if (driver === 'agy' && firstResponse) {
          firstResponse = false;
          return call('resource', { milestone: { phase: 'ready',
            sourceRef: report.kind === 'driver.cancelReady' ? report.evidenceRef : report.sourceRef } });
        }
      });
      void sampling.catch(fail);
    }
    if (report.kind === 'driver.terminal') {
      if (opening?.attemptId === report.target.round.attemptId) opening = undefined;
      sampling = Promise.resolve(sampling).then(() => sample('finished'));
      void sampling.catch(fail);
    }
  }
  const readCredentials = rootCredentialReader(hosts.driverLaunchId, call);
  async function start() {
    const { environment: credentials, systemPrompt } = await readCredentials(boot.open, !!input || !!boot.boundary, config.systemPrompt);
    const env = await officialEnvironment(driver, config.configDir, instanceRoot);
    const args = driver === 'codex' ? await codexLaunchArgs(config.configDir, ['rawdesk']) :
      [...agyArguments, '--app-data-dir', config.configDir];
    const url = await call<string>('launch', { command: config.executable, args, cwd: boot.cwd,
      env: { ...credentials, ...env } });
    input = createConnection(localIpcPath(boot.sockets, 'input-ack.sock'));
    input.on('error', fail);
    await once(input, 'connect');
    const reader = output = createConnection(localIpcPath(boot.sockets, 'output.sock'));
    await once(reader, 'connect');
    const lines = createInterface({ input: reader });
    adapter = vendorAdapter(driver as 'codex' | 'agy', {
      generation: store.snapshot().vendorConnectionGeneration, meterCheckpoint: store.snapshot().codexMeter, ...(initial.resume && { resume: initial.resume }), session: address, cwd: boot.cwd, accountRef: binding.accountRef, url, systemPrompt,
      ...(!config.officialDefaultModel && { model: config.model }), milestone: step => call('resource', { milestone: step }),
      write(message) {
        const bytes = Buffer.from(JSON.stringify(message) + '\n');
        const next = writes.then(() => writeSdkInput({ tree, header: proxyHeader, write }, bytes));
        writes = next.catch(() => {});
        return next;
      },
      async resolveCredential(ref, frame) {
        if (frame.intent.kind !== 'formReply' || !frame.intent.answers.some(answer => answer.credentialRef === ref)) return;
        const current = connection;
        engine.require(current, frame.header);
        const resolved = await call<{ authority: LiveExecution; credentials: [string, string][] } | undefined>('issuedIntervention',
          { requestId: frame.header.requestId, resolveFormCredentials: true, credentialRef: ref });
        engine.require(current, frame.header);
        if (!resolved?.authority || checkExecutionFrame({ ...current, connectionGeneration: current.generation }, frame, resolved.authority)) return;
        return resolved.credentials.find(([key]) => key === ref)?.[1];
      },
      childSession: sessionId => {
        const state = store.snapshot();
        const matches = Object.values(state.children ?? {}).filter(c => c.child.taskId === sessionId && !c.ended &&
          c.target.vendorConnectionGeneration === state.vendorConnectionGeneration);
        return matches.length === 1 ? matches[0]!.target : undefined;
      },
      childTarget: (sessionId, callId) => childForTool(store.snapshot(), sessionId, callId)?.target,
      live(frame) {
        const live = executions.get(frame.header.requestId);
        if (!live) throw Error('No issued execution on this tree');
        if (permissionsClosed && frame.intent.kind === 'permissionReply' && !sameInstance(initial.open.header.sender, binding.execution))
          throw Error('Original permission channel unavailable');
        engine.require(connection, frame.header);
        return { execution: live, link: { ...connection, connectionGeneration: connection.generation } };
      },
      report: received, permissionsClosed: () => permissionsClosed,
    });
    reader.write(JSON.stringify({ ...initial.challenge, header: proxyHeader(randomUUID()) }) + '\n');
    async function read() {
      for await (const line of lines) {
        const frame: TreeOutput = JSON.parse(line);
        if (!isDeepStrictEqual(frame.header, replyHeader(frame.header.requestId))) throw Error('Output from another proxy connection');
        const sourceRef = JSON.stringify([tree.launchId, 'rawOutput', frame.sequence]);
        const observedAtMs = Date.now();
        await store.record(frame, next => {
          buffered = [];
          try {
            adapter!.observe(frame, { header: replyHeader(sourceRef), observedAtMs, sequence: frame.sequence, sourceRef });
            const meter = adapter!.meterCheckpoint();
            if (meter) next.codexMeter = meter;
            for (const report of buffered) {
              if (driver === 'agy' && report.kind === 'driver.approvalPending') {
                const child = childForTool(next, report.target.vendorSessionId, report.toolCallId);
                if (child?.permit && isDeepStrictEqual(child.target.round, report.target.round)) {
                  const key = JSON.stringify([child.target.round.attemptId, report.vendorRequestId]);
                  (next.childPermissions ??= {})[key] = { child: child.child, target: child.target, permit: child.permit,
                    toolCallId: report.toolCallId, parameterDigest: report.parameterDigest };
                  observeChild(next, address, child.target, child.child.taskId, { event: 'approvalPending',
                    requestId: report.vendorRequestId, sourceRef: report.sourceRef });
                }
              }
              endpoint.observe(next, report);
              if (report.kind === 'driver.activity') {
                if (driver === 'agy') agyChildren(next, address, report);
                else if (report.activity.kind === 'vendorEvent' && report.body.startsWith('{'))
                  codexChildNotification(next, address, report, frame.sequence, Date.now());
                else codexChildren(next, address, report);
              }
            }
          } finally { buffered = undefined; }
        }, () => engine.flush());
        await write({ kind: 'tree.ack', tree, header: proxyHeader(randomUUID()), position: { stream: 'rawOutput',
          consumer: 'driverHost', contiguousThrough: store.snapshot().contiguousThrough, gaps: [] } });
        engine.flush();
      }
      if (!closed) throw Error('Original vendor output closed');
    }
    void read().catch(fail);
    runtime = await adapter.initialize();
    const work = { executable: config.executable, configDir: config.configDir, workspace: boot.workspaceIdentity,
      cwd: boot.cwd, selectedModel: config.officialDefaultModel ? undefined : config.model };
    resumeEvidence = runtime.handshake ? agyResumeEvidence(work, args, runtime)
      : codexResumeEvidence(work, args, runtime);
    await sample('idle');
  }

  function runtimeIdentity(observed: NonNullable<typeof runtime>) {
    const legacy = initial.boundary?.legacySettings ?? initial.legacySettings;
    const { driverVersion: _adapterVersion, ...configuration } = legacy ? { ...config, ...legacy } : immutableConfig(config);
    return { execution: binding.execution, driverId: driver, authMode: config.account.registration.authMode,
            accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion, platform: process.platform + '-' + process.arch,
            ...(installed.actualHostBuild && { actualHostBuild: installed.actualHostBuild }),
            ...(installed.actualDriverVersion && { actualDriverVersion: installed.actualDriverVersion }),
            ...(observed.version && { actualExecutableVersion: observed.version }),
            configurationDigest: legacyConfigurationDigest(configuration) };
  }

  const endpoint = await hosts.bind(store, { ...address, execution: binding.execution, role: binding.round.role,
    sessionId: initial.boundary?.sessionId ?? binding.round.sessionId, occupancyGeneration: binding.round.occupancyGeneration, driverId: driver,
    driverVersion: config.driverVersion }, 1, {
    engine, occurrenceInputs: true, accountProbe: config.account.registration.authMode === 'subscription', identityAnchor: driver === 'codex',
    io, async releaseAtSafePoint() { input?.destroy(); output?.destroy(); },
    encoders: { ...(driver === 'agy' && { stopSubagent: frame => adapter!.execute(frame) }), ...(driver === 'codex' && { intervene: frame => adapter!.execute(frame), formReply: frame => adapter!.execute(frame) }),
      interrupt: frame => adapter!.execute(frame), permissionReply: frame => {
        const permission = executions.get(frame.header.requestId)?.permission;
        if (!sameInstance(initial.open.header.sender, binding.execution) && frame.intent.kind === 'permissionReply' &&
            frame.intent.decision === 'allow' && permission?.basis === 'ownerDecision' && Date.now() >= permission.binding.expiresAtMs) {
          return Promise.resolve({ state: 'notSent', sourceRef: frame.header.requestId });
        }
        return adapter!.execute(frame);
      } },
    async prepareOpen(frame, current) {
      if (!adapter) await start();
      else { await sampling; await call('resume'); }
      sampling = undefined;
      current();
      const observed = runtime!;
      const target = { round: frame.permit.binding.round, vendorSessionId: observed.sessionId, vendorConnectionGeneration: initial.boundary?.generation ?? initial.resume?.generation ?? 1 };
      return { record(next, live) {
        next.vendorSessionId = observed.sessionId;
        if (observed.resumable) next.resumableSession = observed.sessionId;
        live.target = target;
        next.protocolRound = live;
        endpoint.observe(next, { kind: 'driver.roundOpenedV2', header: replyHeader(frame.header.requestId),
          openRequestId: frame.header.requestId, session: address, target, workspaceIdentity: boot.workspaceIdentity,
          sourceRef: observed.sourceRef, ...(typeof observed.model === 'string' && { actualModel: observed.model }),
          ...(resumeEvidence && { resumeEvidence }), runtime: runtimeIdentity(observed),
          settings: { state: 'submitted', sourceRef: observed.sourceRef, settingsVersion: config.settingsVersion } });
      }, send: async () => {
        engine.flush();
        const intent = { kind: 'submit' as const, inputs: frame.inputs };
        const command = { permit: frame.permit, session: address, target, originalRequestId: frame.header.requestId, intent };
        const submit = { kind: 'harness.execute' as const, ...command, header: frame.header, parameterDigest: executionDigest(command) };
        const [firstMail, ...rest] = frame.inputs.flatMap(input => 'messageId' in input ? [input.messageId] : []);
        if (firstMail) opening = { consumed: false, attemptId: target.round.attemptId, vendorRequestId: frame.header.requestId, messageIds: [firstMail, ...rest] };
        executions.set(frame.header.requestId, submit);
        try { return await adapter!.execute(submit); }
        finally { executions.delete(frame.header.requestId); }
      } };
    },
  }, { issuedOpen: async id => issued?.originalRequestId === id ? issued : undefined,
    consumePermit: permit => call('consume', permit), execution: id => executions.get(id) });

  return {
    async prepareResume(positions: import('@rawdesk/contracts/driver').StreamPosition[]) {
      // Only protocol initialization and native resume run on this path. Business input
      // still goes through endpoint.open and its original world permit.
      if (!initial.boundary) throw Error('Missing original handoff checkpoint');
      const source = JSON.parse(await readFile(initial.boundary.checkpoint, 'utf8')) as import('./checkpoint.js').SessionCheckpoint;
      if (!source.sealedCut || !isDeepStrictEqual(source.sealedCut.target, initial.boundary.target) ||
          !isDeepStrictEqual(source.sealedCut.positions, positions)) throw Error('Original handoff cut differs');
      if (!runtime) {
        const meter = source.codexMeter;
        if (meter && meter.threadId === initial.resume?.vendorSessionId)
          await store.update(next => { next.codexMeter = meter; });
        try { await start(); }
        catch (error) {
          if (!(error instanceof NativeResumeRefused)) throw error;
          closed = true;
          await endpoint.releaseAtSafePoint();
          return { state: 'failed' as const, reason: error.reason, sourceRef: error.sourceRef, relinquished: address };
        }
      }
      if (!runtime || !runtime.sourceRef || !runtime.sessionId) throw Error('Missing native initialization evidence');
      if (driver === 'agy' && firstResponse) {
        await call('resource', { milestone: { phase: 'ready', sourceRef: runtime.sourceRef } });
        firstResponse = false;
      }
      const handshake = { session: address, runtime: runtimeIdentity(runtime),
        ...(initial.boundary?.resumeEvidenceVersion === resumeEvidenceReportVersion && resumeEvidence && { resumeEvidence }), vendorSessionId: runtime.sessionId,
        generation: initial.boundary?.generation ?? initial.resume?.generation ?? 1, positions: source.sealedCut.positions, sourceRef: runtime.sourceRef };
      if (initial.boundary.original && (!handshake.resumeEvidence || compareResumeEvidence(initial.boundary.original, handshake) !== 'compatible')) {
        closed = true;
        await endpoint.releaseAtSafePoint();
        return { state: 'failed' as const, reason: 'incompatible' as const, sourceRef: runtime.sourceRef, relinquished: address };
      }
      await store.update(next => { next.vendorSessionId = runtime!.sessionId; next.previousCut = positions; });
      return handshake;
    },
    async seal(target: import('@rawdesk/contracts/driver').VendorRoundRef, through: number, positions: import('@rawdesk/contracts/driver').StreamPosition[]) {
      return io(async () => {
        const next = store.snapshot();
        if (next.sealedCut) return isDeepStrictEqual(next.sealedCut, { target, positions });
        if (!positions.some(p => p.stream === 'rawOutput' && p.consumer === 'driverHost' && p.contiguousThrough === through) ||
            Object.keys(next.childPermissions ?? {}).length || next.contiguousThrough !== through || next.partialLine || next.protocolRound || next.active || next.forms?.length ||
            next.reports.length || next.extraReports?.length || Object.values(next.children ?? {}).some(child => !child.ended) ||
            next.vendorSessionId !== target.vendorSessionId || next.vendorConnectionGeneration !== target.vendorConnectionGeneration ||
            !isDeepStrictEqual(next.admission?.permit.binding.round, target.round)) return false;
        await store.update(next => { next.sealedCut = { target, positions }; });
        closed = true;
        await endpoint.releaseAtSafePoint();
        return true;
      });
    },
    resumeStatus() {
      const state = store.snapshot();
      if (closed || !input || input.destroyed || !output || output.destroyed || !runtime?.sessionId || !state.previousCut ||
          state.vendorSessionId !== runtime.sessionId) throw Error('Native session is no longer attached');
      return { session: address, runtime: runtimeIdentity(runtime),
        ...(initial.boundary?.resumeEvidenceVersion === resumeEvidenceReportVersion && resumeEvidence && { resumeEvidence }), vendorSessionId: state.vendorSessionId,
        generation: state.vendorConnectionGeneration, positions: state.previousCut, sourceRef: runtime.sourceRef };
    },
    async accountStatus() {
      if (config.account.registration.authMode !== 'subscription') return;
      const sample = driver === 'agy' && runtime?.version ? await agyAccountStatus({ ...config, accountRef: config.account.accountRef }, boot.cwd, runtime.version, instanceRoot) :
        await adapter?.accountStatus();
      return sample && { ...sample, account: config.account, tree, resumable: runtime?.resumable, vendorSessionId: runtime?.sessionId };
    },
    async open(next: VendorBoot) {
      if (closed || store.snapshot().sealedCut) throw Error('Original host surrendered this session');
      const sameConfig = initial.boundary ? isDeepStrictEqual(immutableConfig(next.config), immutableConfig(config)) : isDeepStrictEqual(next.config, config);
      if (!sameConfig || !isDeepStrictEqual(next.workspaceIdentity, initial.workspaceIdentity) ||
          next.open.permit.binding.accountRef !== config.account.accountRef ||
          next.open.permit.binding.accountConfigVersion !== String(config.account.version)) throw Error('Vendor account or workspace changed');
      endpoint.disconnect(connection);
      boot = next;
      connection = connect(next.open.header, 'report');
      issued = negotiated = undefined;
      await endpoint.handshake(connection, { ...next.challenge, kind: 'driver.handshake' });
      const agreed: HarnessOpen | undefined = negotiated as HarnessOpen | undefined;
      if (!agreed) throw Error('Vendor requires negotiated driver open');
      return endpoint.open(connection, agreed);
    },
    async reattach(registration: EngineEndpointRegistration, challenge: DriverHandshake) {
      endpoint.disconnect(connection);
      boot = { ...boot, registration };
      connection = connect(challenge.header, 'handoffReport');
      await endpoint.handshake(connection, challenge);
    },
    disconnect(remoteApproval = !sameInstance(initial.open.header.sender, initial.open.permit.binding.execution)) {
      if (remoteApproval) {
        permissionsClosed = 'disconnected';
        adapter?.disconnectPermissions(replyHeader(randomUUID()));
      }
      endpoint.disconnect(connection);
    },
    async execute(frame: ExecutionFrame) {
      const id = frame.header.requestId;
      let authenticated = false;
      try {
        engine.require(connection, frame.header);
        authenticated = true;
        executions.set(id, await call('issuedIntervention', id));
        const receipt = await endpoint.execute(connection, frame);
        if (receipt.state === 'notSent') cancelUnsentAllow(frame);
        return receipt;
      } catch (error) {
        if (store.snapshot().commands?.some(cmd => cmd.id === id && cmd.receipt.state !== 'notSent')) throw error;
        if (authenticated) cancelUnsentAllow(frame);
        return { state: 'notSent', sourceRef: id };
      } finally { executions.delete(id); }
    },
    async close() {
      closed = true;
      adapter?.fail(Error('Vendor session closed'));
      await endpoint.releaseAtSafePoint();
    },
  };
}
