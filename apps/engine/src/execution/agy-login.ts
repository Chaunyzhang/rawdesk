// Storage formats and backend precedence follow Orca's native-credential-{backend,codec}
// and native-macos-credentials (MIT). Only this module handles the native secret.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { syncDirectory } from '@rawdesk/process-platform/files';
import type { AccountState } from '@rawdesk/contracts/driver';
import type { AccountProbeResult } from '@rawdesk/contracts/harness';

export async function privateRead(path: string, limit = 65536) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
    if (error.code !== 'ENOENT') throw Error('Login storage unavailable');
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit ||
        process.getuid && (info.uid !== process.getuid() || info.mode & 0o077)) throw Error('Unsafe login file');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export async function privateWrite(path: string, contents: string) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tmp = join(directory, '.' + randomUUID());
  const file = await open(tmp, 'wx', 0o600);
  try {
    try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
    await rename(tmp, path);
    await syncDirectory(directory);
  } finally { await unlink(tmp).catch(() => {}); }
}

function security(args: string[], input?: string) {
  return new Promise<string | undefined>((resolve, reject) => {
    const child = execFile('/usr/bin/security', args, { timeout: 15000, maxBuffer: 65536 }, (error, stdout) => {
      if (!error) resolve(stdout.trim());
      else if (!input && error.code === 44) resolve(undefined);
      else reject(Error('Keychain unavailable'));
    });
    child.stdin?.on('error', () => reject(Error('Keychain unavailable')));
    child.stdin?.end(input);
  });
}

export interface Keychain {
  read(): Promise<string | undefined>;
  write(encoded: string): Promise<void>;
}
const macKeychain: Keychain = {
  read: () => security(['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']),
  async write(encoded) {
    // Never put a password in argv. security -i has a bounded command buffer.
    const line = 'add-generic-password -U -s gemini -a antigravity -w ' + encoded + '\n';
    if (Buffer.byteLength(line) > 4096) throw Error('Keychain value too long');
    await security(['-i'], line);
  },
};

function decode(raw: string) {
  const match = /^go-keyring-(base64|encoded):(.+)$/.exec(raw);
  if (!match) return raw;
  const encoding = match[1] === 'encoded' ? 'hex' : 'base64';
  const bytes = Buffer.from(match[2]!, encoding);
  if (bytes.toString(encoding) !== (encoding === 'hex' ? match[2]!.toLowerCase() : match[2])) throw Error('Invalid encoding');
  return bytes.toString();
}

export function grant(contents: string) {
  try {
    const value = JSON.parse(contents);
    const token = 'token' in value || 'auth_method' in value ? value.token : value;
    if (typeof (value.auth_method ?? '') !== 'string') throw Error();
    if (typeof token.access_token !== 'string' || !token.access_token.trim() || Buffer.byteLength(contents) > 65536) throw Error();
    const payload = (value.id_token ?? token.id_token)?.split('.')[1];
    const claims = payload && JSON.parse(Buffer.from(payload, 'base64url').toString());
    const google = claims && ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss);
    const subject: string | undefined = google && typeof claims.sub === 'string' ? claims.sub : undefined;
    const label = subject && claims.email_verified === true ? claims.email : value.id_token_email ?? token.id_token_email;
    const email = typeof label === 'string' && label.length <= 320 && /^[^@\s]+@[^@\s]+$/.test(label) ? label.toLowerCase() : undefined;
    const refresh: string | undefined = typeof token.refresh_token === 'string' ? token.refresh_token : undefined;
    return { subject, email, refresh, method: value.auth_method ?? '' };
  } catch { throw Error('Invalid agy login'); }
}

export function sameLogin(left: string, right: string) {
  const a = grant(left), b = grant(right);
  return a.method === b.method && (a.subject && b.subject ? a.subject === b.subject :
    a.refresh && b.refresh ? a.refresh === b.refresh : left === right);
}

export function nativeLogin(home = homedir(), env = process.env, platform = process.platform, keychain = macKeychain) {
  const dir = join(home, '.gemini', 'antigravity-cli');
  const path = join(dir, 'antigravity-oauth-token');
  const fileOnly = /^(1|true)$/i.test(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? '') ||
    ['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'WSL_DISTRO_NAME', 'WSL_INTEROP'].some(key => env[key]);
  async function snapshot() {
    if (!fileOnly && platform !== 'darwin') throw Error('Unsupported credential backend');
    const marker = !fileOnly && await stat(join(dir, 'cache', 'antigravity-keyring-unavailable')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const raw = fileOnly || marker && Date.now() - marker.mtimeMs < 3600000 ? undefined : await keychain.read();
    const contents = raw === undefined ? await privateRead(path) : decode(raw);
    if (contents !== undefined) grant(contents);
    return { contents, keychain: raw !== undefined, uncertain: !!marker };
  }
  return {
    snapshot,
    async replace(before: Awaited<ReturnType<typeof snapshot>>, next: string | undefined, onWrite?: () => void) {
      const current = await snapshot();
      if (before.uncertain || current.uncertain || current.keychain !== before.keychain || current.contents !== before.contents)
        throw Error('Login changed');
      if (next !== undefined) grant(next);
      onWrite?.();
      if (before.keychain) {
        if (!next) throw Error('Missing login');
        await keychain.write('go-keyring-base64:' + Buffer.from(next).toString('base64'));
      } else if (next === undefined) await unlink(path);
      else await privateWrite(path, next);
    },
  };
}

export type NativeLogin = ReturnType<typeof nativeLogin>;
export type Probe = () => Promise<AccountProbeResult | null>;

export function agyUsage(state: AccountState, resetsAt: AccountProbeResult['resetsAt']) {
  const resets = Object.values(resetsAt ?? {}).map(Date.parse).filter(ms => ms > Date.now());
  const resetAt = resets.length ? Math.min(...resets) : undefined;
  const usage = state.state === 'exhausted' && resetAt ? { ...state, retryAtMs: resetAt } : state;
  return { usage, resetAt };
}

export async function verifiedLogin(native: NativeLogin, probe: Probe, expected: string, savedEmail?: string) {
  const reading = await probe();
  const current = await native.snapshot();
  const identity = current.contents && grant(current.contents);
  const reported = reading?.email?.trim().toLowerCase();
  const wanted = savedEmail ?? grant(expected).email;
  if (!reading?.authenticated || !reading.state || reading.state.state === 'loginRequired' || !current.contents ||
      !sameLogin(expected, current.contents) || reported && wanted && reported !== wanted.toLowerCase())
    throw Error('Unconfirmed agy login');
  const email = reported ?? (identity && identity.email) ?? wanted;
  return { contents: current.contents, ...(email && { email }), ...agyUsage(reading.state, reading.resetsAt) };
}

// A failed verification may follow an in-place OAuth refresh. Roll back only
// our own grant, never a third login written concurrently outside RawDesk.
export async function selectLogin<T>(native: NativeLogin, probe: Probe, before: Awaited<ReturnType<NativeLogin['snapshot']>>,
  target: { contents: string; email?: string }, commit: (reading: Awaited<ReturnType<typeof verifiedLogin>>) => Promise<T>) {
  let writing = false;
  try {
    await native.replace(before, target.contents, () => { writing = true; });
    const written = await native.snapshot();
    if (written.contents !== target.contents || written.keychain !== before.keychain) throw Error('Login write not confirmed');
    return await commit(await verifiedLogin(native, probe, target.contents, target.email));
  } catch (error) {
    if (!writing) throw error;
    const latest = await native.snapshot();
    if (latest.keychain === before.keychain && latest.contents && sameLogin(latest.contents, target.contents) && latest.contents !== before.contents)
      await native.replace(latest, before.contents);
    throw error;
  }
}
