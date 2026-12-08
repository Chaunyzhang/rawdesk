import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { sameWorld, type ChunkManifest, type ChunkProgress, type ChunkTransferRef, type ChunkWriteHeader, type PeerHello,
  type PeerMailAcknowledgement, type PeerMailEnvelope } from '@rawdesk/contracts/devices';
import { localFailure } from '@rawdesk/device-transport/local';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
export const [{ office, peer, wire }, { A, B }, { completePeerLetter }, { peerSendReleased }] = await Promise.all([
  'apps/engine/test/stage-3/task-11/office.ts', 'apps/engine/test/stage-3/task-9/fixture.ts',
  'packages/command-runtime/src/peer-inbox.ts', 'packages/command-runtime/src/peer-outbox.ts',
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

// Stands in for G15's deletion transaction on the receiving world: the device record is completed in a real
// writer commit, then the letter's transport rows are removed and its completion marker is kept.
export function finishLetter(site: Site, id: string) {
  const letter = row(site.db, 'devices.peerLetter', id);
  const message = row(site.db, 'conversations.message', letter.messageId);
  const position = site.commit('test.finishLetter', (tx: any) => {
    const completed = { commitSequence: tx.commitSequence, ordinal: 0 };
    completePeerLetter(tx, id, completed);
    return completed;
  });
  for (const domain of ['execution.mailInput', 'conversations.roundDelivery', 'conversations.delivery'])
    site.db.prepare("DELETE FROM current_rows WHERE domain=? AND value_json ->> '$.messageId'=?").run(domain, letter.messageId);
  site.db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run(letter.messageId);
  site.db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?,?,?,?,?)')
    .run(site.world.worldId, letter.messageId, message.conversationId, position.commitSequence, position.ordinal);
  return { position, messageId: letter.messageId, conversationId: message.conversationId };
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
  for (const world of [A, B]) {
    const chunkRoot = join(root, world.instanceId, 'worlds', 'world-' + world.worldId, 'artifacts', 'chunks');
    mkdirSync(chunkRoot, { recursive: true });
    receivers.set(world.worldId, createChunkReceiver(chunkRoot));
  }
  return { a, b, state, hello, close: () => Promise.all([...opened.values()].map(site => site.close())) };
}
