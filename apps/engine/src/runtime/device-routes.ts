import type { DatabaseSync } from 'node:sqlite';
import { closePeerApprovals } from '../execution/peer-approval.js';
import { randomUUID } from 'node:crypto';
import { execute } from '@rawdesk/command-runtime/execute';
import { executeCompanyTrustChange } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { DeviceObservation, TrustSubject } from '@rawdesk/contracts/devices';
import { peerId, unknownObservation, type RegisteredPeer } from '@rawdesk/devices/routes';
import { companyPairings, readCompanyTrust, reconnectCompanyPeer, requireCompanyPeer } from '@rawdesk/privacy/device-trust';
import { localFailure } from '@rawdesk/device-transport/local';
import { broker, type ReadCompany } from '../execution/broker.js';
import type { Start } from './writer-config.js';
import type { Commit, CompanyCommand } from './writer-commands.js';

export function deviceWriter(options: Start, company: CompanyAddress, db: DatabaseSync, writer: TransactionPort, commit: Commit,
  read: ReadCompany, committed: { postMessage(value: unknown): void }) {
  const pairings = companyPairings(company);
  async function snapshot() {
    const page = await read({ domains: ['devices.trust', 'devices.connection', 'devices.observation'] });
    const tx = {
      company, readRow: (ref: { domain: string; id: string }) =>
        page.rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row
    };
    return { tx, page };
  }
  // Pairing and revocation must also wake company activity subscribers when the peer is already offline.
  const trustWriter: TransactionPort = {
    commit(command, caller, run) {
      return writer.commit(command, caller, tx => {
        const receipt = run(tx);
        if (receipt.status === 'applied' && receipt.commitSequence === tx.commitSequence) {
          const subject = command.params.subject as TrustSubject;
          const current = readCompanyTrust(tx, subject.peer.address)!;
          if (!current.paired) closePeerApprovals(db, tx, subject.peer.address, current.connectionGeneration);
          const data = unknownObservation(subject, current.version, current.paired ? 'connectionNotObserved' : 'trustRevoked');
          tx.apply({events:[{eventId:randomUUID(),commandId:command.commandId,kind:'devices.changed',target:company,data}]});
        }
        return receipt;
      });
    },
  };
  const change: CompanyCommand = async (wire, caller, registered) => {
    const command = wire as Parameters<typeof executeCompanyTrustChange>[1];
    const receipt = executeCompanyTrustChange(trustWriter, command, caller, registered, pairings);
    if (receipt.status === 'applied') {
      committed.postMessage(receipt.commitSequence);
      if (wire.method === 'devices.unpair') {
        // The committed version already rejects every call, including if the supervisor restarts here.
        await broker(options, { devices: { revoke: command.params.subject.peer, companyId: company.companyId } }).catch(() => { });
      }
    }
    return receipt;
  };
  return {
    change,
    async attach(wire: WireCommandEnvelope, caller: AuthenticatedCaller) {
      // Discovery has no business side effect. Even an offline retry gets its original committed receipt.
      const located = await broker<Record<string, unknown>>(options, { devices: { wire } }).then(
        result => ({ result }), error => ({ error }));
      return execute(writer, wire, caller, {
        decide() {
          if ('error' in located) throw located.error;
          return { status: 'applied', result: located.result, changes: {} };
        }
      });
    },
    async trust(value: Parameters<typeof trust>[0]) {
      try { return await trust(value); }
      catch (error) {
        if (error instanceof Error && 'code' in error &&
          (error.code === 'ACCESS_DENIED' || error.code === 'PEER_IDENTITY_MISMATCH' || error.code === 'WRITE_CONFLICT')) {
          const failure = localFailure(error.code);
          if (error.code === 'WRITE_CONFLICT') failure.error.retry = 'reconcileFirst';
          if ('location' in error && typeof error.location === 'string') failure.error.location = error.location;
          throw failure;
        }
        throw error;
      }
    },
  };
  async function trust(value: any) {
    if (value.action === 'reconnect') return commit('devices.connection', tx => {
      tx.apply(reconnectCompanyPeer(tx, value.subject, value.company));
      const current = readCompanyTrust(tx, value.subject.peer.address)!;
      return { trustVersion: current.version, connectionGeneration: current.connectionGeneration };
    });
    if (value.action === 'changed') {
      const item: DeviceObservation = value.observation;
      const sequence = commit('devices.changed', tx => {
        const current = readCompanyTrust(tx, item.peer.address);
        if (!current?.paired || current.version !== item.trustVersion || current.connectionGeneration !== item.connectionGeneration) return;
        const ref = { domain: 'devices.observation', id: peerId(item.peer.address) };
        const prior = tx.readRow(ref);
        tx.apply({
          rows: [{ ref, expectedVersion: prior?.version ?? 0, next: { version: (prior?.version ?? 0) + 1, value: { ...item } } }],
          events: [{ eventId: randomUUID(), commandId: randomUUID(), kind: 'devices.changed', target: company, data: { ...item } }]
        });
        return tx.commitSequence;
      });
      if (sequence !== undefined) committed.postMessage(sequence);
      return;
    }
    if (value.action === 'disconnect') return pairings.disconnect(value.peer, value.pairingId);
    const { tx, page } = await snapshot();
    switch (value.action) {
      case 'read': return readCompanyTrust(tx, value.peer);
      case 'require': return requireCompanyPeer(tx, value.subject, value.company, value.binding);
      case 'observe': return pairings.observe(tx, value.exchange);
      case 'snapshot': {
        const peers: RegisteredPeer[] = page.rows.filter(item => item.ref.domain === 'devices.trust').map(item =>
          readCompanyTrust(tx, (item.row.value as TrustSubject).peer.address)!);
        const observations = page.rows.filter(item => item.ref.domain === 'devices.observation').map(item => item.row.value as DeviceObservation);
        return { watermark: page.watermark, peers, observations };
      }
      default: throw localFailure('INVALID_ARGUMENT');
    }
  }
}
