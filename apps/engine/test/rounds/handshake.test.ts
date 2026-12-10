import { expect, it } from 'vitest';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { roundReportMessages, type RoundMessageContext } from '../../src/execution/round-messages.js';
import { ceo, world, fixture, global, host, office, owner } from '../stage-2/task-4/fixture.js';

it('correlates the checkpoint and V2 open with the issued world permit', async () => {
  const f = fixture();
  try {
    expect(f.post(global, 'letter', office).status).toBe('received');
    const { frame, intent } = f.open(ceo, global, office);
    const { tree, header } = frame;
    const challenge = { kind: 'tree.challenge', header, tree, challenge: 'nonce' };
    const link = { local: host, peer: host, engineLaunchId: header.engineLaunchId, connectionGeneration: header.connectionGeneration };
    const context = { state: { relinquished: false }, db: f.db, commit: worldCommit(f.writer, world, owner),
      frame, intent, challenge, link, handshaken: false } as RoundMessageContext;
    const report = (params: object) => roundReportMessages.report!(context, { method: 'report', id: 'rpc', params });
    const capabilities = { permissionReply: false, formReply: false, interrupt: false, intervene: false,
      stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };
    const checkpoint = { kind: 'driver.checkpoint', header, tree, challenge: challenge.challenge, driverLaunchId: 'host', capabilities, positions: [] };
    await expect(report({ ...checkpoint, challenge: 'stale' })).rejects.toThrow();
    const digest = openRoundDigest(frame);
    expect(await report(checkpoint)).toMatchObject({ result: {
      issued: { permit: frame.permit, originalRequestId: header.requestId, parameterDigest: digest },
      open: { kind: 'driver.openRoundV2', inputs: frame.inputs, header, parameterDigest: digest },
    } });
    expect(f.write(tx => tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value))
      .toMatchObject({ tree, link, driverLaunchId: 'host' });
  } finally { f.db.close(); }
});
