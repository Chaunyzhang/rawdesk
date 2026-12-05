import { expect, it, vi } from 'vitest';
import { releaseUnsentAttempt } from '@rawdesk/occupancy/attempt';
import { companyReaders, groups, readTools, cliWire } from '../../../src/runtime/readers.js';
import { createSessionTools } from '../../../src/mcp/server.js';
import { observedCapabilities } from '../../../src/execution/capabilities.js';
import { business, company, editor, host, repo } from '../task-4/fixture.js';
import { running } from '../task-11/fixture.js';
import * as transport from '../../../src/execution/broker.js';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';

vi.mock('../../../src/execution/broker.js', async original => ({ ...await original<typeof transport>(), broker: vi.fn() }));
it('F-09 dispatches the MCP queries to the original role observation and execution holder', async () => {
  const f = running();
  f.report({ ...f.permission, toolName: 'publish' });
  const token = { ...f.round, role: editor, execution: host, tokenDigest: 'fixture', tree: f.session.tree, revoked: false, businessId: 'a' };
  const readers = companyReaders({ instance: host } as never, { localOwner: () => false } as never, { finalReader: () => ({
    request: ({ request }: { request: HarnessRequest<'occupancy.capabilities'> }) => observedCapabilities(f.db, request, () => true),
  }) } as never);
  const handlers = readTools(readers, { company: () => ({}), signal: new AbortController().signal } as never);
  const tools = createSessionTools(groups, handlers);
  const capacity = { activeTrees: [], queuedLaunchIds: [], execution: host };
  vi.mocked(transport.broker).mockResolvedValue(capacity);
  for (const [method, target] of [['occupancy.capacity', host], ['occupancy.capabilities', editor]] as const) {
    const command = { protocolMajor: 1, commandId: 'q', method, target, params: {} };
    expect(tools.byName.get(method.replace('.', '_'))).toBe(method);
    const outer = method === 'occupancy.capacity' ? company : editor;
    expect(cliWire({ ...command, target: outer, method: 'session.query', params: { secret: 'fixture', command } })).toBe(true);
    const result = await tools.call(command, token);
    if (method === 'occupancy.capacity') {
      expect(result).toEqual(capacity);
      expect(transport.broker).toHaveBeenCalledWith(expect.anything(), { occupancy: { method, target, params: {} } });
      vi.mocked(transport.broker).mockRejectedValueOnce(new transport.BrokerNotConnected('offline'));
      await expect(tools.call(command, token)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE', correlationId: 'q' } });
    } else expect(result).toMatchObject({ runtime: { accountRef: f.frame.permit.binding.accountRef }, runtimeSourceRef: 'raw/open',
      features: { open: { state: 'observedOnly' }, preExecutionApproval: { state: 'observedOnly', sourceRef: f.permission.sourceRef } }, subagents: { output: { state: 'unknown' } } });
  }
});

it('F-09 retains observed capabilities while a later round on the same seat is opening', () => {
  const f = running();
  f.finish(f.frame);
  f.post(business('a'), 'next', repo, editor);
  const next = f.open(editor, business('a'), repo);
  expect(next.round.sessionId).toBe(f.round.sessionId);
  expect(next.round.attemptId).not.toBe(f.round.attemptId);
  const command = { protocolMajor: 1, method: 'occupancy.capabilities' as const, commandId: 'cap', target: editor, params: {} };
  expect(observedCapabilities(f.db, command, () => true).report.runtimeSourceRef).toBe('raw/open');
  f.write(tx => tx.apply(releaseUnsentAttempt(tx, next.round)));
  expect(observedCapabilities(f.db, command, () => true).report.runtimeSourceRef).toBe('raw/open');
  expect(() => observedCapabilities(f.db, { ...command, params: { accountRef: 'other' } }, () => true))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'NOT_FOUND' }) }));
});
