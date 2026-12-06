import type { companyArtifacts } from './peer-artifacts.js';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { peerFailure } from '@rawdesk/command-runtime/peer-outbox';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CommandError, CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, sameCompany, type AuthenticatedMailLink, type DeviceObservation,
  type PeerHello, type PeerIdentity, type PeerMailAcknowledgement, type PeerMailEnvelope, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { readCompanyTrust } from '@rawdesk/privacy/device-trust';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import type { Start } from '../runtime/writer-config.js';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import { broker, BrokerNotConnected } from './broker.js';
import type { companyPeerMail } from './peer-receive.js';

const receiveMail = 'devices.receiveMail';
const reconcileMail = 'devices.reconcileMail';
const acknowledgeMail = 'devices.acknowledgeMail';
const validHello = getValidator('#/definitions/PeerHello');
const validAck = getValidator('#/definitions/PeerMailAcknowledgement');

type ConnectedPeer = { peer: PeerIdentity; sourceGeneration: number; connectionGeneration: number;
  trustVersion: number; commandVersions: Record<string, number> };
export interface PeerMailTransport {
  control(target: CompanyAddress, signal: AbortSignal): Promise<ConnectedPeer>;
  send(target: CompanyAddress, generation: number, wire: WireCommandEnvelope, signal: AbortSignal): Promise<unknown>;
}

export function peerMailTransport(options: Start, source: CompanyAddress): PeerMailTransport {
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

function companyOf(peer: PeerIdentity): CompanyAddress {
  if (peer.mode !== 'company' || !peer.companyId) throw localFailure('PEER_IDENTITY_MISMATCH');
  return { ...peer.address, companyId: peer.companyId };
}

function targetKey({ deviceId, instanceId, companyId }: CompanyAddress) {
  return JSON.stringify([deviceId, instanceId, companyId]);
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

export function peerMailWriter({ db, company, sourceGeneration, mailbox, commit, transport, state, publish, wake, manifest, artifacts,
  scheduleRetry = schedulePeerRetry }: {
  db: DatabaseSync; company: CompanyAddress; sourceGeneration: number; mailbox: ReturnType<typeof companyPeerMail>;
  commit: Commit; transport: PeerMailTransport; state: WriterState; publish(sequence: number): void; wake(): void;
  artifacts?: Pick<ReturnType<typeof companyArtifacts>, 'scan' | 'recover' | 'changed' | 'close'>;
  manifest?: PeerMailServices['manifest'];
  scheduleRetry?: typeof schedulePeerRetry;
}) {
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = { company, readRow(ref: { domain: string; id: string }) {
    const row = read.get(ref.domain, ref.id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  const services: PeerMailServices = { index: mailbox.index, ...(manifest && { manifest }), route(tx, target) {
    const recorded = readCompanyTrust(tx, target);
    const peer = recorded?.peer;
    if (recorded?.paired && peer?.mode === 'company' && peer.companyId && sameCompany({ ...peer.address, companyId: peer.companyId }, target))
      return { source: company, sourceGeneration, target };
  } };
  const pending = db.prepare(`SELECT o.id, o.value_json, s.value_json ->> '$.status' AS status FROM current_rows o JOIN current_rows s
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
    const paired = readCompanyTrust(reader, peer.address);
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
    const source = companyOf(hello.source), target = companyOf(hello.target);
    if (!sameCompany(company, target) || sameCompany(company, source)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const { connectionGeneration } = hello;
    requireCurrent(hello.source, connectionGeneration);
    if (method === acknowledgeMail) {
      await applyAck({ source: company, target: source, sourceGeneration, connectionGeneration }, payload);
      return { received: true };
    }
    if (method === reconcileMail) return mailbox.reconcile({ source, target, sourceGeneration: hello.sourceGeneration, connectionGeneration }, payload as PeerMailRecord);
    if (method !== receiveMail) throw localFailure('PROTOCOL_UNSUPPORTED');
    const envelope = payload as PeerMailEnvelope<'wire'>;
    const before = watermark(db);
    const result = await mailbox.receive({ source, target, sourceGeneration: hello.sourceGeneration, connectionGeneration }, envelope);
    if (active() && result.mail.targetCommitSequence > before) {
      publish(result.mail.targetCommitSequence);
      wake();
    }
    return result;
  }

  async function connected(target: CompanyAddress, method: string) {
    const link = await transport.control(target, lifetime.signal);
    if (!sameCompany(companyOf(link.peer), target)) throw localFailure('PEER_IDENTITY_MISMATCH');
    requireCurrent(link.peer, link.connectionGeneration, link.trustVersion);
    if (link.sourceGeneration !== sourceGeneration) throw localFailure('WRITE_CONFLICT');
    if (link.commandVersions[method] !== 1) throw localFailure('PROTOCOL_UNSUPPORTED');
    return link;
  }

  function send(target: CompanyAddress, connectionGeneration: number, method: string, mail: PeerMailRecord, payload: unknown) {
    return transport.send(target, connectionGeneration, { protocolMajor: 1, commandId: mail.commandId, method, target,
      params: { payload } }, lifetime.signal);
  }

  async function deliver(id: string, mail: PeerMailRecord, { peer, connectionGeneration, trustVersion }: ConnectedPeer) {
    const link = { source: company, target: mail.target, sourceGeneration, connectionGeneration };
    const envelope = mailbox.prepare(link, id);
    if (!envelope) return;
    const reply = await send(mail.target, connectionGeneration, receiveMail, mail, envelope);
    requireCurrent(peer, connectionGeneration, trustVersion);
    await applyAck(link, reply, id);
  }

  async function reconcile(id: string, mail: PeerMailRecord, { peer, connectionGeneration, trustVersion }: ConnectedPeer) {
    const reply = await send(mail.target, connectionGeneration, reconcileMail, mail, mail);
    requireCurrent(peer, connectionGeneration, trustVersion);
    if (isDeepStrictEqual(reply, { cancelled: mail, connectionGeneration })) {
      mailbox.confirmCancel(mail);
      publish(watermark(db));
    } else await applyAck({ source: company, target: mail.target, sourceGeneration, connectionGeneration }, reply, id);
  }

  async function report(id: string, mail: PeerMailRecord, through: number, { peer, connectionGeneration, trustVersion }: ConnectedPeer) {
    const ack = mailbox.lookup({ source: mail.source, target: company, sourceGeneration: mail.sourceGeneration, connectionGeneration }, mail);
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
  type Work = { target: CompanyAddress; method: string; run(link: ConnectedPeer): Promise<void>; halt(code: CommandError['code']): void };
  async function deliverGroup(key: string, group: Work[]) {
    if (retries.get(key)?.cancel) return;
    for (const task of group) {
      if (!active()) return;
      let link: ConnectedPeer | undefined;
      try {
        link = await connected(task.target, task.method);
        await task.run(link);
      } catch (error) {
        const failure = error as Partial<CommandError> & { error?: CommandError };
        const { code, location } = failure?.error ?? failure ?? {};
        const letterConflict = code === 'WRITE_CONFLICT' && (location === 'commandId' || location?.startsWith('peer.'));
        if (link && (code === 'PEER_IDENTITY_MISMATCH' || code === 'INVALID_ARGUMENT' || letterConflict)) {
          task.halt(code);
          publish(watermark(db));
          continue;
        }
        if (code === 'WRITE_CONFLICT' || code === 'EFFECT_UNKNOWN' || (link && code === 'HOST_OFFLINE')) {
          retry(key);
          return;
        }
        if (!link || code === 'ACCESS_DENIED' || code === 'PROTOCOL_UNSUPPORTED') {
          clearRetry(key);
          return;
        }
        if (active() && !code) console.error('Peer mail delivery failed', company.companyId);
      }
    }
    clearRetry(key);
  }
  async function drain() {
    while (kicked && active()) {
      kicked = false;
      const work = new Map<string, Work[]>();
      function add(target: CompanyAddress, method: string, run: Work['run'], halt: Work['halt']) {
        const key = targetKey(target) + '/' + method;
        const group = work.get(key) ?? [];
        group.push({ target, method, run, halt });
        work.set(key, group);
      }
      for (const row of pending.all()) {
        const mail = JSON.parse(String(row.value_json)) as PeerMailRecord;
        const checking = row.status === 'needsReconciliation';
        const run = checking ? reconcile : deliver;
        add(mail.target, checking ? reconcileMail : receiveMail, link => run(String(row.id), mail, link), code => mailbox.halt(mail, code));
      }
      for (const row of advanced.all()) {
        const mail = JSON.parse(String(row.value_json)) as PeerMailRecord;
        const id = String(row.id), through = Number(row.through);
        add(mail.source, acknowledgeMail, link => report(id, mail, through, link), code => recordReport(id, through, code));
      }
      for (const key of retries.keys()) if (!work.has(key)) clearRetry(key);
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
    void kick().catch(() => console.error('Peer mail scan failed', company.companyId));
  }
  return { services, incoming, kick, notify,
    recover(run: () => void) {
      return () => { run(); artifacts?.recover(); notify(); };
    },
    trust<T>(run: (value: T) => Promise<unknown>) {
      return async (value: T) => {
        const result = await run(value);
        const change = value as { action?: string; observation?: DeviceObservation };
        const observation = change.observation;
        if (active() && change.action === 'changed' && observation?.peer.mode === 'company' && observation.peer.companyId) {
          const paired = readCompanyTrust(reader, observation.peer.address);
          if (!paired?.paired || paired.connectionGeneration !== observation.connectionGeneration || paired.version !== observation.trustVersion)
            return result;
          artifacts?.changed(observation);
          for (const method of [receiveMail, acknowledgeMail, reconcileMail]) clearRetry(targetKey(companyOf(observation.peer)) + '/' + method);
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
