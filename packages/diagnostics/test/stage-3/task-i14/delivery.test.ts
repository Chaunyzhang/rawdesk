import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { deliveryTiming } from '../../../src/delivery-timing.js';
import { localLog } from '../../../src/local-log.js';

it('batches marks after the caller yields and turns tracing off for resident writers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-delivery-'));
  try {
    mkdirSync(join(root, 'logs'));
    const file = join(root, 'logs', 'delivery-timing.jsonl');
    expect(deliveryTiming(root)).toBeUndefined();
    writeFileSync(file, '');
    const mark = deliveryTiming(root)!;
    const ids = ['first', 'second'];
    const flushed = mark('company', ids, 'received', 1);
    ids.length = 0;
    expect(deliveryTiming(root)!('company', ['first'], 'hostReceived', 2, 'attempt')).toBe(flushed);
    expect(mark('other-company', ['first'], 'received', 3)).toBe(flushed);
    expect(readFileSync(file, 'utf8')).toBe('');
    await flushed;
    const [a, b, c, d] = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(a).toEqual({ correlationId: expect.stringMatching(/^[a-f0-9]{64}$/), stage: 'received', atMs: 1 });
    expect(c).toEqual({ ...a, stage: 'hostReceived', atMs: 2, attemptId: 'attempt' });
    expect(new Set([a.correlationId, b.correlationId, d.correlationId]).size).toBe(3);
    unlinkSync(file);
    await mark('company', ['first'], 'stdinWritten', 4, 'attempt');
    expect(existsSync(file)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('samples successful engine reads while retaining command receipts and failed reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-read-log-'));
  try {
    const log = localLog(root, 'build', 'engine', 'launch');
    for (let i = 0; i < 129; i++) log({ commandId: 'read-' + i, result: 'read', durationMs: 1 });
    log({ commandId: 'failed-read', result: 'ACCESS_DENIED', durationMs: 1 });
    log({ commandId: 'send', result: 'received', durationMs: 2 });
    const rows = readFileSync(join(root, 'logs', 'engine.jsonl'), 'utf8').trim().split('\n');
    expect(rows.map(line => JSON.parse(line).commandId)).toEqual(['read-0', 'read-128', 'failed-read', 'send']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
