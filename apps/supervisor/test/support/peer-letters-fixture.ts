import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import { sameWorld, type ChunkManifest, type ChunkProgress, type ChunkTransferRef, type ChunkWriteHeader, type PeerHello,
  type PeerMailAcknowledgement, type PeerMailEnvelope } from '@rawdesk/contracts/devices';
import { localFailure } from '@rawdesk/device-transport/local';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
export const [{ office, peer, wire }, { A, B }, { completePeerLetter }, { peerSendReleased }, { letterCompletion }] = await Promise.all([
  'apps/engine/test/support/office.ts', 'apps/engine/test/support/attachments-world.ts',
  'packages/command-runtime/src/peer-inbox.ts', 'packages/command-runtime/src/peer-outbox.ts',
  'apps/engine/src/runtime/final-collection.ts',
].map(load));

export const row = (db: DatabaseSync, domain: string, id: string) => {
  const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  return found && JSON.parse(String(found.value_json));
};
export const all = (db: DatabaseSync, domain: string) => db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence,id')
  .all(domain).map(found => JSON.parse(String(found.value_json)));
export const written = (db: DatabaseSync) => db.prepare(`SELECT (SELECT count(*) FROM current_rows) AS row_count,
  (SELECT max(commit_sequence) FROM current_rows) AS row_commit, (SELECT count(*) FROM events) AS event_count,
  (SELECT count(*) FROM outbox) AS outbox_count, (SELECT count(*) FROM command_receipts) AS receipt_count,
  (SELECT commit_sequence FROM world_state) AS world_commit`).get();

export type Site = any;

type Store = { db: DatabaseSync; world: WorldAddress; owner: unknown; writer: any };

// Where no round consumed a local copy, one writer commit records the consumption facts with the fields the round
// ingest writes.
export function consumeLetters(store: Store, messageIds: string[]) {
  const commandId = randomUUID();
  store.writer.commit({ protocolMajor: 1, commandId, method: 'test.consumeLetters', target: store.world, params: {} }, store.owner, (tx: any) => {
    for (const messageId of messageIds) {
      const mail = tx.readRow({ domain: 'conversations.message', id: messageId }).value;
      for (const role of mail.recipients.filter((recipient: RoleAddress) => sameWorld(recipient, store.world))) {
        const id = JSON.stringify([messageId, role.roleId]);
        const round = { role, sessionId: 'consume', occupancyGeneration: 1, attemptId: 'consume/' + id, roundId: 'consume/' + id };
        for (const [domain, consumed] of [['conversations.delivery', { status: 'consumed', commitSequence: tx.commitSequence }],
          ['conversations.roundDelivery', { state: 'consumed', evidenceRef: 'consume/' + id, round }]] as const) {
          const found = tx.readRow({ domain, id });
          if (found && (found.value.status ?? found.value.state) !== 'consumed') tx.apply({ rows: [{ ref: { domain, id }, expectedVersion: found.version,
            next: { version: found.version + 1, value: { ...found.value, ...consumed } } }] });
        }
      }
    }
    return { status: 'applied', commandId, result: {}, commitSequence: tx.commitSequence };
  });
}

// The real G15 deletion transaction then finishes every processed letter.
export function finishLetters(store: Store, messageIds: string[]) {
  consumeLetters(store, messageIds);
  const letters = letterCompletion(store.db, store.world);
  const completed: { messageId: string; position: { commitSequence: number; ordinal: number } }[] = [];
  while (letters.queued()) completed.push(...letters.complete(store.writer, store.owner).completed);
  return messageIds.map(messageId => {
    const finished = completed.find(letter => letter.messageId === messageId);
    if (!finished) throw new Error('The deletion transaction kept letter ' + messageId);
    const { position } = finished;
    const { conversation_id: conversationId } = store.db.prepare('SELECT conversation_id FROM memory_message_completions WHERE message_id=?')
      .get(messageId) as { conversation_id: string };
    return { messageId, conversationId, position };
  });
}

// Finishes one received letter on the receiving world.
export function finishLetter(site: Site, id: string) {
  return finishLetters(site, [row(site.db, 'devices.peerLetter', id).messageId])[0]!;
}

// Two paired offices with in-process control and chunk channels. Each side receives chunks into its own store.
export function sites(root: string) {
  const opened = new Map<string, Site>();
  const receivers = new Map<string, ReturnType<typeof createChunkReceiver>>();
  const methods = Object.fromEntries(['devices.receiveMail', 'devices.acknowledgeMail', 'devices.lookupMail',
    ...['open', 'status', 'write', 'finish', 'cancel'].map(name => 'artifacts.chunk.' + name)].map(name => [name, 1]));
  const state = { online: true, chunks: false, processed: [] as PeerMailAcknowledgement[], letters: [] as PeerMailEnvelope[] };
  const hello = (local: WorldAddress, remote: WorldAddress, channel: 'control' | 'chunks'): PeerHello => ({
    source: peer(local), target: peer(remote), protocolMajors: [1], sourceGeneration: 1, connectionGeneration: 1, channel });
  function open(local: WorldAddress, remote: WorldAddress) {
    const site = office(root, local, peer(remote), {
      async control() {
        if (!state.online) throw localFailure('HOST_OFFLINE');
        return { peer: peer(remote), trustVersion: 1, connectionGeneration: 1, sourceGeneration: 1, commandVersions: methods };
      },
      async send(target: WorldAddress, _generation: number, w: any) {
        if (!state.online) throw localFailure('HOST_OFFLINE');
        if (!sameWorld(target, remote)) throw localFailure('PEER_IDENTITY_MISMATCH');
        if (w.method === 'devices.acknowledgeMail' && w.params.payload.state === 'processed') state.processed.push(w.params.payload);
        if (w.method === 'devices.receiveMail') state.letters.push(w.params.payload);
        return opened.get(remote.worldId).mail.incoming({ method: w.method, hello: hello(local, remote, 'control'), payload: w.params.payload });
      },
      async chunk(_target: WorldAddress, _generation: number, w: any, bytes: Uint8Array | undefined, signal: AbortSignal) {
        if (!state.online || !state.chunks) throw localFailure('HOST_OFFLINE');
        const input = { wire: w, hello: hello(local, remote, 'chunks') };
        const engine = opened.get(remote.worldId).artifacts, receiver = receivers.get(remote.worldId)!;
        await engine.incoming(input);
        let progress: ChunkProgress;
        if (w.method === 'artifacts.chunk.open') progress = await receiver.open(w.params.payload as ChunkManifest, signal);
        else if (w.method === 'artifacts.chunk.write') progress = await receiver.write(w.params.payload as ChunkWriteHeader, bytes!, signal);
        else if (w.method === 'artifacts.chunk.finish') progress = await receiver.finish(w.params.payload as ChunkTransferRef, signal);
        else throw localFailure('PROTOCOL_UNSUPPORTED');
        await engine.incoming({ ...input, progress });
        return progress;
      },
    });
    opened.set(local.worldId, site);
    return site;
  }
  const a = open(A, B), b = open(B, A);
  for (const [world, site] of [[A, a], [B, b]] as const) {
    const chunkRoot = join(site.options.endpoint.instanceRoot, 'worlds', 'world-' + world.worldId, 'artifacts', 'chunks');
    mkdirSync(chunkRoot, { recursive: true });
    receivers.set(world.worldId, createChunkReceiver(chunkRoot, { syncDirectory: async () => {}, syncFile: async () => {} }));
  }
  return { a, b, state, hello, close: () => Promise.all([...opened.values()].map(site => site.close())) };
}
