import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, vi } from 'vitest';
import type { WorldAddress, InstanceAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { Host } from '../../../src/host-session.js';

import { mailboxCompanyIds } from './mailbox-proof.js';

interface Fixture {
  world: WorldAddress; local: InstanceAddress; root: string; db: DatabaseSync; scope: { scope: string; worldId: string; scopeId: string }; workspace: WorkspaceRef;
  accountRef: string; hosts: Map<string, Host>;
  cmd(method: string, target: WorldAddress, params: object, version?: number): Promise<any>;
  query(method: string, target: WorldAddress, params: object): Promise<any>;
  roleCall(secret: string, method: string, target: WorldAddress, params: object, version?: number): Promise<any>;
  authorise(method: string, target: string, params: Record<string, unknown>, version: number): Promise<void>;
}
const until = (assertion: () => unknown) => vi.waitFor(assertion, { timeout: 12000 });
function publicFixture(f: Fixture) {
  const ids = mailboxCompanyIds(f.world.worldId);
  const roleIdFor = (key: string) => key === 'raw' ? 'raw'
    : key === 'missing' ? 'missing'
    : key === 'leader' ? ids.leadId
    : key === 'pm' ? ids.coordinatorId
    : key === 'worker' ? ids.executorId
    : key;
  const role = (roleId: string) => ({ ...f.world, roleId: roleIdFor(roleId) });
  const lines = (file: string): any[] => existsSync(join(f.root, file))
    ? readFileSync(join(f.root, file), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const row = (domain: string, id: string) => JSON.parse(String(f.db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id)?.value_json ?? 'null'));
  const register = async (driverId: string) => (await f.cmd('occupancy.registerAccount', f.world, {
    driverId, authMode: 'subscription', configRef: driverId, execution: f.local })).result.accountRef as string;
  const select = (accountRef: string) => ({ accountRef, model: 'fixture-model' });
  const bind = (target: RoleAddress, account: string) => f.cmd('occupancy.selectAgent', target,
    { scope: f.scope, occupancyGeneration: 0, agent: { execution: f.local, driverId: row('occupancy.account', account).registration.driverId },
      loginRef: account, model: 'fixture-model' }, 0);
  const mail = (target: RoleAddress, id: string) => f.cmd('conversation.send', f.world,
    { ...f.scope, workspace: f.workspace, recipients: [target], mentions: [target], conversationId: target.roleId, messageId: id, body: id });
  // The round that took the letter: its opening input, or the batch added to the live round. Both outlive the deleted letter.
  async function done(target: RoleAddress, mailId: string) {
    const attempt = () => (f.db.prepare(`SELECT value_json ->> '$.target.round.attemptId' AS attemptId FROM current_rows
      WHERE domain IN ('execution.openInput', 'execution.mailBatch') AND value_json ->> '$.target.round.role.roleId' = ?
        AND EXISTS (SELECT 1 FROM json_each(value_json, '$.messageIds') WHERE value = ?) ORDER BY commit_sequence DESC LIMIT 1`)
      .get(target.roleId, mailId)?.attemptId as string | undefined);
    await until(() => expect(row('occupancy.attempt', attempt() ?? '')?.terminalSourceId, mailId).toBeTruthy());
    return row('occupancy.attempt', attempt()!);
  }
  const token = (target: RoleAddress) => [...f.hosts.values()].find(h => h.seat.role.roleId === target.roleId)?.environment.RAWDESK_SESSION_TOKEN!;
  return { role, lines, row, register, select, bind, mail, done, token };
}

export async function provePlacement(f: Fixture) {
  const { role, register, select, bind, mail, done, lines, token, row } = publicFixture(f);
  const pm = role('pm'), parent = role('raw');
  await bind(parent, f.accountRef);
  await mail(parent, 'start-manager');
  await done(parent, 'start-manager');
  const manage = (method: string, params: object, version?: number) => f.roleCall(token(parent), method, pm, params, version);
  const accounts = { claude: await register('claude'), codex: await register('codex'), agy: await register('agy') };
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
  await until(() => expect(lines(`claude/${pm.roleId}.ndjson`).some(x => x.prompt)).toBe(true));
  const oldToken = token(pm);
  const prompt = lines(`claude/${pm.roleId}.ndjson`).find(x => x.prompt).prompt;
  writeFileSync(join(f.root, 'claude', 'finish-' + prompt), '');
  await done(pm, 'assignment-carry');
  expect(await f.roleCall(oldToken, 'assignments.claim', pm, { assignmentId: first }, 1)).toMatchObject({ status: 'applied' });
  expect(await f.roleCall(oldToken, 'assignments.putTodo', pm, { assignmentId: first, todoId: 'next',
    title: 'Design review', status: 'open', acceptance: 'retain-source-marker', nextStep: 'verify' }, 0)).toMatchObject({ status: 'applied' });
  const unsupported = manage('occupancy.replace', { occupancyGeneration: 1, mode: 'carry', selection: { accountRef: accounts.codex, model: null } });
  await expect(unsupported).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
  expect(await manage('occupancy.replace', { occupancyGeneration: 1, mode: 'carry', selection: select(accounts.codex) }))
    .toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  expect(await placement(pm)).toMatchObject({ occupancyGeneration: 2 });
  await expect(f.roleCall(oldToken, 'assignments.claim', pm, { assignmentId: first }, 2)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await mail(pm, 'after-carry');
  await done(pm, 'after-carry');
  expect(lines('session-settings').at(-1).params.baseInstructions).toContain('retain-source-marker');
  async function deliver(assignmentId: string, messageId: string) {
    const result = await f.roleCall(token(pm), 'assignments.deliver', pm, { assignmentId, messageId, claimVersion: 2,
      body: messageId, artifacts: [] });
    expect(result).toMatchObject({ result: { assignmentId, mail: { role: parent, messageId } } });
    const view = await f.query('assignments.read', f.world, { assignmentId });
    expect(view.deliveries.some((d: any) => d.delivery.mail.messageId === messageId)).toBe(true);
    return view.version;
  }
  await deliver(first, 'first-delivery');
  const second = await offer('assignment-clear');
  await done(pm, 'assignment-clear');
  await f.roleCall(token(pm), 'assignments.claim', pm, { assignmentId: second }, 1);
  await f.authorise('approvals.setRules', 'approvals.rules:' + f.world.worldId,
    { rules: [{ ruleId: 'publish', operation: 'item/commandExecution/requestApproval', parameters: { command: 'publish' } }] }, 0);
  await mail(pm, 'callbacks');
  const approval = () => f.db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.approval' AND value_json->>'$.state'='pending'").get();
  await until(() => expect(approval()).toBeDefined());
  const oldCard = JSON.parse(String(approval()!.value_json));
  expect(await manage('occupancy.replace', { occupancyGeneration: 2, mode: 'clear', selection: select(accounts.agy) }))
    .toMatchObject({ status: 'applied', result: { occupancyGeneration: 3 } });
  const card = await f.query('approvals.read', f.world, { approvalId: oldCard.approvalId });
  expect(card.approval.state).toBe('requestClosed');
  await mail(pm, 'after-clear');
  await done(pm, 'after-clear');
  const received = JSON.stringify(lines('session-settings').at(-1).params);
  expect(received).toContain('memory.graph');
  expect(received).not.toContain('retain-source-marker');
  const manager = await placement(parent);
  const formerManager = token(parent);
  expect(await f.cmd('occupancy.reset', parent, { occupancyGeneration: manager.occupancyGeneration })).toMatchObject({ status: 'applied' });
  const v = await deliver(second, 'second-delivery');
  await done(parent, 'second-delivery');
  expect(token(parent)).not.toBe(formerManager);
  expect(await f.roleCall(token(parent), 'assignments.returnForRework', parent, { assignmentId: second,
    messageId: 'revision', body: 'adjust' }, v)).toMatchObject({ status: 'applied' });
  expect(await manage('occupancy.reset', { occupancyGeneration: 3 })).toMatchObject({ result: { occupancyGeneration: 4 } });
  const version = f.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(pm.roleId)!.version;
  expect(await manage('occupancy.close', { occupancyGeneration: 4, kind: 'placement' }, Number(version))).toMatchObject({ result: { state: 'closed' } });
  expect(row('occupancy.current', pm.roleId)).not.toHaveProperty('sessionId');
}

export async function proveAccountAdmission(f: Fixture, release: (host: Host) => Promise<void>) {
  const { role, register, select, bind, mail, done, row } = publicFixture(f);
  const a = role('pm'), b = role('raw'), other = await register('codex');
  const status = (target: RoleAddress) => f.query('occupancy.recoveryStatus', target, {});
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
  expect(row('execution.accountAnchor', f.accountRef)).toBeNull();
  unlinkSync(join(dir, 'hold-identity'));
  // A newer notification reaches the world while the original balance read is still in flight.
  await until(() => expect(f.db.prepare(`SELECT 1 FROM current_rows WHERE domain='execution.report'
    AND value_json->>'$.fact.kind'='driver.accountState' AND value_json->>'$.fact.target.round.attemptId'=?`)
    .get(failed.binding.round.attemptId)).toBeDefined());
  unlinkSync(join(dir, 'hold-rates'));
  await until(() => expect(row('occupancy.accountStatus', f.accountRef).credits?.balanceMicros).toBe(2000000));
  expect(row('execution.accountAnchor', f.accountRef)?.sourceRef).toBeTruthy();
  await registerAgain();
  const before = (await status(a)).session;
  await done(b, 'independent');
  await until(async () => expect((await status(a)).account.state).toBe('exhausted'));
  expect((await status(b)).account.accountRef).toBe(other);
  await mail(a, 'credit-mail');
  await until(async () => expect((await status(a)).pendingWakeId).toBe('credit-mail'));
  expect(row('execution.mailInput', JSON.stringify(['credit-mail', a.roleId]))?.attemptId).toBeFalsy();
  const limit = { scope: { kind: 'accountCredits', scopeId: f.accountRef, currency: 'CREDIT' }, limit: 1000000, creditsEnabled: true };
  await f.authorise('budget.setLimit', 'budget.limit:accountCredits:' + f.accountRef, { limit }, 0);
  const credited = await done(a, 'credit-mail');
  const after = (await status(a)).session;
  expect(after.vendorSessionId).toBe(before.vendorSessionId);
  expect(credited.binding.accountConfigVersion).toBe('1');
  const ledger = await f.query('budget.read', f.world, { ...f.scope, accountRef: f.accountRef, includeAccountLimits: true });
  expect(ledger.accountCredits).toMatchObject({ creditsEnabled: true, limit: 1000000 });
  const reservation = row('budget.reservation', row('budget.consumption', 'round/' + credited.binding.round.attemptId).intentId);
  expect(reservation.creditsHold).toMatchObject({ scope: limit.scope, amount: 1000000 });
  // An official login failure arrives on this account's bound app-server.
  writeFileSync(join(dir, 'fixture-login'), '');
  await mail(b, 'other-still-works'); await done(b, 'other-still-works');
  await mail(a, 'after-login');
  await until(async () => expect((await status(a)).state).toBe('needsOfficialLogin'));
  expect(row('execution.mailInput', JSON.stringify(['after-login', a.roleId]))?.attemptId).toBeFalsy();
  const loginItem = JSON.stringify(['execution.ACCOUNT_LOGIN_REQUIRED', 'account', f.accountRef]);
  const reminder = row('owner-inbox.item', loginItem);
  expect(reminder).toMatchObject({ status: 'open', sourceRole: a, body: '事项协调 用的 Codex 需要重新登录，登录后自动恢复。' });
  expect(row('owner-inbox.systemDetails', loginItem)).toMatchObject({ accountRef: f.accountRef });
  const businessBudget = (amount: number, version: number) => f.authorise('budget.setLimit', `budget.limit:node:${f.scope.scopeId}`,
    { limit: { scope: { kind: 'node', scopeId: f.scope.scopeId, currency: 'USD' }, limit: amount } }, version);
  await businessBudget(0, 0);
  unlinkSync(join(dir, 'fixture-login'));
  writeFileSync(join(dir, 'fixture-status'), JSON.stringify({ rateLimits: {} }));
  expect(await f.cmd('occupancy.resume', a, {}, 0)).toMatchObject({ status: 'applied' });
  await until(async () => expect(await status(a)).toMatchObject({ state: 'rechecking',
    account: { state: 'available' }, pendingWakeId: 'after-login' }));
  expect(row('execution.mailInput', JSON.stringify(['after-login', a.roleId]))?.attemptId).toBeFalsy();
  await businessBudget(1000, 1);
  const recovered = await done(a, 'after-login');
  const original = row('execution.accountRecovery', recovered.binding.round.attemptId);
  expect(original.accountRef).toBe(f.accountRef);
  expect(row('owner-inbox.item', loginItem).status).toBe('resolved');
  await f.authorise('budget.setLimit', 'budget.limit:accountCredits:' + f.accountRef,
    { limit: { ...limit, creditsEnabled: false } }, 1);
  writeFileSync(join(dir, 'fixture-next-status'), JSON.stringify(sample));
  await mail(a, 'sample-new-quota'); await done(a, 'sample-new-quota');
  await until(async () => expect((await status(a)).account.state).toBe('exhausted'));
  await mail(a, 'after-quota');
  await until(async () => expect((await status(a)).pendingWakeId).toBe('after-quota'));
  expect(row('execution.mailInput', JSON.stringify(['after-quota', a.roleId]))?.attemptId).toBeFalsy();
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
  expect(row('execution.accountRecovery', normal.binding.round.attemptId)).toMatchObject({ accountRef: f.accountRef });
  const hold = row('budget.consumption', 'round/' + normal.binding.round.attemptId);
  expect(row('budget.reservation', hold.intentId)).not.toHaveProperty('creditsHold');
  const activeSession = (await status(a)).session;
  const activeToken = publicFixture(f).token(a);
  await mail(a, 'same-binding');
  await until(() => expect(existsSync(join(dir, 'in-turn'))).toBe(true));
  await registerAgain();
  expect(publicFixture(f).token(a)).toBe(activeToken);
  unlinkSync(join(dir, 'in-turn'));
  expect((await done(a, 'same-binding')).binding).toMatchObject({ accountConfigVersion: '1', round: { sessionId: activeSession.round.sessionId } });
  expect((await status(a)).session.vendorSessionId).toBe(activeSession.vendorSessionId);
  expect(publicFixture(f).token(a)).toBe(activeToken);
  expect(row('occupancy.accountStatus', f.accountRef)).not.toHaveProperty('credits');
  const switched = await f.cmd('occupancy.selectAgent', a, { scope: f.scope, mode: 'clear', occupancyGeneration: 1,
    agent: { execution: f.local, driverId: 'codex' }, loginRef: other, model: 'fixture-model' }, 1);
  expect(switched).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  const id = randomUUID(); await mail(a, id);
  expect((await done(a, id)).binding.accountRef).toBe(other);
  const api = (await f.cmd('occupancy.registerAccount', f.world, { driverId: 'codex', authMode: 'apiKey',
    execution: f.local, configRef: 'codex-api' })).result.accountRef;
  const switchedToKey = await f.cmd('occupancy.selectAgent', a, { scope: f.scope, mode: 'clear', occupancyGeneration: 2,
    agent: { execution: f.local, driverId: 'codex' }, loginRef: api, model: 'fixture-model' }, 2);
  expect(switchedToKey).toMatchObject({ result: { occupancyGeneration: 3 } });
  await mail(a, 'explicit-api');
  const apiRound = await done(a, 'explicit-api');
  expect(apiRound.binding.accountRef).toBe(api);
  const cost = row('budget.consumption', 'round/' + apiRound.binding.round.attemptId);
  expect(row('budget.reservation', cost.intentId)).toMatchObject({ accountMoney: true, reservedMicros: 17, currency: 'USD' });
}


export async function proveVendorRecovery(f: Fixture, driver: string, release: (host: Host) => Promise<void>) {
  const { role, bind, mail, done, row, lines } = publicFixture(f);
  const target = role('pm'), dir = join(f.root, 'account');
  const status = () => f.query('occupancy.recoveryStatus', target, {});
  const set = (key: string, contents: string) => writeFileSync(join(dir, key), contents);
  const agy = driver === 'agy';
  const agyHome = join(f.root, 'agent-homes', 'agy');
  if (agy) {
    mkdirSync(agyHome, { recursive: true });
    writeFileSync(join(agyHome, 'usage.json'), readFileSync(new URL('../../../../../fixtures/provider-streams/agy/quota.json', import.meta.url), 'utf8'));
  }
  await bind(target, f.accountRef);
  await mail(target, 'initial'); await done(target, 'initial');
  await until(async () => {
    if (agy) expect((await status()).account.windows?.length).toBeGreaterThan(0);
    else expect(row('execution.accountAnchor', f.accountRef)?.sourceRef).toBeTruthy();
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
    await mail(target, next);
    if (mode !== 'timed') expect(await f.cmd('occupancy.resume', target, {}, version++)).toMatchObject({ status: 'applied' });
    const resumed = await done(target, next);
    expect(row('execution.accountRecovery', resumed.binding.round.attemptId)).toMatchObject({ accountRef: f.accountRef });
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
