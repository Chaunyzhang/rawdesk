import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { officialPeerHost } from '../../src/peer-host.js';
import { peerExecutor } from '../../src/peer-executor.js';
import { publishRecord, readRecord, saveEntry } from '../../src/inventory.js';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { originalRound } from '../support/original-round.js';

it('a restarted executor returns its original durable refusal after the native host exits', async () => {
  const boot = vi.spyOn(processIdentity, 'bootId').mockResolvedValue('executor-boot');
  const scratch = await mkdtemp(join(tmpdir(), 'rd-g13-executor-'));
  const { frame, link, context } = originalRound(), { launch } = frame;
  const root = join(scratch, 'instances', link.execution.instanceId);
  const rpc = { bind: vi.fn(), unbind: vi.fn() };
  const host = officialPeerHost(root, link.execution, root, root, rpc);
  const complete = Promise.withResolvers<void>();
  const signal = new AbortController().signal, { requestId } = launch.header;
  const saved = { tree: launch.tree, host: { driverLaunchId: 'driver', generation: 1 },
    admission: { permit: launch.permit, digest: launch.parameterDigest, requestId, receipt: { state: 'notSent', sourceRef: requestId } } };
  const file = join(root, 'trees', launch.tree.launchId, 'driver.json');
  const consume = vi.fn(async (method, permit) => {
    expect(method).toBe('consume');
    expect(permit).toEqual(launch.permit);
    return 'consumed';
  });
  const run = vi.fn(async (_frame, _context, _signal, callback) => {
    await callback('consume', launch.permit);
    await publishRecord(file, saved);
    complete.resolve();
  });
  try {
    const executor = peerExecutor(root, link.execution, run, host);
    expect(await executor.open(link, frame, context, signal, consume)).toMatchObject({ state: 'accepted' });
    await complete.promise;
    const next = { ...link, connectionGeneration: link.connectionGeneration + 1, engineLaunchId: 'replacement' };
    const restarted = peerExecutor(root, link.execution, run, host);
    const found = await restarted.lookup(next, launch);
    expect(found).toMatchObject({ state: 'rejected', rejection: { permitId: launch.permit.permitId, dispatch: 'notSent',
      attemptId: launch.permit.binding.round.attemptId, header: { requestId, connectionGeneration: next.connectionGeneration } } });
    expect(await restarted.lookup(next, launch)).toEqual(found);
    await saveEntry(root, { tree: launch.tree, execution: link.execution, controller: launch.header.sender,
      bootId: 'previous-boot', executableDigest: 'a'.repeat(64), controlSocket: join(root, 'control') }, true);
    const challenge = { ...context.challenge, challenge: 'original-challenge', header: {
      ...launch.header, engineLaunchId: next.engineLaunchId, connectionGeneration: next.connectionGeneration } };
    const resume = (report: Parameters<typeof host.resume>[4]) =>
      host.resume(launch, next, challenge, true, report, signal, () => { throw Error('No native process is live'); });
    await expect(resume(async () => { throw Error('lost acknowledgment'); })).rejects.toThrow('lost acknowledgment');
    expect(rpc.unbind).not.toHaveBeenCalled();
    expect(await restarted.originals(link.world)).toEqual([launch]);
    const report = vi.fn(async () => ({ kind: 'driver.reportAck' }));
    expect(await resume(report)).toBeUndefined();
    expect(report.mock.calls).toEqual([['retainedReport', { challenge: challenge.challenge, driverLaunchId: 'driver', report: found.rejection }]]);
    expect(rpc.unbind.mock.calls).toEqual([[launch]]);
    expect(await peerExecutor(root, link.execution, run, host).originals(link.world)).toEqual([]);
    expect(await readRecord(file)).toEqual(saved);
    expect(await restarted.lookup(next, launch)).toEqual(found);
    for (const field of ['requestId', 'digest', 'receipt'] as const) {
      await publishRecord(file, { ...saved, admission: { ...saved.admission, [field]: field === 'receipt' ?
        { state: 'notSent', sourceRef: 'other-request' } : 'other' } });
      await expect(host.inspect(launch, next)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    }
    expect(consume).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  } finally { boot.mockRestore(); host.detach(); await rm(scratch, { recursive: true, force: true }); }
});
