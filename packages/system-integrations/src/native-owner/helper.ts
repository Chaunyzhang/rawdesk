import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import { createSystemKeys, locate, type NativeKeys } from './key-agent.js';
import { controlPoint, type Registration } from './registration.js';

export type OwnerReply = { registration: Registration } | { signature: string } | { error: string };
export function systemKeys() {
  if (process.platform !== 'win32' && process.platform !== 'linux') throw new Error('PROTOCOL_UNSUPPORTED');
  try {
    const native = createRequire(import.meta.url)('../../../native/owner/build/Release/rawdesk_owner.node') as NativeKeys;
    return createSystemKeys(native);
  } catch { throw new Error('OWNER_KEY_UNAVAILABLE'); }
}

const errors = new Set(['OWNER_KEY_LOCKED', 'OWNER_KEY_UNAVAILABLE', 'OWNER_AUTH_UNAVAILABLE', 'OWNER_CANCELLED',
  'OWNER_DIGEST_MISMATCH', 'OWNER_CHALLENGE_EXPIRED', 'INSTANCE_MISMATCH', 'PROTOCOL_UNSUPPORTED', 'INVALID_ARGUMENT']);

// The per-call helper has no device-key export or general signing operation.
// Parse errors and OS diagnostics can contain input. Only return public results.
export function ownerReply(args: string[], input: string, load = systemKeys): OwnerReply {
  try {
    const [root, config, op] = args;
    if (args.length !== 3 || !root || !config) throw new Error('INVALID_ARGUMENT');
    const instance: InstanceConfiguration = JSON.parse(config);
    const location = locate(instance, root);
    if (op === 'enroll' && !input) return { registration: controlPoint(load().enroll(location)).record };
    if (op === 'confirm') {
      const packet = JSON.parse(input);
      if (typeof packet?.challenge !== 'string' || typeof packet.details !== 'string' ||
          (packet.binding !== undefined && typeof packet.binding !== 'string')) throw new Error('INVALID_ARGUMENT');
      return { signature: load().confirm(location, packet).toString('base64') };
    }
    throw new Error('INVALID_ARGUMENT');
  } catch (error) {
    if (error instanceof SyntaxError) return { error: 'INVALID_ARGUMENT' };
    return { error: error instanceof Error && errors.has(error.message) ? error.message : 'OWNER_KEY_UNAVAILABLE' };
  }
}

if (import.meta.main) process.stdout.write(JSON.stringify(ownerReply(process.argv.slice(2), readFileSync(0, 'utf8'))));
