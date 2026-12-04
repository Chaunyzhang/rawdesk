import { expect, it } from 'vitest';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { roundReportMessages, type RoundMessageContext } from '../../../src/execution/round-messages.js';
import { ceo, company, fixture, global, host, office, owner } from '../task-4/fixture.js';

it('correlates the checkpoint, stored capabilities and negotiated V2 open with the issued company permit', async () => {
  const f = fixture();
  try {
    expect(f.post(global, 'letter', office).status).toBe('received');
    const { frame, intent } = f.open(ceo, global, office);
    const { tree, header } = frame;
    const challenge = { kind: 'tree.challenge', header, tree, challenge: 'nonce' };
    const link = { local: host, peer: host, engineLaunchId: header.engineLaunchId, connectionGeneration: header.connectionGeneration };
    const context = { state: { relinquished: false }, db: f.db, commit: companyCommit(f.writer, company, owner),
      frame, intent, challenge, link, handshaken: false } as RoundMessageContext;
    const report = (params: object) => roundReportMessages.report!(context, { method: 'report', id: 'rpc', params });
    expect(await report({ kind: 'driver.checkpoint', header, tree, challenge: challenge.challenge, driverLaunchId: 'host', positions: [] }))
      .toMatchObject({ result: { handshake: { reportVersions: { 'driver.commandCapabilities': 1 } } } });
    const capabilities = { kind: 'driver.commandCapabilities', header: { ...header, requestId: 'cap' },
      tree, driverLaunchId: 'host', commandVersions: { 'harness.execute': 1, 'driver.openRoundV2': 1 } };
    await expect(report({ ...capabilities, driverLaunchId: 'stale' })).rejects.toThrow();
    const digest = openRoundDigest(frame);
    expect(await report(capabilities)).toMatchObject({ result: {
      issued: { permit: frame.permit, originalRequestId: header.requestId, parameterDigest: digest },
      open: { kind: 'driver.openRoundV2', inputs: frame.inputs, header, parameterDigest: digest },
    } });
    expect(f.write(tx => tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value))
      .toMatchObject({ tree, link, driverLaunchId: 'host', commandVersions: capabilities.commandVersions });
  } finally { f.db.close(); }
});
