import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { join, posix, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import type { ApprovalCard as WireApprovalCard, VendorInvocation } from '@rawdesk/contracts/approval';
import type { WorldAddress, InstanceAddress } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { localFailure, localIpcPath } from '@rawdesk/device-transport/local';
import {
  approvalCheckFailure, observeManagedTool, runManagedTool, type ManagedToolLedger, type ManagedToolSource,
  type ToolInvocation, type ToolObservation,
} from '@rawdesk/system-integrations/git/managed-tools';
import type { GhOutput } from '@rawdesk/system-integrations/git/merge';
import type { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { hookGate } from './hook-gate.js';
import type { DispatchHandler } from './host-dispatch.js';
import type { HostPeer, Host, HostMessageHandler } from './host-session.js';
import type { WriterCall } from './runtime/engine-control.js';
import type { startSupervisor } from './start.js';
import { fault } from '@rawdesk/diagnostics/log';

type ApprovalCard = WireApprovalCard;
export function isManagedToolCwd(value: unknown, platform: NodeJS.Platform = process.platform): value is string {
  return typeof value === 'string' && (platform === 'win32' ? win32 : posix).isAbsolute(value);
}
type Gate = Awaited<ReturnType<ManagedToolLedger['admit']>>;
type Dispatch = Extract<Gate, { kind: 'dispatch' }>['dispatch'];
type Hook = {
  binding: ManagedToolSource['binding'] & { request: VendorInvocation }; tool: string;
  input: Record<string, unknown>; cwd: string; coverage: ManagedToolSource['coverage']; generation: number;
  // A background subagent's call. It can outlive its round's terminal on the same seat.
  child?: true;
};

// A host serves every round of one seat: the same role, session and occupancy generation.
export function sameSeat(a: ManagedToolSource['round'], b: ManagedToolSource['round']) {
  return isDeepStrictEqual(a.role, b.role) && a.sessionId === b.sessionId && a.occupancyGeneration === b.occupancyGeneration;
}
interface ToolCall {
  host: Host; source: ManagedToolSource; invocation?: ToolInvocation; direct?: ToolInvocation;
  hook?: Hook; released: boolean; pinBase: boolean; changed: PromiseWithResolvers<void>;
  wrapper?: Socket; environment?: NodeJS.ProcessEnv; card?: ApprovalCard;
  ghObservation?: { pinBase: boolean; reuseUntil: number; value: Promise<ToolObservation> };
  readProbe?: Promise<boolean>;
  admission?: Promise<Gate>;
  permission?: { dispatch: Dispatch; observed: ToolObservation; phase: 'fresh' | 'checking' | 'claimed'; token?: string };
}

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

export function hostTools(deps: {
  sockets: string; hosts: Map<string, Host>; gitTools: Awaited<ReturnType<typeof resolveGitTools>>;
  writers: Map<string, WriterIdentity>; transfers: Map<string, PromiseWithResolvers<WriterIdentity>>;
  writerCall: WriterCall; local: InstanceAddress; supervisor: Awaited<ReturnType<typeof startSupervisor>>;
}) {
  const { sockets, hosts, gitTools, writers, transfers, writerCall, local, supervisor } = deps;
  const tools = toolSessions({ sockets, hosts, gitTools, async ledger(host, method, source, data) {
    const worldId = host.open.permit.binding.round.role.worldId;
    const writer = await (transfers.get(worldId)?.promise ?? writers.get(worldId));
    if (!writer) throw localFailure('HOST_OFFLINE');
    return writerCall(writer, 'managedTool', { source, method, ...data });
  } });
  const approval: DispatchHandler = async (request, socket, engineLaunchId) => {
    const { world } = request;
    if (supervisor.endpointFor(world.worldId)?.engineLaunchId !== engineLaunchId ||
        world.deviceId !== local.deviceId || world.instanceId !== local.instanceId) throw localFailure('ACCESS_DENIED');
    try {
      const value = await tools.observe(world, request);
      socket.end(JSON.stringify({ value }) + '\n');
    } catch (error) {
      socket.end(JSON.stringify({ error: approvalCheckFailure(error, randomUUID()) }) + '\n');
    }
  };
  return { ...tools, approval };
}

export function toolSessions({ sockets, hosts, gitTools, ledger, signalFor }: {
  sockets: string; hosts: Map<string, Host>; gitTools: Awaited<ReturnType<typeof resolveGitTools>> | (() => ReturnType<typeof resolveGitTools>);
  ledger(host: Host, method: string, source: ManagedToolSource, data: object): Promise<unknown>;
  signalFor?(host: Host): AbortSignal;
}) {
  const toolCalls = new Map<string, ToolCall>();
  function forgetTool(call: ToolCall) {
    if (toolCalls.get(call.source.binding.actionId) !== call) return;
    toolCalls.delete(call.source.binding.actionId);
    delete call.environment;
    wakeTool(call);
    if ((call.direct || !call.released) && call.permission && call.permission.phase !== 'claimed') {
      return unusedDispatch(call, call.permission.dispatch).catch(error => fault(error, { segment: 'close-unused-dispatch' }));
    } else if (call.card?.approval.state === 'pending') {
      return ledgerCall(call, 'closed', call.source).catch(error => fault(error, { segment: 'close-approval', callId: call.source.binding.actionId }));
    }
  }
  function unusedDispatch(call: ToolCall, dispatch: Dispatch) {
    const result = { actionId: dispatch.binding.actionId, consumptionId: dispatch.consumption.consumptionId,
      state: 'notApplied', reason: '原调用已结束，本次放行未被使用。' };
    return ledgerCall(call, 'record', call.source, { result });
  }
  function closeToolReports(host: Host, report: Record<string, any>) {
    const closing: Promise<unknown>[] = [];
    for (const call of toolCalls.values()) {
      if (call.host !== host || !isDeepStrictEqual(report.target?.round, call.source.round)) continue;
      const request = call.source.binding.request;
      // A call registered as its round's own became its background subagent's before that round's terminal (6.6).
      if (report.kind === 'driver.subagent' && report.event === 'approvalPending' && call.hook && request.kind === 'vendor' &&
          report.requestId === request.vendorRequestId) call.hook.child = true;
      // A background Bash may report its tool result before the wrapper has started.
      // The same holds for the reply that closes a subagent's allowed callback.
      if ((report.kind === 'driver.toolResult' || (report.kind === 'driver.vendorReply' && report.outcome === 'acknowledged')) &&
          call.direct && call.permission && call.permission.phase !== 'claimed') continue;
      // The round's end does not end its background subagent's call.
      if (report.kind === 'driver.terminal' && call.hook?.child) continue;
      if (report.kind === 'driver.terminal' || (request.kind === 'vendor' &&
          ((report.kind === 'driver.toolResult' && report.toolCallId === request.toolCallId) ||
           (report.kind === 'driver.vendorReply' && report.vendorRequestId === request.vendorRequestId)))) {
        const pending = forgetTool(call);
        if (pending) closing.push(pending);
      }
    }
    return Promise.all(closing);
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
    const moved = () => answer.reject(localFailure('HOST_OFFLINE'));
    const signal = signalFor?.(call.host);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', exited, { once: true });
    host.on('message', received);
    host.once('exit', exited).once('carrierChanged', moved).once('disconnect', exited);
    try {
      host.send({ method: 'probeTool', id, header: hostHeader(call.host), request: call.hook.binding.request,
        pending: !call.released }, error => { if (error) answer.reject(error); });
      return await answer.promise;
    } finally { signal?.removeEventListener('abort', exited); host.off('message', received); host.off('exit', exited).off('carrierChanged', moved).off('disconnect', exited); }
  }
  const prReadIntervalMs = 10_000;
  function observeInvocation(call: ToolCall, invocation: ToolInvocation, pinBase: boolean, preview: boolean) {
    const previous = call.ghObservation;
    if (preview && call.source.observed.target.kind === 'pullRequestMerge' &&
        previous?.pinBase === pinBase && performance.now() < previous.reuseUntil) return previous.value;
    const value = Promise.resolve(typeof gitTools === 'function' ? gitTools() : gitTools).then(tools =>
      observeManagedTool(tools, invocation, call.environment ?? call.host.environment, pinBase));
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
    if (signalFor?.(call.host).aborted || hosts.get(call.host.tree.launchId) !== call.host || !call.host.child.connected ||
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
    return await ledger(call.host, method, source, data) as T;
  }
  async function hookAdmission(host: Host, hook: Hook): Promise<Gate> {
    const { binding, tool, input, cwd, coverage } = hook;
    // A subagent's call keeps its own round after the host opened the next one. The engine
    // still checks the original round, the subagent and the tree.
    const round = binding.request.target?.round;
    if (!host.verified || hook.generation !== host.generation || !round || !sameSeat(round, host.open.permit.binding.round))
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
    // The host asks again for the same call as its background subagent's (6.6).
    if (hook.child && call.hook && !call.hook.child) call.hook.child = true;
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
      if (gate.kind === 'denied') {
        // A refused call never reports a tool result.
        void forgetTool(call);
        return gate;
      }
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

  async function bindDispatch(host: Host, params: Record<string, unknown>) {
    const call = toolCalls.get(String(params.actionId));
    // This reply is between the original host and its supervisor. A new writer
    // generation may already be live while the original host's bind is in flight.
    if (call?.host !== host || !call.permission ||
        call.permission.dispatch.consumption.consumptionId !== params.consumptionId) throw localFailure('WRITE_CONFLICT');
    if (signalFor) {
      try {
        const signal = signalFor(host);
        signal.throwIfAborted();
        const fresh = await currentSource(call);
        if (call.released || !fresh || !isDeepStrictEqual(fresh.observed, call.permission.observed) ||
            (await ledgerCall<{ reason?: string }>(call, 'checkRelease', call.source)).reason ||
            Date.now() >= call.permission.dispatch.binding.expiresAtMs || !toolCalls.has(call.source.binding.actionId))
          throw localFailure('WRITE_CONFLICT');
        signal.throwIfAborted();
        if (call.released || toolCalls.get(call.source.binding.actionId) !== call) throw localFailure('WRITE_CONFLICT');
      } catch (error) {
        if (!call.released) await forgetTool(call);
        throw error;
      }
    }
    if (call.released) return call.permission.token;
    call.released = true;
    if (call.direct) return call.permission.token = randomBytes(16).toString('hex');
  }

  function approvalChange(world: WorldAddress, actionId?: string, pinBase?: boolean) {
    for (const call of toolCalls.values()) {
      if (!sameWorld(call.source.round.role, world) || (actionId && actionId !== call.source.binding.actionId)) continue;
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
        !isManagedToolCwd(cwd) ||
        !environment || typeof environment !== 'object' || Array.isArray(environment) ||
        !Object.values(environment).every(value => typeof value === 'string'))
      throw localFailure('ACCESS_DENIED');
    const programs = typeof gitTools === 'function' ? await gitTools() : gitTools;
    signalFor?.(host).throwIfAborted();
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
        expiresAtMs: Number.MAX_SAFE_INTEGER };
      const observed = await observeManagedTool(programs, invocation, environment);
      signalFor?.(host).throwIfAborted();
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
    const bound = signalFor ? AbortSignal.any([disconnected.signal, signalFor(host)]) : disconnected.signal;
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
        if (gate.kind === 'denied') {
          // The subagent stopped or its seat changed after the hook was allowed. Close the consumed
          // approval as not applied, so neither the approval nor this call stays open.
          const permission = original.permission;
          if (permission && permission.phase === 'fresh') {
            await ledger.record({ actionId: id, consumptionId: permission.dispatch.consumption.consumptionId,
              state: 'notApplied', reason: '原工具请求已关闭。' });
            permission.phase = 'claimed';
          }
          void forgetTool(original);
          return gate;
        }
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
      const reply = await runManagedTool({ tools: programs, environment, mergeEnvironment: host.environment, ledger,
        wrapper: { closed: bound, ...(signalFor && { async beforeMergeRead(card: ApprovalCard) {
          await ledgerCall(original, 'mergeRead', original.source, { consumptionId: card.consumption!.consumptionId });
          bound.throwIfAborted();
        }, async beforeEffect() {
          if (socket.destroyed || toolCalls.get(id) !== original) throw localFailure('WRITE_CONFLICT');
          const source = await currentSource(original);
          if (!source || (await ledgerCall<{ reason?: string }>(original, 'checkRelease', source)).reason)
            throw localFailure('WRITE_CONFLICT');
          bound.throwIfAborted();
        } }), ghOutput(output) { ghOutput = output; }, async stdio() {
          socket.write(JSON.stringify({ stdio: true }) + '\n');
          const next = await input.next();
          const io = !next.done && JSON.parse(next.value).io;
          if (typeof io !== 'string' || !/^[0-9a-f-]{36}$/.test(io)) throw localFailure('EFFECT_UNKNOWN');
          for (let i = 0; i < 3; i++) {
            const stream = createConnection({ path: localIpcPath(sockets, io + '.io'), allowHalfOpen: true });
            stream.on('error', () => stream.destroy());
            streams.push(stream);
            await once(stream, 'connect');
          }
          bound.throwIfAborted();
          return [streams[0]!, streams[1]!, streams[2]!];
        } },
        async waitForDecision(card) {
          let timer: NodeJS.Timeout | undefined;
          const deadlineMs = card.action.binding.expiresAtMs;
          const expiry = deadlineMs < Number.MAX_SAFE_INTEGER ? new Promise<void>(done => {
            const arm = () => {
              const remaining = deadlineMs - Date.now();
              if (remaining > 0) timer = setTimeout(arm, Math.min(2_147_483_647, remaining)).unref();
              else done();
            };
            arm();
          }) : undefined;
          try {
            while (Date.now() < deadlineMs && !socket.destroyed && toolCalls.get(id) === original) {
              await Promise.race(expiry ? [changed, closed.promise, expiry] : [changed, closed.promise]);
              changed = original.changed.promise;
              if (socket.destroyed || Date.now() >= deadlineMs) break;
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

  async function permission(current: Host, message: Parameters<HostMessageHandler>[1]) {
    const host = current.child;
    try {
      const result = message.method === 'permission' ? await hookAdmission(current, message.params as unknown as Hook)
        : await bindDispatch(current, message.params);
      if (host.connected) host.send({ id: message.id, result });
    } catch (error) {
      const code = (error as { error?: { code?: unknown } })?.error?.code;
      if (host.connected) host.send({ id: message.id, error: typeof code === 'string' ? code : String(error) });
    }
  };
  const handle: HostMessageHandler = ({ current }, message) => permission(current, message);
  const messages: Record<string, HostMessageHandler> = { permission: handle, bindDispatch: handle };
  return {
    messages, permission, closeToolReports, serveTool,
    async observe(world: WorldAddress, request: { actionId?: string; pinBase?: boolean; changed?: boolean; cached?: boolean; preview?: boolean }) {
      const { actionId, changed, pinBase, cached, preview } = request;
      if (changed) { approvalChange(world, actionId, pinBase); return; }
      const call = actionId && toolCalls.get(actionId);
      if (!call || !sameWorld(call.source.round.role, world)) return null;
      return currentSource(call, pinBase || call.pinBase, cached ? 'last' : preview ? 'read' : 'fresh');
    },
    adopt(previous: Host, current: Host) {
      for (const call of toolCalls.values()) if (call.host === previous) call.host = current;
    },
    forgetHost(host: HostPeer) {
      return Promise.all([...toolCalls.values()].filter(call => call.host.child === host).map(forgetTool));
    },
  };
}
