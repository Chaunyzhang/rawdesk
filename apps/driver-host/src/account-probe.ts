import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { agyDataDirArgument, loginObservationFor, officialEnvironment, type AccountProbeResult, type LoginObservationCapabilities } from '@rawdesk/contracts/harness';
import { loginObservation as claudeLogin } from '@rawdesk/driver-claude/login-observation';
import { loginObservation as codexLogin } from '@rawdesk/driver-codex/login-observation';
import { loginObservation as agyLogin } from '@rawdesk/driver-agy/login-observation';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { AccountState } from '@rawdesk/contracts/driver';
import { quotaArguments, quotaWindows } from '@rawdesk/driver-agy/events';
import { codexLaunchArgs } from '@rawdesk/driver-codex/capabilities';
import { accountSnapshot, windowReadings, type AccountSnapshot } from '@rawdesk/driver-codex/events';

type Config = { executable: string; configDir: string; accountRef: string };
const run = promisify(execFile);
const subject = (email: string) => createHash('sha256').update(email).digest('hex');
function declared(sample: AccountProbeResult, declaration: LoginObservationCapabilities): AccountProbeResult {
  const loginObservation = loginObservationFor(sample, declaration);
  return loginObservation ? { ...sample, loginObservation } : sample;
}

export function codexBalance(snapshot: AccountSnapshot) {
  const balances = new Set<bigint>();
  for (const { credits } of Object.values(snapshot.buckets)) {
    if (!credits) continue;
    if (credits.unlimited || credits.balance == null || !/^\d+(?:\.\d{1,6})?$/.test(credits.balance)) return;
    const [whole, fraction = ''] = credits.balance.split('.');
    balances.add(BigInt(whole!) * 1000000n + BigInt(fraction.padEnd(6, '0')));
  }
  const [micros] = balances;
  if (balances.size !== 1 || micros === undefined || micros > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return { currency: 'CREDIT', balanceMicros: Number(micros), basis: { kind: 'reported' as const,
    observedAtMs: snapshot.observedAtMs, sourceRef: snapshot.sourceRef } };
}

type IdentityReply = { result: Record<string, unknown>; evidence: { observedAtMs: number; sourceRef: string } };
export async function codexAccountStatus(accountRef: string, identity: IdentityReply, limits: () => Promise<AccountSnapshot>) {
  const { observedAtMs: identityTime, sourceRef: identitySource } = identity.evidence;
  const state = { accountRef, observedAtMs: identityTime, sourceRef: identitySource };
  if (identity.result.account === null && identity.result.requiresOpenaiAuth === true) return { state: { ...state, state: 'loginRequired' as const } };
  const account = identity.result.account as { type?: string; email?: string } | undefined;
  if (account?.type !== 'chatgpt' || !account.email) return;
  const identityOnly = { state: { ...state, state: 'unknown' as const }, subjectId: subject(account.email), identitySource, authenticated: true };
  const snapshot = await limits().catch(() => undefined);
  if (!snapshot) return declared(identityOnly, codexLogin);
  const { ordinaryUsageAllowed, sourceRef, observedAtMs } = snapshot;
  const reading: AccountState = { accountRef, sourceRef, observedAtMs, state: ordinaryUsageAllowed === true ? 'available' :
    ordinaryUsageAllowed === false ? 'exhausted' : 'unknown', windows: windowReadings(snapshot) };
  const credits = codexBalance(snapshot);
  return declared({ state: reading, subjectId: subject(account.email), identitySource: state.sourceRef, authenticated: true,
    ordinaryUsageAllowed, ...(credits && { credits }) }, codexLogin);
}

export async function claudeAccountStatus(config: Config, cwd: string) {
  const env = await officialEnvironment('claude', config.configDir, cwd);
  let stdout: string;
  try { ({ stdout } = await run(config.executable, ['auth', 'status', '--json'], { cwd, env, timeout: 5000 })); }
  catch (error) {
    const result = error as { code?: number; stdout?: string };
    if (result.code !== 1 || !result.stdout) return;
    stdout = result.stdout;
  }
  const status = JSON.parse(stdout);
  const observedAtMs = Date.now(), sourceRef = 'claude/auth-status/' + randomUUID();
  const state = { accountRef: config.accountRef, observedAtMs, sourceRef };
  if (status.loggedIn === false) return { state: { ...state, state: 'loginRequired' as const } };
  if (status.loggedIn !== true || typeof status.email !== 'string' || !status.email) return;
  return declared({ state: { ...state, state: 'unknown' }, authenticated: true, identitySource: sourceRef, subjectId: subject(status.email) }, claudeLogin);
}

export async function agyAccountStatus(config: Config, cwd: string, version: string, instanceRoot = cwd) {
  const quota = quotaArguments(version);
  let stdout: string;
  try {
    const env = await officialEnvironment('agy', config.configDir, instanceRoot);
    const args = quota.appDataDir ? [...quota.args, '--app-data-dir', agyDataDirArgument(config.configDir, env)] : quota.args;
    ({ stdout } = await run(config.executable, args, { cwd, env, timeout: 5000 }));
  } catch (reason) {
    // Generic network failures and an unavailable credential service give no login evidence.
    const result = reason as { code?: number; stdout?: string; stderr?: string };
    if (result.code !== 1 || !/(?:not (?:logged|signed) in|login required|unauthenticated)/i.test((result.stdout ?? '') + (result.stderr ?? ''))) return;
    return { state: { accountRef: config.accountRef, state: 'loginRequired', observedAtMs: Date.now(), sourceRef: 'agy/usage/' + randomUUID() } };
  }
  const observedAtMs = Date.now(), sourceRef = 'agy/usage/' + randomUUID();
  const windows = quotaWindows(JSON.parse(stdout), config.accountRef, observedAtMs, sourceRef);
  if (!windows.length) return;
  const groups = new Set(windows.map(w => w.modelGroup));
  const exhausted = new Set(windows.filter(w => w.remainingFraction === 0).map(w => w.modelGroup));
  return declared({ boundUsage: true, authenticated: true, state: { accountRef: config.accountRef, observedAtMs, sourceRef,
    state: exhausted.size === groups.size ? 'exhausted' : exhausted.size ? 'unknown' : 'available', windows: windows.map(w => w.reading) } }, agyLogin);
}

// This process has no thread or tool session. Only initialization and the two account reads are sent.
async function coldCodex(config: Config, cwd: string) {
  const env = await officialEnvironment('codex', config.configDir, cwd);
  const args = await codexLaunchArgs(config.configDir, []);
  const child = spawn(config.executable, args, { cwd, env, stdio: ['pipe','pipe','ignore'] });
  const lines = createInterface({ input: child.stdout });
  const iter = lines[Symbol.asyncIterator]();
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
  async function request(method: string, params: object) {
    const id = randomUUID();
    send({ id, method, params });
    for (;;) {
      const line = await iter.next();
      if (line.done) throw Error('Official account endpoint closed');
      const frame = JSON.parse(line.value);
      if (frame.id !== id) continue;
      if (!frame.result || frame.error) throw Error('Official account query unavailable');
      return { result: frame.result, evidence: { observedAtMs: Date.now(), sourceRef: 'codex/' + method + '/' + id } };
    }
  }
  try {
    await request('initialize', { clientInfo: { name: 'rawdesk', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const identity = await request('account/read', { refreshToken: false });
    return await codexAccountStatus(config.accountRef, identity, async () => {
      const { result, evidence } = await request('account/rateLimits/read', {});
      return accountSnapshot(config.accountRef, 'account/rateLimits/read', result, evidence);
    });
  } finally { clearTimeout(timer); lines.close(); child.stdin.destroy(); child.kill('SIGKILL'); }
}

export async function queryInstalledAccount(input: string) {
  const cfg = JSON.parse(input);
  const cwd = process.cwd();
  let sample;
  if (cfg.driverId === 'claude') sample = await claudeAccountStatus(cfg, cwd);
  else if (cfg.driverId === 'codex') sample = await coldCodex(cfg, cwd);
  else if (cfg.driverId === 'agy') {
    const { stdout } = await run(cfg.executable, ['--version'], { cwd, env: await officialEnvironment('agy', cfg.configDir, cwd), timeout: 3000 });
    const version = /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1];
    if (version) sample = await agyAccountStatus(cfg, cwd, version);
  }
  process.stdout.write(JSON.stringify(sample ?? null));
}
