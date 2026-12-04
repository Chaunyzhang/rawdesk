import { installedDriver } from './installed-runtime.js';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { macOSLayout, type EngineEndpointRegistration } from '@rawdesk/contracts/base';
import { socketPeerPid } from '@rawdesk/process-platform/darwin/process-identity';
import type { DriverHandshakeACK, FrameHeader, ResolvedWorkspace } from '@rawdesk/contracts/driver';
import type { VendorInvocation } from '@rawdesk/contracts/approval';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeChallenge, TreeOutput } from '@rawdesk/contracts/tree';
import { claudeDriverVersion, type TreeProcessPort } from '@rawdesk/driver-claude/sdk';
import type { ClaudeOpeningContext } from '@rawdesk/driver-claude/capabilities';
import { type ExecutionFrame, type OpenRound as HarnessOpen, type LiveExecution } from '@rawdesk/contracts/harness';
import type { sendClaudeMail } from '@rawdesk/driver-claude/control';
import { CheckpointFile } from './checkpoint.js';
import type { EngineConnection } from './engine-link.js';
import { claudeAccountStatus } from './account-probe.js';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { claudeProtocol, HostedSessions, type SessionAuthority } from './sessions.js';
import { HostedSession } from './session.js';
import { claudeActionBinding, type ClaudeAdmission } from './permission.js';

interface Bootstrap {
  resume?: { vendorSessionId: string; generation: number };
  method: 'open'; open: HarnessOpen; challenge: TreeChallenge; registration: EngineEndpointRegistration;
  config: {
    accountRef: string; accountConfigVersion: string; executable: string; configDir: string; model: string;
    systemPrompt: string; settingsVersion: string; account?: RegisteredAccount; authMode?: 'subscription' | 'apiKey'
  }; cwd: string; sockets: string; checkpoint: string; wrapperPath: string;
  workspaceIdentity: ResolvedWorkspace; credentialNames?: Record<string, string>;
}

if (!process.send) throw new Error('Missing supervisor connection');
const [initial] = await once(process, 'message') as [Bootstrap];
function checkInstance(header: FrameHeader, registration: EngineEndpointRegistration) {
  const receiver = initial.open.header.receiver;
  if ([process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== receiver.instanceId) ||
      !isDeepStrictEqual(header.receiver, receiver) || registration.instanceId !== header.sender.instanceId ||
      registration.deviceId !== header.sender.deviceId) throw new Error('INSTANCE_MISMATCH');
}
function checkOpen(next: Bootstrap) {
  checkInstance(next.open.header, next.registration);
  checkInstance(next.challenge.header, next.registration);
}
checkOpen(initial);
let boot = initial;
const { open, challenge } = initial;
const pending = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>> & { method: string }>();
let guardian: Socket | undefined;
let launchEnvironment: NodeJS.ProcessEnv = {};
type HostMessage = { id?: string; method?: string; result?: unknown; error?: string };
function send(message: object, done?: (error: Error | null) => void) {
  if (guardian) guardian.write(JSON.stringify(message) + '\n', error => done?.(error ?? null));
  else if (process.connected) process.send!(message, undefined, undefined, done);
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
  ...open.header, requestId,
  sender: open.header.receiver, receiver: open.header.sender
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
  await vendorEOF.promise;
  if (!input.destroyed) {
    const closed = once(input, 'close');
    input.end();
    await closed;
  }
  const peer = createConnection(join(initial.sockets, 'seal.sock'));
  try {
    let reply = '';
    peer.end(JSON.stringify({ tree: initial.open.tree, header: { ...initial.challenge.header, requestId: randomUUID() },
      retire: true }) + '\n');
    for await (const chunk of peer) reply += chunk.toString();
    if (reply !== 'ok') throw new Error('Proxy did not confirm retirement');
  } finally { peer.destroy(); }
  process.exit(0);
}
function checkRetirement(owner: EngineConnection) {
  void retireIfDrained(owner).catch(error => {
    console.error('Retiring driver', error.message);
    process.exit(1);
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
let input!: ReturnType<typeof createConnection>;
async function sendInput(frame: object) {
  await verified;
  await new Promise<void>((ok, fail) => input.write(JSON.stringify(frame) + '\n', err => err ? fail(err) : ok()));
}

const proxy: TreeProcessPort = {
  tree: open.tree, header, write: sendInput, acknowledge: sendInput,
  launch({ command, args, cwd, env }) {
    const events = new EventEmitter();
    launchEnvironment = { ...env, PATH: boot.wrapperPath };
    verified = call<string>('launch', { command, args, cwd, env }).then(async url => {
      input = createConnection(join(boot.sockets, 'input-ack.sock'));
      await once(input, 'connect');
      mcpReady.resolve(url);
      input.on('error', error => events.emit('error', error));
    });
    void verified.catch(mcpReady.reject);
    async function* output() {
      await verified;
      const socket = createConnection(join(boot.sockets, 'output.sock'));
      try {
        await once(socket, 'connect');
        const lines = createInterface({ input: socket });
        socket.write(JSON.stringify({ ...challenge, header: header(randomUUID()) }) + '\n');
        for await (const line of lines) yield JSON.parse(line) as TreeOutput;
        vendorEOF.resolve();
      } finally { socket.destroy(); events.emit('exit', null, null); }
    }
    // A host stream closing detaches its descriptors. The supervisor owns the OS tree.
    return {
      events, output: output(), killed: false, exitCode: null, kill: () => false,
      async endInput() { await verified; if (!handedOff) input.end(); }
    };
  },
};
const checkpoint = await CheckpointFile.load(boot.checkpoint, open.tree, boot.resume?.generation ?? 1, boot.resume?.vendorSessionId);
const driverLaunchId = randomUUID();
const installed = installedDriver('claude');
const hosts = new HostedSessions('claude', claudeDriverVersion, driverLaunchId);
const vendorInstanceId = checkpoint.snapshot().seat?.vendorInstanceId ?? randomUUID();
const openings = new WeakMap<Bootstrap, ClaudeOpeningContext>();
const session = new HostedSession<HarnessOpen>(checkpoint, {
  async rawdeskMcpUrl() {
    const url = await mcpReady.promise;
    publishing = true;
    return url;
  },
  proxy, modelUsageDifferences, registration: async () => boot.registration,
  opening(launch) {
    if (!boot.config.authMode || !v2Peers.has(connection)) return;
    const previous = openings.get(boot);
    if (previous) return previous;
    const { executable, configDir, model, settingsVersion, authMode } = boot.config;
    const configurationDigest = createHash('sha256').update(JSON.stringify([executable, configDir, model, authMode,
      settingsVersion, launch.args, launch.promptDigest])).digest('hex');
    const opening = { session: { tree: open.tree, driverLaunchId, vendorInstanceId }, launch,
      runtime: { execution: open.permit.binding.execution, driverId: 'claude', ...(installed.actualHostBuild && { actualHostBuild: installed.actualHostBuild }), platform: process.platform, authMode, configurationDigest } };
    openings.set(boot, opening);
    return opening;
  },
  async resolve() {
    const environment = await call<Record<string, string>>('credentials');
    return {
      ...boot.config, ...(initial.resume && { resumeSession: true }), cwd: boot.cwd, environment: { ...(process.env.PATH && { PATH: process.env.PATH }), ...environment }, workspaceIdentity: boot.workspaceIdentity,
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
  execution: open.permit.binding.execution, role: seat.role, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration,
  driverId: hosts.driverId, driverVersion: hosts.driverVersion, vendorInstanceId,
}, 1, claudeProtocol(session), {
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
});
function detach(supervisorClosed = false) {
  session.permissions.engineDetached();
  endpoint.disconnect(connection);
  for (const request of pending.values()) {
    if (supervisorClosed || (request.method !== 'permission' && request.method !== 'bindDispatch'))
      request.reject(new Error('Execution link closed'));
  }
}
process.on('disconnect', () => detach(true));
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
    if (frame.intent.kind === 'intervene' && !checkpoint.snapshot().commands?.some(command =>
      command.id === id && command.receipt.state !== 'notSent')) return { state: 'notSent', sourceRef: id };
    throw error;
  } finally { executions.delete(id); }
}
function receive(message: HostMessage) {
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
    void openRound(message as Bootstrap).catch(error => failed(error, true));
    return;
  }
  if (message.method === 'disconnect') { detach(); return; }
  const request = message.id && pending.get(message.id);
  if (request) {
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
  }
}

process.on('message', receive);
const listener = createServer(socket => {
  socket.on('error', () => socket.destroy());
  async function accept() {
    const service = createConnection(join(dirname(initial.sockets), macOSLayout.supervisorSocket));
    try {
      await once(service, 'connect');
      const [caller, registered] = await Promise.all([socketPeerPid(process.cwd(), socket), socketPeerPid(process.cwd(), service)]);
      if (caller !== registered || process.connected || guardian || socket.destroyed) throw new Error('Wrong guardian');
    } finally { service.destroy(); }
    guardian = socket;
    socket.once('close', () => { if (guardian === socket) { guardian = undefined; detach(true); } });
    const lines = createInterface({ input: socket });
    send({ method: 'retained', params: { tree: open.tree, round: boot.open.permit.binding.round,
      environment: launchEnvironment, credentialNames: boot.credentialNames ?? {} } });
    for await (const line of lines) receive(JSON.parse(line));
  }
  void accept().catch(() => socket.destroy());
});
listener.listen(join(initial.sockets, 'sdk.sock'));
await once(listener, 'listening');
listener.unref();

async function openRound(next: Bootstrap) {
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
  process.exit(1);
}
await openRound(initial).catch(error => failed(error, true));
try {
  await Promise.race([session.finished, vendorEOF.promise]);
  // EOF follows the last captured record. Keep IPC until its last queued report has a durable ACK.
  while (!drained()) await once(reports, 'drained');
  if (!handedOff && process.connected) { input?.end(); listener.close(); process.disconnect(); }
} catch (error) { await failed(error, false); }
