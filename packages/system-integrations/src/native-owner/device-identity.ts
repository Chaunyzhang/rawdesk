import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import { sha256 } from './challenge.js';
import { loadNativeOwnerAddon, systemKeys } from './helper.js';
import { locate } from './key-agent.js';

type SystemKeys = ReturnType<typeof systemKeys>;
type DeviceStore = Pick<SystemKeys, 'device'> & Partial<Omit<SystemKeys, 'device'>>;
type MacAddon = { device(root: string, instanceId: string, deviceId: string, candidate: Buffer): Buffer };
const supportsDirectorySync = process.platform !== 'win32';

function deviceStore(platform: NodeJS.Platform, addon?: string): DeviceStore {
  if (platform !== 'darwin') return systemKeys(addon);
  const native = loadNativeOwnerAddon<MacAddon>(addon);
  return { device({ root, instance }, provision) {
    const candidate = provision ? generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
      .export({ type: 'pkcs8', format: 'der' }) : Buffer.alloc(0);
    try { return native.device(root, instance.address.instanceId, instance.address.deviceId, candidate); }
    finally { candidate.fill(0); }
  } };
}

function registeredFingerprint(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('OWNER_KEY_UNAVAILABLE');
  const value = readFileSync(path, 'utf8');
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('OWNER_KEY_UNAVAILABLE');
  return value;
}

function publishFingerprint(path: string, fingerprint: string) {
  const tmp = path + '.' + randomUUID();
  const file = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(file, fingerprint);
      fsyncSync(file);
    } finally { closeSync(file); }
    try { linkSync(tmp, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (registeredFingerprint(path) !== fingerprint) throw new Error('OWNER_KEY_UNAVAILABLE');
    if (supportsDirectorySync) {
      const fd = openSync(dirname(path), 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  } finally { unlinkSync(tmp); }
}

// Only the local TLS transport receives the key. The instance keeps its public pin across versions.
export function bindDeviceIdentity(instance: InstanceConfiguration, root: string, os = deviceStore(process.platform)) {
  const location = locate(instance, root);
  const path = join(location.root, 'device-key.sha256');
  return { open(provision = false) {
    const pinned = registeredFingerprint(path);
    const der = os.device(location, provision && pinned === undefined);
    try {
      const key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
      if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('OWNER_KEY_UNAVAILABLE');
      const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' });
      const fingerprint = sha256(publicKey);
      if (pinned !== undefined && pinned !== fingerprint) throw new Error('OWNER_KEY_UNAVAILABLE');
      if (pinned === undefined) publishFingerprint(path, fingerprint);
      return { key, publicKey, fingerprint };
    } catch { throw new Error('OWNER_KEY_UNAVAILABLE'); }
    finally { der.fill(0); }
  } };
}

// The target installer has already verified this version and the service account.
export function installedDeviceIdentity(instance: InstanceConfiguration, root: string, version: string) {
  if (instance.kind === 'production') {
    bindDeviceIdentity(instance, root, deviceStore(process.platform, join(version, 'bin/rawdesk_owner.node'))).open(true);
  }
}
