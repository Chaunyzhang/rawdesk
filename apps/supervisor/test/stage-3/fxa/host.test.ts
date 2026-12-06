import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { executionDigest, type ExecutionIntent } from '@rawdesk/contracts/harness';
import { officialPeerHost } from '../../../src/peer-host.js';
import { peerDecisions } from '../../../src/peer-decisions.js';
import type { Host } from '../../../src/host-session.js';
import { originalRound } from '../task-17/fixture.js';

it('routes interventions on the current generation and binds permission replies to the original one', async () => {
  const { frame: { launch, inputs }, link } = originalRound();
  const { header, permit, tree } = launch, { round } = permit.binding;
  const host = officialPeerHost(tmpdir(), link.execution, tmpdir(), tmpdir());
  const live = { ...link, connectionGeneration: link.connectionGeneration + 1 };
  try {
    const execute = (intent: ExecutionIntent, sessionTree = tree) => {
      const frame = { kind: 'harness.execute' as const, header: { ...header, connectionGeneration: live.connectionGeneration },
        intent, session: { tree: sessionTree, driverLaunchId: 'driver', vendorInstanceId: 'vendor' }, target: { round,
          vendorSessionId: 'vendor', vendorConnectionGeneration: 1 }, permit, originalRequestId: 'original' };
      return host.control(launch, live, { action: 'execute', frame: { ...frame, parameterDigest: intent.kind === 'formReply' || intent.kind === 'permissionReply' ? 'original-digest' : executionDigest({ ...frame, intent }) },
        tree, round, requestId: header.requestId }, new AbortController().signal);
    };
    for (const intent of [{ kind: 'intervene', inputs }, { kind: 'formReply', answers: [{ fieldId: 'a', text: 'answer' }] },
      { kind: 'stopSubagent', child: { taskId: 'child', taskGeneration: 1 } }] as ExecutionIntent[])
      expect(await execute(intent)).toMatchObject({ state: 'notSent' });
    await expect(execute({ kind: 'interrupt' }, { ...tree, treeGeneration: 9 })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(execute({ kind: 'permissionReply', actionId: 'a', basis: 'notListed', decision: 'allow', toolCallId: 'tool' }))
      .rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally { host.detach(); }
});

it.each([true, false])('preserves the live child permission in either report order (%s)', async childFirst => {
  const dir = await mkdtemp(join(tmpdir(), 'fxa-site-'));
  const { frame: { launch }, link } = originalRound();
  const host = { tree: launch.tree, child: new EventEmitter(), seat: launch.permit.binding.round, environment: {} } as unknown as Host;
  const decisions = peerDecisions(dir, dir, new Map([[host.tree.launchId, host]]));
  const target = { round: launch.permit.binding.round, vendorSessionId: 'v', vendorConnectionGeneration: 1 };
  const ask = { kind: 'driver.approvalPending', target, vendorRequestId: 'q', sourceRef: 'raw', toolCallId: 't' };
  const child = { kind: 'driver.subagent', event: 'approvalPending', target, requestId: 'q', child: { taskId: 'c', taskGeneration: 1 } };
  const controller = new AbortController();
  const query = { actionId: JSON.stringify([target.round.attemptId, 'action', 'raw', 't']) };
  const observe = () => decisions.observe(link.company, link.connectionGeneration, link.engineLaunchId, query);
  try {
    await decisions.bind(host, dir, dir, launch, controller.signal, async () => ({}));
    for (const report of childFirst ? [child, ask] : [ask, child]) decisions.reported(host, report);
    decisions.reported(host, { kind: 'driver.terminal', target });
    expect(await observe()).toMatchObject({ native: ask });
    decisions.reported(host, { ...child, event: 'terminal' });
    expect(await observe()).not.toHaveProperty('native');
  } finally { controller.abort(); await rm(dir, { recursive: true, force: true }); }
});
