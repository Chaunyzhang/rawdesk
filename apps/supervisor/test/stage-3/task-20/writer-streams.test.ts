import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { peerRoundRoute } from '../../../src/peer-round-route.js';
import { originalRound } from '../task-17/fixture.js';

const setup = vi.hoisted(() => ({ originals: vi.fn(), resume: vi.fn() }));
vi.mock('../../../src/peer-executor.js', () => ({ peerExecutor: () => ({ originals: setup.originals }) }));
vi.mock('../../../src/peer-host.js', () => ({ officialPeerHost: () => ({ resume: setup.resume, detach() {} }) }));

it('cancels the previous writer and closes the final stream when the route shuts down', async () => {
  const { frame: { launch }, link } = originalRound();
  const control = new AbortController(), channel = new AbortController();
  const peer = { mode: 'company' as const, address: launch.header.sender, companyId: link.company.companyId, fingerprint: 'a'.repeat(64) };
  const subject = { peer, connectionGeneration: link.connectionGeneration };
  const request = vi.fn(async () => ({ request: { header: { ...launch.header, engineLaunchId: engine } }, active: true }));
  const route = peerRoundRoute({ instanceId: link.execution.instanceId, instanceRoot: tmpdir() }, '/unused', () => ({
    live: () => ({ ...subject, trustVersion: 1, signal: control.signal, commandVersions: { 'execution.segment': 1 } }), request, chunk: vi.fn()
  }));
  let engine = launch.header.engineLaunchId;
  const options = route.options({ kind: 'test', address: link.execution, mode: 'executor' });
  let entered = Promise.withResolvers<AbortSignal>();
  setup.originals.mockResolvedValue([launch]);
  setup.resume.mockImplementation((_launch, _link, _request, _active, _report, signal) => entered.resolve(signal));
  try {
    options.chunksReady!(subject, channel.signal);
    const first = await entered.promise;
    entered = Promise.withResolvers<AbortSignal>();
    engine = 'new-writer';
    const deliver = options.remote!.deliver!;
    for await (const _ of deliver('command', { method: 'execution.resumeStreams', target: link.execution, commandId: 'resume',
      protocolMajor: 1, params: { engineLaunchId: engine } }, { source: peer, connectionGeneration: link.connectionGeneration } as Parameters<typeof deliver>[2], control.signal)) {}
    const second = await entered.promise;
    expect(first.aborted).toBe(true);
    await route.close();
    expect(second.aborted).toBe(true);
    expect(control.signal.aborted).toBe(false);
  } finally { await route.close(); channel.abort(); control.abort(); }
});
