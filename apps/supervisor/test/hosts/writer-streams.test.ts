import { crc32 } from 'node:zlib';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { inventoryKey, publishRecord, saveEntry } from '../../src/inventory.js';
import { peerRoundRoute } from '../../src/peer-round-route.js';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { originalRound } from '../support/original-round.js';

function framedSegment(sequence: bigint, text: string) {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(13);
  header.writeBigInt64LE(sequence, 0);
  header.writeUInt32LE(payload.length, 8);
  header[12] = 0;
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32LE(crc32(payload, crc32(header)), 0);
  return Buffer.concat([header, trailer, payload]);
}

it('stops the old writer stream on handoff and stops the active stream when the route closes', async () => {
  const boot = vi.spyOn(processIdentity, 'bootId').mockResolvedValue('current-boot');
  const snap = vi.spyOn(processIdentity, 'readProcessSnapshot').mockResolvedValue(new Map());
  const { frame: { launch }, link, context: { account } } = originalRound();
  const root = mkdtempSync(join(tmpdir(), 'rd-streams20-'));
  const control = new AbortController(), channel = new AbortController();
  const peer = { mode: 'world' as const, address: launch.header.sender, worldId: link.world.worldId, fingerprint: 'a'.repeat(64) };
  const subject = { peer, connectionGeneration: link.connectionGeneration };
  let engine = launch.header.engineLaunchId;
  const request = vi.fn(async () => ({ request: { kind: 'driver.handshake', tree: launch.tree, challenge: 'ch-1', header: { ...launch.header, engineLaunchId: engine } }, active: true }));

  const firstSent = Promise.withResolvers<void>();
  const firstStopped = Promise.withResolvers<void>();
  const secondSent = Promise.withResolvers<void>();
  const secondStopped = Promise.withResolvers<void>();
  const seenEngines: string[] = [];

  const chunk = vi.fn(async (_peer: unknown, _generation: number, wire: WireCommandEnvelope, _bytes: Buffer, stop: AbortSignal) => {
    const id = (wire.params as { segment: { header: { engineLaunchId: string } } }).segment.header.engineLaunchId;
    seenEngines.push(id);
    const stopped = id === 'new-writer' ? secondStopped : firstStopped;
    if (id === 'new-writer') secondSent.resolve();
    else firstSent.resolve();
    return new Promise<never>((_resolve, reject) => {
      if (stop.aborted) {
        stopped.resolve();
        reject(stop.reason);
        return;
      }
      stop.addEventListener('abort', () => {
        stopped.resolve();
        reject(stop.reason);
      }, { once: true });
    });
  });

  const endpoint = { instanceId: link.execution.instanceId, instanceRoot: root };
  const route = peerRoundRoute(endpoint, root, () => ({
    live: () => ({ ...subject, trustVersion: 1, signal: control.signal, commandVersions: { 'execution.segment': 1 } }),
    request,
    chunk,
  }));

  try {
    await saveEntry(root, {
      tree: launch.tree,
      execution: link.execution,
      controller: launch.header.sender,
      executableDigest: 'a'.repeat(64),
      bootId: 'prior-boot',
      controlSocket: join(root, 'unused.sock'),
      proxy: { pid: 999999, parentPid: 1, processGroupId: 999999, startedAtUnixMicros: 1 },
      agent: { pid: 999998, parentPid: 999999, processGroupId: 999999, startedAtUnixMicros: 1 },
    }, true);
    await publishRecord(join(root, 'peer-launches', inventoryKey([launch.tree.launchId]) + '.json'), {
      launch,
      account,
      contextDigest: 'ctx',
      phase: 'opened',
    });
    const spool = join(root, 'trees', launch.tree.launchId, 'spool');
    mkdirSync(spool, { recursive: true });
    await publishRecord(join(spool, 'position.json'), {
      tree: launch.tree,
      remote_origin: { execution: link.execution, tree: launch.tree, round: launch.permit.binding.round },
      next: 2,
    });
    writeFileSync(join(spool, '0000000000000001.seg'), framedSegment(1n, 'segment'));

    const options = route.options({ kind: 'test', address: link.execution, mode: 'executor' });
    options.chunksReady!(subject, channel.signal);
    await firstSent.promise;
    expect(seenEngines).toEqual([launch.header.engineLaunchId]);

    engine = 'new-writer';
    const deliver = options.remote!.deliver!;
    for await (const _ of deliver('command', {
      method: 'execution.resumeStreams',
      target: link.execution,
      commandId: 'resume',
      protocolMajor: 1,
      params: { engineLaunchId: engine },
    }, { source: peer, connectionGeneration: link.connectionGeneration } as Parameters<typeof deliver>[2], control.signal)) {}

    await firstStopped.promise;
    await secondSent.promise;
    expect(seenEngines).toEqual([launch.header.engineLaunchId, 'new-writer']);

    await route.close();
    await secondStopped.promise;
    expect(seenEngines).toHaveLength(2);
  } finally {
    boot.mockRestore();
    snap.mockRestore();
    await route.close();
    rmSync(root, { recursive: true, force: true });
  }
});
