import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';
import type { LocalEndpoint } from '@rawdesk/device-transport/local';

const executable = fileURLToPath(new URL('../../../../bin/rawdesk-owner', import.meta.url));
type Registration = { controlId: string; publicKey: string };
type Reply = { registration?: Registration; signature?: string; error?: string; version?: number; requiredVersion?: number };

async function invoke(endpoint: LocalEndpoint, operation: string, input = ''): Promise<Reply> {
  const reply = await new Promise<Reply>((resolve, reject) => {
    let inputError: Error | undefined;
    const child = execFile(executable, [endpoint.instanceId, endpoint.instanceRoot, operation], (error, stdout) => {
      if (error) {
        const reason = typeof error.code === 'string' ? error.code : 'OWNER_KEY_UNAVAILABLE';
        return reject({ error: reason, ownerService: true });
      }
      if (inputError) return reject(inputError);
      try { resolve(JSON.parse(stdout)); } catch (failure) { reject(failure); }
    });
    // A failed or missing helper can close stdin before execFile reports the cause.
    child.stdin!.on('error', failure => { inputError = failure; }).end(input);
  });
  if (reply.error) throw { ...reply, ownerService: true };
  return reply;
}

export async function ensureOwnerRegistration(endpoint: LocalEndpoint): Promise<void> {
  const path = join(endpoint.instanceRoot, 'owner-control.json');
  if (existsSync(path)) return;
  const { registration } = await invoke(endpoint, 'enroll');
  if (!registration?.controlId || !registration.publicKey) throw new Error('OWNER_KEY_UNAVAILABLE');
  const staged = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(staged, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(registration));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(staged, path);
  } finally { rmSync(staged, { force: true }); }
  const directory = openSync(endpoint.instanceRoot, 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

export async function signOwnerChallenge<T extends OwnerChallenge | DeviceOwnerChallenge>(
  endpoint: LocalEndpoint, challenge: T, details: string, binding?: string,
) {
  const { signature } = await invoke(endpoint, 'confirm', JSON.stringify({ challenge: canonicalJson(challenge), details, binding }));
  if (!signature) throw new Error('OWNER_KEY_UNAVAILABLE');
  return { challenge, signature };
}
