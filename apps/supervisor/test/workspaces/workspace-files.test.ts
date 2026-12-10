import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkWorkspaceTransferReceipt, type WorkspaceTransferReceipt } from '@rawdesk/contracts/devices';
import type { TransferWorkspaceParams, WorkspaceFileContents, WorkspaceListing } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { address, route, wire, workspaceNetwork } from './paired-workspaces.js';

const origExec = DatabaseSync.prototype.exec;
beforeAll(() => {
  DatabaseSync.prototype.exec = function (sql: string) {
    return origExec.call(
      this,
      sql.replace(/PRAGMA synchronous=FULL/g, 'PRAGMA synchronous=NORMAL').replace(/PRAGMA fullfsync=ON/g, 'PRAGMA fullfsync=OFF'),
    );
  };
});
afterAll(() => { DatabaseSync.prototype.exec = origExec; });

it('copies a selected directory file and resumes only the missing block through real paired channels', async () => {
  const network = workspaceNetwork();
  const offsets: number[] = [];
  let interrupt = true, malformed = false;
  const abort = new AbortController(), { signal } = abort;
  try {
    const a = await network.start('a', receiver => ({
      operations: receiver.operations,
      async *deliver(kind, request, hello, signal, bytes) {
        if (request.method === 'workspaces.copyOpen' && malformed) {
          yield { progress: 'malformed' };
          return;
        }
        if (request.method === 'workspaces.copyBlock') {
          const offset = (request.params.header as { chunk: { offset: number } }).chunk.offset;
          offsets.push(offset);
          if (offset > 0 && interrupt) {
            interrupt = false;
            throw localFailure('HOST_OFFLINE', request.commandId);
          }
        }
        yield* receiver.deliver(kind, request, hello, signal, bytes);
      },
    }));
    const b = await network.start('b');
    const peer = await a.connect(b, signal);
    expect(peer.connectionGeneration).toBe(2);
    const selected = Buffer.concat([Buffer.alloc(270_000, 65), Buffer.from('selected end')]);
    writeFileSync(join(b.files, 'selected.txt'), selected);
    writeFileSync(join(b.files, 'unselected.txt'), 'keep on source');
    const list = wire(b.peer.address, 'workspaces.list', address(b.peer.address));
    const page = await peer.client.query(route(list, 'Read'), signal) as WorkspaceListing;
    expect(page.position.connectionGeneration).toBe(2);
    const read = wire(b.peer.address, 'workspaces.read', { location: address(b.peer.address, 'selected.txt') });
    const file = await peer.client.query(route(read, 'Read'), signal) as WorkspaceFileContents;
    const params: TransferWorkspaceParams = { source: page.revision!, files: [file.revision], destination: address(a.peer.address) };
    const transfer = wire(b.peer.address, 'workspaces.transfer', params);
    expect(await peer.client.command(route(transfer, 'Write'), signal)).toMatchObject({ state: 'transferring' });
    const receipt = await peer.client.command(route(transfer, 'Write'), signal) as WorkspaceTransferReceipt;
    expect(checkWorkspaceTransferReceipt({ commandId: transfer.commandId, params }, receipt)).toBeUndefined();
    expect(receipt.state).toBe('received');
    expect(receipt.chunks[0]?.received).toHaveLength(2);
    expect(offsets).toEqual([0, 262_144, 262_144]);
    expect(receipt.chunks[0]?.readableAs?.version.holder).toEqual(a.peer.address);
    expect(readFileSync(join(a.files, 'selected.txt'))).toEqual(selected);
    expect(readFileSync(join(b.files, 'selected.txt'))).toEqual(selected);
    expect(existsSync(join(a.files, 'unselected.txt'))).toBe(false);
    expect(await peer.client.command(route(transfer, 'Write'), signal)).toEqual(receipt);

    malformed = true;
    const malformedCall = wire(b.peer.address, 'workspaces.transfer', { ...params, destination: address(a.peer.address, 'bad-progress') });
    await expect(peer.client.command(route(malformedCall, 'Write'), signal))
      .rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED', correlationId: malformedCall.commandId } });
    expect(existsSync(join(a.files, 'bad-progress'))).toBe(false);
    const missing = route(wire(b.peer.address, 'workspaces.list', address(b.peer.address, 'missing')), 'Read');
    await expect(peer.client.query(missing, signal)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    rmSync(b.configPath);
    await expect(peer.client.query(route(list, 'Read'), signal)).rejects.toMatchObject({
      error: { code: 'ACCESS_DENIED', correlationId: list.commandId },
    });
    b.revoke(a.peer);
    await expect(peer.client.query(route(list, 'Read'), signal)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally { abort.abort(); await network.close(); }
});

it('rejects traversal of an independent pairing between the source holder and a third world', async () => {
  const network = workspaceNetwork(), abort = new AbortController(), { signal } = abort;
  try {
    const a = await network.start('a'), b = await network.start('b'), c = await network.start('c');
    const peer = await a.connect(b, signal);
    await b.connect(c, signal);
    writeFileSync(join(b.files, 'private-to-pair.txt'), 'shared with A only at B');
    const listing = await peer.client.query(route(wire(b.peer.address, 'workspaces.list', address(b.peer.address)), 'Read'), signal) as WorkspaceListing;
    const file = await peer.client.query(route(wire(b.peer.address, 'workspaces.read', {
      location: address(b.peer.address, 'private-to-pair.txt'),
    }), 'Read'), signal) as WorkspaceFileContents;
    const transfer = wire(b.peer.address, 'workspaces.transfer', {
      source: listing.revision!, files: [file.revision], destination: address(c.peer.address),
    });
    await expect(peer.client.command(route(transfer, 'Write'), signal)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(existsSync(join(c.files, 'private-to-pair.txt'))).toBe(false);
  } finally { abort.abort(); await network.close(); }
});
