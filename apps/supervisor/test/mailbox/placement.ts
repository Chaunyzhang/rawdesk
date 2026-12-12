import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import type { WorldAddress, InstanceAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { Host } from '../../src/host-session.js';

import { mailboxCompanyIds } from './mailbox-proof.js';

interface Fixture {
  world: WorldAddress; local: InstanceAddress; root: string; scope: { scope: string; worldId: string; scopeId: string }; workspace: WorkspaceRef;
  accountRef: string; driver: string; hosts: Map<string, Host>;
  cmd(method: string, target: WorldAddress, params: object, version?: number): Promise<any>;
  query(method: string, target: WorldAddress, params: object): Promise<any>;
  roleCall(secret: string, method: string, target: WorldAddress, params: object, version?: number): Promise<any>;
  authorise(method: string, target: string, params: Record<string, unknown>, version: number): Promise<void>;
  waitUntil<T>(label: string, check: () => T | Promise<T>, options?: { files?: string[] }): Promise<T>;
  activity(roleId: string): Promise<any>;
  roundRuntime(attemptId: string): any;
  accountStateCount(attemptId: string): number;
}
function publicFixture(f: Fixture) {
  const until = <T>(check: () => T | Promise<T>, files: string[] = []) =>
    f.waitUntil('placement step', check, { files });
  const ids = mailboxCompanyIds(f.world.worldId);
  const roleIdFor = (key: string) => key === 'raw' ? 'raw'
    : key === 'missing' ? 'missing'
    : key === 'leader' ? ids.leadId
    : key === 'pm' ? ids.coordinatorId
    : key === 'worker' ? ids.executorId
    : key;
  const role = (roleId: string) => ({ ...f.world, roleId: roleIdFor(roleId) });
  const lines = (file: string): any[] => existsSync(join(f.root, file))
    ? readFileSync(join(f.root, file), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const drivers = new Map<string, string>([[f.accountRef, f.driver]]);
  const register = async (driverId: string) => {
    const accountRef = (await f.cmd('occupancy.registerAccount', f.world, {
      driverId, authMode: 'subscription', configRef: driverId, execution: f.local })).result.accountRef as string;
    drivers.set(accountRef, driverId);
    return accountRef;
  };
  const scopeFor = (target: RoleAddress) =>
    target.roleId === 'raw' ? { scope: 'world' as const, worldId: target.worldId } : f.scope;
  const select = (accountRef: string) => ({ accountRef, model: 'fixture-model' });
  const bind = async (target: RoleAddress, account: string) => {
    let driverId = drivers.get(account);
    if (!driverId) {
      const list = await f.query('agents.list', f.world, {});
      driverId = list.registered.find((r: any) => r.accountRef === account)?.registration.driverId;
    }
    return f.cmd('occupancy.selectAgent', target,
      { scope: scopeFor(target), occupancyGeneration: 0, agent: { execution: f.local, driverId },
        loginRef: account, model: 'fixture-model' }, 0);
  };
  const mail = (target: RoleAddress, id: string) => f.cmd('conversation.send', f.world,
    { ...scopeFor(target), workspace: f.workspace, recipients: [target], mentions: [target], conversationId: target.roleId, messageId: id, body: id });
  async function done(target: RoleAddress, mailId: string, conversationId = target.roleId) {
    let trackedAttemptId: string | undefined;
    return f.waitUntil('done ' + mailId, async () => {
      const view = await f.activity(target.roleId);
      if (view.openRequest?.messageIds?.includes(mailId) && view.round?.attemptId) {
        trackedAttemptId = view.round.attemptId;
      }
      const ds = await f.query('conversation.deliveryStatus', target, { conversationId });
      const inFlight = ds.messages?.find((m: any) => m.message.messageId === mailId);
      if (inFlight?.round?.attemptId) trackedAttemptId = inFlight.round.attemptId;
      const doneInMail = ds.processed?.some((p: any) => p.messageId === mailId) ||
        inFlight?.state === 'consumed';
      const attemptId = trackedAttemptId ?? (doneInMail ? view.round?.attemptId : undefined);
      expect(attemptId, mailId).toBeTruthy();
      const { rounds } = await f.query('conversation.readRounds', target, { attemptId });
      const found = rounds[0];
      expect(found?.terminalSourceId, mailId).toBeTruthy();
      return found as { round: any; terminalSourceId: string; state: string; items: any[] };
    });
  }
  const token = (target: RoleAddress) => [...f.hosts.values()].find(h => h.seat.role.roleId === target.roleId)?.environment.RAWDESK_SESSION_TOKEN!;
  return { until, role, lines, register, select, bind, mail, done, token };
}

export async function provePlacement(f: Fixture) {
  const { until, role, register, select, bind, mail, done, lines, token } = publicFixture(f);
  const pm = role('pm'), parent = role('raw');
  await bind(parent, f.accountRef);
  await mail(parent, 'start-manager');
  const [, accounts] = await Promise.all([
    done(parent, 'start-manager'),
    (async () => ({
      claude: await register('claude'),
      codex: await register('codex'),
      agy: await register('agy'),
    }))(),
  ]);
  const manage = (method: string, params: object, version?: number) => f.roleCall(token(parent), method, pm, params, version);
  expect(await manage('occupancy.start', { occupancyGeneration: 0, selection: select(accounts.claude) })).toMatchObject({ result: { occupancyGeneration: 1 } });
  const placement = (target: RoleAddress) => f.query('occupancy.status', target, {});
  expect(await placement(pm)).toMatchObject({ occupancyGeneration: 1 });
  expect(await placement(pm)).not.toHaveProperty('attempt');
  async function offer(id: string) {
    const receipt = await f.roleCall(token(parent), 'assignments.dispatch', parent,
      { ...f.scope, workspace: f.workspace, offeredTo: pm, conversationId: id, messageId: id, body: id });
    return receipt.result.assignment.assignmentId as string;
  }
  const first = await offer('assignment-carry');
  const claudeLog = join(f.root, `claude/${pm.roleId}.ndjson`);
  await until(() => expect(lines(`claude/${pm.roleId}.ndjson`).some(x => x.prompt)).toBe(true), [claudeLog]);
  const oldToken = token(pm);
  const prompt = lines(`claude/${pm.roleId}.ndjson`).find(x => x.prompt).prompt;
  writeFileSync(join(f.root, 'claude', 'finish-' + prompt), '');
  await done(pm, 'assignment-carry', 'assignment-carry');
  expect(await f.roleCall(oldToken, 'assignments.claim', pm, { assignmentId: first }, 1)).toMatchObject({ status: 'applied' });
  expect(await f.roleCall(oldToken, 'assignments.putTodo', pm, { assignmentId: first, todoId: 'next',
    title: 'Design review', status: 'open', acceptance: 'retain-source-marker', nextStep: 'verify' }, 0)).toMatchObject({ status: 'applied' });
  const unsupported = manage('occupancy.replace', { occupancyGeneration: 1, carryContext: true, selection: { accountRef: accounts.codex, model: null } });
  await expect(unsupported).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
  expect(await manage('occupancy.replace', { occupancyGeneration: 1, carryContext: true, selection: select(accounts.codex) }))
    .toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  expect(await placement(pm)).toMatchObject({ occupancyGeneration: 2 });
  await expect(f.roleCall(oldToken, 'assignments.claim', pm, { assignmentId: first }, 2)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await mail(pm, 'after-carry');
  await done(pm, 'after-carry');
  expect(lines('session-settings').at(-1).params.developerInstructions).toContain('retain-source-marker');
  async function deliver(assignmentId: string, messageId: string) {
    const result = await f.roleCall(token(pm), 'assignments.deliver', pm, { assignmentId, messageId, claimVersion: 2,
      body: messageId, artifacts: [] });
    expect(result).toMatchObject({ result: { assignmentId, mail: { role: parent, messageId } } });
    const view = await f.query('assignments.read', f.world, { assignmentId });
    const entry = view.deliveries.find((d: any) => d.delivery.mail.messageId === messageId);
    expect(entry).toBeDefined();
    return { version: view.version as number, deliveryId: entry.delivery.deliveryId as string };
  }
  await deliver(first, 'first-delivery');
  const second = await offer('assignment-clear');
  await done(pm, 'assignment-clear', 'assignment-clear');
  await f.roleCall(token(pm), 'assignments.claim', pm, { assignmentId: second }, 1);
  await f.authorise('approvals.setRules', 'approvals.rules:' + f.world.worldId,
    { rules: [{ ruleId: 'publish', operation: 'item/commandExecution/requestApproval', parameters: { command: 'publish' } }] }, 0);
  await mail(pm, 'callbacks');
  const oldCard = await until(async () => {
    const { items } = await f.query('inbox.list', f.world, {});
    const pending = items.find((i: any) => (i.kind === 'approval' || i.kind === 'execution.permissionPending') && i.status === 'open');
    expect(pending).toBeDefined();
    const read = await f.query('approvals.read', f.world, { approvalId: 'approval/' + pending.sourceId });
    expect(read.approval.state).toBe('pending');
    return read.approval;
  });
  expect(await manage('occupancy.replace', { occupancyGeneration: 2, carryContext: true, selection: select(accounts.agy) }))
    .toMatchObject({ status: 'applied', result: { occupancyGeneration: 3 } });
  const card = await f.query('approvals.read', f.world, { approvalId: oldCard.approvalId });
  expect(card.approval.state).toBe('requestClosed');
  expect(await manage('occupancy.reset', { occupancyGeneration: 3 })).toMatchObject({ status: 'applied', result: { occupancyGeneration: 4 } });
  await mail(pm, 'after-clear');
  await done(pm, 'after-clear');
  const received = JSON.stringify(lines('session-settings').at(-1).params);
  expect(received).toContain('memory.graph');
  expect(received).not.toContain('retain-source-marker');
  const manager = await placement(parent);
  const formerManager = token(parent);
  expect(await f.cmd('occupancy.reset', parent, { occupancyGeneration: manager.occupancyGeneration })).toMatchObject({ status: 'applied' });
  const deliveredSecond = await deliver(second, 'second-delivery');
  await done(parent, 'second-delivery', 'assignment-clear');
  expect(token(parent)).not.toBe(formerManager);
  expect(await f.roleCall(token(parent), 'assignments.returnForRework', parent, { assignmentId: second,
    messageId: 'revision', body: 'adjust' }, deliveredSecond.version)).toMatchObject({ status: 'applied' });
  expect(await manage('occupancy.reset', { occupancyGeneration: 4 })).toMatchObject({ result: { occupancyGeneration: 5 } });
  const version = (await f.activity(pm.roleId)).organizationVersion;
  expect(await manage('occupancy.close', { occupancyGeneration: 5, kind: 'placement' }, Number(version))).toMatchObject({ result: { state: 'closed' } });
  expect(await f.activity(pm.roleId)).not.toHaveProperty('sessionId');
}

export async function proveAccountAdmission(f: Fixture, release: (host: Host) => Promise<void>) {
  const { until, role, register, bind, mail, done } = publicFixture(f);
  const a = role('pm'), b = role('raw'), other = await register('codex');
  const status = (target: RoleAddress) => f.query('occupancy.recoveryStatus', target, {});
  const assertQueuedWithoutAttempt = async (messageId: string) => {
    const delivery = await f.query('conversation.deliveryStatus', a, { conversationId: a.roleId });
    expect(delivery.processed.some((p: any) => p.messageId === messageId)).toBe(false);
    expect(delivery.messages.some((m: any) => m.message.messageId === messageId && !m.round)).toBe(true);
  };
  const dir = join(f.root, 'account');
  const registration = { driverId: 'codex', authMode: 'subscription', execution: f.local, configRef: 'official' };
  const registerAgain = async () => {
    expect((await f.cmd('occupancy.registerAccount', f.world, registration)).result)
      .toEqual({ accountRef: f.accountRef, version: 1, registration });
  };
  await expect(status({ ...a, instanceId: 'wrong-instance' })).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  await expect(status(role('missing'))).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
  const credit = (balance: string) => ({ credits: { hasCredits: true, unlimited: false, balance } });
  const sample = { ordinaryUsageAllowed: false, rateLimits: credit('2'), rateLimitsByLimitId: { second: credit('2.00') } };
  writeFileSync(join(dir, 'hold-identity'), '');
  writeFileSync(join(dir, 'hold-rates'), '');
  writeFileSync(join(dir, 'fixture-status'), JSON.stringify(sample));
  await bind(a, f.accountRef); await bind(b, other);
  await mail(a, 'ordinary'); await mail(b, 'independent');
  const failed = await done(a, 'ordinary');
  await until(async () => expect((await status(a)).account).toMatchObject({ state: 'exhausted', sourceRef: failed.terminalSourceId }));
  unlinkSync(join(dir, 'hold-identity'));
  // A newer notification reaches the world while the original balance read is still in flight.
  await until(() => expect(f.accountStateCount(failed.round.attemptId)).toBeGreaterThan(0));
  expect((await status(a)).account.state).toBe('exhausted');
  unlinkSync(join(dir, 'hold-rates'));
  await until(async () => {
    const ledger = await f.query('budget.read', f.world, { ...f.scope, accountRef: f.accountRef, includeAccountLimits: true });
    expect(ledger.accountCredits?.scope.currency).toBe('CREDIT');
    expect((await status(a)).account.state).toBe('exhausted');
  });
  await registerAgain();
  const before = (await status(a)).session;
  await done(b, 'independent');
  await until(async () => expect((await status(a)).account.state).toBe('exhausted'));
  expect((await status(b)).account.accountRef).toBe(other);
  await mail(a, 'credit-mail');
  await until(async () => expect((await status(a)).pendingWakeId).toBe('credit-mail'));
  await assertQueuedWithoutAttempt('credit-mail');
  const limit = { scope: { kind: 'accountCredits', scopeId: f.accountRef, currency: 'CREDIT' }, limit: 1000000, creditsEnabled: true };
  await f.authorise('budget.setLimit', 'budget.limit:accountCredits:' + f.accountRef, { limit }, 0);
  const credited = await done(a, 'credit-mail');
  const after = (await status(a)).session;
  expect(after.vendorSessionId).toBe(before.vendorSessionId);
  expect(f.roundRuntime(credited.round.attemptId)?.accountConfigVersion).toBe('1');
  const ledger = await f.query('budget.read', f.world, { ...f.scope, accountRef: f.accountRef, includeAccountLimits: true,
    consumptionId: 'round/' + credited.round.attemptId });
  expect(ledger.accountCredits).toMatchObject({ creditsEnabled: true, limit: 1000000 });
  expect(ledger.consumption.accountRef).toBe(f.accountRef);
  // An official login failure arrives on this account's bound app-server.
  writeFileSync(join(dir, 'fixture-login'), '');
  await mail(b, 'other-still-works'); await done(b, 'other-still-works');
  await mail(a, 'after-login');
  await until(async () => expect((await status(a)).state).toBe('needsOfficialLogin'));
  await assertQueuedWithoutAttempt('after-login');
  const loginNotice = (await f.query('system.messages', f.world, {})).messages
    .find((m: any) => m.kind === 'execution.ACCOUNT_LOGIN_REQUIRED');
  expect(loginNotice).toMatchObject({ state: 'active', sourceRole: a,
    body: '事项协调 用的 Codex 需要重新登录，登录后自动恢复。', details: { accountRef: f.accountRef } });
  const businessBudget = (amount: number, version: number) => f.authorise('budget.setLimit', `budget.limit:node:${f.scope.scopeId}`,
    { limit: { scope: { kind: 'node', scopeId: f.scope.scopeId, currency: 'USD' }, limit: amount } }, version);
  await businessBudget(0, 0);
  unlinkSync(join(dir, 'fixture-login'));
  writeFileSync(join(dir, 'fixture-status'), JSON.stringify({ rateLimits: {} }));
  expect(await f.cmd('occupancy.resume', a, {}, 0)).toMatchObject({ status: 'applied' });
  await until(async () => expect(await status(a)).toMatchObject({ state: 'rechecking',
    account: { state: 'available' }, pendingWakeId: 'after-login' }));
  await assertQueuedWithoutAttempt('after-login');
  await businessBudget(1000, 1);
  const recovered = await done(a, 'after-login');
  const recoveredLedger = await f.query('budget.read', f.world, { ...f.scope, accountRef: f.accountRef,
    consumptionId: 'round/' + recovered.round.attemptId });
  expect(recoveredLedger.consumption.accountRef).toBe(f.accountRef);
  expect((await status(a)).pendingWakeId).toBeUndefined();
  const clearedNotice = (await f.query('system.messages', f.world, {})).messages
    .find((m: any) => m.kind === 'execution.ACCOUNT_LOGIN_REQUIRED');
  expect(clearedNotice?.state).toBe('cleared');
  await f.authorise('budget.setLimit', 'budget.limit:accountCredits:' + f.accountRef,
    { limit: { ...limit, creditsEnabled: false } }, 1);
  writeFileSync(join(dir, 'fixture-next-status'), JSON.stringify(sample));
  await mail(a, 'sample-new-quota'); await done(a, 'sample-new-quota');
  await until(async () => expect((await status(a)).account.state).toBe('exhausted'));
  await mail(a, 'after-quota');
  await until(async () => expect((await status(a)).pendingWakeId).toBe('after-quota'));
  await assertQueuedWithoutAttempt('after-quota');
  const deadSession = (await status(a)).session;
  const oldHost = [...f.hosts.values()].find(host => host.seat.role.roleId === a.roleId)!;
  await release(oldHost);
  unlinkSync(join(dir, 'fixture-status'));
  expect(await f.cmd('occupancy.resume', a, {}, 1)).toMatchObject({ status: 'applied' });
  const normal = await done(a, 'after-quota');
  expect((await status(a)).session).toMatchObject({ vendorSessionId: deadSession.vendorSessionId,
    vendorConnectionGeneration: deadSession.vendorConnectionGeneration + 1 });
  const frames = publicFixture(f).lines('account/codex-protocol');
  const coldRead = frames.find(r => r.method === 'account/read' && !r.attached);
  expect(coldRead).toBeDefined();
  expect(frames.filter(r => r.pid === coldRead.pid).map(r => r.method)).toEqual(['initialize','initialized','account/read','account/rateLimits/read']);
  const normalLedger = await f.query('budget.read', f.world, { ...f.scope, accountRef: f.accountRef, includeAccountLimits: true,
    consumptionId: 'round/' + normal.round.attemptId });
  expect(normalLedger.consumption.accountRef).toBe(f.accountRef);
  expect(normalLedger.accountCredits).toMatchObject({ creditsEnabled: false, reserved: 0 });
  const activeSession = (await status(a)).session;
  const activeToken = publicFixture(f).token(a);
  await mail(a, 'same-binding');
  const inTurn = join(dir, 'in-turn');
  await until(() => expect(existsSync(inTurn)).toBe(true), [inTurn]);
  await registerAgain();
  expect(publicFixture(f).token(a)).toBe(activeToken);
  unlinkSync(inTurn);
  const sameBinding = await done(a, 'same-binding');
  expect(sameBinding.round.sessionId).toBe(activeSession.round.sessionId);
  expect(f.roundRuntime(sameBinding.round.attemptId)?.accountConfigVersion).toBe('1');
  expect((await status(a)).session.vendorSessionId).toBe(activeSession.vendorSessionId);
  expect(publicFixture(f).token(a)).toBe(activeToken);
  expect((await status(a)).account.state).toBe('available');
  const switched = await f.cmd('occupancy.selectAgent', a, { scope: f.scope, carryContext: true, occupancyGeneration: 1,
    agent: { execution: f.local, driverId: 'codex' }, loginRef: other, model: 'fixture-model' }, 1);
  expect(switched).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  const id = randomUUID(); await mail(a, id);
  const switchedRound = await done(a, id);
  const switchedLedger = await f.query('budget.read', f.world, { ...f.scope, accountRef: other,
    consumptionId: 'round/' + switchedRound.round.attemptId });
  expect(switchedLedger.consumption.accountRef).toBe(other);
  const api = (await f.cmd('occupancy.registerAccount', f.world, { driverId: 'codex', authMode: 'apiKey',
    execution: f.local, configRef: 'codex-api' })).result.accountRef;
  const switchedToKey = await f.cmd('occupancy.selectAgent', a, { scope: f.scope, carryContext: true, occupancyGeneration: 2,
    agent: { execution: f.local, driverId: 'codex' }, loginRef: api, model: 'fixture-model' }, 2);
  expect(switchedToKey).toMatchObject({ result: { occupancyGeneration: 3 } });
  await mail(a, 'explicit-api');
  const apiRound = await done(a, 'explicit-api');
  const apiLedger = await f.query('budget.read', f.world, { ...f.scope, accountRef: api, includeAccountLimits: true,
    consumptionId: 'round/' + apiRound.round.attemptId });
  expect(apiLedger.consumption.accountRef).toBe(api);
  expect(apiLedger.accountMoney).toMatchObject({ scope: { kind: 'accountMoney', scopeId: api, currency: 'USD' }, used: 17 });
  expect(apiLedger.consumption.postings).toContainEqual(expect.objectContaining({
    scope: { kind: 'accountMoney', scopeId: api, currency: 'USD' }, amount: 17, kind: 'used' }));
}

export async function proveVendorRecovery(f: Fixture, driver: string, release: (host: Host) => Promise<void>) {
  const { until, role, bind, mail, done, lines } = publicFixture(f);
  const target = role('pm'), dir = join(f.root, 'account');
  const status = () => f.query('occupancy.recoveryStatus', target, {});
  const set = (key: string, contents: string) => writeFileSync(join(dir, key), contents);
  const agy = driver === 'agy';
  const agyHome = join(f.root, 'owner');
  if (agy) {
    vi.stubEnv('HOME', agyHome);
    vi.stubEnv('USERPROFILE', agyHome);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    mkdirSync(agyHome, { recursive: true });
    writeFileSync(join(agyHome, 'usage.json'), readFileSync(new URL('../../../../fixtures/provider-streams/agy/quota.json', import.meta.url), 'utf8'));
  }
  await bind(target, f.accountRef);
  await mail(target, 'initial'); await done(target, 'initial');
  await until(async () => {
    const rec = await status();
    if (agy) expect(rec.account.windows?.length).toBeGreaterThan(0);
    else expect(rec.account.sourceRef).toBeTruthy();
  });
  const first = (await status()).session;
  let version = 0;
  if (agy) {
    expect(await f.cmd('occupancy.pause', target, {}, version++)).toMatchObject({ status: 'applied' });
    await mail(target, 'held-healthy');
    await until(async () => expect(await status()).toMatchObject({ state: 'available', pendingWakeId: expect.any(String) }));
    expect(await f.cmd('occupancy.resume', target, {}, version++)).toMatchObject({ status: 'applied' });
    await done(target, 'held-healthy');
  }
  for (const mode of agy ? ['login','exhausted'] : ['cooldown','login','exhausted','timed']) {
    if (!agy) set('mode', mode);
    if (mode === 'login') writeFileSync(join(agy ? agyHome : dir, 'logged-out'), '');
    const stopped = driver + '-' + mode, next = 'after-' + stopped;
    await mail(target, stopped); await done(target, stopped);
    const state = mode === 'login' ? 'loginRequired' : mode === 'timed' ? 'cooldown' : mode;
    await until(async () => expect((await status()).account.state).toBe(state));
    const original = (await status()).session;
    if (!agy && mode === 'cooldown') {
      const [one, two] = lines('account/prompts');
      expect(two).toMatchObject({ pid: one.pid, session: one.session, init: false });
      expect(original.vendorSessionId).toBe(first.vendorSessionId);
      expect((await status()).account.retryAtMs).toBeUndefined();
    }
    const cold = agy && mode === 'exhausted';
    if (cold) {
      const host = [...f.hosts.values()].find(h => h.seat.role.roleId === target.roleId)!;
      await release(host);
    }
    if (mode === 'login') unlinkSync(join(agy ? agyHome : dir, 'logged-out'));
    if (!agy) set('mode', 'ok');
    if (mode === 'timed') {
      const retryAtMs = (await status()).account.retryAtMs as number;
      expect(retryAtMs).toBe(Date.parse('2099-01-01T00:00:00Z'));
      writeFileSync(join(f.root, 'clock-offset'), String(Date.parse('2099-01-01T00:01:00Z') - Date.now()));
    }
    await mail(target, next);
    if (mode !== 'timed') expect(await f.cmd('occupancy.resume', target, {}, version++)).toMatchObject({ status: 'applied' });
    const resumed = await done(target, next);
    const resumedLedger = await f.query('budget.read', f.world, { ...f.scope, accountRef: f.accountRef,
      consumptionId: 'round/' + resumed.round.attemptId });
    expect(resumedLedger.consumption.accountRef).toBe(f.accountRef);
    const current = await status();
    expect(current.session.vendorSessionId).toBe(original.vendorSessionId);
    expect(current.account.state).toBe('available');
    if (cold) expect(current.session.vendorConnectionGeneration).toBe(original.vendorConnectionGeneration + 1);
  }
  if (agy) {
    expect(lines('vendor-inputs')).toHaveLength(6);
    const expectedHome = realpathSync(agyHome);
    expect(lines('agy-usage').every(p => realpathSync(p.home) === expectedHome)).toBe(true);
  } else {
    expect(lines('account/prompts')).toHaveLength(9);
    expect(lines('account/probes').every(p => p.identityEnv)).toBe(true);
  }
}
