import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { officialEnvironment, type AccountProbeResult } from '@rawdesk/contracts/harness';
import { withClaudeProbe } from '@rawdesk/driver-claude/models';
import { readResetCredits } from './claude-credits.js';
import { withJsonRpcStdio } from './model-probe.js';
import { promisify } from 'node:util';
import type { AccountState } from '@rawdesk/contracts/driver';
import { quotaArguments, quotaWindows } from '@rawdesk/driver-agy/events';
import { codexLaunchArgs } from '@rawdesk/driver-codex/capabilities';
import { accountSnapshot, windowReadings, type AccountSnapshot } from '@rawdesk/driver-codex/events';

type Config = { executable: string; configDir: string; accountRef: string; version?: string };
const run = promisify(execFile);
const subject = (email: string) => createHash('sha256').update(email).digest('hex');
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
export async function codexAccountStatus(accountRef: string, identity: IdentityReply, limits: () => Promise<AccountSnapshot>): Promise<AccountProbeResult | undefined> {
  const { observedAtMs: identityTime, sourceRef: identitySource } = identity.evidence;
  const state = { accountRef, observedAtMs: identityTime, sourceRef: identitySource };
  if (identity.result.account === null && identity.result.requiresOpenaiAuth === true) return { state: { ...state, state: 'loginRequired' as const } };
  const account = identity.result.account as { type?: string; email?: string } | undefined;
  if (account?.type !== 'chatgpt') return;
  const identityOnly = { state: { ...state, state: 'unknown' as const }, authenticated: true,
    ...(typeof account.email === 'string' && account.email && { email: account.email, subjectId: subject(account.email), identitySource }) };
  const snapshot = await limits().catch(() => undefined);
  if (!snapshot) return identityOnly;
  const { ordinaryUsageAllowed, sourceRef, observedAtMs } = snapshot;
  const reading: AccountState = { accountRef, sourceRef, observedAtMs, state: ordinaryUsageAllowed === true ? 'available' :
    ordinaryUsageAllowed === false ? 'exhausted' : 'unknown', windows: windowReadings(snapshot) };
  const credits = codexBalance(snapshot);
  const resetsAt: Record<string, string> = {};
  for (const [id, bucket] of Object.entries(snapshot.buckets)) {
    for (const slot of ['primary', 'secondary'] as const) {
      const seconds = bucket[slot]?.resetsAt;
      if (seconds != null && seconds <= 8640000000000) resetsAt[id + '.' + slot] = new Date(seconds * 1000).toISOString();
    }
  }
  return { ...identityOnly, state: reading, ...(Object.keys(resetsAt).length && { resetsAt }),
    ordinaryUsageAllowed, ...(credits && { credits }) };
}

export async function claudeAccountStatus(config: Config, cwd: string): Promise<AccountProbeResult> {
  const environment = await officialEnvironment('claude', config.configDir, cwd);
  return withClaudeProbe({ cwd, environment, executable: config.executable, timeoutMs: config.version ? 16000 : 5500 }, async sdk => {
    const { account } = await sdk.initializationResult();
    const sourceRef = 'claude/get_usage/' + randomUUID();
    const { accountRef } = config;
    if (!account) throw Error('Missing Claude account');
    const authenticated = !!(account.email || account.subscriptionType || account.tokenSource && account.tokenSource !== 'none' ||
      account.apiKeySource && account.apiKeySource !== 'none');
    if (!authenticated && account.apiProvider === 'firstParty') return { authenticated: false,
      state: { accountRef, sourceRef: 'claude/initialize/' + randomUUID(), observedAtMs: Date.now(), state: 'loginRequired' } };
    const [usage, resetCredits] = await Promise.all([
      sdk.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => undefined),
      config.version && authenticated ? readResetCredits(config.configDir, config.version) : undefined,
    ]);
    const observedAtMs = Date.now();
    const basis = { kind: 'reported' as const, observedAtMs, sourceRef };
    const windows: NonNullable<AccountState['windows']> = [];
    const resetsAt: Record<string, string> = {};
    function add(windowId: string, window?: { utilization: number | null; resets_at: string | null } | null) {
      if (!window || typeof window.utilization !== 'number' || !Number.isFinite(window.utilization) || window.utilization < 0 ||
          window.utilization > 100 || windows.some(item => item.windowId === windowId)) return;
      windows.push({ accountRef, windowId, usedBps: Math.round(window.utilization * 100), basis });
      if (window.resets_at && Number.isFinite(Date.parse(window.resets_at))) resetsAt[windowId] = window.resets_at;
    }
    const limits = usage?.rate_limits;
    for (const key of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps'] as const) add(key, limits?.[key]);
    for (const model of limits?.model_scoped ?? []) add('model/' + model.display_name, model);
    const exhausted = windows.some(window => window.usedBps >= 10000 && ['five_hour', 'seven_day'].includes(window.windowId));
    return { state: { accountRef, sourceRef, observedAtMs, state: exhausted ? 'exhausted' : windows.length ? 'available' : 'unknown',
      ...(windows.length && { windows }) }, ...(authenticated || windows.length ? { authenticated: true } : {}),
      ...(account.email && { email: account.email, subjectId: subject(account.email), identitySource: sourceRef }),
      ...(Object.keys(resetsAt).length && { resetsAt }), ...(resetCredits && { resetCredits }) };
  });
}

export async function agyAccountStatus(config: Config, cwd: string, version: string, instanceRoot = cwd) {
  const args = quotaArguments(version);
  const env = await officialEnvironment('agy', config.configDir, instanceRoot);
  let stdout: string;
  try {
    ({ stdout } = await run(config.executable, args, { cwd, env, timeout: 5000 }));
  } catch (reason) {
    // Generic network failures and an unavailable credential service give no login evidence.
    const result = reason as { code?: number; stdout?: string; stderr?: string };
    if (result.code !== 1 || !/(?:not (?:logged|signed) in|login required|unauthenticated)/i.test((result.stdout ?? '') + (result.stderr ?? ''))) return;
    return { state: { accountRef: config.accountRef, state: 'loginRequired', observedAtMs: Date.now(), sourceRef: 'agy/usage/' + randomUUID() } };
  }
  const observedAtMs = Date.now(), sourceRef = 'agy/usage/' + randomUUID();
  const snapshot = JSON.parse(stdout);
  const windows = quotaWindows(snapshot, config.accountRef, observedAtMs, sourceRef);
  const email = snapshot.command?.data?.email ?? snapshot.account?.email;
  if (!windows.length) return;
  const groups = new Set(windows.map(w => w.modelGroup));
  const exhausted = new Set(windows.filter(w => w.remainingFraction === 0).map(w => w.modelGroup));
  const resetsAt = Object.fromEntries(windows.filter(window => Number.isFinite(Date.parse(window.resetTime)))
    .map(window => [window.reading.windowId, window.resetTime]));
  return { authenticated: true, ...(typeof email === 'string' && { email }), ...(Object.keys(resetsAt).length && { resetsAt }), state: { accountRef: config.accountRef, observedAtMs, sourceRef,
    state: exhausted.size === groups.size ? 'exhausted' : exhausted.size ? 'unknown' : 'available', windows: windows.map(w => w.reading) } };
}

async function coldCodex(config: Config, cwd: string) {
  const env = await officialEnvironment('codex', config.configDir, cwd);
  return withJsonRpcStdio(config.executable, codexLaunchArgs, cwd, env, 5000, 'Codex', async rpc => {
    async function request(method: string, params: object) {
      const id = randomUUID();
      const result = await rpc.request({ id, method, params });
      return { result, evidence: { observedAtMs: Date.now(), sourceRef: 'codex/' + method + '/' + id } };
    }
    await request('initialize', { clientInfo: { name: 'rawdesk', version: '1' }, capabilities: { experimentalApi: true } });
    rpc.send({ method: 'initialized' });
    const identity = await request('account/read', { refreshToken: false });
    return codexAccountStatus(config.accountRef, identity, async () => {
      const { result, evidence } = await request('account/rateLimits/read', {});
      return accountSnapshot(config.accountRef, 'account/rateLimits/read', result, evidence);
    });
  });
}

export async function loginInstalledAgent(input: string) {
  const config = JSON.parse(input);
  const cwd = process.cwd(), timeoutMs = 300000;
  const env = await officialEnvironment(config.driverId, config.configDir, cwd, true);
  function announce(url: unknown, userCode?: unknown) {
    if (typeof url !== 'string' || new URL(url).protocol !== 'https:' || config.deviceCode && typeof userCode !== 'string')
      throw Error('Invalid login challenge');
    process.stdout.write(JSON.stringify({ url, ...(config.deviceCode && { userCode }) }) + '\n');
  }
  if (config.driverId === 'codex') {
    await withJsonRpcStdio(config.executable, codexLaunchArgs, cwd, env, timeoutMs, 'Codex', async rpc => {
      await rpc.request({ id: randomUUID(), method: 'initialize', params: {
        clientInfo: { name: 'rawdesk', version: '1' }, capabilities: { experimentalApi: true } } });
      rpc.send({ method: 'initialized' });
      const type = config.deviceCode ? 'chatgptDeviceCode' : 'chatgpt';
      const result = await rpc.request({ id: randomUUID(), method: 'account/login/start', params: { type } });
      if (typeof result.loginId !== 'string' || result.type !== type) throw Error('Invalid Codex login');
      announce(config.deviceCode ? result.verificationUrl : result.authUrl, result.userCode);
      const completed = await rpc.notification('account/login/completed', result.loginId);
      if (completed.success !== true) throw Error('Codex login failed');
    });
  } else if (config.driverId === 'claude') {
    await withClaudeProbe({ environment: env, cwd, executable: config.executable, timeoutMs }, async sdk => {
      await sdk.initializationResult();
      const auth = sdk as unknown as {
        claudeAuthenticate(loginWithClaudeAi: boolean): Promise<{ automaticUrl: string }>;
        claudeOAuthWaitForCompletion(): Promise<{ account: object }>;
      };
      announce((await auth.claudeAuthenticate(true)).automaticUrl);
      if (!(await auth.claudeOAuthWaitForCompletion()).account) throw Error('Claude login failed');
    });
  } else throw Error('Unknown login provider');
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
