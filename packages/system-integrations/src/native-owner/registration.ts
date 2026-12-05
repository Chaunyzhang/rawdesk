import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './challenge.js';

export type Registration = { controlId: string; publicKey: string };

export function controlPoint(point: Buffer) {
  try {
    if (point.length !== 65 || point[0] !== 4) throw Error();
    const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    const record = { controlId: 'control-' + sha256(point), publicKey: point.toString('base64') };
    return { record, publicKey };
  } catch { throw new Error('OWNER_KEY_UNAVAILABLE'); }
}

// Neither the request nor the returning signer selects the verification key.
export function registeredControl(root: string) {
  try {
    const stored: Registration = JSON.parse(readFileSync(join(root, 'owner-control.json'), 'utf8'));
    const material = controlPoint(Buffer.from(stored.publicKey, 'base64'));
    if (stored.controlId !== material.record.controlId || stored.publicKey !== material.record.publicKey) throw Error();
    return material;
  } catch { throw new Error('OWNER_KEY_UNAVAILABLE'); }
}
