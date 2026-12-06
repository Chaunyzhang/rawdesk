import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { executionDigest, type ExecutionFrame } from '@rawdesk/contracts/harness';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

it('reports and closes each permission in order when two arrive in one ACP read on a closed approval channel', async () => {
  const { tree, round, permit, open } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const target = { round, vendorSessionId: 'session-A', vendorConnectionGeneration: 1 };
  const recorded: string[] = [];
  const written: Record<string, unknown>[] = [];
  let sequence = 0;
  const adapter = vendorAdapter('agy', { session, accountRef: permit.binding.accountRef, cwd: 'workspace', systemPrompt: '',
    url: 'http://localhost/fixture', milestone: async () => {}, permissionsClosed: () => 'disconnected',
    live: frame => ({ execution: frame, link: { ...frame.header, local: device, peer: device } }),
    report(event) {
      if (event.kind === 'driver.approvalPending' || event.kind === 'driver.vendorReply')
        recorded.push(event.kind + '/' + event.vendorRequestId);
    },
    async write(frame) {
      written.push(frame);
      const result = frame.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } :
        frame.method === 'session/new' ? { sessionId: target.vendorSessionId } : undefined;
      if (result) queueMicrotask(() => receive([{ jsonrpc: '2.0', id: frame.id, result }]));
    },
  });
  function receive(frames: object[]) {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n').toString('base64') }, evidence);
  }
  await adapter.initialize();
  const command = { kind: 'harness.execute', header: header('submit'), session, permit, target,
    originalRequestId: 'open', intent: { kind: 'submit', inputs: open.inputs } } as const;
  const frame: ExecutionFrame = { ...command, parameterDigest: executionDigest(command) };
  expect(await adapter.execute(frame)).toMatchObject({ state: 'possiblySent' });
  const { permission } = JSON.parse(readFileSync(new URL('../../../../../fixtures/provider-streams/agy/round.json', import.meta.url), 'utf8'));
  receive([11, 12].map(id => ({ ...permission, id, params: { ...permission.params,
    toolCall: { ...permission.params.toolCall, toolCallId: 'call-' + id } } })));
  adapter.disconnectPermissions(header('detached'));
  expect(recorded).toEqual(['driver.approvalPending/11', 'driver.vendorReply/11', 'driver.approvalPending/12', 'driver.vendorReply/12']);
  expect(written.filter(item => 'result' in item)).toEqual([11, 12].map(id =>
    ({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })));
});
