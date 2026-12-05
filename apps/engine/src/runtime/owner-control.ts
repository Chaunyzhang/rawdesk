import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLocalOwner } from '@rawdesk/command-runtime/session-caller';
import { executeSetGrant, issueOwnerChallenge, type RegisteredOwnerControl } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { OperationTypes as Owner } from '@rawdesk/contracts/owner/operations';
import { localFailure } from '@rawdesk/device-transport/local';
import type { CompanyCommand } from './writer-commands.js';
import type { Start } from './writer-config.js';

export type OwnerCommand<K extends keyof Owner> = WireCommandEnvelope & { method: K; target: CompanyAddress; params: Owner[K]['params'] };

export const maxControlIdBytes = 128;

// The engine thread publishes the ASCII byte length after writing the ID and P-256
// point. A zero length means the desktop has yet to enroll.
export function controls(options: Start, shared: SharedArrayBuffer) {
  const idLength = new Int32Array(shared, 0, 1);
  const idBytes = Buffer.from(shared, idLength.byteLength, maxControlIdBytes);
  const keyBytes = Buffer.from(shared, idLength.byteLength + idBytes.length);
  let cached: RegisteredOwnerControl | undefined;
  function key(point: Buffer) {
    return createPublicKey({
      format: 'jwk', key: {
        kty: 'EC', crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url')
      }
    });
  }
  function load() {
    if (Atomics.load(idLength, 0)) return;
    let record;
    try { record = JSON.parse(readFileSync(join(options.endpoint.instanceRoot, 'owner-control.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const { controlId } = record;
    const point = Buffer.from(record.publicKey, 'base64');
    if (typeof controlId !== 'string' || controlId.length === 0 || controlId.length > maxControlIdBytes ||
      /[^\x00-\x7f]/.test(controlId) || point.length !== 65 || point[0] !== 4 || record.publicKey !== point.toString('base64'))
      throw localFailure('ACCESS_DENIED');
    key(point);
    idBytes.write(controlId, 0, 'ascii');
    point.copy(keyBytes);
    Atomics.store(idLength, 0, controlId.length);
  }
  function forCaller(caller: AuthenticatedCaller) {
    if (!isLocalOwner(caller, options.instance)) return;
    load();
    const length = Atomics.load(idLength, 0);
    if (!length) return;
    return cached ??= { address: options.instance, controlId: idBytes.toString('ascii', 0, length), publicKey: key(keyBytes) };
  }
  return { load, forCaller, localOwner: (caller: AuthenticatedCaller) => isLocalOwner(caller, options.instance) };
}

export function ownerControlCommands(writer: TransactionPort, decisionsChanged: () => void): Record<string, CompanyCommand> {
  return {
    'owner.challenge': (command, caller, registered) => issueOwnerChallenge(writer, command as OwnerCommand<'owner.challenge'>, caller, registered),
    'privacy.setGrant'(command, caller, registered) {
      const receipt = executeSetGrant(writer, command as OwnerCommand<'privacy.setGrant'>, caller, registered);
      if (!('error' in receipt)) decisionsChanged();
      return receipt;
    },
  };
}
