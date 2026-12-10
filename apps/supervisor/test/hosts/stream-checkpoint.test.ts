import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { replayCheckpoint } from '../../src/peer-streams.js';
import { originalRound } from '../stage-3/task-17/fixture.js';

it('replays the bound disk outbox in usage then terminal order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-checkpoint20-'));
  const { frame: { launch }, context: { challenge } } = originalRound();
  const stop = new AbortController(), report = vi.fn(async (_method: string, _params: any) => true);
  const dir = join(root, 'trees', launch.tree.launchId), path = join(dir, 'driver.json');
  try {
    await mkdir(dir, { recursive: true });
    const { round } = launch.permit.binding, target = { round, vendorSessionId: 'native', vendorConnectionGeneration: 1 };
    const usage = { rawSourceId: 'meter', meterSequence: 1, parentInclusion: 'unknown', reading: { sourceId: 'meter',
      consumptionId: launch.permit.consumptionId, model: launch.permit.binding.model, tokens: { output: 3 },
      basis: { kind: 'reported', sourceRef: 'meter', observedAtMs: 1, confidence: 'high' } } };
    await writeFile(path, JSON.stringify({ tree: launch.tree, host: { driverLaunchId: 'retained' },
      admission: { requestId: launch.header.requestId, digest: launch.parameterDigest, permit: launch.permit },
      reports: [{ id: 'terminal', order: 2, report: { kind: 'driver.terminal', target, state: 'completed', sourceRef: 'terminal' } }],
      extraReports: [{ id: 'usage', order: 1, report: { kind: 'driver.meterReading', target, usage,
        session: { tree: launch.tree, driverLaunchId: 'retained', vendorInstanceId: 'vendor' } } }] }));
    await replayCheckpoint(root, launch, challenge, report, stop.signal);
    expect(report.mock.calls.map(([method, p]) => [method, p.report.header.requestId, p.challenge, p.report.kind])).toEqual([
      ['retainedReport', 'usage', challenge.challenge, 'driver.meterReading'],
      ['retainedReport', 'terminal', challenge.challenge, 'driver.terminal'],
    ]);
  } finally { stop.abort(); await rm(root, { recursive: true, force: true }); }
});
