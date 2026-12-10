import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';
import { localFailure, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { syncDirectory } from '@rawdesk/process-platform/files';
import * as nativeOwnerService from '@rawdesk/system-integrations/native-owner/service';
import { cliInstanceAddress } from './tool.js';

const testOwnerEnv = new AsyncLocalStorage<{ RAWDESK_INSTANCE_MODE?: string | undefined }>();

export function runWithTestOwnerEnv<T>(env: { RAWDESK_INSTANCE_MODE?: string | undefined }, fn: () => T): T {
  return testOwnerEnv.run(env, fn);
}

const executable = fileURLToPath(new URL('../../../../bin/rawdesk-owner', import.meta.url));
type Registration = { controlId: string; publicKey: string };
type Reply = { registration?: Registration; signature?: string; error?: string; version?: number; requiredVersion?: number };

function nativeClient(endpoint: LocalEndpoint) {
  const address = cliInstanceAddress(endpoint);
  let config: InstanceConfiguration;
  try {
    config = JSON.parse(readFileSync(join(endpoint.instanceRoot, 'instance-config.json'), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw localFailure('INSTANCE_MISMATCH');
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    config = { address, kind: address.instanceId === 'prod' ? 'production' : 'test', mode: 'world' };
  }
  const envStore = testOwnerEnv.getStore();
  const instanceMode = envStore && Object.hasOwn(envStore, 'RAWDESK_INSTANCE_MODE')
    ? envStore.RAWDESK_INSTANCE_MODE : process.env.RAWDESK_INSTANCE_MODE;
  if (!getValidator('#/definitions/InstanceConfiguration')(config) || !isDeepStrictEqual(config.address, address) ||
      (instanceMode !== undefined && instanceMode !== config.mode)) {
    throw localFailure('INSTANCE_MISMATCH');
  }
  return nativeOwnerService.bindOwnerClient(config, endpoint.instanceRoot);
}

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
  if (process.platform === 'win32' || process.platform === 'linux') {
    await nativeClient(endpoint).ensureRegistration();
    return;
  }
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
  await syncDirectory(endpoint.instanceRoot);
}

export async function signOwnerChallenge<T extends OwnerChallenge | DeviceOwnerChallenge>(
  endpoint: LocalEndpoint, challenge: T, details: string, binding?: string,
) {
  if (process.platform === 'win32' || process.platform === 'linux') return nativeClient(endpoint).confirm(challenge, details, binding);
  const { signature } = await invoke(endpoint, 'confirm', JSON.stringify({ challenge: canonicalJson(challenge), details, binding }));
  if (!signature) throw new Error('OWNER_KEY_UNAVAILABLE');
  return { challenge, signature };
}
