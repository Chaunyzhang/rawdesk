import { randomBytes, randomUUID } from 'node:crypto';
import type { TrustSubject } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';

const validSubject = getValidator('#/definitions/TrustSubject');

// The code is displayed locally. Only the pairing listener may redeem it, with
// the peer actually observed on that connection. Only the exchange ID travels
// on the two owner commands. Restarting the listener discards unused codes.
export function pairingCodes(now = Date.now) {
  const offers = new Map<string, number>();
  return {
    issue() {
      const at = now();
      for (const [code, expiry] of offers) if (expiry <= at) offers.delete(code);
      const code = randomBytes(8).toString('hex');
      offers.set(code, at + 60_000);
      return code;
    },
    exchange(code: string, subject: TrustSubject) {
      const expiresAtMs = offers.get(code);
      if (expiresAtMs === undefined || expiresAtMs <= now()) throw localFailure('ACCESS_DENIED');
      if (!validSubject(subject)) throw localFailure('PEER_IDENTITY_MISMATCH');
      offers.delete(code);
      return { pairingId: randomUUID(), subject: structuredClone(subject) };
    },
  };
}
