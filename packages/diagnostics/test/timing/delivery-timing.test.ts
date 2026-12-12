import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { deliveryTiming, messageCorrelation } from '../../src/delivery-timing.js';
import { diagnosticsFor } from '../../src/log.js';
import { traceOf } from '../../src/query.js';

it('always traces message marks by command and keeps the batched experiment file opt-in', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-delivery-'));
  try {
    mkdirSync(join(root, 'logs'));
    const file = join(root, 'logs', 'delivery-timing.jsonl');
    await deliveryTiming(root)('world', ['first'], 'received', undefined, undefined, 'send-1');
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, '');
    const mark = deliveryTiming(root)!;
    const ids = ['first', 'second'];
    const flushed = mark('world', ids, 'received', 1);
    ids.length = 0;
    expect(deliveryTiming(root)!('world', ['first'], 'hostReceived', 2, 'attempt')).toBe(flushed);
    expect(mark('other-world', ['first'], 'received', 3)).toBe(flushed);
    expect(readFileSync(file, 'utf8')).toBe('');
    await flushed;
    const [a, b, c, d] = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(a).toEqual({ correlationId: expect.stringMatching(/^[a-f0-9]{64}$/), stage: 'received', atMs: 1 });
    expect(c).toEqual({ ...a, stage: 'hostReceived', atMs: 2, attemptId: 'attempt' });
    expect(new Set([a.correlationId, b.correlationId, d.correlationId]).size).toBe(3);
    unlinkSync(file);
    await mark('world', ['first'], 'stdinWritten', 4, 'attempt');
    expect(existsSync(file)).toBe(false);
    await diagnosticsFor(root).flush();
    const trace = await traceOf(root, 'send-1', { since: 0 });
    expect(trace.marks.filter(m => m.correlationId === messageCorrelation('world', 'first')).map(m => m.segment))
      .toEqual(expect.arrayContaining(['received', 'hostReceived', 'stdinWritten']));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
