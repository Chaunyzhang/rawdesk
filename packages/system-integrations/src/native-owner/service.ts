import { execFile } from 'node:child_process';
import { verify } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { desktopEnrollmentBytes, ownerChallengeBytes } from '@rawdesk/contracts/owner';
import type { OwnerControlPort } from '../darwin/owner-port.js';
import { checkExpiry, inspectChallenge, sha256, type Challenge, type ConfirmationPacket } from './challenge.js';
import type { OwnerReply } from './helper.js';
import { locate } from './key-agent.js';
import { controlPoint, publishControlRegistration, registeredControl } from './registration.js';
export { bindDeviceIdentity, installedDeviceIdentity } from './device-identity.js';

type Invoke = (executable: string, args: string[], input: string, timeout?: number) => Promise<OwnerReply>;
const runHelper: Invoke = (executable, args, input, timeout) => new Promise((resolve, reject) => {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'TEMP', 'TMP', 'HOME',
    'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'LANG', 'LC_ALL']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const unavailable = () => reject(new Error('OWNER_KEY_UNAVAILABLE'));
  const child = execFile(executable, args, { env, windowsHide: true, timeout }, (error, stdout) => {
    if (error) return unavailable();
    try { resolve(JSON.parse(stdout)); } catch { unavailable(); }
  });
  child.stdin!.on('error', unavailable).end(input);
});

// Bind to the configuration selected at startup, independently of the challenge.
// The enrollment publisher uses the existing instance-local owner-control.json.
// A desktop host supplies the fixed Node executable from its installed version.
export function bindOwnerClient(instance: InstanceConfiguration, root: string,
  { nodeExecutable = process.execPath, invoke = runHelper, now = Date.now }:
  { nodeExecutable?: string; invoke?: Invoke; now?: () => number } = {}) {
  const location = locate(instance, root);
  const helper = fileURLToPath(new URL('./helper.js', import.meta.url));
  const command = (op: string, input = '', timeout?: number) =>
    invoke(nodeExecutable, [helper, location.root, canonicalJson(location.instance), op], input, timeout);

  async function confirm<T extends Challenge>(challenge: T, details: string, binding?: string) {
    const { publicKey, record } = registeredControl(location.root);
    const packet: ConfirmationPacket = { challenge: Buffer.from(ownerChallengeBytes(challenge)).toString('utf8'), details,
      ...(binding !== undefined && { binding }) };
    const original = inspectChallenge(location.instance, record.controlId, packet);
    const start = now();
    checkExpiry(original.challenge, start);
    // Allow timer rounding when reaping the helper. The signer and client enforce the actual expiry.
    const helperTimeout = original.challenge.expiresAtMs - start + 50;
    const reply = await command('confirm', JSON.stringify(packet), helperTimeout <= 0x7fffffff ? helperTimeout : undefined)
      .catch(error => { checkExpiry(original.challenge, now()); throw error; });
    if ('error' in reply) throw new Error(reply.error);
    checkExpiry(original.challenge, now());
    if (!('signature' in reply)) throw new Error('OWNER_KEY_UNAVAILABLE');
    const signature = Buffer.from(reply.signature, 'base64');
    if (signature.toString('base64') !== reply.signature || !verify('sha256', original.bytes, publicKey, signature))
      throw new Error('OWNER_KEY_UNAVAILABLE');
    // Return the snapshot actually signed, even if the caller edited its object while waiting.
    return { challenge: original.challenge as T, signature: reply.signature };
  }

  async function enroll() {
    const reply = await command('enroll');
    if ('error' in reply) throw new Error(reply.error);
    if (!('registration' in reply)) throw new Error('OWNER_KEY_UNAVAILABLE');
    const record = controlPoint(Buffer.from(reply.registration.publicKey, 'base64')).record;
    if (record.controlId !== reply.registration.controlId || record.publicKey !== reply.registration.publicKey)
      throw new Error('OWNER_KEY_UNAVAILABLE');
    return record;
  }

  return {
    enroll,
    async enrollDesktop(credentialDigest: string) {
      const reply = await command('enrollDesktop', credentialDigest);
      if ('error' in reply) throw new Error(reply.error);
      if (!('registration' in reply) || !reply.endorsement) throw new Error('OWNER_KEY_UNAVAILABLE');
      const material = controlPoint(Buffer.from(reply.registration.publicKey, 'base64'));
      if (material.record.controlId !== reply.registration.controlId ||
          !verify('sha256', Buffer.from(desktopEnrollmentBytes(material.record.controlId, credentialDigest)),
            material.publicKey, Buffer.from(reply.endorsement, 'base64'))) throw new Error('OWNER_KEY_UNAVAILABLE');
      await publishControlRegistration(location.root, material.record);
      return { ...material.record, endorsement: reply.endorsement };
    },
    async ensureRegistration() {
      if (existsSync(join(location.root, 'owner-control.json'))) return registeredControl(location.root).record;
      return publishControlRegistration(location.root, await enroll());
    },
    confirm,
    // The existing desktop port supplies the digest of the displayed operation.
    // The trusted helper additionally receives its full preimage, as for the CLI.
    forOperation(details: string, binding?: string): OwnerControlPort {
      return { async confirmAndSign(challenge, displayedDigest) {
        if (displayedDigest !== sha256(details)) throw new Error('OWNER_DIGEST_MISMATCH');
        try { return await confirm(challenge, details, binding); }
        catch (error) { if (error instanceof Error && error.message === 'OWNER_CANCELLED') return 'cancelled'; throw error; }
      } };
    },
  };
}
