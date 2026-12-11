import { reconcilePeerMail } from '@rawdesk/command-runtime/peer-inbox';
import { confirmPeerCancel, haltPeerSend } from '@rawdesk/command-runtime/peer-outbox';
import type { DatabaseSync } from 'node:sqlite';
import { acknowledgePeerMail, cancelPeerSend, lookupPeerAcknowledgement, preparePeerSend, receivePeerMail, workDirectory,
  type PeerIntent, type PeerMailIndex, type PeerRoute } from '@rawdesk/command-runtime/assignment-commands';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import type { AuthenticatedMailLink, PeerMailAcknowledgement, PeerMailEnvelope, PeerMailRecord } from '@rawdesk/contracts/devices';
import type { Commit } from '../runtime/writer-commands.js';

function streamId({ source, sourceGeneration, target }: PeerRoute) {
  return JSON.stringify([source.deviceId, source.instanceId, source.worldId, sourceGeneration,
    target.deviceId, target.instanceId, target.worldId]);
}

// These views and the work rows use the same SQLite writer connection, including
// while execute projects the first receipt before COMMIT.
function peerMailIndex(db: DatabaseSync): PeerMailIndex {
  const last = db.prepare("SELECT max(source_sequence) AS seq FROM peer_mail_positions WHERE domain='devices.peerOutbox' AND stream_id=?");
  const at = db.prepare("SELECT command_key FROM peer_mail_positions WHERE domain='devices.peerInbox' AND stream_id=? AND source_sequence=?");
  const position = db.prepare("SELECT confirmed_through FROM peer_mail_watermarks WHERE domain='devices.peerInbox' AND stream_id=?");
  const gaps = db.prepare("SELECT first_missing,last_missing FROM peer_mail_gaps WHERE domain='devices.peerInbox' AND stream_id=? ORDER BY first_missing");
  const intent = db.prepare("SELECT payload_json FROM outbox WHERE action_id=? AND kind='devices.peerMail'");
  return {
    lastSent: route => Number(last.get(streamId(route))!.seq ?? 0),
    receivedCommand(mail) {
      const row = at.get(streamId(mail), mail.sourceSequence);
      return row && String(row.command_key);
    },
    receivedPosition(route) {
      const id = streamId(route);
      return { confirmedThrough: Number(position.get(id)?.confirmed_through ?? 0),
        gaps: gaps.all(id).map(row => ({ first: Number(row.first_missing), last: Number(row.last_missing) })) };
    },
    intent(id) {
      const row = intent.get(id);
      return row && JSON.parse(String(row.payload_json)) as PeerIntent;
    },
  };
}

// Called on the holder's writer. The transport supplies an authenticated link
// for each call. prepare commits before returning anything to the socket.
export function worldPeerMail(db: DatabaseSync, world: WorldAddress, writer: TransactionPort, commit: Commit) {
  const index = peerMailIndex(db);
  return {
    index,
    prepare: (link: AuthenticatedMailLink, id: string) => commit('devices.prepareMail', tx => preparePeerSend(tx, index, link, id)),
    cancel: (id: string) => commit('devices.cancelMail', tx => cancelPeerSend(tx, id)),
    reconcile: (link: AuthenticatedMailLink, mail: PeerMailRecord) => reconcilePeerMail(writer, world, index, link, mail),
    confirmCancel: (mail: PeerMailRecord) => commit('devices.confirmCancel', tx => confirmPeerCancel(tx, mail)),
    halt: (mail: PeerMailRecord, code: Parameters<typeof haltPeerSend>[2]) => commit('devices.haltPeerSend', tx => haltPeerSend(tx, mail, code)),
    lookup: (link: AuthenticatedMailLink, mail: PeerMailRecord) =>
      commit('devices.lookupMail', tx => lookupPeerAcknowledgement(tx, index, link, mail)),
    async receive(link: AuthenticatedMailLink, envelope: PeerMailEnvelope) {
      return receivePeerMail(writer, world, index, (tx, role) => {
        const owner = role ? seatExecutionScope(tx, role) : { scope: 'world' as const, worldId: world.worldId };
        return { owner, ...workDirectory(tx, owner, role) };
      }, link, envelope);
    },
    async acknowledge(link: AuthenticatedMailLink, acknowledgement: PeerMailAcknowledgement) {
      commit('devices.acknowledgeMail', tx => acknowledgePeerMail(tx, index, link, acknowledgement));
    },
  };
}
