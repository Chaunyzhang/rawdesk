import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { syncDirectory } from '@rawdesk/process-platform/files';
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

export async function publishControlRegistration(root: string, record: Registration) {
  const staging = await mkdtemp(join(root, '.owner-control-'));
  try {
    const staged = join(staging, 'owner-control.json');
    await writeFile(staged, JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true });
    try { await link(staged, join(root, 'owner-control.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await syncDirectory(root);
  } finally { await rm(staging, { recursive: true, force: true }); }
  const published = registeredControl(root).record;
  if (published.controlId !== record.controlId || published.publicKey !== record.publicKey) throw new Error('OWNER_KEY_UNAVAILABLE');
  return published;
}
