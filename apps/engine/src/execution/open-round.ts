import type { LaunchToolServer } from '@rawdesk/contracts/tool-servers';
import type { RoleSkillEntry } from './round-preparation.js';
import { sessionWorkspaceAuthority } from '../mcp/peer-rpc.js';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { deliveryTiming } from '@rawdesk/diagnostics/delivery-timing';
import { drivePeerRound } from './prepare-round.js';
import type { PeerExecutionPort } from './peer-placement.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { unwatchFile, watchFile } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BroadcastChannel } from 'node:worker_threads';
import {
  archiveBinding, archiveSealedSegments, registerSegment, type ArchivedSegment, type SealedSegment,
} from '@rawdesk/artifact-store/raw-segments';
import { issueSessionToken, registerSessionToken, revokeSessionTokens, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { HostOpen } from '@rawdesk/contracts/harness';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { MCPRequest, StreamACK, StreamPosition, TreeChallenge } from '@rawdesk/contracts/tree';
import { connectWithSignal, socketDirectory, localIpcPath } from '@rawdesk/device-transport/local';
import type { createSessionIdentity } from '../mcp/identity.js';
import { createSessionServer, type createSessionTools } from '../mcp/server.js';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import type { worldAccountProbes } from './account-probes.js';
import { holder, broker } from './broker.js';
import { dispatchWake, markUnconfirmed, prepareDispatch } from './dispatch.js';
import { handOverAttempt, type ReleaseTreePort } from './hand-over.js';
import { ingestInterventionReport } from './intervene.js';
import { InvalidDriverReport } from './ingest.js';
import { type IdleRound, prepareRound } from './prepare-round.js';
import { prepareAdoption } from './vendor-turn.js';
import type { LiveControl, roundControls } from './round-control.js';
import { requireRoundHandshake, type RoundMessageContext, type RoundMessageHandler } from './round-messages.js';
import { attemptRef, put, type prepareMailWake, type MailIntent, type WakeRequest } from './wake.js';
import { releaseExitedResources } from './subagent-reports.js';

type HostLaunch = { executable: string; configDir: string; accountRef: string; accountConfigVersion: string; model: string;
  reasoningEffort?: string; permissionMode?: string; account?: unknown; driverVersion?: string; sharedRoot?: string;
  officialDefaultModel?: boolean; authMode?: string };

// The launch settings the driver host receives with the open. Credentials are not here: they follow the open
// after the grants are checked, and the role's MCP servers name them by variable.
export function hostConfig(config: HostLaunch, settingsVersion: string, systemPrompt: string | undefined,
  { skills, toolServers }: { skills?: readonly RoleSkillEntry[]; toolServers?: readonly LaunchToolServer[] } = {}) {
  return {
    executable: config.executable, configDir: config.configDir, accountRef: config.accountRef,
    accountConfigVersion: config.accountConfigVersion, model: config.model, settingsVersion,
    ...(config.reasoningEffort && { reasoningEffort: config.reasoningEffort }),
    ...(config.permissionMode && { permissionMode: config.permissionMode }),
    ...(config.account !== undefined && { account: config.account, driverVersion: config.driverVersion, sharedRoot: config.sharedRoot,
      officialDefaultModel: config.officialDefaultModel }),
    systemPrompt, ...(config.authMode && { authMode: config.authMode }),
    ...(skills?.length && { skills }), ...(toolServers?.length && { toolServers }),
  };
}

export function forgetWaitTree(idle: Map<string, IdleRound>, roleId: string, launchId: string) {
  if (idle.get(roleId)?.tree.launchId === launchId) idle.delete(roleId);
}

export async function waitForRawAck(consumer: Socket, ack: StreamACK) {
  const receipt = async () => {
    const lines = createInterface({ input: consumer });
    const close = () => lines.close();
    consumer.once('close', close);
    try {
      for await (const line of lines) {
        if (!isDeepStrictEqual(JSON.parse(line), ack)) throw Error('Mismatched raw output ACK receipt');
        return;
      }
    } finally { consumer.off('close', close); lines.close(); }
    throw Error('Proxy did not return raw output ACK receipt');
  };
  const failure = Promise.withResolvers<never>();
  consumer.on('error', failure.reject);
  try {
    const applied = receipt();
    consumer.end(JSON.stringify(ack) + '\n');
    await Promise.race([applied, failure.promise]);
  } finally { consumer.off('error', failure.reject); }
}

export async function wake(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; commit: Commit; state: WriterState;
  idle: Map<string, IdleRound>; sockets: Set<Socket>; liveControls: Map<string, LiveControl>;
  tools: ReturnType<typeof createSessionTools>; sessions: ReturnType<typeof createSessionIdentity>;
  committed: BroadcastChannel; controlForRound: ReturnType<typeof roundControls>; schedule(): void;
  releaseTree?: ReleaseTreePort;
  peer?: PeerExecutionPort; probes: ReturnType<typeof worldAccountProbes>; prepareWake: typeof prepareMailWake; messages: ReadonlyMap<string, RoundMessageHandler>;
}, role: RoleAddress, unsent?: MailIntent, occurrence?: Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>) {
  const { options, world, db, commit, state, idle, sockets, liveControls, tools, sessions, committed, controlForRound, schedule } = deps;
  const root = options.endpoint.instanceRoot;
  if (!state.active || state.closing || state.relinquished) return;
  const timing = deliveryTiming(root);
  const startedAt = timing && controlClockMs();
  const remote = await drivePeerRound(deps, role, unsent, occurrence);
  if (remote !== 'local') return remote === 'retry' ? remote : undefined;
  const pending = deps.probes.pending(role.roleId);
  if (pending) await pending;
  if (!state.active || state.closing || state.relinquished) return;
  let probe: Parameters<typeof deps.probes.recover> | undefined;
  function prepare(input?: MailIntent) {
    return commit('execution.prepare', tx => {
      const withinWriter: Commit = (_method, decide) => decide(tx);
      // A turn the CLI started on its own goes before this role's next input. Its intent is resent as recorded.
      const adoption = input?.vendorTurn || (!input && !occurrence) ? prepareAdoption(deps, tx, role, input) : undefined;
      // The scheduler sends the decline the step recorded. The role's own input still opens as usual.
      if (adoption === 'declined') setImmediate(schedule);
      const plan = typeof adoption === 'object' ? adoption : input?.vendorTurn ? undefined
        : prepareRound({ ...deps, commit: withinWriter, recheck: (...args) => { probe = args; } }, role, input, occurrence);
      if (!plan) return;
      const link = { local: options.instance, peer: options.instance, engineLaunchId: options.launch,
        connectionGeneration: (plan.reuse?.generation ?? 0) + 1 };
      const dispatch = prepareDispatch(tx, plan.intent, link, options.buildId);
      return dispatch && { ...plan, link, dispatch };
    });
  }
  let prepared = prepare(unsent);
  if (!prepared && probe) {
    const resumed = await deps.probes.recover(...probe);
    if (resumed && state.active && !state.closing && !state.relinquished) prepared = prepare(resumed);
  }
  if (!prepared) return;
  const committedAt = timing && controlClockMs();
  const { intent, request, credentials, configuration, reuse, systemPrompt, skills, config, budget, link, dispatch } = prepared;
  // A vendor turn reuses a running tree, so it connects no servers of its own.
  const toolServers = 'toolServers' in prepared ? prepared.toolServers : undefined;
  const { previous } = prepared;
  const id = intent.round.attemptId;
  const mark = (stage: string, at?: number) => timing?.(world.worldId, intent.messageIds, stage, at, id);
  mark('openStarted', startedAt);
  mark('budgetReserved', committedAt);
  mark('dispatchCommitted', committedAt);
  const tokenBinding = { role, execution: intent.execution, ...prepared.scope,
    occupancyGeneration: intent.round.occupancyGeneration, sessionId: intent.round.sessionId, tree: intent.tree };
  const open = async (frame: HostOpen, challenge: TreeChallenge) => {
    // Only the attempt that committed takeOpen can retire the prior tree or issue the new token.
    if (previous && !isDeepStrictEqual(previous.tree, intent.tree)) {
      await holder(options, 'releaseTree', { role, occupancyGeneration: previous.occupancyGeneration, tree: previous.tree });
      const retiredTokens = commit('session.retireTree', tx => {
        const previousSessionId = (db.prepare(`SELECT value_json ->> '$.sessionId' AS sessionId FROM current_rows
          WHERE domain='session.token' AND value_json ->> '$.tree.launchId'=? LIMIT 1`)
          .get(previous.tree.launchId) as { sessionId?: string } | undefined)?.sessionId ?? intent.round.sessionId;
        releaseExitedResources(db, tx, previousSessionId, previous.tree, 'tree/' + previous.tree.launchId);
        const tokens = db.prepare(`SELECT id FROM current_rows WHERE domain='session.token'
          AND value_json ->> '$.tree.launchId'=? AND value_json ->> '$.revoked'=0`)
          .all(previous.tree.launchId);
        if (tokens.length) tx.apply(revokeSessionTokens(tx, tokens.map(token => String(token.id))));
        return tokens.map(token => String(token.id));
      });
      for (const digest of retiredTokens) tools.forgetSession(digest);
    }
    idle.delete(role.roleId);
    const cliSecret = reuse?.cliSecret ?? commit('session.issue', tx => {
      const issued = issueSessionToken(tokenBinding);
      tx.apply(issued.changes);
      return issued.secret;
    });
    mark(reuse ? 'sessionReused' : 'sessionIssued');
    const socket = createConnection(localIpcPath(socketDirectory(options.endpoint), 'dispatch-' + options.launch + '.sock'));
    sockets.add(socket);
    const treeSockets = join(socketDirectory(options.endpoint), intent.tree.launchId);
    const spool = join(root, 'trees', intent.tree.launchId, 'spool');
    const positionFile = join(spool, 'position.json');
    let watching = false;
    const changed = () => { void queueArchive(false); };
    function stopWatching() {
      if (watching) unwatchFile(positionFile, changed);
      watching = false;
    }
    let through = reuse?.through ?? 0;
    const proxyHeader = reuse?.proxyHeader ?? challenge.header;
    let archiving = Promise.resolve();
    let archiveFailed = false;
    let scanQueued = false;
    function original<T>(action: string, value: unknown) {
      return broker<T>(options, { original: { tree: intent.tree, action, value } });
    }
    function archiveSegment(segment: ArchivedSegment) {
      return state.relinquished ? original<StreamPosition>('archive', segment)
        : Promise.resolve(commit('execution.archive', tx => registerSegment(tx, segment)));
    }
    async function acknowledge(ack: StreamACK) {
      const consumer = createConnection(localIpcPath(treeSockets, ack.position.consumer + '.sock'));
      sockets.add(consumer);
      try {
        await waitForRawAck(consumer, ack);
      } finally { sockets.delete(consumer); consumer.destroy(); }
    }
    async function rawBoundary(sealTail: boolean, signal?: AbortSignal) {
      if (state.closing) throw new Error('World writer closing');
      const boundary = connectWithSignal({ path: localIpcPath(treeSockets, 'seal.sock') }, signal);
      sockets.add(boundary);
      let data = '';
      try {
        boundary.end(JSON.stringify({ tree: intent.tree, seal: sealTail,
          header: { ...proxyHeader, requestId: randomUUID() } }) + '\n');
        for await (const chunk of boundary) data += chunk.toString();
      } finally { sockets.delete(boundary); boundary.destroy(); }
      const snapshot: { tree: HostOpen['tree']; positions: StreamPosition[];
        segments: { first: number; last: number }[] } = JSON.parse(data);
      if (!isDeepStrictEqual(snapshot.tree, intent.tree)) throw new Error('Archive tree mismatch');
      return snapshot;
    }
    async function archive(sealTail: boolean) {
      let snapshot = await rawBoundary(sealTail);
      for (;;) {
        const gap = Math.min(...snapshot.positions.filter(p => p.stream === 'rawOutput')
          .flatMap(p => p.gaps.filter(g => g.last > through).map(g => g.first)));
        async function* segments(): AsyncGenerator<SealedSegment> {
          for (const { first, last } of snapshot.segments) {
            if (last <= through) continue;
            if (first !== through + 1 || last >= gap) throw new Error('Noncontiguous raw output');
            yield { first, last, sourceFile: join(spool, first.toString(16).padStart(16, '0') + '.seg'),
              ...archiveBinding(frame.permit.binding, intent.tree), stream: 'rawOutput' };
          }
        }
        if (!snapshot.segments.some(segment => segment.last > through)) {
          if (Number.isFinite(gap)) throw new Error('Missing raw output at ' + gap);
          break;
        }
        await archiveSealedSegments(join(root, 'archive'), segments(), {
          header: () => ({ ...proxyHeader, requestId: randomUUID() }),
          commit: archiveSegment,
          async acknowledge(ack) {
            // The engine now has its own durable world-side copy and range registration.
            await Promise.all([
              acknowledge(ack),
              acknowledge({ ...ack, position: { ...ack.position, consumer: 'engine' } }),
            ]);
            through = ack.position.contiguousThrough;
          },
        });
        if (Number.isFinite(gap)) throw new Error('Missing raw output at ' + gap);
        if (sealTail || !watching) break; // Yield to the terminal's frozen boundary.
        // A resumed pipe can seal more ranges during registration. Follow that
        // backlog even when the vendor never writes another byte.
        snapshot = await rawBoundary(false);
      }
      if (sealTail && through > 0) {
        const { positions } = await rawBoundary(false);
        if (!['archive', 'engine'].every(consumer => positions.some(p => p.consumer === consumer &&
          p.stream === 'rawOutput' && p.contiguousThrough >= through))) throw new Error('Unconfirmed raw output ACK');
      }
    }
    function queueArchive(sealTail: boolean) {
      // A blocked reader needs only the next snapshot of all sealed segments.
      if (!sealTail && scanQueued) return archiving;
      if (!sealTail) scanQueued = true;
      archiving = archiving.then(() => {
        if (!sealTail) scanQueued = false;
        return archive(sealTail);
      });
      // Terminal settlement joins the sealed archive. Ordinary control and
      // protocol reports can continue while a durable reader is behind.
      void archiving.catch(error => {
        if (!archiveFailed && !state.closing) console.error('Raw archive', intent.tree.launchId, 'after', through, error);
        archiveFailed = true; socket.destroy();
      });
      return archiving;
    }
    async function publishEndpoint() {
      const attach = async (name: string) => {
        const peer = createConnection(localIpcPath(treeSockets, name));
        sockets.add(peer);
        peer.once('close', () => sockets.delete(peer));
        await once(peer, 'connect');
        const lines = createInterface({ input: peer });
        peer.once('close', () => lines.close());
        return { peer, lines: lines[Symbol.asyncIterator]() };
      };
      const engine = await attach('m-engine.sock');
      const first = await engine.lines.next();
      if (first.done) throw new InvalidDriverReport('Tree proxy closed before MCP registration');
      const url = new URL(first.value);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname))
        throw new InvalidDriverReport('Invalid tree MCP address');
      const digest = sessionDigest(url.pathname.slice(1));
      const archive = await attach('m-archive.sock');
      commit('session.registerMcp', tx => tx.apply(registerSessionToken(tokenBinding, digest)));
      const server = createSessionServer(tools, sessions, link, sessionWorkspaceAuthority(commit));
      function ack(consumer: 'engine' | 'archive', sequence: number): StreamACK {
        return { kind: 'tree.ack', tree: intent.tree, header: { ...proxyHeader, requestId: randomUUID() },
          position: { consumer, stream: 'mcpRequest', contiguousThrough: sequence, gaps: [] } };
      }
      async function forward() {
        for await (const line of engine.lines) {
          const request: MCPRequest = JSON.parse(line);
          const session = isDeepStrictEqual(request.tree, intent.tree) ? sessions.authenticate(digest, link.peer) : undefined;
          const reply = state.relinquished
            ? await original<Awaited<ReturnType<typeof server.forward>>>('mcp', { request, digest, link })
            : await server.forward(request, session);
          engine.peer.write(JSON.stringify(reply) + '\n' + JSON.stringify(ack('engine', request.sequence)) + '\n');
        }
      }
      async function* segments(): AsyncGenerator<SealedSegment> {
        for await (const line of archive.lines) {
          const sequence = Number(line);
          if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid MCP archive sequence');
          const active = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.tree.launchId'=? ORDER BY commit_sequence DESC LIMIT 1")
            .get(intent.tree.launchId);
          const binding = active ? (JSON.parse(String(active.value_json)) as RoundAttempt).binding : frame.permit.binding;
          yield { first: sequence, last: sequence, stream: 'mcpRequest', ...archiveBinding(binding, intent.tree),
            sourceFile: join(spool, 'mcp', sequence.toString(16).padStart(16, '0') + '.seg') };
        }
      }
      const archived = archiveSealedSegments(join(root, 'archive'), segments(), {
        header: () => ({ ...proxyHeader, requestId: randomUUID() }),
        commit: archiveSegment,
        acknowledge: async frame => { archive.peer.write(JSON.stringify(frame) + '\n'); },
      });
      void Promise.all([forward(), archived]).catch(error => {
        engine.peer.destroy();
        archive.peer.destroy();
        if (!state.closing) {
          console.error('Tree MCP channel', intent.tree.launchId, error.message);
          socket.destroy();
        }
      });
      return url.href;
    }
    const controls = controlForRound(intent.round, intent.tree, link);
    const context: RoundMessageContext = {
      frame, challenge, state, handshaken: false, terminalHandled: false,
      intent, role, link, budget, commit, credentials, cliSecret, world, root, db, committed, liveControls, controls,
      observeAccount: deps.probes.observe, publishEndpoint: () => reuse ? undefined : publishEndpoint(),
      startWatching() {
        if (!watching) {
          watchFile(positionFile, { interval: 250 }, changed);
          watching = true;
          void queueArchive(false);
        }
      },
      sealArchive() { stopWatching(); return queueArchive(true); },
      schedule: () => setImmediate(schedule),
      finishRound() {
        idle.set(role.roleId, { tree: intent.tree, generation: link.connectionGeneration, proxyHeader, configuration,
          ...(systemPrompt !== undefined && { systemPrompt }), ...(skills?.length && { skills }), through, cliSecret, occupancyGeneration: intent.round.occupancyGeneration });
        setImmediate(schedule);
      },
    };
    let openError: unknown;
    try {
      const lines = createInterface({ input: socket });
      socket.once('close', () => lines.close());
      await once(socket, 'connect');
      const connectedAt = timing && controlClockMs();
      const packet = JSON.stringify({
        token: process.env.RAWDESK_EXECUTION_LINK, ...(intent.resume && { resume: intent.resume }),
        ...(occurrence?.generation && { wakeGeneration: occurrence.generation }), open: frame, challenge, enginePid: process.pid, credentialNames: credentials,
        config: hostConfig(config, frame.permit.binding.settingsVersion, systemPrompt, { ...(skills && { skills }), ...(toolServers && { toolServers }) }),
      }) + '\n';
      const sentAt = timing && controlClockMs();
      socket.write(packet);
      mark('socketConnected', connectedAt);
      mark('dispatched', sentAt);
      for await (const line of lines) {
        if (archiveFailed) break;
        let message;
        try { message = JSON.parse(line); }
        catch { throw new InvalidDriverReport('Driver sent an invalid JSON line'); }
        if (!message || typeof message !== 'object') throw new InvalidDriverReport('Invalid driver frame');
        if (message.method === 'unconfirmed' && message.params?.wakeDeferred && occurrence && !context.handshaken) {
          if (state.closing || state.relinquished) return;
          commit('execution.deferWake', tx => {
            ingestInterventionReport(db, tx, budget, link, intent.tree, { kind: 'driver.openRejected', dispatch: 'notSent', permitId: frame.permit.permitId,
              attemptId: id, header: { ...frame.header, sender: link.peer, receiver: link.local },
              error: { code: 'WRITE_CONFLICT', retry: 'sameCommand', location: 'wakeGeneration', correlationId: frame.header.requestId } });
            if (!reuse) tx.apply(revokeSessionTokens(tx, [sessionDigest(cliSecret)], intent.round.sessionId));
          });
          if (!reuse) tools.forgetSession(sessionDigest(cliSecret));
          if (reuse) idle.set(role.roleId, reuse);
          setImmediate(schedule);
          return;
        }
        const handle = deps.messages.get(message.method);
        if (!handle) {
          requireRoundHandshake(context);
          throw new InvalidDriverReport('Unrecognized driver frame');
        }
        const pending = handle(context, message);
        const reply = pending instanceof Promise ? await pending : pending;
        if (reply) {
          const replyAt = timing && controlClockMs();
          socket.write(JSON.stringify(reply) + '\n');
          if (timing && !context.terminalHandled) {
            const stage = message.method === 'report' ? message.params?.kind : message.method;
            if (['driver.checkpoint', 'credentials', 'consume', 'confirm'].includes(stage)) mark(stage, replyAt);
          }
        }
      }
      if (!state.closing && !context.terminalHandled) throw new Error('Driver connection closed');
    } catch (error) {
      if (!archiveFailed) openError = error;
      throw error;
    } finally {
      if (liveControls.get(role.roleId) === controls) liveControls.delete(role.roleId);
      if (idle.get(role.roleId)?.generation === link.connectionGeneration &&
        idle.get(role.roleId)?.tree.launchId === intent.tree.launchId) idle.delete(role.roleId);
      stopWatching();
      try { await archiving; }
      catch (error) {
        if (openError === undefined) {
          if (!state.closing && !state.relinquished) commit('execution.archiveFailed', tx => {
            const ref = attemptRef(id);
            const attempt = tx.readRow(ref)?.value;
            if (attempt && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'needsReconciliation')
              put(tx, ref, { ...attempt, state: 'needsReconciliation' });
          });
          throw error;
        }
      } finally {
        sockets.delete(socket);
        socket.destroy();
      }
    }
  };
  await dispatchWake(dispatch, { open,
    unconfirmed: async attempt => {
      if (state.closing || state.relinquished) return;
      const outcome = commit('execution.unconfirmed', tx => {
        markUnconfirmed(tx, attempt);
        const settled = attempt.resumeRefused && tx.readRow({ domain: 'occupancy.summary', id: role.roleId })?.value;
        const reason = settled && (settled.outcome as { reason?: unknown } | undefined)?.reason;
        if (settled && settled.attemptId === id && typeof reason === 'string') return 'settled' as const;
        return tx.readRow(attemptRef(id))?.value.state === 'needsReconciliation' ? 'unknown' as const : 'done' as const;
      });
      if (outcome === 'settled') { setImmediate(schedule); return; }
      if (outcome !== 'unknown') return;
      // The connection to this round is gone and its result unknown. Stop its process, then the role's own Agent
      // takes its letters over in the next round (boss 2026-12-09: 待核对交给岗位 Agent).
      await handOverAttempt({ db, options, state, commit, schedule, releaseTree: deps.releaseTree }, id);
    }
  });
}
