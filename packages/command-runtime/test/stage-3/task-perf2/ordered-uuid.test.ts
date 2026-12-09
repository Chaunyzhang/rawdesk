import { expect, it, vi } from 'vitest';
import { admitRound, admitStartedRound } from '../../../src/admit-round.js';
import { orderedUuid } from '../../../src/round-ports.js';
import { basis, comparable, fixture } from '../../stage-2/task-32/fixture.js';

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it('generates RFC 9562 UUIDv7 strings with monotonic timestamp ordering and unique random bits', () => {
  const realNow = Date.now;
  let clock = 1_760_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  try {
    const t0 = orderedUuid();
    const t0Second = orderedUuid();
    clock += 5;
    const t1 = orderedUuid();
    clock += 1000;
    const t2 = orderedUuid();

    expect(t0).toMatch(UUID_V7_RE);
    expect(t0Second).toMatch(UUID_V7_RE);
    expect(t1).toMatch(UUID_V7_RE);
    expect(t2).toMatch(UUID_V7_RE);
    expect(t0).not.toBe(t0Second);

    // 48-bit millisecond timestamp occupies the first 12 hex digits (chars 0..7 and 9..12).
    const tsHex = (id: string) => id.slice(0, 8) + id.slice(9, 13);
    expect(tsHex(t0)).toBe(clock - 1005 < 0 ? '' : (1_760_000_000_000).toString(16).padStart(12, '0'));
    expect(t0 < t1).toBe(true);
    expect(t1 < t2).toBe(true);

    // Burst in the same millisecond preserves uniqueness.
    const burst = new Set(Array.from({ length: 128 }, () => orderedUuid()));
    expect(burst.size).toBe(128);
  } finally {
    Date.now = realNow;
    vi.restoreAllMocks();
  }
});

it('defaults permitId and reservationId via orderedUuid in admitRound/admitStartedRound and honors explicit overrides', () => {
  const f = fixture();
  try {
    f.publish(comparable);
    const acc = f.register('acct-uuidv7', 'subscription', 'codex');
    const mkRound = f.seat('r-uuidv7', acc, true);

    const r1 = mkRound('att-1');
    const d1 = f.write(tx => {
      const dec = admitRound(tx, f.budget, r1, {
        intentId: 'wake/att-1', basis, estimatedMicros: 11, windows: [], currency: 'USD',
      });
      expect(dec.admitted).toBe(true);
      tx.apply(dec.changes);
      return dec;
    });
    if (!d1.admitted) throw new Error('expected admitted');
    expect(d1.permit.permitId).toMatch(UUID_V7_RE);
    expect(d1.permit.reservationId).toMatch(UUID_V7_RE);
    f.finish(r1);

    const r2 = mkRound('att-2');
    const explicitPermit = orderedUuid();
    const explicitRes = orderedUuid();
    const d2 = f.write(tx => {
      const dec = admitStartedRound(tx, f.budget, r2, {
        intentId: 'wake/att-2', basis, estimatedMicros: 11, windows: [], currency: 'USD',
        permitId: explicitPermit, reservationId: explicitRes,
      });
      expect(dec.admitted).toBe(true);
      tx.apply(dec.changes);
      return dec;
    });
    if (!d2.admitted) throw new Error('expected admitted');
    expect(d2.permit.permitId).toBe(explicitPermit);
    expect(d2.permit.reservationId).toBe(explicitRes);
  } finally {
    f.db.close();
  }
});
