import { hookGate } from './hook-gate.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcess, fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unwatchFile, watchFile } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { macOSLayout, type CompanyAddress, type EngineEndpointRegistration } from '@rawdesk/contracts/base';
import type { DriverHandshake, OpenRound as WireOpenRound } from '@rawdesk/contracts/driver';
import type { LiveControlReadings, TreeControlEvidence } from '@rawdesk/contracts/intervention';
import { archiveBinding, archiveSealedSegments, type ArchivedSegment, type SealedSegment } from '@rawdesk/artifact-store/raw-segments';
import type { MCPRequest, ProcessIdentity, StreamACK, StreamPosition, TreeChallenge, TreeIdentityReport, TreeRef } from '@rawdesk/contracts/tree';
import type { ApprovalCard as WireApprovalCard, VendorInvocation } from '@rawdesk/contracts/approval';
import { approvalCheckFailure, installManagedTools, observeManagedTool, runManagedTool, type ManagedToolLedger, type ManagedToolSource,
  type ToolInvocation, type ToolObservation } from '@rawdesk/system-integrations/git/managed-tools';
import type { BuildRef, ProxyWatermark, SignedBuild, UpdateTicket, WriterIdentity } from '@rawdesk/contracts/update';
import { RuntimeSupervisor } from './runtime/rollback.js';
import { HandoffTimeout, isActivated, matchesAttempt, readJournal, type RuntimePorts } from './runtime/select.js';
import { installedBuildVerifier, selectedDirectory, versionDirectory } from './runtime/launcher.js';
import { challengeTree, commitControlReceipt, controlReadings, interruptTree, sampleProcessMemory, stopTree } from './control.js';
import { readInventory, recordedIdentity } from './inventory.js';
import { reconnectInventory, registerTreeController } from './reconnect.js';
import { readProcessSamples, readProcessSnapshot, sameProcess, socketPeerPid, verifyTreeIdentity } from '@rawdesk/process-platform/darwin/process-identity';
import { engineAt, localFailure, socketDirectory } from '@rawdesk/device-transport/local';
import { resolveGitTools, wrapperMarker } from '@rawdesk/system-integrations/git/resolve';
import type { GhOutput } from '@rawdesk/system-integrations/git/merge';
import { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { CandidatePreflightError, startSupervisor } from './start.js';
import { releaseRegisteredTree } from './release-tree.js';
import { resolveWorkspace, startTree } from './start-tree.js';
import { devCandidateFile, openDevInstance, reapProcesses, reportErrors, requestedDevCandidate, waitForDevStop } from './dev-instance.js';

type ApprovalCard = WireApprovalCard<'wire'>;

const { values } = parseArgs({ options: { instance: { type: 'string' } } });
const instanceId = values.instance;
if (!instanceId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw localFailure('INSTANCE_MISMATCH');
const instanceRoot = macOSLayout.instanceRoot(homedir(), instanceId);
if ([process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== instanceId) ||
    (process.env.RAWDESK_INSTANCE_ROOT !== undefined && (!existsSync(instanceRoot) ||
     !existsSync(process.env.RAWDESK_INSTANCE_ROOT) || realpathSync.native(process.env.RAWDESK_INSTANCE_ROOT) !== realpathSync.native(instanceRoot)))) {
  throw localFailure('INSTANCE_MISMATCH');
}
const endpoint = { instanceId, instanceRoot };
const versionRoot = process.cwd();
const key = randomBytes(32).toString('hex');
const runtimeReady = Promise.withResolvers<Pick<RuntimeSupervisor, 'handle' | 'status' | 'restartDesktop'>>();
const transfers = new Map<string, ReturnType<typeof Promise.withResolvers<WriterIdentity>>>();
const supervisor = await startSupervisor(endpoint, versionRoot, runtimeReady.promise, key, companyId => {
  if (companyId) return transfers.get(companyId)?.promise;
  if (transfers.size) return Promise.any([...transfers.values()].map(transfer => transfer.promise));
});
const sockets = socketDirectory(endpoint);
const local = supervisor.instance;
const development = instanceId === 'prod' ? undefined : openDevInstance(instanceId);

type OpenRound = WireOpenRound<'wire'>;
type WorkerSeat = Pick<OpenRound['permit']['binding']['round'], 'role' | 'occupancyGeneration'>;
interface HostPeer extends EventEmitter {
  pid?: number | undefined; connected: boolean;
  send(message: object, done?: (error: Error | null) => void): unknown;
  disconnect(): void;
  kill?(signal: NodeJS.Signals): boolean;
  unref?(): void;
  channel?: { unref(): void } | null | undefined;
}
interface Host {
  child: HostPeer; socket?: Socket; header: OpenRound['header']; seat: WorkerSeat;
  tree: OpenRound['tree']; registration: EngineEndpointRegistration; generation: number; verified: boolean;
  open: Pick<OpenRound, 'permit' | 'tree' | 'header'>; environment: NodeJS.ProcessEnv; credentialNames: Record<string, string>;
  start?: Promise<unknown>; closing?: boolean; finish?: () => Promise<unknown>;
  handoff?: { identity?: TreeIdentityReport; writer: WriterIdentity; challenge: DriverHandshake; proxy: ProxyWatermark;
    link: { local: typeof local; peer: typeof local; engineLaunchId: string; connectionGeneration: number } };
}
const hosts = new Map<string, Host>();
let stoppingDevelopment = false;
const writers = new Map<string, WriterIdentity>();
const released = new Set<string>();
// select, resume and an owner's rollback may overlap outside Task-30's mutation
// queue. Only the operation which started a transfer may reject its waiting calls.
const transition = new AsyncLocalStorage<typeof transfers>();
function runTransition<T>(run: () => Promise<T>) {
  const owned: typeof transfers = new Map();
  return transition.run(owned, run).catch(error => {
    for (const [companyId, pending] of owned) {
      if (transfers.get(companyId) !== pending) continue;
      transfers.delete(companyId);
      pending.reject(error);
    }
    throw error;
  });
}

function retire(launchId: string) {
  if (!released.has(launchId) || supervisor.writer?.engineLaunchId === launchId ||
      [...writers.values()].some(writer => writer.engineLaunchId === launchId) ||
      [...hosts.values()].some(host => host.header.engineLaunchId === launchId)) return;
  released.delete(launchId);
  supervisor.children.get(launchId)?.kill();
}

const resolvingSeats = new Set<WorkerSeat>();
const gitTools = await resolveGitTools();
const worktrees = createWorktreeHolder(instanceRoot, local, gitTools, resolveWorkspace);
type Gate = Awaited<ReturnType<ManagedToolLedger['admit']>>;
type Dispatch = Extract<Gate, { kind: 'dispatch' }>['dispatch'];
type Hook = {
  binding: ManagedToolSource['binding'] & { request: VendorInvocation }; tool: string;
  input: Record<string, unknown>; cwd: string; coverage: ManagedToolSource['coverage']; generation: number;
};
interface ToolCall {
  host: Host; source: ManagedToolSource; invocation?: ToolInvocation; direct?: ToolInvocation;
  hook?: Hook; released: boolean; pinBase: boolean; changed: PromiseWithResolvers<void>;
  wrapper?: Socket; environment?: NodeJS.ProcessEnv; card?: ApprovalCard;
  ghObservation?: { pinBase: boolean; reuseUntil: number; value: Promise<ToolObservation> };
  readProbe?: Promise<boolean>;
  admission?: Promise<Gate>;
  permission?: { dispatch: Dispatch; observed: ToolObservation; phase: 'fresh' | 'checking' | 'claimed'; token?: string };
}
const toolCalls = new Map<string, ToolCall>();

// Only literal, single-command Bash input predicts argv. Expansions, compound
// commands and scripts are observed at the actual PATH wrapper after the hook.
function directInvocation(hook: Hook): ToolInvocation | undefined {
  if (hook.tool !== 'Bash' || typeof hook.input.command !== 'string') return;
  const words: string[] = [];
  const word = /[ \t]*(?:([a-zA-Z0-9_./:@%+,=^-]+)|'([^']*)'|"([^"\\$\x60!]*)")(?=[ \t]|$)/y;
  const command = hook.input.command.trim();
  while (word.lastIndex < command.length) {
    const match = word.exec(command);
    if (!match) return;
    words.push(match[1] ?? match[2] ?? match[3]!);
  }
  const tool = words.shift();
  if (tool === 'git' || tool === 'gh') return { tool, args: words, cwd: hook.cwd };
}

function wakeTool(call: ToolCall) {
  call.changed.resolve();
  call.changed = Promise.withResolvers<void>();
}
function forgetTool(call: ToolCall) {
  if (toolCalls.get(call.source.binding.actionId) !== call) return;
  toolCalls.delete(call.source.binding.actionId);
  wakeTool(call);
  if (call.direct && call.permission && call.permission.phase !== 'claimed') {
    void unusedDispatch(call, call.permission.dispatch).catch(error => console.error('Closing unused dispatch', error));
  } else if (call.card?.approval.state === 'pending') {
    void ledgerCall(call, 'closed', call.source).catch(error => console.error('Closing approval', call.source.binding.actionId, error));
  }
}
function unusedDispatch(call: ToolCall, dispatch: Dispatch) {
  const result = { actionId: dispatch.binding.actionId, consumptionId: dispatch.consumption.consumptionId,
    state: 'notApplied', reason: '原调用已结束，包装程序尚未使用这次放行。' };
  return ledgerCall(call, 'record', call.source, { result });
}
function closeToolReports(host: Host, report: Record<string, any>) {
  for (const call of toolCalls.values()) {
    if (call.host !== host || !isDeepStrictEqual(report.target?.round, call.source.round)) continue;
    const request = call.source.binding.request;
    // A background Bash may report its tool result before the wrapper has started.
    if (report.kind === 'driver.toolResult' && call.direct && call.permission && call.permission.phase !== 'claimed') continue;
    if (report.kind === 'driver.terminal' || (request.kind === 'vendor' &&
        ((report.kind === 'driver.toolResult' && report.toolCallId === request.toolCallId) ||
         (report.kind === 'driver.vendorReply' && report.vendorRequestId === request.vendorRequestId)))) forgetTool(call);
  }
}
function credentialFor(host: Host, tool?: ToolInvocation, environment = host.environment) {
  if (tool?.tool !== 'gh') return;
  const variable = ['GH_TOKEN', 'GITHUB_TOKEN'].find(name => environment[name]);
  if (!variable || host.environment[variable] !== environment[variable]) return;
  return Object.entries(host.credentialNames).find(([, name]) => name === variable)?.[0];
}
function hostHeader(host: Host) {
  return { ...host.header, requestId: randomUUID(), connectionGeneration: host.generation,
    engineLaunchId: host.handoff?.writer.engineLaunchId ?? host.registration.engineLaunchId };
}
async function liveHook(call: ToolCall) {
  if (!call.hook) return !call.wrapper?.destroyed;
  const host = call.host.child;
  const id = randomUUID();
  const answer = Promise.withResolvers<boolean>();
  const received = (reply: { id?: string; method?: string; result?: boolean; error?: string }) => {
    if (reply.id !== id || reply.method !== 'toolProbed') return;
    if (reply.error) answer.reject(new Error(reply.error));
    else answer.resolve(reply.result === true);
  };
  const exited = () => answer.resolve(false);
  host.on('message', received);
  host.once('exit', exited);
  try {
    host.send({ method: 'probeTool', id, header: hostHeader(call.host), request: call.hook.binding.request,
      pending: !call.released }, error => { if (error) answer.reject(error); });
    return await answer.promise;
  } finally { host.off('message', received); host.off('exit', exited); }
}
const prReadIntervalMs = 10_000;
function observeInvocation(call: ToolCall, invocation: ToolInvocation, pinBase: boolean, preview: boolean) {
  const previous = call.ghObservation;
  if (preview && call.source.observed.target.kind === 'pullRequestMerge' &&
      previous?.pinBase === pinBase && performance.now() < previous.reuseUntil) return previous.value;
  const value = observeManagedTool(gitTools, invocation, call.environment ?? call.host.environment, pinBase);
  if (invocation.tool === 'gh') {
    const entry = { pinBase, reuseUntil: Infinity, value };
    call.ghObservation = entry;
    // Readers share both the in-flight lookup and its success or failure for one interval.
    const settled = () => { entry.reuseUntil = performance.now() + prReadIntervalMs; };
    void value.then(settled, settled);
  }
  return value;
}
async function currentSource(call: ToolCall, pinBase = call.pinBase, mode: 'fresh' | 'read' | 'last' = 'fresh'): Promise<ManagedToolSource | null> {
  if (hosts.get(call.host.tree.launchId) !== call.host || !call.host.child.connected ||
      toolCalls.get(call.source.binding.actionId) !== call || call.wrapper?.destroyed) return null;
  const observation = call.invocation && mode !== 'last' ? observeInvocation(call, call.invocation, pinBase, mode === 'read') : undefined;
  const observed = await observation;
  // Concurrent card reads share only the outstanding probe. A decision always probes independently.
  let live: boolean;
  if (mode === 'read') {
    call.readProbe ??= liveHook(call).finally(() => { delete call.readProbe; });
    live = await call.readProbe;
  } else live = await liveHook(call);
  if (!live || toolCalls.get(call.source.binding.actionId) !== call) return null;
  if (!observed) return call.source;
  const source = { ...call.source, observed };
  if (!call.ghObservation || call.ghObservation.value === observation) call.source = source;
  return source;
}
async function ledgerCall<T>(call: ToolCall, method: string, source: ManagedToolSource, data: object = {}) {
  const companyId = call.source.round.role.companyId;
  const writer = await (transfers.get(companyId)?.promise ?? writers.get(companyId));
  if (!writer) throw localFailure('HOST_OFFLINE');
  return await writerCall(writer, 'managedTool', { source, method, ...data }) as T;
}
async function hookAdmission(host: Host, hook: Hook): Promise<Gate> {
  const { binding, tool, input, cwd, coverage } = hook;
  const round = host.open.permit.binding.round;
  if (!host.verified || hook.generation !== host.generation || !isDeepStrictEqual(binding.request.target.round, round))
    throw localFailure('ACCESS_DENIED');
  let call = toolCalls.get(binding.actionId);
  if (!call) {
    const direct = directInvocation(hook);
    const credentialRef = credentialFor(host, direct);
    const objectId = tool === 'Bash' && typeof input.command === 'string' ? JSON.stringify([cwd, input.command]) :
      typeof input.file_path === 'string' ? input.file_path : cwd;
    const source: ManagedToolSource = { binding, coverage, round, tree: host.tree, ...(credentialRef && { credentialRef }),
      observed: { operation: tool, target: { kind: 'object', objectId, version: binding.parameterDigest }, parameters: input },
      ...(direct && { vendorTool: { operation: tool, parameters: input } }) };
    call = { host, hook, source, ...(direct && { direct, invocation: direct }), pinBase: false, released: false,
      changed: Promise.withResolvers<void>() };
    toolCalls.set(binding.actionId, call);
  }
  if (call.host !== host || !isDeepStrictEqual(call.source.binding, binding)) throw localFailure('WRITE_CONFLICT');
  if (call.released && !call.permission) return { kind: 'unlisted' };
  if (call.released) throw localFailure('WRITE_CONFLICT');
  if (call.permission) return { kind: 'dispatch', dispatch: call.permission.dispatch };
  if (call.admission) return call.admission;
  call.admission = admitHook(call);
  try { return await call.admission; }
  finally { delete call.admission; }
}
async function admitHook(call: ToolCall): Promise<Gate> {
  return hookGate(call, async () => (await ledgerCall<{ card?: ApprovalCard }>(call, 'prior', call.source)).card, async () => {
    const source = await currentSource(call);
    if (!source) throw localFailure('WRITE_CONFLICT');
    const gate = await ledgerCall<Gate>(call, 'admit', source);
    if (gate.kind === 'dispatch') {
      if (toolCalls.get(source.binding.actionId) !== call) {
        await unusedDispatch(call, gate.dispatch);
        return { kind: 'conflict' };
      }
      call.permission = { dispatch: gate.dispatch, observed: source.observed, phase: 'fresh' };
    }
    if (gate.kind === 'unlisted') call.released = true;
    return gate;
  });
}

function bindDispatch(host: Host, params: Record<string, unknown>) {
  const call = toolCalls.get(String(params.actionId));
  // This reply is between the original host and its supervisor. A new writer
  // generation may already be live while the original host's bind is in flight.
  if (call?.host !== host || !call.permission ||
      call.permission.dispatch.consumption.consumptionId !== params.consumptionId) throw localFailure('WRITE_CONFLICT');
  if (call.released) return call.permission.token;
  call.released = true;
  if (call.direct) return call.permission.token = randomBytes(16).toString('hex');
}

function approvalChange(company: CompanyAddress, actionId?: string, pinBase?: boolean) {
  for (const call of toolCalls.values()) {
    if (call.source.round.role.companyId !== company.companyId || (actionId && actionId !== call.source.binding.actionId)) continue;
    if (pinBase && actionId) call.pinBase = true;
    wakeTool(call);
    const request = call.source.binding.request;
    if (request.kind === 'vendor' && !call.released && call.host.child.connected) call.host.child.send({
      method: 'approvalChanged', request, header: hostHeader(call.host) });
  }
}

async function serveTool(socket: Socket, host: Host) {
  const lines = createInterface({ input: socket });
  socket.once('close', () => lines.close());
  const input = lines[Symbol.asyncIterator]();
  const first = await input.next();
  if (first.done) return;
  const { token, tool, args, cwd, bindingToken, environment } = JSON.parse(first.value);
  if (!host.verified || !token || token !== host.environment.RAWDESK_SESSION_TOKEN ||
      (tool !== 'git' && tool !== 'gh') || !Array.isArray(args) || !args.every(arg => typeof arg === 'string') ||
      typeof cwd !== 'string' || !cwd.startsWith('/') ||
      !environment || typeof environment !== 'object' || Array.isArray(environment) ||
      !Object.values(environment).every(value => typeof value === 'string'))
    throw localFailure('ACCESS_DENIED');
  const invocation: ToolInvocation = { tool, args, cwd };
  let call = bindingToken ? [...toolCalls.values()].find(call => call.host === host && call.released &&
    call.permission?.token === bindingToken) : undefined;
  if (bindingToken && !call) throw localFailure('ACCESS_DENIED');
  if (call?.direct && !isDeepStrictEqual(call.direct, invocation)) throw localFailure('WRITE_CONFLICT');
  if (!call) {
    const round = host.open.permit.binding.round, requestId = randomUUID();
    const binding = { actionId: JSON.stringify([round.attemptId, 'action', host.tree.launchId, requestId]),
      request: { kind: 'session' as const, connectionId: host.tree.launchId, requestId },
      parameterDigest: createHash('sha256').update(JSON.stringify(invocation)).digest('hex'),
      expiresAtMs: Date.now() + 10_800_000 };
    const observed = await observeManagedTool(gitTools, invocation, environment);
    const source: ManagedToolSource = { binding, tree: host.tree, round, coverage: [], observed };
    call = { host, source, invocation, environment, pinBase: false, released: true, changed: Promise.withResolvers<void>() };
    toolCalls.set(binding.actionId, call);
  }
  const original = call;
  const id = original.source.binding.actionId;
  const streams: Socket[] = [];
  // Each concurrent wrapper has its own live socket. Closing one cannot withdraw
  // the other caller or a still-live vendor callback.
  const closed = Promise.withResolvers<void>();
  const disconnected = new AbortController();
  socket.once('close', () => { disconnected.abort(); closed.resolve(); });
  if (!call.hook) call.wrapper = socket;
  let changed = call.changed.promise;
  let ghOutput: GhOutput | undefined;
  const ledger: ManagedToolLedger = {
    prior: async () => (await ledgerCall<{ card?: ApprovalCard }>(original, 'prior', original.source)).card,
    async admit(_, observed, beforeWait) {
      if (socket.destroyed || toolCalls.get(id) !== original) throw localFailure('WRITE_CONFLICT');
      changed = original.changed.promise;
      original.environment = environment;
      const source = { ...original.source, observed };
      const credential = credentialFor(host, invocation, observed.target.kind === 'pullRequestMerge' ? host.environment : environment);
      if (credential) source.credentialRef = credential;
      else delete source.credentialRef;
      original.source = source;
      const gate = await ledgerCall<Gate>(original, 'admit', source, { beforeWait });
      if (gate.kind === 'card') original.card = gate.card;
      const permission = original.permission;
      if (gate.kind === 'card' && permission?.phase === 'fresh' && !gate.card.result &&
          gate.card.consumption?.consumptionId === permission.dispatch.consumption.consumptionId) {
        if (!isDeepStrictEqual(observed, permission.observed)) return { kind: 'conflict' };
        permission.phase = 'checking';
        try {
          const fresh = await liveHook(original) && !socket.destroyed && toolCalls.get(id) === original;
          const check = fresh && await ledgerCall<{ reason?: string }>(original, 'checkRelease', source);
          const reason = check && !socket.destroyed && toolCalls.get(id) === original ? check.reason : '原工具请求已关闭。';
          if (reason) {
            const result = await ledger.record({ actionId: id, consumptionId: permission.dispatch.consumption.consumptionId,
              state: 'notApplied', reason });
            permission.phase = 'claimed';
            return { kind: 'card', card: { ...gate.card, result } };
          }
          permission.phase = 'claimed';
          return { kind: 'dispatch', dispatch: permission.dispatch };
        } catch (error) {
          permission.phase = 'fresh';
          throw error;
        }
      }
      return gate;
    },
    record: result => ledgerCall(original, 'record', original.source, { result }),
  };
  try {
    const reply = await runManagedTool({ tools: gitTools, environment, mergeEnvironment: host.environment, ledger,
      wrapper: { closed: disconnected.signal, ghOutput(output) { ghOutput = output; }, async stdio() {
        socket.write(JSON.stringify({ stdio: true }) + '\n');
        const next = await input.next();
        const io = !next.done && JSON.parse(next.value).io;
        if (typeof io !== 'string' || !/^[0-9a-f-]{36}$/.test(io)) throw localFailure('EFFECT_UNKNOWN');
        for (let i = 0; i < 3; i++) {
          const stream = createConnection({ path: join(sockets, io + '.io'), allowHalfOpen: true });
          stream.on('error', () => stream.destroy());
          streams.push(stream);
          await once(stream, 'connect');
        }
        return [streams[0]!, streams[1]!, streams[2]!];
      } },
      async waitForDecision(card) {
        let timer: NodeJS.Timeout | undefined;
        const expiry = new Promise<void>(done => { timer = setTimeout(done, Math.max(0, card.action.binding.expiresAtMs - Date.now())); });
        try {
          while (Date.now() < card.action.binding.expiresAtMs && !socket.destroyed && toolCalls.get(id) === original) {
            await Promise.race([changed, closed.promise, expiry]);
            changed = original.changed.promise;
            if (socket.destroyed || Date.now() >= card.action.binding.expiresAtMs) break;
            const source = await currentSource(original, original.pinBase, 'last');
            if (!source || (await ledgerCall<ApprovalCard>(original, 'status', source)).approval.state !== 'pending') break;
          }
        } finally { clearTimeout(timer); }
      } }, id, invocation, original.pinBase);
    if (reply.kind === 'unlisted') { socket.end(JSON.stringify(reply) + '\n'); return; }
    const reason = reply.kind === 'card' ? reply.card.decision?.reason ?? reply.card.reason :
      reply.kind === 'result' && reply.exitCode !== 0 ? reply.result.reason : undefined;
    const result = reply.kind === 'result' ? reply.result : undefined;
    const target = original.source.observed.target;
    let mergeSummary: string | undefined;
    if (ghOutput && result?.state === 'confirmed' && target.kind === 'pullRequestMerge') {
      const verb = { merge: 'Merged', squash: 'Squashed and merged', rebase: 'Rebased and merged' }[target.strategy];
      mergeSummary = verb + ' pull request ' + target.pullRequest.repository + '#' + target.pullRequest.number;
    }
    socket.end(JSON.stringify({ exitCode: reply.kind === 'card' ? 1 : reply.exitCode, ghOutput, mergeSummary, reason,
      receiptId: result?.consumptionId }) + '\n');
  } finally {
    for (const stream of streams) stream.destroy();
    if (!original.hook) forgetTool(original);
  }
}

async function closeWorker({ trees, ...seat }: WorkerSeat & { trees: TreeRef[] }) {
  for (const pending of resolvingSeats) {
    if (isDeepStrictEqual(pending, seat)) resolvingSeats.delete(pending);
  }
  const owned = [...hosts.values()].filter(host => isDeepStrictEqual(host.seat, seat));
  await releaseTrees(seat, trees, owned);
}

async function releaseSeatTree({ tree, ...seat }: WorkerSeat & { tree: TreeRef }) {
  const host = hosts.get(tree.launchId);
  if (host && (!isDeepStrictEqual(host.seat, seat) || !isDeepStrictEqual(host.tree, tree))) throw localFailure('INSTANCE_MISMATCH');
  await releaseTrees(seat, [tree], host ? [host] : []);
}

async function releaseTrees(seat: WorkerSeat, trees: TreeRef[], owned: Host[]) {
  for (const host of owned) host.closing = true;
  await Promise.allSettled(owned.map(host => host.start));
  const workerTrees = [...trees, ...owned.map(host => host.tree)];
  const inventory = await readInventory(instanceRoot);
  for (const entry of inventory) {
    if (!entry.proxy || !isDeepStrictEqual(entry.execution, local) ||
        !workerTrees.some(tree => isDeepStrictEqual(tree, entry.tree))) continue;
    await releaseRegisteredTree(versionRoot, entry, seat, owned.some(host => isDeepStrictEqual(host.tree, entry.tree)));
  }
  for (const { child } of owned) {
    if (child instanceof RetainedHost) await child.terminate(versionRoot);
    else if (child.connected && child.kill) {
      const exited = once(child, 'exit');
      if (child.kill('SIGTERM')) await exited;
    }
  }
}
type HolderCall = { [K in keyof typeof worktrees]: { method: K; argument: Parameters<typeof worktrees[K]>[0] } }[keyof typeof worktrees]
  | { method: 'releaseTree'; argument: WorkerSeat & { tree: TreeRef } }
  | { method: 'closeWorker'; argument: WorkerSeat & { trees: TreeRef[] } };
async function holderCall(call: HolderCall) {
  switch (call.method) {
    case 'releaseTree': return releaseSeatTree(call.argument);
    case 'closeWorker': return closeWorker(call.argument);
    case 'resolve': return worktrees.resolve(call.argument);
    case 'identify': return worktrees.identify(call.argument);
    case 'create': return worktrees.create(call.argument);
    case 'release': return worktrees.release(call.argument);
    default: throw localFailure('INVALID_ARGUMENT');
  }
}

async function serve(socket: Socket, versionRoot: string, engineLaunchId: string) {
  const input = createInterface({ input: socket });
  socket.once('close', () => input.close());
  const lines = input[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) return;
  const initial = JSON.parse(first.value);
  if (initial.token !== key) throw localFailure('ACCESS_DENIED');
  if (initial.approval) {
    const { company, actionId, pinBase, changed, cached, preview } = initial.approval;
    if (supervisor.endpointFor(company.companyId)?.engineLaunchId !== engineLaunchId ||
        company.deviceId !== local.deviceId || company.instanceId !== local.instanceId) throw localFailure('ACCESS_DENIED');
    if (changed) {
      approvalChange(company, actionId, pinBase);
      socket.end('{}\n');
    } else {
      const call = toolCalls.get(actionId);
      try {
        const mode = cached ? 'last' : preview ? 'read' : 'fresh';
        const value = call && call.source.round.role.companyId === company.companyId ? await currentSource(call, pinBase || call.pinBase, mode) : null;
        socket.end(JSON.stringify({ value }) + '\n');
      } catch (error) {
        socket.end(JSON.stringify({ error: approvalCheckFailure(error, randomUUID()) }) + '\n');
      }
    }
    return;
  }
  if (initial.original) {
    const { tree, action, value } = initial.original;
    const host = hosts.get(tree.launchId);
    try {
      if (!host || !isDeepStrictEqual(host.tree, tree) || host.header.engineLaunchId !== engineLaunchId ||
          !['archive', 'mcp'].includes(action)) throw localFailure('ACCESS_DENIED');
      if (!isDeepStrictEqual(tree, action === 'archive' ? value.tree : value.request.tree)) throw localFailure('INVALID_ARGUMENT');
      const companyId = host.seat.role.companyId;
      const writer = await (transfers.get(companyId)?.promise ?? writers.get(companyId));
      if (!writer) throw localFailure('HOST_OFFLINE');
      socket.end(JSON.stringify({ value: await writerCall(writer, action, value) }) + '\n');
    } catch (reason) {
      socket.end(JSON.stringify({ error: (reason as { error?: unknown })?.error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n');
    }
    return;
  }
  if (initial.treeControl) {
    const value = await controlOriginalTree(initial.treeControl, engineLaunchId);
    socket.end(JSON.stringify({ value }) + '\n');
    return;
  }
  if (initial.control) {
    const { launchId, message } = initial.control;
    const host = hosts.get(launchId)?.child;
    if (!host?.connected && message.method === 'mail') {
      socket.end(JSON.stringify({ value: { notSent: true } }) + '\n');
      return;
    }
    if (!host?.connected || message.method !== 'mail') throw localFailure('EFFECT_UNKNOWN');
    const id = randomUUID();
    const response = (reply: { id: string; method: string; error?: string; result?: unknown }) => {
      if (reply.method === 'controlled' && reply.id === id) socket.end(JSON.stringify({ value: reply.result, error: reply.error }) + '\n');
    };
    const closed = () => socket.destroy();
    host.on('message', response);
    host.once('exit', closed);
    socket.once('close', () => { host.off('message', response); host.off('exit', closed); });
    host.send({ ...message, id }, error => { if (error) closed(); });
    return;
  }
  if (initial.holder) {
    try {
      const value = await holderCall(initial.holder);
      socket.end(JSON.stringify({ value }) + '\n');
    } catch (reason) {
      const error = reason as { code?: string; retry?: string; location?: string };
      socket.end(JSON.stringify({ error: error.location ? { code: error.code, location: error.location, retry: error.retry }
        : localFailure('EFFECT_UNKNOWN').error }) + '\n');
    }
    return;
  }
  const { open, challenge, config, enginePid } = initial as {
    token: string; open: OpenRound; challenge: TreeChallenge; config: object; enginePid: number;
  };
  const registration = supervisor.endpointFor(open.permit.binding.round.role.companyId);
  if (registration?.engineLaunchId !== engineLaunchId || open.header.engineLaunchId !== engineLaunchId ||
    !isDeepStrictEqual(open.header.sender, local) || !isDeepStrictEqual(open.header.receiver, local) ||
    !isDeepStrictEqual(open.tree, challenge.tree) || !isDeepStrictEqual(open.permit.binding.execution, local))
    throw localFailure('ACCESS_DENIED');
  const { launchId } = open.tree;
  if (!/^[0-9a-f-]{36}$/.test(launchId)) throw localFailure('INVALID_ARGUMENT');
  const send = (message: object) => socket.write(JSON.stringify(message) + '\n');
  const { role, occupancyGeneration } = open.permit.binding.round;
  const seat = { role, occupancyGeneration };
  const dir = join(sockets, launchId);
  const previous = hosts.get(launchId);
  resolvingSeats.add(seat);
  let workspace: Awaited<ReturnType<typeof resolveWorkspace>>;
  let wrapperPath: string;
  try {
    workspace = await resolveWorkspace(instanceRoot, local, open.workspace);
    if (!previous) mkdirSync(dir, { mode: 0o700 });
    wrapperPath = previous?.environment.PATH ?? await installManagedTools(join(instanceRoot, 'trees', launchId, 'bin'),
      [process.execPath, join(versionRoot, 'bin/cli.js'), '--managed-tool', join(dir, 'git.sock')], process.env.PATH);
    if (!resolvingSeats.has(seat)) throw new Error('Worker closed before host launch');
  } catch (error) {
    if (previous && isDeepStrictEqual(previous.seat, seat) && isDeepStrictEqual(previous.tree, open.tree))
      await releaseSeatTree({ ...seat, tree: open.tree });
    send({ method: 'unconfirmed', params: { reason: error instanceof Error ? error.message : String(error) } });
    socket.end();
    return;
  } finally { resolvingSeats.delete(seat); }
  if (stoppingDevelopment) throw localFailure('HOST_OFFLINE');
  const host = previous?.child ?? fork(join(versionRoot, 'bin/driver-host.js'), [], {
    detached: true, execArgv: [],
    env: { PATH: process.env.PATH, RAWDESK_INSTANCE_ID: local.instanceId }, stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  });
  previous?.socket?.end();
  const current: Host = { child: host, socket, header: previous?.header ?? challenge.header, seat,
    open, credentialNames: initial.credentialNames ?? {}, environment: previous?.environment ?? {},
    tree: open.tree, registration, generation: open.header.connectionGeneration, verified: previous?.verified ?? false };
  return serveHost(current, previous, versionRoot, { lines, workspace, config, enginePid, challenge, wrapperPath });
}

type OriginalDispatch = {
  lines: AsyncIterator<string>; workspace: Awaited<ReturnType<typeof resolveWorkspace>>; config: object;
  enginePid: number; challenge: TreeChallenge; wrapperPath: string;
};

async function serveHost(current: Host, previous: Host | undefined, versionRoot: string, original?: OriginalDispatch) {
  const { child: host, socket, tree: { launchId }, seat: { role }, open, registration } = current;
  const dir = join(sockets, launchId);
  const bridgeSocket = join(dir, 'git.sock');
  const send = (message: object) => socket?.write(JSON.stringify(message) + '\n');
  hosts.set(launchId, current);
  const handedOver = () => {
    const writer = writers.get(role.companyId);
    return !!current.handoff || transfers.has(role.companyId) || (writer !== undefined && writer.engineLaunchId !== registration.engineLaunchId);
  };
  let reportedLoss = false;
  function reportLoss(reason: string) {
    reportedLoss = true;
    return currentCall('markUnconfirmed', { round: open.permit.binding.round, reason });
  }
  const disconnected = () => {
    if (!reportedLoss && !current.closing && hosts.get(launchId) === current && handedOver())
      void reportLoss('已与接回的宿主失去连接').catch(onError);
  };
  let opening = !!original;
  let failedRelease: Promise<void> | undefined;
  const releaseOpen = () => failedRelease ??= releaseSeatTree({ ...current.seat, tree: current.tree }).catch(onError);
  const closed = () => {
    disconnected();
    if (opening && !current.closing && hosts.get(launchId) === current) void releaseOpen();
    if (failedRelease) void failedRelease.then(() => socket?.end());
    else socket?.end();
  };
  // A reused host already has an exit listener which removes the registration.
  host.prependOnceListener('exit', closed);
  host.once('disconnect', disconnected);
  host.once('error', closed);
  if (development && !previous && host instanceof ChildProcess) {
    // The seat is visible to closeWorker while the detached child's identity is being saved.
    try {
      const recording = development.recordHost(host.pid!, versionRoot);
      current.start = recording;
      const forget = await recording;
      if (host.exitCode !== null || host.signalCode !== null) {
        await forget();
        throw localFailure('HOST_OFFLINE');
      }
      host.once('exit', () => { void forget().catch(onError); });
      if (stoppingDevelopment || current.closing) throw localFailure('HOST_OFFLINE');
    } catch (error) {
      host.kill('SIGKILL');
      if (hosts.get(launchId) === current) hosts.delete(launchId);
      throw error;
    }
  }
  if (previous && isDeepStrictEqual(previous.open.permit.binding.round, open.permit.binding.round)) {
    for (const call of toolCalls.values()) if (call.host === previous) call.host = current;
  }
  if (!previous) {
    const bridge = createServer(peer => {
      peer.on('error', () => peer.destroy());
      const active = hosts.get(launchId);
      if (!active) { peer.destroy(); return; }
      void serveTool(peer, active).catch(error => peer.end(JSON.stringify({ exitCode: 1,
        reason: error instanceof Error ? error.message : '受管工具无法核对原动作。' }) + '\n'));
    });
    if (!original) rmSync(bridgeSocket, { force: true });
    bridge.listen(bridgeSocket);
    await once(bridge, 'listening');
    bridge.unref();
    host.once('exit', () => {
      bridge.close();
      for (const call of toolCalls.values()) if (call.host.child === host) forgetTool(call);
      if (hosts.get(launchId)?.child === host) hosts.delete(launchId);
      retire(current.header.engineLaunchId);
    });
  }
  const seals = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  socket?.once('close', () => {
    for (const pending of seals.values()) pending.reject(localFailure('HOST_OFFLINE'));
    seals.clear();
  });
  async function sealOriginal() {
    if (!socket || socket.destroyed) throw localFailure('HOST_OFFLINE');
    const id = randomUUID();
    const pending = Promise.withResolvers<void>();
    seals.set(id, pending);
    try { send({ id, method: 'seal' }); await pending.promise; }
    finally { seals.delete(id); }
  }
  const proxyHeader = (requestId: string) => ({ ...current.header, requestId });
  const spool = join(instanceRoot, 'trees', launchId, 'spool');
  const archiveRoot = join(instanceRoot, 'archive');
  const binding = archiveBinding(open.permit.binding, open.tree);
  async function currentCall<T>(action: string, value: unknown): Promise<T> {
    const companyId = role.companyId;
    const writer = await (transfers.get(companyId)?.promise ?? writers.get(companyId));
    if (!writer) throw localFailure('HOST_OFFLINE');
    return writerCall(writer, action, value) as Promise<T>;
  }
  const register = (segment: ArchivedSegment) => currentCall<StreamPosition>('archive', segment);
  async function proxyRequest(name: string, request: object) {
    const conn = createConnection(join(dir, name));
    let data = '';
    try {
      conn.end(JSON.stringify(request) + '\n');
      for await (const chunk of conn) data += chunk.toString();
      return data;
    } finally { conn.destroy(); }
  }
  current.finish = () => rawBoundary(true);
  type RawBoundary = { tree: Host['tree']; positions: StreamPosition[]; segments: { first: number; last: number }[];
    gaps: { first: number; last: number }[] };
  async function rawBoundary(finish: boolean): Promise<RawBoundary> {
    const reply: RawBoundary = JSON.parse(await proxyRequest('seal.sock', { tree: current.tree,
      header: proxyHeader(randomUUID()), seal: finish, finish }));
    if (!isDeepStrictEqual(reply.tree, current.tree)) throw localFailure('INSTANCE_MISMATCH');
    return reply;
  }
  async function archiveWithoutOriginal(boundary: RawBoundary) {
    const confirmed = boundary.positions.find(p => p.consumer === 'archive')!.contiguousThrough;
    const ranges = boundary.segments.filter(s => s.last > confirmed);
    let through = confirmed;
    async function* segments(): AsyncGenerator<SealedSegment> {
      for (const { first, last } of ranges) {
        if (last <= through) continue;
        if (first !== through + 1) throw new Error('Noncontiguous retained raw output');
        yield { ...binding, first, last, stream: 'rawOutput', sourceFile: join(spool, first.toString(16).padStart(16, '0') + '.seg') };
      }
    }
    async function acknowledge(position: StreamPosition) {
      for (const consumer of ['archive', 'engine'] as const) {
        const ack: StreamACK = { kind: 'tree.ack', header: proxyHeader(randomUUID()), tree: current.tree, position: { ...position, consumer } };
        await proxyRequest(consumer + '.sock', ack);
      }
      through = position.contiguousThrough;
    }
    if (boundary.gaps.length) throw new Error('Missing retained raw output');
    const engineBehind = boundary.positions.some(p => p.consumer === 'engine' && p.contiguousThrough < confirmed);
    if (!ranges.length && !engineBehind) return;
    if (engineBehind)
      await acknowledge({ stream: 'rawOutput', consumer: 'archive', contiguousThrough: confirmed, gaps: [] });
    if (ranges.length) await archiveSealedSegments(archiveRoot, segments(), { header: () => proxyHeader(randomUUID()), commit: register,
      acknowledge: ack => acknowledge(ack.position) });
    const checked = await rawBoundary(false);
    if (!['engine', 'archive'].every(consumer => checked.positions.some(p => p.consumer === consumer && p.contiguousThrough >= through)))
      throw new Error('Unconfirmed retained raw output');
  }

  // Only the guardian takes over these two cursors when the original engine dies.
  // The proxy supplies a new authenticated generation and replays unacknowledged requests.
  const mcpReaders = new Map<'engine' | 'archive', Socket>();
  const mcpFailures = new Map<'engine' | 'archive', unknown>();
  async function recoverMcp(consumer: 'engine' | 'archive', peer: Socket) {
    const lines = createInterface({ input: peer });
    const records = lines[Symbol.asyncIterator]();
    peer.once('close', () => lines.close());
    const generation = Number((await records.next()).value);
    if (!Number.isSafeInteger(generation) || generation <= current.header.connectionGeneration) throw localFailure('ACCESS_DENIED');
    const header = (id: string) => ({ ...proxyHeader(id), connectionGeneration: generation });
    const ack = (sequence: number): StreamACK => ({ kind: 'tree.ack', tree: open.tree, header: header(randomUUID()),
      position: { consumer, stream: 'mcpRequest', contiguousThrough: sequence, gaps: [] } });
    if (consumer === 'engine') {
      const endpoint = await records.next();
      if (endpoint.done) throw localFailure('HOST_OFFLINE');
      const url = new URL(endpoint.value);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)) throw localFailure('ACCESS_DENIED');
      const digest = createHash('sha256').update(url.pathname.slice(1)).digest('hex');
      const link = { local, peer: local, engineLaunchId: current.header.engineLaunchId, connectionGeneration: generation };
      for await (const line of records) {
        const request: MCPRequest = JSON.parse(line);
        if (!isDeepStrictEqual(request.tree, open.tree)) throw localFailure('INSTANCE_MISMATCH');
        const reply = await currentCall('mcp', { request, digest, link });
        peer.write(JSON.stringify(reply) + '\n' + JSON.stringify(ack(request.sequence)) + '\n');
      }
    } else {
      async function* segments(): AsyncGenerator<SealedSegment> {
        for await (const line of records) {
          const sequence = Number(line);
          if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid MCP archive sequence');
          yield { ...binding, stream: 'mcpRequest', first: sequence, last: sequence,
            sourceFile: join(spool, 'mcp', sequence.toString(16).padStart(16, '0') + '.seg') };
        }
      }
      await archiveSealedSegments(archiveRoot, segments(), { header: () => header(randomUUID()), commit: register,
        acknowledge: async frame => { peer.write(JSON.stringify(frame) + '\n'); } });
    }
  }
  // Keep freeing sealed segments while the retained CLI is still producing
  // output. A full spool can otherwise stall the pipes before the terminal.
  const positionFile = join(spool, 'position.json');
  let watching = false;
  let rawPending: Promise<void> | undefined;
  let changed = false;
  function archiveChanges() {
    changed = true;
    rawPending ??= (async () => {
      while (watching && changed) {
        changed = false;
        await archiveWithoutOriginal(await rawBoundary(false));
      }
    })().catch(onError).finally(() => { rawPending = undefined; });
  }
  function stopWatching() {
    if (watching) unwatchFile(positionFile, archiveChanges);
    watching = false;
  }
  let captured = false;
  function takeReaders() {
    if ((socket && !socket.destroyed) || !current.handoff || !host.connected || hosts.get(launchId) !== current) return;
    if (!captured && !watching) {
      watching = true;
      watchFile(positionFile, { interval: 250, persistent: false }, archiveChanges);
      archiveChanges();
    }
    for (const consumer of ['engine', 'archive'] as const) {
      if (mcpReaders.has(consumer)) continue;
      const peer = createConnection(join(dir, 'm-' + consumer + '.sock'));
      mcpReaders.set(consumer, peer);
      mcpFailures.delete(consumer);
      void recoverMcp(consumer, peer).catch(error => {
        if (transient(error)) setTimeout(takeReaders, 1000).unref();
        else mcpFailures.set(consumer, error);
      }).finally(() => {
        peer.destroy();
        mcpReaders.delete(consumer);
      });
    }
  }
  socket?.once('close', takeReaders);
  host.once('disconnect', () => {
    stopWatching();
    for (const peer of mcpReaders.values()) peer.destroy();
  });

  let finished: Promise<void> | undefined;
  async function finishTree() {
    // Stop the retired tree's CLI while its host is still receiving and ACKing
    // output. The proxy replies only after both output pipes have reached EOF.
    try { await rawBoundary(true); }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      console.error('Retained proxy offline; preserving spool', launchId);
      return;
    }
    captured = true;
    stopWatching();
    await rawPending;
    if (socket && !socket.destroyed) {
      try { await sealOriginal(); }
      catch (error) { if (socket && !socket.destroyed) throw error; }
    }
    if (!socket || socket.destroyed) {
      takeReaders();
      await archiveWithoutOriginal(await rawBoundary(false));
    }
    // The MCP spool persists 'next' and both consumer ACKs atomically. A
    // terminal receipt waits for the last accepted request to be archived.
    const file = join(spool, 'mcp', 'position.json');
    if (existsSync(file)) {
      for (;;) {
        const checkpoint: ProxyWatermark & { next: number } = JSON.parse(readFileSync(file, 'utf8'));
        if (!isDeepStrictEqual(checkpoint.tree, open.tree)) throw localFailure('INSTANCE_MISMATCH');
        if (['engine', 'archive'].every(consumer => checkpoint.positions.some(p => p.consumer === consumer &&
          p.stream === 'mcpRequest' && !p.gaps.length && p.contiguousThrough >= checkpoint.next - 1))) break;
        if (!host.connected) throw localFailure('HOST_OFFLINE');
        if (mcpFailures.size) throw mcpFailures.values().next().value;
        await delay(10);
      }
    }
  }
  const finish = () => finished ??= finishTree().catch(error => { finished = undefined; throw error; });
  const forward = async (message: { method: string; id: string; params: Record<string, unknown> }) => {
    if (hosts.get(launchId) !== current || current.closing) return;
    if (message.method === 'opened') opening = false;
    if (message.method === 'retire' && current.handoff) {
      try { await finish(); if (host.connected) host.send({ id: message.id, result: true }, () => {}); }
      catch (error) { if (host.connected) host.send({ id: message.id, error: String(error) }, () => {}); }
      return;
    }
    if (message.method === 'permission' || message.method === 'bindDispatch') {
      try {
        const result = message.method === 'permission' ? await hookAdmission(current, message.params as unknown as Hook)
          : bindDispatch(current, message.params);
        if (host.connected) host.send({ id: message.id, result });
      } catch (error) {
        if (host.connected) host.send({ id: message.id, error: String(error) });
      }
      return;
    }
    if (message.method === 'report' || message.method === 'handoffReport') closeToolReports(current, message.params);
    if (message.method === 'handoffReport') {
      const target = current.handoff;
      if (!target) return;
      try {
        takeReaders();
        if (message.params.kind === 'driver.terminal') await finish();
        const attemptId = open.permit.binding.round.attemptId;
        const result = message.params.kind === 'driver.checkpoint'
          ? await writerCall(target.writer, target.identity ? 'reconnectCheckpoint' : 'checkpoint',
            { ...target, attemptId, checkpoint: message.params })
          : await writerCall(target.writer, target.identity ? 'reconnectReport' : 'report',
            { link: target.link, tree: current.tree, attemptId, report: message.params });
        if (host.connected) host.send({ id: message.id, result }, () => {});
      } catch (error) { if (host.connected) host.send({ id: message.id, error: String(error) }, () => {}); }
      return;
    }
    if (message.method !== 'launch' && message.method !== 'resume') {
      const failedOpen = (message.method === 'unconfirmed' || message.method === 'invalidDriverReport') &&
        message.params?.openFailed === true;
      if (failedOpen) await releaseOpen();
      if ((message.method === 'unconfirmed' || message.method === 'invalidDriverReport') && handedOver())
        await reportLoss(String(message.params?.reason || message.method)).catch(onError);
      else if (['report', 'credentials', 'consume', 'invalidDriverReport', 'unconfirmed'].includes(message.method)) send(message);
      if (failedOpen) socket?.end();
      return;
    }
    try {
      if (!original) throw new Error('Retained host has no open dispatch');
      const { challenge, workspace, wrapperPath, enginePid } = original;
      const start = message.params ?? {};
      if (message.method === 'resume') {
        if (!previous) throw new Error('No live host to resume');
        const round = createConnection(join(dir, 'round.sock'));
        try {
          await once(round, 'connect');
          round.write(JSON.stringify({ round: open.permit.binding.round, tree: open.tree, header: { ...previous.header, requestId: randomUUID() } }) + '\n');
          let reply = '';
          for await (const data of round) reply += data.toString();
          if (reply !== 'ok') throw new Error('Proxy did not bind the next round');
        } finally { round.destroy(); }
      }
      if (message.method === 'launch' && start.cwd !== workspace.cwd) throw new Error('CLI workspace mismatch');
      if (message.method === 'launch') {
        current.environment = { ...start.env as NodeJS.ProcessEnv, PATH: wrapperPath };
        start.env = current.environment;
      }
      const bootstrap = {
        ...start, local, header: challenge.header, tree: open.tree, round: open.permit.binding.round,
        supervisorPid: process.pid, hostPid: host.pid, enginePid, sockets: dir,
        spool: join(instanceRoot, 'trees', launchId, 'spool'), configFile: join(instanceRoot, 'execution.json'),
        identityProgram: join(versionRoot, 'bin/process-identity')
      };
      if (stoppingDevelopment || current.closing) throw localFailure('HOST_OFFLINE');
      const starting = startTree(challenge, { ...open.header, requestId: challenge.header.requestId }, {
        instanceRoot, versionRoot, executable: join(versionRoot, 'bin/rawdesk-tree-proxy'), args: [],
        controlSocket: join(dir, 'control.sock'), environment: { RAWDESK_TREE_LAUNCH: JSON.stringify(bootstrap) },
        proxyHeader: requestId => ({ ...(previous?.header ?? challenge.header), requestId }),
        async ready(pid) {
          while (!existsSync(join(dir, 'ready'))) {
            process.kill(pid, 0);
            await delay(20);
          }
        },
      });
      current.start = starting;
      const identity = await starting;
      if (current.closing || stoppingDevelopment) return;
      // The host's pending launch resolves only after the writer commits this OS report.
      current.verified = true;
      send({ id: message.id, method: 'confirm', params: identity });
    } catch (error) {
      if (host.connected) host.send({ id: message.id, error: String(error) });
    }
  };
  host.on('message', forward);
  if (!original || !socket) {
    try { await attachDriver(current); } catch (error) { host.disconnect(); throw error; }
    return;
  }
  const { challenge, config, workspace, lines, wrapperPath } = original;
  host.send({
    method: 'open', open, challenge, registration, config, wrapperPath, credentialNames: current.credentialNames,
    ...workspace, sockets: dir, checkpoint: join(instanceRoot, 'trees', launchId, 'driver.json')
  });
  for (; ;) {
    const line = await lines.next();
    if (line.done) break;
    const reply = JSON.parse(line.value);
    if (reply.method === 'sealed') {
      const pending = seals.get(reply.id);
      if (reply.error) pending?.reject(new Error(reply.error));
      else pending?.resolve();
    } else if (host.connected) host.send(reply);
  }
  if (current.verified && host.connected && hosts.get(launchId) === current) {
    // The host can outlive this engine. Its original checkpoint and outstanding
    // requests still need this IPC handler when the supervisor registers a writer.
    if (!current.handoff) host.send({ method: 'disconnect' });
    host.unref?.();
    host.channel?.unref();
    await once(host, 'exit');
  }
  host.off('message', forward);
  host.off('exit', closed);
  host.off('disconnect', disconnected);
  host.off('error', closed);
  if (host.connected && hosts.get(launchId)?.socket === socket) host.send({ method: 'disconnect' });
  host.unref?.();
  host.channel?.unref();
}

// Load the installed engine's read-only execution reader and activation protocol on
// a private thread. Queries and rollback still work after the selected child dies.
const toolPath = (process.env.PATH ?? '').split(delimiter)
  .filter(directory => isAbsolute(directory) && !existsSync(join(directory, wrapperMarker))).join(delimiter);
const control = new Worker(join(versionRoot, 'bin/engine.js'), { workerData: { runtimeControl: true, endpoint, key, toolPath } });
const calls = new Map<number, ReturnType<typeof Promise.withResolvers<any>>>();
let nextCall = 0;
let controlFailure: Error | undefined;
control.on('message', ({ id, result, error, buildStatus }) => {
  if (buildStatus) { supervisor.publish(buildStatus); return; }
  const call = calls.get(id);
  if (!call) return;
  calls.delete(id);
  if (error) call.reject(error);
  else call.resolve(result);
});
control.on('error', error => { controlFailure = error; });
control.once('exit', () => {
  controlFailure ??= new Error('Engine control reader exited');
  for (const call of calls.values()) call.reject(controlFailure);
  calls.clear();
});
async function call<T>(action: string, value: unknown, options: { stopped?: boolean; positions?: ProxyWatermark[] } = {}): Promise<T> {
  if (controlFailure) throw controlFailure;
  const id = ++nextCall;
  const result = Promise.withResolvers<T>();
  calls.set(id, result);
  control.postMessage({ id, action, value, ...options });
  return result.promise;
}
const inspect = () => call<{ writers: WriterIdentity[]; initial: CompanyAddress[];
  merges: { company: CompanyAddress; actionId: string; repository: string; updateId?: string; retentionOwner?: string }[]; publications: {
  ticket: UpdateTicket; candidate: BuildRef; initiatingRoleId: string }[] }>('inspect', {});
const manifestAt = (directory: string) => call<SignedBuild>('manifest', { directory });
const verifyBuild = installedBuildVerifier(instanceRoot, build => manifestAt(join(instanceRoot, versionDirectory(build))));
const brokers = new Map<string, ReturnType<typeof createServer>>();
const onError = (error: unknown) => console.error('Runtime handoff', error);
const writerCall = (writer: WriterIdentity, action: string, value?: unknown) => call('writer', { writer, action, value });

function transient(error: unknown) {
  const reason = error as { code?: string; errcode?: number; error?: { code?: string } } | undefined;
  return ['WRITE_CONFLICT', 'HOST_OFFLINE', 'EFFECT_UNKNOWN', 'SQLITE_BUSY', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']
    .includes(reason?.error?.code ?? reason?.code ?? '') || reason?.errcode === 5 || reason?.errcode === 6;
}

async function publicationFailure(ticket: UpdateTicket, candidate: BuildRef, error: unknown) {
  if (transient(error)) return;
  // A verifier's evidence can change between preparation and selection. Re-read
  // the installed manifest before attributing a failed handoff to the publication.
  try {
    const { manifest } = await verifyBuild(candidate);
    if (manifest.update?.updateId !== ticket.updateId || manifest.sourceRepository !== ticket.target.pullRequest.repository ||
        manifest.sourceCommit !== ticket.mergeReceipt.resultCommit) return 'Installed candidate differs from the confirmed merge';
  } catch (verification) {
    const code = (verification as NodeJS.ErrnoException)?.code;
    if (verification instanceof Error && verification !== controlFailure && (!code || code === 'ENOENT' || code === 'ENOTDIR'))
      return verification.message;
    return;
  }
  if (error instanceof CandidatePreflightError) return error.message;
}

function currentTreeIdentity(host: Host, requestId: string) {
  return challengeTree(join(sockets, host.tree.launchId, 'control.sock'), { kind: 'tree.challenge', tree: host.tree,
    challenge: randomUUID(), header: { ...host.header, requestId } }).catch(error => {
    if (!host.child.connected || hosts.get(host.tree.launchId) !== host) return;
    throw error;
  });
}

function consumerPositions(identity: TreeIdentityReport) {
  const positions = [...identity.positions];
  const mcp = join(instanceRoot, 'trees', identity.tree.launchId, 'spool/mcp/position.json');
  if (existsSync(mcp)) {
    const saved = JSON.parse(readFileSync(mcp, 'utf8')) as ProxyWatermark;
    if (!isDeepStrictEqual(saved.tree, identity.tree)) throw new Error('MCP checkpoint belongs to another tree');
    positions.push(...saved.positions.filter(p => p.stream === 'mcpRequest' && p.consumer !== 'driverHost'));
  }
  return positions;
}

type TreeControl = { action: 'read' | 'interrupt' | 'stop'; tree: TreeRef; round: OpenRound['permit']['binding']['round']; requestId: string };
async function controlOriginalTree(request: TreeControl, engineLaunchId: string): Promise<LiveControlReadings | TreeControlEvidence | null> {
  const { action, tree, round, requestId } = request;
  const companyId = round.role.companyId;
  if (supervisor.endpointFor(companyId)?.engineLaunchId !== engineLaunchId ||
      round.role.deviceId !== local.deviceId || round.role.instanceId !== local.instanceId) throw localFailure('ACCESS_DENIED');
  const host = hosts.get(tree.launchId);
  if (!host?.verified || !isDeepStrictEqual(host.tree, tree) || !isDeepStrictEqual(host.open.permit.binding.round, round)) {
    if (action === 'read') return null;
    throw localFailure('WRITE_CONFLICT');
  }
  if (action === 'read') {
    const identity = await currentTreeIdentity(host, requestId);
    if (!identity || !isDeepStrictEqual(identity.activeRound, round)) return null;
    return { tree, unconfirmedBytes: identity.unconfirmedBytes, positions: consumerPositions(identity),
      processes: await sampleProcessMemory(versionRoot, { supervisor: process.pid, engine: supervisor.children.get(engineLaunchId)?.pid,
        driverHost: host.child.pid, proxy: identity.proxy.pid, cli: identity.agent?.pid }) };
  }
  // A reused tree can have a different binding from the current engine-to-host link.
  const header = { ...host.header, requestId };
  const socket = join(sockets, tree.launchId, 'control.sock');
  if (action === 'stop') return stopTree(socket, { kind: 'tree.stop', header, tree, round });
  if (action !== 'interrupt') throw localFailure('INVALID_ARGUMENT');
  const evidence = await interruptTree(socket, { kind: 'tree.interrupt', header, tree, round });
  try {
    const { commitMs } = await commitControlReceipt(evidence.receipt, async receipt => {
      const writer = await (transfers.get(companyId)?.promise ?? writers.get(companyId));
      if (!writer) throw localFailure('HOST_OFFLINE');
      await writerCall(writer, 'treeControlReceipt', { ...evidence, receipt });
    });
    return { ...evidence, receipt: { ...evidence.receipt, persisted: true }, commitMs };
  } catch {
    // The original OS response can still be returned if its company commit was not confirmed.
    return evidence;
  }
}

async function treePositions(company: CompanyAddress): Promise<ProxyWatermark[]> {
  const readings = await Promise.all([...hosts.values()].filter(host => host.verified && host.seat.role.companyId === company.companyId).map(async host => {
    const reply = await currentTreeIdentity(host, randomUUID());
    if (!reply) return;
    return { tree: reply.tree, positions: consumerPositions(reply) };
  }));
  return readings.filter((reading): reading is ProxyWatermark => reading !== undefined);
}
async function spaceFor(company: CompanyAddress) {
  const database = macOSLayout.companyDatabase(instanceRoot, company.companyId);
  const size = statSync(database).size;
  const config = join(instanceRoot, 'execution.json');
  const capacity = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).treeUnconfirmedBytes : undefined;
  const entries = (await readInventory(instanceRoot)).filter(entry => hosts.get(entry.tree.launchId)?.seat.role.companyId === company.companyId);
  let snapshot: ReturnType<typeof readProcessSamples> | undefined;
  const proxies = await Promise.all(entries.map(async entry => {
    const directory = join(instanceRoot, 'trees', entry.tree.launchId, 'spool');
    return { directory, treeId: entry.tree.treeId, capacityBytes: capacity ?? 1024 ** 3,
      unconfirmedBytes: (await controlReadings(directory, entry, snapshot ??= readProcessSamples(versionRoot))).unconfirmedSegmentBytes,
      additionalBytes: 0 };
  }));
  return { temporaryDirectory: instanceRoot, walGrowthBytes: size, assets: [], proxies };
}
const launching = new Map<string, Promise<void>>();
async function launch(directory: string, launchId: string, bootstrap: object) {
  if (launching.has(launchId)) return launching.get(launchId);
  if (supervisor.children.get(launchId)?.connected) return;
  const start = async () => {
    // A persisted attempt keeps its launch ID after a supervisor crash. Reclaim
    // only sockets with no listener, under the fixed launcher's instance lock.
    const dispatch = join(sockets, 'dispatch-' + launchId + '.sock');
    for (const path of [dispatch, join(sockets, macOSLayout.engineSocket(launchId))]) {
      if (!existsSync(path)) continue;
      const peer = createConnection(path);
      try { await once(peer, 'connect'); throw new Error('Launch is still listening: ' + launchId); }
      catch (reason) {
        if (!['ECONNREFUSED', 'ENOENT'].includes((reason as NodeJS.ErrnoException).code ?? '')) throw reason;
        rmSync(path, { force: true });
      } finally { peer.destroy(); }
    }
    const broker = createServer(socket => {
      socket.on('error', () => socket.destroy());
      void serve(socket, directory, launchId).catch(() => socket.destroy());
    });
    brokers.set(launchId, broker);
    broker.listen(dispatch);
    await once(broker, 'listening');
    const close = () => { broker.close(); brokers.delete(launchId); };
    try {
      const child = await supervisor.launch(directory, launchId, bootstrap, (message, child) => {
        if (message.prepared) {
          const prepared = message.prepared;
          void call('prepared', prepared, { stopped: !supervisor.children.has(prepared.previousWriter.engineLaunchId) })
            .then(() => { if (child.connected) child.send({ prepared: launchId }, () => {}); }, error => {
              onError(error);
              if (child.connected) child.send({ error: error instanceof Error ? { ...error, message: error.message } : error }, () => {});
            });
        } else if (message.published) void scanPublications().catch(onError);
        else if (message.writer?.engineLaunchId === launchId) {
          const writer: WriterIdentity = message.writer;
          if (!writers.has(writer.company.companyId)) {
            supervisor.registerCompany(writer.company.companyId, launchId);
            writers.set(writer.company.companyId, writer);
            void scanPublications().catch(onError);
          }
        }
      });
      child.once('exit', close);
    } catch (error) { close(); throw error; }
  };
  const pending = start();
  launching.set(launchId, pending);
  try { await pending; } finally { launching.delete(launchId); }
}
async function prepare(updateId: string, previousWriter: WriterIdentity, nextBuild: BuildRef, nextEngineLaunchId: string) {
  const directory = join(instanceRoot, versionDirectory(nextBuild));
  const signed = await verifyBuild(nextBuild);
  const request = { updateId, previousWriter, nextBuild, nextEngineLaunchId };
  const candidate = { company: previousWriter.company, build: nextBuild, engineLaunchId: nextEngineLaunchId,
    writerEpoch: previousWriter.writerEpoch + 1 };
  await launch(directory, nextEngineLaunchId, { build: nextBuild, previous: [], candidate,
    prepare: { ...request, signed, space: await spaceFor(previousWriter.company) } });
  return request;
}
async function reattach(writer: WriterIdentity) {
  const positions = await treePositions(writer.company);
  await Promise.all(positions.map(async proxy => {
    const host = hosts.get(proxy.tree.launchId);
    if (!host || host.registration.engineLaunchId === writer.engineLaunchId) return;
    const challenge = { kind: 'driver.handshake' as const, tree: proxy.tree, challenge: randomUUID(),
      header: { ...host.header, requestId: randomUUID(), engineLaunchId: writer.engineLaunchId,
        connectionGeneration: host.generation + 1 } };
    const link = { local, peer: local, engineLaunchId: writer.engineLaunchId, connectionGeneration: challenge.header.connectionGeneration };
    host.generation = link.connectionGeneration;
    host.handoff = { writer, challenge, proxy, link };
    await attachDriver(host);
  }));
}

async function attachDriver(host: Host) {
  const { challenge, writer } = host.handoff!;
  const registration = { ...local, engineLaunchId: writer.engineLaunchId };
  const reply = Promise.withResolvers<void>();
  const received = (message: { method?: string; id?: string; error?: string }) => {
    if (message.method === 'attached' && message.id === challenge.challenge) {
      if (message.error) reply.reject(new Error(message.error));
      else reply.resolve();
    }
  };
  const closed = () => host.handoff?.identity ? reply.reject(localFailure('HOST_OFFLINE')) : reply.resolve();
  host.child.on('message', received);
  host.child.once('exit', closed);
  try {
    if (!host.child.connected) { closed(); return await reply.promise; }
    host.child.send({ method: 'reattach', registration, challenge }, error => {
      if (error && host.child.connected) reply.reject(error);
      else if (error) closed();
    });
    await reply.promise;
    host.registration = registration;
  } finally { host.child.off('message', received); host.child.off('exit', closed); }
}

class RetainedHost extends EventEmitter implements HostPeer {
  constructor(readonly identity: ProcessIdentity, private readonly peer: Socket) {
    super();
    peer.once('close', () => { this.emit('disconnect'); this.emit('exit'); });
  }
  get pid() { return this.identity.pid; }
  get connected() { return !this.peer.destroyed; }
  send(message: object, done?: (error: Error | null) => void) {
    this.peer.write(JSON.stringify(message) + '\n', error => done?.(error ?? null));
  }
  disconnect() { this.peer.destroy(); }
  async terminate(versionRoot: string) {
    const alive = async () => {
      const current = (await readProcessSnapshot(versionRoot)).get(this.pid);
      return current && sameProcess(current, this.identity);
    };
    if (!await alive()) return;
    try { process.kill(this.pid, 'SIGTERM'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    while (await alive()) await delay(10);
  }
}

async function reconnectHosts() {
  const rounds = new Map<string, { id: string; tree: TreeRef; writer: WriterIdentity }>();
  for (const writer of writers.values()) {
    const result = await writerCall(writer, 'reconnectRounds') as { rounds: { id: string; tree: TreeRef }[] };
    for (const round of result.rounds) if (!hosts.has(round.tree.launchId)) rounds.set(round.tree.launchId, { ...round, writer });
  }
  if (!rounds.size) return;
  const bindings = new Map<string, { request: TreeChallenge; permit: OpenRound['permit'] }>();
  const drivers = new Map<string, number>();
  const results = await reconnectInventory(instanceRoot, versionRoot, local, {
    async binding(controller, tree) {
      const round = rounds.get(tree.launchId);
      if (!round || !isDeepStrictEqual(controller, local) || !isDeepStrictEqual(round.tree, tree))
        throw new Error('No matching company send');
      const binding = await writerCall(round.writer, 'beginReconnect', { attemptId: round.id }) as {
        request: TreeChallenge; expectedRound: OpenRound['permit']['binding']['round']; permit: OpenRound['permit'] };
      bindings.set(tree.launchId, binding);
      return { ...binding, proxyHeader: binding.request.header };
    },
    async register(entry, header) {
      drivers.set(entry.tree.launchId, await registerTreeController(versionRoot, entry, header));
    },
    async report(identity) {
      const { tree } = identity;
      const { writer } = rounds.get(tree.launchId)!;
      const { request, permit } = bindings.get(tree.launchId)!;
      const { role, occupancyGeneration } = permit.binding.round;
      const peer = createConnection(join(sockets, tree.launchId, 'sdk.sock'));
      const lines = createInterface({ input: peer });
      const messages = lines[Symbol.asyncIterator]();
      try {
        await once(peer, 'connect');
        const pid = await socketPeerPid(versionRoot, peer);
        if (pid !== drivers.get(tree.launchId)) throw localFailure('ACCESS_DENIED');
        const first = await messages.next();
        if (first.done) throw localFailure('HOST_OFFLINE');
        const hello = JSON.parse(first.value);
        if (hello.method !== 'retained' || !isDeepStrictEqual(hello.params.tree, tree) ||
            !isDeepStrictEqual(hello.params.round, permit.binding.round)) throw localFailure('INSTANCE_MISMATCH');
        const driver = (await readProcessSnapshot(versionRoot)).get(pid);
        if (!driver || peer.destroyed || stoppingDevelopment) throw localFailure('HOST_OFFLINE');
        const child = new RetainedHost(driver, peer);
        const { header } = request;
        const challenge: DriverHandshake = { ...request, kind: 'driver.handshake' };
        const link = { local, peer: header.receiver, engineLaunchId: writer.engineLaunchId,
          connectionGeneration: header.connectionGeneration };
        const host: Host = { child, header, open: { permit, tree, header }, tree, seat: { role, occupancyGeneration },
          registration: { ...local, engineLaunchId: writer.engineLaunchId }, generation: link.connectionGeneration,
          verified: true, environment: hello.params.environment, credentialNames: hello.params.credentialNames,
          handoff: { identity, writer, link, challenge, proxy: { tree, positions: identity.positions } } };
        void (async () => {
          for await (const line of messages) child.emit('message', JSON.parse(line));
        })().catch(() => peer.destroy());
        await serveHost(host, undefined, versionRoot);
      } catch (error) { peer.destroy(); throw error; }
    },
  });
  for (const entry of results) if (entry.status === 'unconfirmed' && rounds.has(entry.tree.launchId))
    console.error('Tree reconnect', entry.tree.launchId, entry.reason);
}
async function withEngine<T>(launch: string, operation: () => Promise<T>): Promise<T> {
  const child = supervisor.children.get(launch);
  if (!child?.connected) throw new HandoffTimeout();
  const gone = Promise.withResolvers<never>();
  const exited = () => gone.reject(new HandoffTimeout());
  child.once('exit', exited);
  try { return await Promise.race([operation(), gone.promise]); }
  catch (error) {
    if (error instanceof HandoffTimeout || !child.connected || child.exitCode !== null || child.signalCode !== null) throw new HandoffTimeout();
    // A checkpoint rejection can reach us before the IPC exit event. Preserve the
    // operation's error only when this exact launch can still answer for itself.
    await Promise.race([engineAt(endpoint, launch).query({ protocolMajor: 1, commandId: randomUUID(),
      method: 'runtime.status', target: local, params: {} }), gone.promise]).catch(() => { throw new HandoffTimeout(); });
    throw error;
  } finally { child.off('exit', exited); }
}
const ports: RuntimePorts = {
  async recordRollback(writer, updateId, source) { await call('recordRollback', { writer, updateId, source }); },
  readBuildStatus: updateId => call('buildStatus', { updateId }),
  activation: {
    readExecution: (company, updateId) => call('readExecution', { company, updateId }),
    async handoff(request) {
      const { company } = request.previousWriter;
      let transfer = transfers.get(company.companyId);
      if (!transfer) {
        transfer = Promise.withResolvers<WriterIdentity>();
        void transfer.promise.catch(() => {});
        transfers.set(company.companyId, transfer);
        transition.getStore()?.set(company.companyId, transfer);
      }
      try {
        return await call('handoff', request, { stopped: !supervisor.children.has(request.previousWriter.engineLaunchId),
          positions: await treePositions(company) });
      } catch (error) {
        transfer.reject(error);
        if (transfers.get(company.companyId) === transfer) transfers.delete(company.companyId);
        throw error;
      }
    },
    acquire: ticket => withEngine(ticket.nextEngineLaunchId, () => call('acquire', ticket)),
    activate: selection => withEngine(selection.writer.engineLaunchId, () => call('activate', selection)),
  },
  verify: verifyBuild,
  async registerWriter(writer) {
    const previous = writers.get(writer.company.companyId);
    await withEngine(writer.engineLaunchId, async () => {
      supervisor.register(writer.engineLaunchId);
      supervisor.registerCompany(writer.company.companyId, writer.engineLaunchId);
      writers.set(writer.company.companyId, writer);
      transfers.get(writer.company.companyId)?.resolve(writer);
      transfers.delete(writer.company.companyId);
      if (previous && previous.engineLaunchId !== writer.engineLaunchId) {
        released.add(previous.engineLaunchId);
        retire(previous.engineLaunchId);
      }
      await reattach(writer);
    });
  },
  async running() {
    const registration = supervisor.writer;
    if (!registration) return undefined;
    return engineAt(endpoint, registration.engineLaunchId).query({ protocolMajor: 1, commandId: randomUUID(),
      method: 'runtime.status', target: local, params: {} });
  },
  async prepareRollback(target) {
    supervisor.publish(await runtime.status(target.updateId));
    return prepare(target.updateId, target.writer, target.build, target.engineLaunchId);
  },
  async probe(writer) {
    const running = await ports.running();
    if (running?.engineLaunchId !== writer.engineLaunchId || running.buildId !== basename(versionDirectory(writer.build)))
      return { reason: 'Selected engine is offline or differs from the running build' };
    await writerCall(writer, 'probe');
  },
  async notifyFailure(observation, initiatingRoleId) {
    const { rejected } = await readJournal(instanceRoot);
    const beforeHandoff = rejected?.some(entry => entry.observation.updateId === observation.updateId) ?? false;
    const { writer } = await ports.activation.readExecution(observation.writer.company, observation.updateId);
    await writerCall(writer, 'notifyFailure', { observation, initiatingRoleId, beforeHandoff });
  },
  async cut(boundary) {
    if (['prepared', 'selectionRecorded', 'activationCommitted'].includes(boundary)) {
      supervisor.publish(await runtime.status((await readJournal(instanceRoot)).updates.at(-1)!.updateId));
    }
  },
  async activated(status) {
    supervisor.publish(status);
    if (status.stage === 'rolledBack') void scanPublications().catch(onError);
  },
};
const runtime = new RuntimeSupervisor(instanceRoot, local, ports);
runtimeReady.resolve({
  handle: (request, caller) => request.method === 'runtime.rollback'
    ? runTransition(() => runtime.handle(request, caller)) : runtime.handle(request, caller),
  status: id => runtime.readStatus(id),
  restartDesktop: (id, writer, closed) => runtime.restartDesktop(id, writer, closed),
});
let retryScan: NodeJS.Timeout | undefined;
function retryPublications() {
  retryScan ??= setTimeout(() => {
    retryScan = undefined;
    void scanPublications().catch(onError);
  }, 1000).unref();
}
let scanning: Promise<void> | undefined;
let requestedScan = false;
function scanPublications() {
  requestedScan = true;
  return scanning ??= (async () => {
    while (requestedScan) {
      requestedScan = false;
      const choice = development && requestedDevCandidate(instanceRoot, local.instanceId);
      if (development && !choice) continue;
      const selected = (companyId: string, actionId: string, updateId?: string) =>
        !development || (choice?.companyId === companyId && (choice.reference === actionId || choice.reference === updateId));
      const { merges, publications } = await inspect();
      for (const { company, actionId, repository, updateId, retentionOwner } of merges) {
        if (!selected(company.companyId, actionId, updateId)) continue;
        const writer = writers.get(company.companyId);
        if (!writer) continue;
        try {
          await call('prepareMerge', { writer, actionId, repository, updateId,
            ...(retentionOwner && !supervisor.children.has(retentionOwner) && { stoppedLaunchId: retentionOwner }) });
        } catch (error) { console.error('Prepare merged update', company.companyId, actionId, error); }
      }
      for (const pub of publications) {
        try {
          const { updateId, company } = pub.ticket;
          if (!selected(company.companyId, pub.ticket.consumption.actionId, updateId)) continue;
          const journal = await readJournal(instanceRoot);
          if (journal.updates.some(row => row.updateId === updateId) ||
              journal.rejected?.some(row => row.observation.updateId === updateId)) continue;
          const last = journal.updates.at(-1);
          if (last && (last.rollbackReason ? last.observation?.outcome !== 'rolledBack' : last.observation?.outcome !== 'healthy')) return;
          const { writer } = await ports.activation.readExecution(company, updateId);
          // An unavailable incumbent or a company on another build will be
          // reconsidered on registration or when the current selection settles.
          if (!supervisor.children.get(writer.engineLaunchId)?.connected ||
              await selectedDirectory(instanceRoot) !== versionDirectory(writer.build)) continue;
          const nextEngineLaunchId = randomUUID();
          const attempt = { ...pub, previousWriter: writer, nextEngineLaunchId };
          try {
            await prepare(updateId, writer, pub.candidate, nextEngineLaunchId);
            const status = await runTransition(() => development ? development.selectCandidate(runtime, attempt) : runtime.select(attempt));
            if (status.stage === 'healthy') supervisor.publish(status);
          } catch (error) {
            const state = await ports.activation.readExecution(company, updateId);
            if (state.writer.engineLaunchId !== nextEngineLaunchId) supervisor.children.get(nextEngineLaunchId)?.kill();
            const failure = isDeepStrictEqual(state.writer, writer) && supervisor.children.get(writer.engineLaunchId)?.connected
              ? await publicationFailure(pub.ticket, pub.candidate, error) : undefined;
            if (!failure) {
              onError(error);
              retryPublications();
              continue;
            }
            await runtime.rejectPublication(attempt, failure);
            supervisor.publish(await runtime.status(updateId));
          }
        } catch (error) { onError(error); }
      }
    }
  })().finally(() => { scanning = undefined; });
}
async function boot() {
  const recovering: WriterIdentity[] = [];
  const root = realpathSync(instanceRoot);
  const directory = join(root, await selectedDirectory(root));
  const snapshot = await inspect();
  const record = (await readJournal(instanceRoot)).updates.at(-1);
  const state = record && await ports.activation.readExecution(record.attempt.previousWriter.company, record.updateId);
  const resumeSelected = !record || !state || record.observation?.outcome === 'healthy' ||
    record.observation?.outcome === 'rolledBack' || isActivated(record.selection, state);
  // Each database retains its own acquired build and epoch, including when only
  // one of several companies has taken the instance's latest version.
  const groups = new Map<string, WriterIdentity[]>();
  if (resumeSelected || snapshot.initial.length) groups.set(directory, []);
  for (const writer of snapshot.writers) {
    if (!resumeSelected && writer.company.companyId === state?.writer.company.companyId) continue;
    const path = join(root, versionDirectory(writer.build));
    const group = groups.get(path) ?? [];
    group.push(writer);
    groups.set(path, group);
  }
  for (const [path, previous] of groups) {
    const id = randomUUID();
    const initial = path === directory ? snapshot.initial : [];
    let build: BuildRef;
    const observing = record && !record.rollbackReason && record.observation?.outcome !== 'healthy' &&
      path === join(root, versionDirectory(record.candidate));
    try {
      if (observing && versionRoot !== directory && path === directory) throw new Error('Fixed launcher fell back to the healthy supervisor');
      build = (observing ? await verifyBuild(record.candidate) : await manifestAt(path)).manifest.build;
      await launch(path, id, { build, previous, initial });
    } catch (error) {
      if (!observing) throw error;
      onError(error);
      continue; // observe() checks the offline candidate and rolls back using the healthy guardian.
    }
    if (path === directory && resumeSelected) supervisor.register(id);
    for (const company of [...previous, ...initial.map(company => ({ company, writerEpoch: 1 }))]) {
      const writer = { ...company, build, engineLaunchId: id };
      supervisor.registerCompany(writer.company.companyId, id);
      writers.set(writer.company.companyId, writer);
      recovering.push(writer);
    }
  }
  if (!resumeSelected && record && state) {
    const { previousWriter, nextBuild: build, nextEngineLaunchId: id, ticket } = record.attempt;
    // A rollback whose new preparation was never recorded goes through prepareHealthy itself.
    if (!record.rollbackReason || ticket || matchesAttempt(state.writer, record.attempt)) {
      const candidate = { company: previousWriter.company, build, engineLaunchId: id, writerEpoch: previousWriter.writerEpoch + 1 };
      try {
        await verifyBuild(build);
        await launch(join(root, versionDirectory(build)), id, { build, previous: [], candidate });
      } catch (error) { onError(error); } // An unavailable candidate is reconciled by advance().
    }
  }
  const resumed = await runTransition(() => runtime.resume());
  await reconnectHosts().catch(onError);
  for (const writer of recovering) if (writers.get(writer.company.companyId) === writer) await writerCall(writer, 'run');
  if (resumed.stage === 'healthy') supervisor.publish(await runtime.status());
  await scanPublications();
}
const stopListener = development && await development.serveStop(async () => {
  stoppingDevelopment = true;
  const owned = [...hosts.values()];
  for (const host of owned) host.closing = true;
  const errors: unknown[] = [];
  // Registration and tree startup publish the identities needed to reap detached children.
  try { await waitForDevStop(Promise.allSettled(owned.map(host => host.start)), 4000); }
  catch (error) { errors.push(error); }
  try {
    await development.stopTrees(async entry => {
      const host = hosts.get(entry.tree.launchId);
      return { execution: local, tree: host?.tree ?? entry.tree, async stopAndWait() {
        // Old, disconnected and incomplete launches are reconciled from the inventory after bootout.
        if (!host?.verified || !host.finish || !entry.proxy) return;
        if (entry.controlSocket !== join(sockets, entry.tree.launchId, 'control.sock')) throw new Error('INSTANCE_MISMATCH: control socket for ' + entry.tree.launchId);
        const snapshot = await readProcessSnapshot(versionRoot);
        const running = (original: ProcessIdentity) => {
          const live = snapshot.get(original.pid);
          return live && sameProcess(original, live);
        };
        if (!running(entry.proxy) || (entry.agent && !running(entry.agent))) return;
        const challenge: TreeChallenge = { kind: 'tree.challenge', tree: entry.tree, challenge: randomUUID(),
          header: { ...host.header, requestId: randomUUID() } };
        const reply = await waitForDevStop(challengeTree(entry.controlSocket, challenge), 4000);
        if (!verifyTreeIdentity(snapshot, recordedIdentity(entry), challenge, reply)) throw new Error('INSTANCE_MISMATCH: original tree ' + entry.tree.launchId);
        await waitForDevStop(host.finish(), 4000);
        await development.reapTree(entry, versionRoot);
      } };
    });
  } catch (error) { errors.push(error); }
  const retained: { process: ProcessIdentity }[] = [];
  for (const host of owned) {
    if (host.child instanceof RetainedHost) retained.push({ process: host.child.identity });
    else {
      try { host.child.kill?.('SIGKILL'); } catch (error) { errors.push(error); }
    }
  }
  try { await reapProcesses(versionRoot, retained); } catch (error) { errors.push(error); }
  reportErrors(errors);
}, () => { void supervisor.close(); }, versionRoot);
const choiceFile = development && join(instanceRoot, devCandidateFile);
if (choiceFile) watchFile(choiceFile, { persistent: false }, () => { void scanPublications().catch(onError); });
void boot().catch(onError).finally(supervisor.finishStartup);
await supervisor.exited;
await stopListener?.close();
if (choiceFile) unwatchFile(choiceFile);
// Detached hosts retain their checkpoints across guardian shutdown. Release the
// guardian's IPC handles even when a vendor round is still active.
for (const { child } of hosts.values()) {
  if (child.connected) child.disconnect();
  child.unref?.();
}
await control.terminate();
