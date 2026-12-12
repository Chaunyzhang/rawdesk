import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createDiagnostics } from '../../src/log.js';
import { lost, slowest, traceOf } from '../../src/query.js';

it('follows one command id through every process, including what only the attempt knows, and lists the segment that never ended', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-trace-'));
  try {
    let clock = Date.parse('2026-12-11T08:00:00Z');
    const now = () => clock;
    const desktop = createDiagnostics({ root, component: 'desktop', build: 'b', launchId: 'd', now });
    const engine = createDiagnostics({ root, component: 'engine', build: 'b', launchId: 'e', now });
    const host = createDiagnostics({ root, component: 'driver-host', build: 'b', launchId: 'h', now });
    const total = desktop.span('desktop.request', { commandId: 'send-1' });
    clock += 5;
    const command = engine.span('engine.command', { commandId: 'send-1' });
    engine.mark('received', { commandId: 'send-1', correlationId: 'msg-a' }, clock);
    clock += 40;
    command.end('received');
    engine.op({ method: 'conversation.send', commandId: 'send-1', kind: 'command', result: 'received', durationMs: 40 });
    clock += 100;
    host.mark('hostReceived', { correlationId: 'msg-a', attemptId: 'attempt-1' }, clock);
    host.span('driver-host.open', { attemptId: 'attempt-1', correlationId: 'msg-a' });
    // The vendor process and its failure carry only the attempt id.
    host.span('vendor.process', { attemptId: 'attempt-1' }).end('eof');
    host.fault(Object.assign(new Error('x'), { code: 'EPIPE' }), { segment: 'driver-host.round', attemptId: 'attempt-1' });
    total.end('ok');
    engine.op({ method: 'roster.read', commandId: 'read-1', kind: 'query', result: 'read', durationMs: 900 });
    await Promise.all([desktop.flush(), engine.flush(), host.flush()]);

    const trace = await traceOf(root, 'send-1', { since: 0 });
    expect(trace.segments.map(s => [s.component, s.segment, s.durationMs ?? null, s.offsetMs]))
      .toEqual([['desktop', 'desktop.request', 145, 0], ['engine', 'engine.command', 40, 5], ['driver-host', 'driver-host.open', null, 145],
        ['driver-host', 'vendor.process', 0, 145]]);
    expect(trace.marks.map(m => [m.component, m.segment, m.offsetMs])).toEqual([['engine', 'received', 5], ['driver-host', 'hostReceived', 145]]);
    expect(trace.open).toEqual(['driver-host/driver-host.open']);
    expect(trace.lines.map(line => [line.component, line.kind, line.code ?? line.result])).toEqual([['engine', 'op', 'received'], ['driver-host', 'fault', 'EPIPE']]);
    expect((await lost(root, { since: 0, now: clock + 120_000 })).map(s => s.segment)).toEqual(['driver-host.open']);
    expect((await slowest(root, { since: 0, limit: 1 }))[0]).toMatchObject({ method: 'roster.read', durationMs: 900 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
