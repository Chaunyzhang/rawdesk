import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, sameCompany, type AuthenticatedMailLink, type DeviceObservation,
  type PeerHello, type PeerIdentity, type PeerMailAcknowledgement, type PeerMailEnvelope, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { readCompanyTrust } from '@rawdesk/privacy/device-trust';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import type { Start } from '../runtime/writer-config.js';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import { broker } from './broker.js';
import type { companyPeerMail } from './peer-receive.js';

const receiveMail = 'devices.receiveMail';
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
    return broker<T>(options, { peerMail: { source, ...request } }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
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

// Normal commands and reattached hosts use the same writer. A persisted mail
// intent or receipt can wake the network pump only after its transaction commits.
export function peerMailCommits(writer: TransactionPort, committed: () => void): TransactionPort {
  return { commit(command, caller, run) {
    let changed = false;
    const receipt = writer.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      changed ||= Boolean(changes.outbox?.some(action => action.kind === 'devices.peerMail') || changes.rows?.some(({ ref, next }) =>
        ref.domain === 'conversations.delivery' && (next.value.status === 'received' || next.value.status === 'consumed') ||
        ref.domain === 'devices.peerLetter' && next.version > 1));
    } }));
    if (changed && !('error' in receipt)) committed();
    return receipt;
  } };
}

export function peerMailWriter({ db, company, sourceGeneration, mailbox, commit, transport, state, publish, wake, manifest }: {
  db: DatabaseSync; company: CompanyAddress; sourceGeneration: number; mailbox: ReturnType<typeof companyPeerMail>;
  commit: Commit; transport: PeerMailTransport; state: WriterState; publish(sequence: number): void; wake(): void;
  manifest?: PeerMailServices['manifest'];
}) {
  const read = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = { company, readRow(ref: { domain: string; id: string }) {
    const row = read.get(ref.domain, ref.id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
  const services: PeerMailServices = { index: mailbox.index, ...(manifest && { manifest }), route(tx, target) {
    const recorded = readCompanyTrust(tx, target);
    if (recorded?.paired && sameCompany(companyOf(recorded.peer), target)) return { source: company, sourceGeneration, target };
  } };
  const pending = db.prepare(`SELECT o.id, o.value_json FROM current_rows o JOIN current_rows s
    ON s.domain='devices.peerSendState' AND s.id=o.id WHERE o.domain='devices.peerOutbox'
    AND s.value_json ->> '$.status' IN ('queued','possiblySent') ORDER BY o.commit_sequence,o.id`);
  // Only progress beyond the initial receipt is pushed to the original sender.
  const advanced = db.prepare(`SELECT i.id, i.value_json, max(l.commit_sequence,coalesce(max(d.commit_sequence),0)) AS through FROM current_rows i
    JOIN current_rows l ON l.domain='devices.peerLetter' AND l.id=i.id
    LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.value_json ->> '$.messageId'=l.value_json ->> '$.messageId'
      AND d.value_json ->> '$.status' IN ('received','consumed')
    LEFT JOIN current_rows s ON s.domain='devices.peerReceiptReport' AND s.id=i.id
    WHERE i.domain='devices.peerInbox' AND (d.id IS NOT NULL OR l.version>1)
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

  async function applyAck(link: AuthenticatedMailLink, ack: PeerMailAcknowledgement, expectedId?: string) {
    if (!validAck(ack)) throw localFailure('INVALID_ARGUMENT');
    const id = peerOutboxKey(ack.mail);
    if (expectedId !== undefined && id !== expectedId) throw localFailure('WRITE_CONFLICT', ack.mail.commandId);
    const key = { domain: 'devices.peerSendState', id };
    const before = reader.readRow(key)?.version;
    await mailbox.acknowledge(link, ack);
    if (active() && reader.readRow(key)?.version !== before) publish(watermark(db));
  }

  async function incoming({ method, hello, payload }: { method: string; hello: PeerHello; payload: unknown }) {
    if (!validHello(hello) || hello.channel !== 'control' || !hello.protocolMajors.includes(1))
      throw localFailure('PROTOCOL_UNSUPPORTED');
    const source = companyOf(hello.source), target = companyOf(hello.target);
    if (!sameCompany(company, target) || sameCompany(company, source)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const { connectionGeneration } = hello;
    requireCurrent(hello.source, connectionGeneration);
    if (method === acknowledgeMail) {
      await applyAck({ source: company, target: source, sourceGeneration, connectionGeneration }, payload as PeerMailAcknowledgement);
      return { received: true };
    }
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

  async function deliver(id: string, mail: PeerMailRecord) {
    const { peer, connectionGeneration, trustVersion } = await connected(mail.target, receiveMail);
    const link = { source: company, target: mail.target, sourceGeneration, connectionGeneration };
    const envelope = mailbox.prepare(link, id);
    if (!envelope) return;
    const reply = await send(mail.target, connectionGeneration, receiveMail, mail, envelope);
    requireCurrent(peer, connectionGeneration, trustVersion);
    await applyAck(link, reply as PeerMailAcknowledgement, id);
  }

  async function report(id: string, mail: PeerMailRecord, through: number) {
    const { peer, connectionGeneration, trustVersion } = await connected(mail.source, acknowledgeMail);
    const ack = mailbox.lookup({ source: mail.source, target: company, sourceGeneration: mail.sourceGeneration, connectionGeneration }, mail);
    if (!ack) return;
    const reply = await send(mail.source, connectionGeneration, acknowledgeMail, mail, ack);
    if (!isDeepStrictEqual(reply, { received: true })) throw localFailure('EFFECT_UNKNOWN');
    requireCurrent(peer, connectionGeneration, trustVersion);
    commit('devices.reportMailReceipt', tx => {
      const ref = { domain: 'devices.peerReceiptReport', id };
      const prior = tx.readRow(ref);
      const version = prior?.version ?? 0;
      tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: { through } } }] });
    });
  }

  let kicked = false;
  let running: Promise<void> | undefined;
  async function drain() {
    while (kicked && active()) {
      kicked = false;
      const work = new Map<string, (() => Promise<void>)[]>();
      function add(target: CompanyAddress, task: () => Promise<void>) {
        const key = JSON.stringify([target.deviceId, target.instanceId, target.companyId]);
        const group = work.get(key) ?? [];
        group.push(task);
        work.set(key, group);
      }
      for (const row of pending.all()) {
        const mail = JSON.parse(String(row.value_json)) as PeerMailRecord;
        add(mail.target, () => deliver(String(row.id), mail));
      }
      for (const row of advanced.all()) {
        const mail = JSON.parse(String(row.value_json)) as PeerMailRecord;
        add(mail.source, () => report(String(row.id), mail, Number(row.through)));
      }
      await Promise.all([...work.values()].map(async group => {
        for (const task of group) {
          if (!active()) return;
          try { await task(); }
          catch (error) {
            // Disconnect or lost reply leaves the original occurrence on disk for the next activation.
            if (active() && !((error as { error?: unknown })?.error)) console.error('Peer mail delivery failed', company.companyId);
          }
        }
      }));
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
      return () => { run(); notify(); };
    },
    trust<T>(run: (value: T) => Promise<unknown>) {
      return async (value: T) => {
        const result = await run(value);
        const change = value as { action?: string; observation?: DeviceObservation };
        if (change.action === 'changed' && change.observation?.state === 'online') notify();
        return result;
      };
    },
    close() { lifetime.abort(); },
  };
}
