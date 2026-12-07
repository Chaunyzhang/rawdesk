import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { getValidator as baseSchema } from '@rawdesk/contracts/base/validate';
import { inspectChallenge, type ConfirmationPacket } from './challenge.js';
import { registeredControl } from './registration.js';

export interface KeyLocation { root: string; instance: InstanceConfiguration }
export interface NativeKeys {
  device(root: string, config: string, provision: boolean): Buffer;
  enroll(root: string, config: string, provision: boolean): Buffer;
  enrollDesktop?(root: string, config: string, provision: boolean, credentialDigest: string): Buffer;
  confirm(root: string, config: string, controlId: string, challenge: string, details: string, binding: string): Buffer;
}

export function locate(instance: InstanceConfiguration, instanceRoot: string): KeyLocation {
  if (!baseSchema('#/definitions/InstanceConfiguration')(instance)) throw new Error('INVALID_ARGUMENT');
  const root = realpathSync.native(instanceRoot);
  if (basename(root) !== instance.address.instanceId) throw new Error('INSTANCE_MISMATCH');
  return { root, instance: structuredClone(instance) };
}

export function createSystemKeys(native: NativeKeys) {
  return {
    device({ root, instance }: KeyLocation, provision: boolean) {
      return native.device(root, canonicalJson(instance), provision);
    },
    enroll({ root, instance }: KeyLocation) {
      const existing = existsSync(join(root, 'owner-control.json')) ? registeredControl(root).record : undefined;
      const point = native.enroll(root, canonicalJson(instance), !existing);
      if (existing && point.toString('base64') !== existing.publicKey) throw new Error('OWNER_KEY_UNAVAILABLE');
      return point;
    },
    enrollDesktop({ root, instance }: KeyLocation, credentialDigest: string) {
      const existing = existsSync(join(root, 'owner-control.json')) ? registeredControl(root).record : undefined;
      if (!native.enrollDesktop) throw new Error('PROTOCOL_UNSUPPORTED');
      const bound = native.enrollDesktop(root, canonicalJson(instance), !existing, credentialDigest);
      const point = bound.subarray(0, 65);
      if (bound.length <= 65 || (existing && point.toString('base64') !== existing.publicKey))
        throw new Error('OWNER_KEY_UNAVAILABLE');
      return { point, endorsement: bound.subarray(65).toString('base64') };
    },
    confirm({ root, instance }: KeyLocation, packet: ConfirmationPacket) {
      const { record } = registeredControl(root);
      inspectChallenge(instance, record.controlId, packet);
      return native.confirm(root, canonicalJson(instance), record.controlId, packet.challenge, packet.details, packet.binding ?? '');
    },
  };
}
