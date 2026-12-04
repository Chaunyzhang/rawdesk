import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { AccountState } from '@rawdesk/contracts/driver';
import { windowReadings, type AccountSnapshot } from '@rawdesk/driver-codex/events';

export function codexBalance(snapshot: AccountSnapshot) {
  // Several limit IDs may repeat the same account-wide balance.
  const balances = new Set(Object.values(snapshot.buckets).flatMap(b =>
    b.credits && !b.credits.unlimited && b.credits.balance !== null ? [b.credits.balance] : []));
  if (balances.size !== 1) return;
  const [balance] = balances;
  if (!balance || !/^\d+(?:\.\d{1,6})?$/.test(balance)) return;
  const [whole, fraction = ''] = balance.split('.');
  const micros = BigInt(whole!) * 1000000n + BigInt(fraction.padEnd(6, '0'));
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return { currency: 'CREDIT', balanceMicros: Number(micros), basis: { kind: 'reported' as const,
    observedAtMs: snapshot.observedAtMs, sourceRef: snapshot.sourceRef } };
}

export function codexStatus(snapshot: AccountSnapshot, subjectId: string, identitySource: string) {
  const { accountRef, sourceRef, observedAtMs, ordinaryUsageAllowed } = snapshot;
  const state: AccountState = { accountRef, sourceRef, observedAtMs, state: ordinaryUsageAllowed === true ? 'available' :
    ordinaryUsageAllowed === false ? 'exhausted' : 'unknown', windows: windowReadings(snapshot) };
  const credits = codexBalance(snapshot);
  return { state, subjectId, identitySource, ordinaryUsageAllowed, ...(credits && { credits }) };
}

export async function claudeAccountStatus(config: { executable: string; configDir: string; accountRef: string }, cwd: string) {
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: config.configDir };
  for (const key of ['PATH','HOME','USER','LOGNAME','TMPDIR']) if (process.env[key]) env[key] = process.env[key];
  let stdout: string;
  try { ({ stdout } = await promisify(execFile)(config.executable, ['auth', 'status', '--json'], { cwd, env, timeout: 5000 })); }
  catch (error) {
    const result = error as { code?: number; stdout?: string };
    if (result.code !== 1 || !result.stdout) return;
    stdout = result.stdout;
  }
  const status = JSON.parse(stdout);
  const observedAtMs = Date.now(), sourceRef = 'claude/auth-status/' + randomUUID();
  const state = { accountRef: config.accountRef, observedAtMs, sourceRef };
  if (status.loggedIn === false) return { state: { ...state, state: 'loginRequired' } };
  if (status.loggedIn !== true || typeof status.email !== 'string' || !status.email) return;
  return { state: { ...state, state: 'unknown' }, authenticated: true, identitySource: sourceRef,
    subjectId: createHash('sha256').update(status.email).digest('hex') };
}
