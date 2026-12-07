import { expect, it } from 'vitest';
import { deliverySample, mailboxPlatform } from '../../stage-2/task-wire/mailbox-platform.js';

it.each([
  ['win32', 'C:\\Users\\tester', 'C:\\Users\\tester\\AppData\\Local\\RawDesk\\instances\\blue',
    'worlds\\world-a%2Fb\\world.sqlite', 'vendor.exe', 'vendor.cjs'],
  ['linux', '/home/tester', '/home/tester/.local/share/rawdesk/instances/blue',
    'worlds/world-a%2Fb/world.sqlite', 'vendor', 'vendor'],
] as const)('resolves the timing database and vendor and reads the original timestamps on %s', (platform, home, root, relative, executable, script) => {
  const fixture = mailboxPlatform(platform);
  const separator = platform === 'win32' ? '\\' : '/';
  expect(fixture.deliveryLog(root)).toBe([root, 'logs', 'delivery-timing.jsonl'].join(separator));
  const log = [
    '{"correlationId":"other","stage":"stdinWritten","atMs":400,"attemptId":"old"}',
    '{"correlationId":"active","stage":"received","atMs":123.25}',
    '{"correlationId":"active","stage":"stdinWritten","atMs":125.5,"attemptId":"turn"}',
  ].join(platform === 'win32' ? '\r\n' : '\n');
  expect(deliverySample(log, 'active')).toEqual({ correlationId: 'active', attemptId: 'turn', receivedMs: 123.25, stdinWrittenMs: 125.5 });
  expect(fixture).toMatchObject({ executable, script });
  expect(fixture.layout.instanceRoot(home, 'blue')).toBe(root);
  expect(fixture.layout.worldDatabase(root, 'a/b')).toBe(root + (platform === 'win32' ? '\\' : '/') + relative);
});

it('waits for both delivery marks and rejects ambiguous or invalid measurements', () => {
  const received = { correlationId: 'one', stage: 'received', atMs: 10 };
  const written = { correlationId: 'one', stage: 'stdinWritten', atMs: 12, attemptId: 'turn' };
  const sample = (...marks: object[]) => deliverySample(marks.map(mark => JSON.stringify(mark)).join('\n'), 'one');
  expect(sample(received)).toBeUndefined();
  expect(sample(written)).toBeUndefined();
  for (const marks of [
    [received, received, written], [received, written, written],
    [received, { ...written, attemptId: undefined }], [received, { ...written, attemptId: '' }],
    [{ ...received, atMs: null }, written], [received, { ...written, atMs: '12' }],
    [received, { ...written, atMs: 9 }],
  ]) expect(() => sample(...marks)).toThrow('Invalid delivery marks for one');
  const overflow = JSON.stringify(written).replace('"atMs":12', '"atMs":1e999');
  expect(() => deliverySample(JSON.stringify(received) + '\n' + overflow, 'one')).toThrow('Invalid delivery marks for one');
});
