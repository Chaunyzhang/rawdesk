import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { appendFileSync, existsSync, fstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ActionBinding, VendorInvocation } from '@rawdesk/contracts/approval';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { StreamACK, TreeChallenge, TreeIdentityReport, TreeInput, TreeOutput } from '@rawdesk/contracts/tree';
import type { ExecutionFrame, LiveExecution, SessionObservation } from '@rawdesk/contracts/harness';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { CheckpointFile } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import type { ClaudeToolAction } from '../../src/permission.js';
import { openAttachedPipe } from '../../src/reattach.js';
import { HostedSession, type HolderConfig } from '../../src/session.js';
import { claudeProtocol, HostedSessions, type SessionEndpoint } from '../../src/sessions.js';
import type { Request } from './sdk-capacity.js';
import { device, header, setup } from '../sessions/fixtures.js';

export type Work =
  | { kind: 'load'; bytes: number }
  | { kind: 'hook' | 'permission'; id: string }
  | { kind: 'continue' };

export type VendorRecord =
  | { kind: 'original' | 'continued'; sessionId: string; pipes: [string, string]; pid: number }
  | { kind: 'request'; id: string; startedMs: number }
  | { kind: 'reply'; id: string; receivedMs: number; receivedAtMs: number; decision: 'allow' | 'deny' };

export type HostCommand =
  | { method: 'bind'; name: string; identity: TreeIdentityReport; generation: number }
  | { method: 'work'; name: string; work: Work; target: VendorRoundRef }
  | { method: 'release' | 'status'; name: string }
  | { method: 'approve'; name: string; id: string };

type HostContext = {
  endpoint: SessionEndpoint;
  requests: Map<string, Pick<Request, 'deadlineAtMs' | 'target'>>;
  actions: Map<string, { request: VendorInvocation; approved: boolean }>;
  replyOwnerAsk(id: string, decision: 'allow' | 'deny'): Promise<void>;
  holder: HostedSession;
  connection: EngineConnection;
  generations: number;
  resultBytes: number;
  output?: VendorRoundRef;
};

async function challenge(directory: string, request: TreeChallenge): Promise<TreeIdentityReport> {
  const socket = createConnection(join(directory, 'control.sock'));
  socket.end(JSON.stringify(request) + '\n');
  let answer = '';
  for await (const chunk of socket) answer += chunk;
  return JSON.parse(answer);
}

function runFixtureHost(root: string, launch: string) {
  const sessions = new HostedSessions('driver', claudeDriverVersion, launch);
  const contexts = new Map<string, HostContext>();
  const challenges = new Map<string, PromiseWithResolvers<TreeIdentityReport>>();
  async function guardianChallenge(name: string, challenge: TreeChallenge) {
    const rpcId = randomUUID(), result = Promise.withResolvers<TreeIdentityReport>();
    challenges.set(rpcId, result);
    try { process.send!({ rpcId, name, challenge }); return await result.promise; }
    finally { challenges.delete(rpcId); }
  }
  async function run(command: HostCommand) {
    const { name } = command;
    const directory = join(root, name);
    const { tree, seat, round, open, workspace, permit } = setup(name, claudeDriverVersion);
    if (command.method === 'bind') {
      const { identity, generation } = command;
      // The supervisor fixture has already registered this kernel PID in host.sock.
      const store = await CheckpointFile.load(join(directory, 'checkpoint'), tree, 1);
      const pipe = await openAttachedPipe(directory, tree, id => header(id, generation));
      const write = async (frame: TreeInput) => {
        await pipe.write(frame);
        const row = JSON.parse(Buffer.from(frame.bytesBase64, 'base64').toString());
        if (row.type === 'control_response') {
          appendFileSync(join(directory, 'writers'), JSON.stringify({ id: row.response.request_id, pid: process.pid }) + '\n');
          process.send?.({ event: 'changed', name });
        }
      };
      const tracedPipe = { ...pipe, write };
      const cwd = await stat(directory, { bigint: true });
      const config: HolderConfig = {
        executable: process.execPath, configDir: directory, cwd: directory, environment: {}, model: 'model',
        systemPrompt: 'Task-34 fixture', tree, grantVersion: 1, driverVersion: claudeDriverVersion,
        accountRef: permit.binding.accountRef, accountConfigVersion: '1', settingsVersion: 'config',
        workspaceIdentity: { workspace, volumeId: String(cwd.dev), fileId: String(cwd.ino) },
      };
      const requests: HostContext['requests'] = new Map(), actions: HostContext['actions'] = new Map();
      const ownerAsks = new Map<string, Extract<SessionObservation, { kind: 'driver.approvalPending' }>>();
      const executions = new Map<string, LiveExecution>();
      const holder = new HostedSession(store, {
        proxy: { ...tracedPipe, launch: () => ({
          events: new EventEmitter(), output: pipe.output, killed: false, exitCode: null,
          kill: () => false, endInput: pipe.detach,
        }) },
        pipe: tracedPipe, modelUsageDifferences, bindWrapperDispatch: undefined,
        rawdeskMcpUrl: async () => 'http://127.0.0.1/fixture',
        registration: async () => ({ ...device, engineLaunchId: 'engine' }), resolve: async () => config,
        consumePermit: async () => 'consumed',
        async admit(action: ClaudeToolAction) {
          const { actionId, request, parameterDigest, tool } = action;
          const id = request.vendorRequestId;
          if (id.startsWith('load-')) return { kind: 'unlisted' };
          const info = requests.get(id) ?? {
            target: request.target,
            deadlineAtMs: Math.min(action.deadlineMs, Date.now() + (id.startsWith('expire-') ? 1_250 : 30_000)),
          };
          requests.set(id, info);
          process.send?.({ event: 'changed', name });
          const status = actions.get(id) ?? { request, approved: false };
          actions.set(id, status);
          const binding: ActionBinding = {
            actionId, request, parameterDigest, execution: device, expiresAtMs: info.deadlineAtMs!,
            scope: 'node', worldId: seat.role.worldId, scopeId: name, grantVersion: 1, ruleVersion: 1, operation: tool,
            target: { kind: 'object', objectId: 'fixture', version: '1' },
            originalAction: { round, scope: 'node', worldId: seat.role.worldId, scopeId: name, commandId: open.header.requestId, sourceId: 'source', causeId: 'source',
              holder: device, settingsVersion: config.settingsVersion, originalRef: 'raw/1' },
            mailbox: { role: seat.role, messageId: 'mail', conversationId: name },
          };
          const approvalId = 'approval/' + actionId;
          if (status.approved) return { kind: 'dispatch', dispatch: {
            binding, consumption: { consumptionId: 'consume/' + id, actionId, approvalId, decisionId: 'owner',
              consumedAtMs: Date.now(), commandId: 'owner-cmd', dispatchState: 'releasedUnconfirmed' },
          } };
          return { kind: 'card', card: { version: 1, action: { binding, coverage: action.coverage,
            bindingDigest: createHash('sha256').update(canonicalJson(binding)).digest('hex') },
          approval: { actionId, approvalId, itemId: 'card', state: 'pending' } } };
        },
      }, launch);
      const endpoint = await sessions.bind(store, seat, generation, claudeProtocol(holder), {
        issuedOpen: async id => id === open.header.requestId ?
          { ...open, kind: 'driver.openRoundV2', originalRequestId: id } : undefined,
        consumePermit: async () => 'consumed', execution: id => executions.get(id),
      }, generation === 1 ? undefined : {
        inventory: identity, header: header('recover'), processes: () => readProcessSnapshot(root),
        challenge: request => guardianChallenge(name, request), attach: verified => holder.reattach(verified, config, tracedPipe),
      });
      const ownerAskFile = (id: string) => join(directory, 'owner-ask-' + id + '.json');
      async function replyOwnerAsk(id: string, decision: 'allow' | 'deny') {
        const file = ownerAskFile(id);
        const fact = ownerAsks.get(id) ?? (existsSync(file)
          ? JSON.parse(readFileSync(file, 'utf8')) as Extract<SessionObservation, { kind: 'driver.approvalPending' }>
          : undefined);
        if (!fact) throw new Error('Missing pending ownerAsk: ' + id);
        ownerAsks.delete(id);
        if (existsSync(file)) unlinkSync(file);
        const frame: ExecutionFrame = {
          kind: 'harness.execute',
          header: header(randomUUID(), generation),
          originalRequestId: fact.vendorRequestId,
          parameterDigest: fact.parameterDigest,
          permit: store.snapshot().admission!.permit,
          session: { tree, driverLaunchId: launch, vendorInstanceId: seat.vendorInstanceId },
          target: fact.target,
          intent: { kind: 'permissionReply', actionId: 'owner-' + id, toolCallId: fact.toolCallId, decision, basis: 'ownerAnswer' },
        };
        executions.set(frame.header.requestId, { ...frame, permission: { basis: 'ownerAnswer', request: fact } });
        await endpoint.execute(connection, frame);
      }
      const connection: EngineConnection = {
        peer: device, local: device, engineLaunchId: 'engine', generation,
        async deliver(fact) {
          if (fact.kind === 'driver.checkpoint') return {};
          if (fact.kind === 'driver.approvalPending' && fact.ownerAsk) {
            ownerAsks.set(fact.vendorRequestId, fact);
            writeFileSync(ownerAskFile(fact.vendorRequestId), JSON.stringify(fact));
            if (fact.vendorRequestId.startsWith('load-')) queueMicrotask(() => void replyOwnerAsk(fact.vendorRequestId, 'allow'));
            else {
              requests.set(fact.vendorRequestId, { target: fact.target, deadlineAtMs: null });
              process.send?.({ event: 'changed', name });
            }
          }
          if (fact.kind === 'driver.vendorReply' && fact.outcome === 'timedOut') {
            appendFileSync(join(directory, 'expired'), fact.vendorRequestId + '\n');
            process.send?.({ event: 'changed', name });
          }
          if (fact.kind === 'driver.toolResult' && fact.toolCallId === 'load-result') {
            context.resultBytes = Buffer.byteLength(fact.body);
            process.send?.({ event: 'changed', name });
          }
          if (fact.kind === 'driver.activity' && fact.activity.kind === 'speech' && fact.body === 'continued on original session') {
            context.output = fact.target;
            process.send?.({ event: 'changed', name });
          }
        },
      };
      const context: HostContext = { endpoint, connection, requests, actions, replyOwnerAsk, holder, generations: generation, resultBytes: 0 };
      contexts.set(name, context);
      await endpoint.handshake(connection, { kind: 'driver.handshake', header: header(randomUUID(), generation), tree, challenge: randomUUID() });
      if (generation === 1) await endpoint.open(connection, open);
      return;
    }
    const context = contexts.get(name)!;
    const generation = context.generations;
    if (command.method === 'status') return {
      requests: Object.fromEntries(context.requests), resultBytes: context.resultBytes, output: context.output,
    };
    if (command.method === 'release') return context.endpoint.releaseAtSafePoint();
    if (command.method === 'approve') {
      const action = context.actions.get(command.id);
      if (!action) return context.replyOwnerAsk(command.id, 'allow');
      action.approved = true;
      context.endpoint.approvalChanged(context.connection, header(randomUUID(), generation), action.request);
      return;
    }
    assert.equal(command.method, 'work');
    const { target, work } = command as Extract<HostCommand, { method: 'work' }>;
    await context.holder.intervene(context.connection, header(randomUUID(), generation), target,
      [{ ...setup(name, claudeDriverVersion).mail, messageId: randomUUID(), body: JSON.stringify(work) }]);
  }

  process.on('message', (command: HostCommand & { rpcId: string; challengeReply?: TreeIdentityReport; challengeError?: string }) => {
    const response = challenges.get(command.rpcId);
    if (response) {
      if (command.challengeReply) response.resolve(command.challengeReply);
      else response.reject(Error(command.challengeError));
      return;
    }
    void run(command).then(value => process.send!({ rpcId: command.rpcId, value }),
      error => process.send!({ rpcId: command.rpcId, error: String(error.stack ?? error) }));
  });
}

function runFixtureVendor(directory: string) {
  const pending = new Map<string, { requestId: string; request: object; type: 'control_request' }>();
  const send = (body: object) => process.stdout.write(JSON.stringify(body) + '\n');
  const observe = (record: VendorRecord) => appendFileSync(join(directory, 'vendor'), JSON.stringify(record) + '\n');
  let callbackId: string, sessionId: string | undefined;
  function ask(id: string, kind: 'hook' | 'permission') {
    const tool_name = 'Read', tool_use_id = id + '/tool', tool_input = { file_path: 'fixture' };
    const request = kind === 'hook' ?
      { subtype: 'hook_callback', callback_id: callbackId, tool_use_id, input: { hook_event_name: 'PreToolUse',
        session_id: sessionId, cwd: directory, transcript_path: '', permission_mode: 'default', tool_name, tool_use_id, tool_input } } :
      { subtype: 'can_use_tool', tool_name, tool_use_id, input: tool_input };
    pending.set(id, { request, requestId: id, type: 'control_request' });
    observe({ kind: 'request', id, startedMs: controlClockMs() });
    send({ type: 'control_request', request_id: id, request });
  }
  const descriptor = (fd: number) => { const st = fstatSync(fd, { bigint: true }); return st.dev + '/' + st.ino; };
  const userQueue: string[] = [];
  function queuedBehindTool() { return [...pending.keys()].some(id => !id.startsWith('load-')); }
  function handle(line: string) {
    const msg = JSON.parse(line);
    if (msg.type === 'user' && queuedBehindTool()) {
      userQueue.push(line);
      return;
    }
    if (msg.type === 'control_request') {
      let response: object = {};
      if (msg.request.subtype === 'initialize') {
        callbackId = msg.request.hooks.PreToolUse[0].hookCallbackIds[0];
        response = { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [] };
      } else if (msg.request.subtype === 'mcp_set_servers') response = { added: ['rawdesk'], removed: [], errors: {} };
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response,
        ...(msg.request.subtype === 'initialize' && pending.size && { pending_permission_requests:
          [...pending.values()].map(({ requestId, ...original }) => ({ ...original, request_id: requestId })) }) } });
    } else if (msg.type === 'user') {
      if (!sessionId) {
        sessionId = msg.session_id as string;
        observe({ kind: 'original', sessionId, pipes: [descriptor(0), descriptor(1)], pid: process.pid });
        send({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: sessionId, model: 'model', tools: [], mcp_servers: [] });
        send({ ...msg, isReplay: true });
        return;
      }
      assert.equal(msg.session_id, sessionId);
      const batch = JSON.parse(msg.message.content.split('\n')[1]) as { body: string }[];
      const work: Work = JSON.parse(batch[0]!.body);
      send({ ...msg, isReplay: true });
      if (work.kind === 'load') {
        ask('load-hook', 'hook');
        send({ type: 'user', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, message: {
          role: 'user', content: [{ type: 'tool_result', tool_use_id: 'load-result', content: 'x'.repeat(work.bytes) }],
        } });
        ask('load-permission', 'permission');
      } else if (work.kind === 'continue') {
        observe({ kind: 'continued', sessionId, pipes: [descriptor(0), descriptor(1)], pid: process.pid });
        send({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
          user_message_uuid: msg.uuid, message: {
            id: randomUUID(), role: 'assistant', model: 'model', content: [{ type: 'text', text: 'continued on original session' }],
          } });
      } else ask(work.id, work.kind);
    } else if (msg.type === 'control_response') {
      const id = msg.response.request_id;
      assert.equal(msg.response.subtype, 'success');
      const answer = msg.response.response;
      const decision = (answer?.hookSpecificOutput?.permissionDecision ?? answer?.behavior) === 'deny' ? 'deny' : 'allow';
      if (!id.startsWith('load-') && decision === 'allow') appendFileSync(join(directory, 'execution-markers'), id + '\n');
      observe({ kind: 'reply', id, receivedMs: controlClockMs(), receivedAtMs: Date.now(), decision });
      pending.delete(id);
      while (userQueue.length && !queuedBehindTool()) handle(userQueue.shift()!);
    }
  }
  createInterface({ input: process.stdin }).on('line', handle);
}

// Keep the simulated vendor's OS pipes open across the two SDK hosts. Only
// this test's proxy endpoint is simulated; the host attaches and verifies it
// through the same protocol and kernel identity checks as the native endpoint.
async function runFixtureProxy(directory: string, root: string, name: string) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'vendor', directory], {
    cwd: directory, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: {},
  });
  const closed = once(child, 'close');
  const stop = async () => { child.kill(); await closed; process.exit(0); };
  process.once('SIGTERM', () => void stop());
  process.once('disconnect', () => void stop());
  await once(child, 'spawn');
  const processes = await readProcessSnapshot(root);
  const { tree, round } = setup(name, claudeDriverVersion);
  const agent = processes.get(child.pid!), proxy = processes.get(process.pid)!;
  assert.ok(agent && proxy);

  const frames: Pick<TreeOutput, 'sequence' | 'stream' | 'bytesBase64' | 'continued'>[] = [];
  let through = 0, generation = 1, subscriber: Socket | undefined;
  function emit(frame: typeof frames[number]) {
    subscriber?.write(JSON.stringify({ kind: 'tree.output', header: header('reading', generation), tree, ...frame }) + '\n');
  }
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (bytes: Buffer) => {
      const frame = { sequence: frames.length + 1, stream, bytesBase64: bytes.toString('base64'), continued: false };
      frames.push(frame);
      emit(frame);
    });
  }
  async function listen(file: string, receive: (socket: Socket, input: ReturnType<typeof createInterface>) => void) {
    const server = createServer(socket => {
      socket.on('error', () => socket.destroy());
      receive(socket, createInterface({ input: socket }));
    });
    server.listen(join(directory, file));
    await once(server, 'listening');
  }
  await listen('control.sock', (socket, input) => input.once('line', line => {
    const req: TreeChallenge = JSON.parse(line);
    const report: TreeIdentityReport = { kind: 'tree.identity', tree, activeRound: round, bootId: 'fixture', executableDigest: 'fixture',
      header: req.header, challenge: req.challenge, agent, proxy, fileDescriptorLimit: 256, unconfirmedBytes: 0, positions: [] };
    socket.end(JSON.stringify(report));
  }));
  await listen('host.sock', (socket, input) => input.once('line', line => {
    const req: { hostGeneration: number } = JSON.parse(line);
    assert.equal(req.hostGeneration, generation + 1);
    subscriber?.destroy();
    subscriber = undefined;
    generation = req.hostGeneration;
    socket.end('ok');
  }));
  await listen('output.sock', (socket, input) => input.once('line', line => {
    const req: TreeChallenge = JSON.parse(line);
    assert.equal(req.header.connectionGeneration, generation);
    subscriber = socket;
    for (const frame of frames.slice(through)) emit(frame);
    socket.once('close', () => { if (subscriber === socket) subscriber = undefined; });
  }));
  await listen('input-ack.sock', (_socket, input) => input.on('line', line => {
    const frame: StreamACK | TreeInput = JSON.parse(line);
    assert.equal(frame.header.connectionGeneration, generation);
    if (frame.kind === 'tree.stdin') child.stdin.write(Buffer.from(frame.bytesBase64, 'base64'));
    else through = Math.max(through, frame.position.contiguousThrough);
  }));
  await writeFile(join(directory, 'ready'), '');
}

if (import.meta.main) {
  const [kind, directory, launch, name] = process.argv.slice(2);
  if (kind === 'host') runFixtureHost(directory!, launch!);
  else if (kind === 'proxy') await runFixtureProxy(directory!, launch!, name!);
  else if (kind === 'vendor') runFixtureVendor(directory!);
  else throw new Error('Unknown fixture peer');
}
