import type { worldArtifacts } from './peer-artifacts.js';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { acknowledgePeerMail, haltPeerSend, peerFailure, retainUnsentPeerMail } from '@rawdesk/command-runtime/peer-outbox';
import { inspectPeerMail } from '@rawdesk/command-runtime/peer-inbox';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CommandError, WorldAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, sameWorld, type AuthenticatedMailLink, type DeviceObservation,
  type PeerHello, type PeerIdentity, type PeerMailAcknowledgement, type PeerMailEnvelope, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { Start } from '../runtime/writer-config.js';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import { broker, BrokerNotConnected } from './broker.js';
import type { worldPeerMail } from './peer-receive.js';
import type { PendingOriginal, PendingRecovery } from './pending-recovery.js';
import { fault } from '@rawdesk/diagnostics/log';

const receiveMail = 'devices.receiveMail';
const lookupMail = 'devices.lookupMail';
const reconcileMail = 'devices.reconcileMail';
const acknowledgeMail = 'devices.acknowledgeMail';
const validHello = getValidator('#/definitions/PeerHello');
const validAck = getValidator('#/definitions/PeerMailAcknowledgement');
const validRecord = getValidator('#/definitions/PeerMailRecord');

type ConnectedPeer = { peer: PeerIdentity; sourceGeneration: number; connectionGeneration: number;
  trustVersion: number; commandVersions: Record<string, number> };
export interface PeerMailTransport {
  control(target: WorldAddress, signal: AbortSignal): Promise<ConnectedPeer>;
  send(target: WorldAddress, generation: number, wire: WireCommandEnvelope, signal: AbortSignal): Promise<unknown>;
}

export function peerMailTransport(options: Start, source: WorldAddress): PeerMailTransport {
  function throughSupervisor<T>(request: object, signal: AbortSignal) {
    // Also bound the local dispatch, which can be waiting for writer handoff before it reaches LAN RPC.
    const deadline = AbortSignal.timeout(30_000);
    return broker<T>(options, { peerMail: { source, ...request } }, AbortSignal.any([signal, deadline])).catch(error => {
      if (signal.aborted) throw error;
      if (deadline.aborted) throw localFailure('EFFECT_UNKNOWN');
      if (error instanceof BrokerNotConnected) throw localFailure('HOST_OFFLINE');
      if (!(error as { error?: CommandError } | undefined)?.error) throw localFailure('EFFECT_UNKNOWN');
      throw error;
    });
  }
  return {
    control: (target, signal) => throughSupervisor({ target }, signal),
    send: (target, generation, wire, signal) => throughSupervisor({ target, generation, wire }, signal),
  };
}

function worldOf(peer: PeerIdentity): WorldAddress {
  if (peer.mode !== 'world' || !peer.worldId) throw localFailure('PEER_IDENTITY_MISMATCH');
  return { ...peer.address, worldId: peer.worldId };
}

function targetKey({ deviceId, instanceId, worldId }: WorldAddress) {
  return JSON.stringify([deviceId, instanceId, worldId]);
}

function schedulePeerRetry(run: () => void, delay: number) {
  const timer = setTimeout(run, delay).unref();
  return () => clearTimeout(timer);
}

// Normal commands and reattached hosts use the same writer. A persisted mail
// intent or receipt can wake the network pump only after its transaction commits.
export function peerMailCommits(writer: TransactionPort, committed: () => void): TransactionPort {
  return { commit(command, caller, run) {
    let changed = false;
    const receipt = writer.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      changed ||= Boolean(changes.outbox?.some(action => action.kind === 'devices.peerMail') || changes.rows?.some(({ ref, next }) =>
        ref.domain === 'conversations.delivery' && (next.value.status === 'received' || next.value.status === 'consumed') ||
        ref.domain === 'devices.peerSendState' && next.value.status === 'needsReconciliation' && !next.value.permanentError ||
        ref.domain === 'devices.peerLetter' && next.version > 1));
    } }));
    if (changed && !('error' in receipt)) committed();
    return receipt;
  } };
}

export function peerMailWriter({ db, world, sourceGeneration, mailbox, commit, transport, state, publish, wake, manifest, artifacts,
  scheduleRetry = schedulePeerRetry }: {
  db: DatabaseSync; world: WorldAddress; sourceGeneration: number; mailbox: ReturnType<typeof worldPeerMail>;
  commit: Commit; transport: PeerMailTransport; state: WriterState; publish(sequence: number): void; wake(): void;
  artifacts?: Pick<ReturnType<typeof worldArtifacts>, 'scan' | 'recover' | 'changed' | 'close'>;
  manifest?: PeerMailServices['manifest'];
  scheduleRetry?: typeof schedulePeerRetry;
}) {
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = { world, readRow(ref: { domain: string; id: string }) {
    const row = read.get(ref.domain, ref.id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  const services: PeerMailServices = { index: mailbox.index, ...(manifest && { manifest }), route(tx, target) {
    const recorded = readWorldTrust(tx, target);
    const peer = recorded?.peer;
    if (recorded?.paired && peer?.mode === 'world' && peer.worldId && sameWorld({ ...peer.address, worldId: peer.worldId }, target))
      return { source: world, sourceGeneration, target };
  } };
  const pending = db.prepare(`SELECT o.id, o.value_json, s.version, s.value_json ->> '$.status' AS status FROM current_rows o JOIN current_rows s
    ON s.domain='devices.peerSendState' AND s.id=o.id WHERE o.domain='devices.peerOutbox'
    AND s.value_json ->> '$.status' IN ('queued','possiblySent','needsReconciliation') AND s.value_json ->> '$.permanentError' IS NULL ORDER BY o.commit_sequence,o.id`);
  // Only progress beyond the initial receipt is pushed to the original sender.
  const advanced = db.prepare(`SELECT i.id, i.value_json, max(l.commit_sequence,coalesce(max(d.commit_sequence),0)) AS through FROM current_rows i
    JOIN current_rows l ON l.domain='devices.peerLetter' AND l.id=i.id
    LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.value_json ->> '$.messageId'=l.value_json ->> '$.messageId'
      AND d.value_json ->> '$.status' IN ('received','consumed')
    LEFT JOIN current_rows s ON s.domain='devices.peerReceiptReport' AND s.id=i.id
    WHERE i.domain='devices.peerInbox' AND s.value_json ->> '$.permanentError' IS NULL AND (d.id IS NOT NULL OR l.version>1)
    GROUP BY i.id HAVING through > coalesce(s.value_json ->> '$.through',0) ORDER BY i.commit_sequence,i.id`);
  const lifetime = new AbortController();
  const active = () => state.active && !state.relinquished && !state.closing && !lifetime.signal.aborted;

  function requireCurrent(peer: PeerIdentity, generation: number, trustVersion?: number) {
    if (!active()) throw localFailure('HOST_OFFLINE');
    const paired = readWorldTrust(reader, peer.address);
    if (!paired?.paired || !isDeepStrictEqual(paired.peer, peer)) throw localFailure('ACCESS_DENIED');
    if (paired.connectionGeneration !== generation || (trustVersion !== undefined && paired.version !== trustVersion))
      throw localFailure('WRITE_CONFLICT');
  }

  async function applyAck(link: AuthenticatedMailLink, ack: unknown, expectedId?: string) {
    if (typeof ack === 'object' && ack !== null && 'protocolMajor' in ack && ack.protocolMajor !== 1)
      throw localFailure('PROTOCOL_UNSUPPORTED');
    if (!validAck(ack)) throw localFailure('INVALID_ARGUMENT');
    const acknowledgement = ack as PeerMailAcknowledgement;
    const id = peerOutboxKey(acknowledgement.mail);
    if (expectedId !== undefined && id !== expectedId) throw peerFailure('WRITE_CONFLICT', 'peer.occurrence');
    const key = { domain: 'devices.peerSendState', id };
    const before = reader.readRow(key);
    await mailbox.acknowledge(link, acknowledgement);
    if (active() && reader.readRow(key)?.version !== before?.version) {
      publish(watermark(db));
      if (acknowledgement.attachments?.length && (before?.value.status !== 'confirmed' ||
          acknowledgement.attachments.some(item => item.state === 'ready'))) artifacts?.scan();
    }
  }

  async function incoming({ method, hello, payload }: { method: string; hello: PeerHello; payload: unknown }) {
    if (!validHello(hello) || hello.channel !== 'control' || !hello.protocolMajors.includes(1))
      throw localFailure('PROTOCOL_UNSUPPORTED');
    const source = worldOf(hello.source), target = worldOf(hello.target);
    if (!sameWorld(world, target) || sameWorld(world, source)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const { connectionGeneration } = hello;
    requireCurrent(hello.source, connectionGeneration);
    if (method === acknowledgeMail) {
      await applyAck({ source: world, target: source, sourceGeneration, connectionGeneration }, payload);
      return { received: true };
    }
    if (method === reconcileMail) return mailbox.reconcile({ source, target, sourceGeneration: hello.sourceGeneration, connectionGeneration }, payload as PeerMailRecord);
    if (method === lookupMail) {
      const mail = payload as PeerMailRecord;
      if (!validRecord(mail) || mail.targetCommitSequence !== undefined) throw peerFailure('INVALID_ARGUMENT', 'peer.occurrence');
      return commit('devices.lookupMail', tx => inspectPeerMail(tx, mailbox.index,
        { source, target, sourceGeneration: hello.sourceGeneration, connectionGeneration }, mail))
        ?? { unknown: mail, connectionGeneration };
    }
    if (method !== receiveMail) throw localFailure('PROTOCOL_UNSUPPORTED');
    const envelope = payload as PeerMailEnvelope;
    const before = watermark(db);
    const result = await mailbox.receive({ source, target, sourceGeneration: hello.sourceGeneration, connectionGeneration }, envelope);
    if (active() && result.mail.targetCommitSequence > before) {
      publish(result.mail.targetCommitSequence);
      wake();
    }
    return result;
  }

  async function connected(target: WorldAddress, method: string) {
    const link = await transport.control(target, lifetime.signal);
    if (!sameWorld(worldOf(link.peer), target)) throw localFailure('PEER_IDENTITY_MISMATCH');
    requireCurrent(link.peer, link.connectionGeneration, link.trustVersion);
    if (link.sourceGeneration !== sourceGeneration) throw localFailure('WRITE_CONFLICT');
    if (link.commandVersions[method] !== 1) throw localFailure('PROTOCOL_UNSUPPORTED');
    return link;
  }

  function send(target: WorldAddress, connectionGeneration: number, method: string, mail: PeerMailRecord, payload: unknown) {
    return transport.send(target, connectionGeneration, { protocolMajor: 1, commandId: mail.commandId, method, target,
      params: { payload } }, lifetime.signal);
  }

  type Original = PendingOriginal<'peerMail', { mail: PeerMailRecord; peer: PeerIdentity; trustVersion: number }>;
  const recovery: PendingRecovery<Original, PeerMailAcknowledgement, never> = {
    register(tx, original) {
      const { mail, peer, trustVersion } = original.identity;
      const id = peerOutboxKey(mail);
      const pending = tx.readRow({ domain: 'devices.peerSendState', id });
      const trust = readWorldTrust(tx, peer.address);
      if (active() && original.domain === 'peerMail' && original.originalId === mail.commandId &&
          sameWorld(tx.world, original.world) && sameWorld(tx.world, mail.source) && mail.sourceGeneration === sourceGeneration &&
          trust?.paired && isDeepStrictEqual(trust.peer, peer) && sameWorld(worldOf(peer), mail.target) &&
          trust.connectionGeneration === original.generation && trust.version === trustVersion &&
          pending?.version === original.version && pending.value.status === 'possiblySent' &&
          isDeepStrictEqual(tx.readRow({ domain: 'devices.peerOutbox', id })?.value, mail)) return original;
    },
    async lookup(original, signal = lifetime.signal) {
      const { mail } = original.identity;
      const reply = await transport.send(mail.target, original.generation, { protocolMajor: 1, commandId: mail.commandId,
        method: lookupMail, target: mail.target, params: { payload: mail } }, signal);
      if (isDeepStrictEqual(reply, { unknown: mail, connectionGeneration: original.generation }))
        return { original, observation: { state: 'unknown' } };
      if (!validAck(reply)) throw peerFailure('INVALID_ARGUMENT', 'peer.acknowledgement');
      return { original, observation: { state: 'received', evidence: reply as PeerMailAcknowledgement } };
    },
    settle(tx, { original, observation }) {
      if (!recovery.register(tx, original)) return 'stale';
      if (observation.state !== 'received') return 'unchanged';
      const { mail } = original.identity;
      if (peerOutboxKey(observation.evidence.mail) !== peerOutboxKey(mail)) throw peerFailure('WRITE_CONFLICT', 'peer.occurrence');
      acknowledgePeerMail(tx, mailbox.index, { source: world, target: mail.target, sourceGeneration,
        connectionGeneration: original.generation }, observation.evidence);
      return 'applied';
    },
  };
  async function recoverMail(id: string, mail: PeerMailRecord, link: ConnectedPeer) {
    const original = commit('devices.pendingMail', tx => {
      const pending = tx.readRow({ domain: 'devices.peerSendState', id });
      if (pending) return recovery.register(tx, { world, domain: 'peerMail', originalId: mail.commandId,
        identity: { mail, peer: link.peer, trustVersion: link.trustVersion }, generation: link.connectionGeneration,
        version: pending.version, evidenceRefs: [id] });
    });
    if (!original) return;
    const decision = await recovery.lookup(original, lifetime.signal);
    if (commit('devices.settleMail', tx => recovery.settle(tx, decision)) === 'applied') {
      publish(watermark(db));
      if (decision.observation.state === 'received' && decision.observation.evidence.attachments?.length) artifacts?.scan();
    }
  }

  async function deliver(id: string, mail: PeerMailRecord, { peer, connectionGeneration, trustVersion }: ConnectedPeer) {
    const link = { source: world, target: mail.target, sourceGeneration, connectionGeneration };
    const queued = reader.readRow({ domain: 'devices.peerSendState', id });
    if (queued?.value.status !== 'queued') return;
    const envelope = mailbox.prepare(link, id);
    if (!envelope) return;
    let reply: unknown;
    try { reply = await send(mail.target, connectionGeneration, receiveMail, mail, envelope); }
    catch (reason) {
      const error = (reason as { error?: CommandError } | undefined)?.error;
      if (error?.code === 'HOST_OFFLINE' && error.location === 'peer.beforeWriter' && error.correlationId === mail.commandId) {
        requireCurrent(peer, connectionGeneration, trustVersion);
        if (commit('devices.retainUnsentMail', tx => retainUnsentPeerMail(tx, mail, queued.version + 1))) publish(watermark(db));
      }
      throw reason;
    }
    requireCurrent(peer, connectionGeneration, trustVersion);
    await applyAck(link, reply, id);
  }

  async function reconcile(id: string, mail: PeerMailRecord, { peer, connectionGeneration, trustVersion }: ConnectedPeer) {
    const reply = await send(mail.target, connectionGeneration, reconcileMail, mail, mail);
    requireCurrent(peer, connectionGeneration, trustVersion);
    if (isDeepStrictEqual(reply, { cancelled: mail, connectionGeneration })) {
      mailbox.confirmCancel(mail);
      publish(watermark(db));
    } else await applyAck({ source: world, target: mail.target, sourceGeneration, connectionGeneration }, reply, id);
  }

  async function report(id: string, mail: PeerMailRecord, through: number, { peer, connectionGeneration, trustVersion }: ConnectedPeer) {
    const ack = mailbox.lookup({ source: mail.source, target: world, sourceGeneration: mail.sourceGeneration, connectionGeneration }, mail);
    if (!ack) return;
    const reply = await send(mail.source, connectionGeneration, acknowledgeMail, mail, ack);
    if (!isDeepStrictEqual(reply, { received: true })) throw localFailure('EFFECT_UNKNOWN');
    requireCurrent(peer, connectionGeneration, trustVersion);
    recordReport(id, through);
  }

  function recordReport(id: string, through: number, permanentError?: CommandError['code']) {
    commit('devices.reportMailReceipt', tx => {
      const ref = { domain: 'devices.peerReceiptReport', id };
      const version = tx.readRow(ref)?.version ?? 0;
      tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: { through, ...(permanentError && { permanentError }) } } }] });
    });
  }

  let kicked = false;
  let running: Promise<void> | undefined;
  const retries = new Map<string, { delay: number; cancel?: () => void }>();
  function clearRetry(key: string) {
    retries.get(key)?.cancel?.();
    retries.delete(key);
  }
  function retry(key: string) {
    if (!active()) return;
    const delay = Math.min((retries.get(key)?.delay ?? 500) * 2, 30_000);
    clearRetry(key);
    retries.set(key, { delay, cancel: scheduleRetry(() => {
      retries.set(key, { delay });
      notify();
    }, delay) });
  }
  type Work = { target: WorldAddress; method: string; retryKey: string;
    run(link: ConnectedPeer): Promise<void>; halt(code: CommandError['code']): void };
  async function deliverGroup(key: string, group: Work[]) {
    if (retries.get(key)?.cancel) return;
    for (const task of group) {
      if (!active()) return;
      if (retries.get(task.retryKey)?.cancel) continue;
      let link: ConnectedPeer | undefined;
      try {
        link = await connected(task.target, task.method);
        await task.run(link);
        clearRetry(task.retryKey);
      } catch (error) {
        const failure = error as Partial<CommandError> & { error?: CommandError };
        const { code, location } = failure?.error ?? failure ?? {};
        const letterConflict = code === 'WRITE_CONFLICT' && (location === 'commandId' || location?.startsWith('peer.'));
        const letterDenied = code === 'ACCESS_DENIED' && (location?.startsWith('peer.') || location?.startsWith('params.'));
        if (link && (code === 'PEER_IDENTITY_MISMATCH' || code === 'INVALID_ARGUMENT' || letterConflict || letterDenied)) {
          try { requireCurrent(link.peer, link.connectionGeneration, link.trustVersion); } catch { return; }
          task.halt(code);
          clearRetry(task.retryKey);
          publish(watermark(db));
          continue;
        }
        if (code === 'WRITE_CONFLICT' || code === 'EFFECT_UNKNOWN' || (link && code === 'HOST_OFFLINE')) {
          if (link) { retry(task.retryKey); continue; }
          retry(key);
          return;
        }
        if (!link) {
          clearRetry(key);
          return;
        }
        if (code === 'ACCESS_DENIED' || code === 'PROTOCOL_UNSUPPORTED') continue;
        if (active() && !code) fault(undefined, { code: 'PEER_DELIVERY_FAILED', segment: 'peer-mail', category: 'network' });
      }
    }
    clearRetry(key);
  }
  async function drain() {
    while (kicked && active()) {
      kicked = false;
      const work = new Map<string, Work[]>();
      const retryKeys = new Set<string>();
      function add(id: string, target: WorldAddress, method: string, run: Work['run'], halt: Work['halt']) {
        const key = targetKey(target) + '/' + method;
        const retryKey = (method === lookupMail ? targetKey(target) + '/' + receiveMail : key) + '/' + id;
        const group = work.get(key) ?? [];
        group.push({ target, method, retryKey, run, halt });
        work.set(key, group);
        retryKeys.add(key);
        retryKeys.add(retryKey);
      }
      for (const row of pending.all()) {
        const mail = JSON.parse(String(row.value_json)) as PeerMailRecord;
        const id = String(row.id);
        // prepare moves a queued letter to possiblySent before the first call leaves the writer.
        const sentVersion = Number(row.version) + (row.status === 'queued' ? 1 : 0);
        const halt = (code: CommandError['code']) => commit('devices.haltPeerSend', tx => {
          if (tx.readRow({ domain: 'devices.peerSendState', id })?.version === sentVersion) haltPeerSend(tx, mail, code);
        });
        if (row.status === 'needsReconciliation') add(id, mail.target, reconcileMail, link => reconcile(id, mail, link), halt);
        else if (row.status === 'possiblySent') add(id, mail.target, lookupMail, link => recoverMail(id, mail, link), halt);
        else add(id, mail.target, receiveMail, link => deliver(id, mail, link), halt);
      }
      for (const row of advanced.all()) {
        const mail = JSON.parse(String(row.value_json)) as PeerMailRecord;
        const id = String(row.id), through = Number(row.through);
        add(id, mail.source, acknowledgeMail, link => report(id, mail, through, link), code => recordReport(id, through, code));
      }
      for (const key of retries.keys()) if (!retryKeys.has(key)) clearRetry(key);
      await Promise.all([...work].map(([key, group]) => deliverGroup(key, group)));
    }
  }
  function kick() {
    if (!active()) return Promise.resolve();
    kicked = true;
    running ??= Promise.resolve().then(drain).finally(() => {
      running = undefined;
      if (kicked && active()) notify();
    });
    return running;
  }
  function notify() {
    void kick().catch(error => fault(error, { segment: 'peer-mail-scan' }));
  }
  return { services, incoming, kick, notify,
    recover(run: () => void) {
      return () => { run(); artifacts?.recover(); notify(); };
    },
    trust<T>(run: (value: T) => Promise<unknown>) {
      return async (value: T) => {
        const result = await run(value);
        const change = value as { action?: string; observation?: DeviceObservation; displayOnly?: boolean };
        const observation = change.observation;
        if (active() && change.action === 'changed' && !change.displayOnly && observation?.peer.mode === 'world' && observation.peer.worldId) {
          const paired = readWorldTrust(reader, observation.peer.address);
          if (!paired?.paired || paired.connectionGeneration !== observation.connectionGeneration || paired.version !== observation.trustVersion)
            return result;
          artifacts?.changed(observation);
          const prefix = targetKey(worldOf(observation.peer)) + '/';
          for (const key of retries.keys()) if (key.startsWith(prefix)) clearRetry(key);
          if (observation.state === 'online') notify();
        }
        return result;
      };
    },
    close() {
      lifetime.abort();
      artifacts?.close();
      for (const key of retries.keys()) clearRetry(key);
    },
  };
}
