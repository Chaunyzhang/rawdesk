import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, vi } from 'vitest';
import type { CompanyAddress, InstanceAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { Host } from '../../../src/host-session.js';

interface Fixture {
  company: CompanyAddress; local: InstanceAddress; root: string; db: DatabaseSync; scope: object; workspace: WorkspaceRef;
  accountRef: string; hosts: Map<string, Host>;
  cmd(method: string, target: CompanyAddress, params: object, version?: number): Promise<any>;
  query(method: string, target: CompanyAddress, params: object): Promise<any>;
  roleCall(secret: string, method: string, target: CompanyAddress, params: object, version?: number): Promise<any>;
  authorise(method: string, target: string, params: Record<string, unknown>, version: number): Promise<void>;
}
const until = (assertion: () => unknown) => vi.waitFor(assertion, { timeout: 12000 });
function publicFixture(f: Fixture) {
  const role = (roleId: string) => ({ ...f.company, roleId });
  const lines = (file: string): any[] => existsSync(join(f.root, file))
    ? readFileSync(join(f.root, file), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const row = (domain: string, id: string) => JSON.parse(String(f.db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id)?.value_json ?? 'null'));
  const register = async (driverId: string) => (await f.cmd('occupancy.registerAccount', f.company, {
    driverId, authMode: 'subscription', configRef: driverId, execution: f.local })).result.accountRef as string;
  const select = (accountRef: string) => ({ accountRef, model: 'fixture-model' });
  const bind = (target: RoleAddress, account: string) => f.cmd('occupancy.bindAccount', target,
    { scope: f.scope, occupancyGeneration: 0, selection: select(account) }, 0);
  const mail = (target: RoleAddress, id: string) => f.cmd('conversation.send', f.company,
    { ...f.scope, workspace: f.workspace, recipients: [target], mentions: [target], conversationId: target.roleId, messageId: id, body: id });
  async function done(target: RoleAddress, mailId: string) {
    const attempt = () => row('execution.mailInput', JSON.stringify([mailId, target.roleId]))?.attemptId;
    await until(() => expect(row('occupancy.attempt', attempt() ?? '')?.terminalSourceId, mailId).toBeTruthy());
    return row('occupancy.attempt', attempt());
  }
  const token = (target: RoleAddress) => [...f.hosts.values()].find(h => h.seat.role.roleId === target.roleId)?.environment.RAWDESK_SESSION_TOKEN!;
  return { role, lines, row, register, select, bind, mail, done, token };
}

export async function provePlacement(f: Fixture) {
  const { role, register, select, bind, mail, done, lines, token, row } = publicFixture(f);
  const pm = role('pm'), parent = role('ceo');
  await bind(parent, f.accountRef);
  await mail(parent, 'start-manager');
  await done(parent, 'start-manager');
  const manage = (method: string, params: object, version?: number) => f.roleCall(token(parent), method, pm, params, version);
  const accounts = { claude: await register('claude'), codex: await register('codex'), agy: await register('agy') };
  expect(await manage('occupancy.start', { occupancyGeneration: 0, selection: select(accounts.claude) })).toMatchObject({ result: { occupancyGeneration: 1 } });
  async function offer(id: string) {
    const receipt = await f.roleCall(token(parent), 'assignments.dispatch', parent,
      { ...f.scope, workspace: f.workspace, offeredTo: pm, conversationId: id, messageId: id, body: id });
    return receipt.result.assignment.assignmentId as string;
  }
  const first = await offer('assignment-carry');
  await until(() => expect(lines('claude/pm.ndjson').some(x => x.prompt)).toBe(true));
  const oldToken = token(pm);
  const prompt = lines('claude/pm.ndjson').find(x => x.prompt).prompt;
  writeFileSync(join(f.root, 'claude', 'finish-' + prompt), '');
  await done(pm, 'assignment-carry');
  expect(await f.roleCall(oldToken, 'assignments.claim', pm, { assignmentId: first }, 1)).toMatchObject({ status: 'applied' });
  expect(await f.roleCall(oldToken, 'assignments.putTodo', pm, { assignmentId: first, todoId: 'next',
    title: 'Design review', status: 'open', acceptance: 'retain-source-marker', nextStep: 'verify' }, 0)).toMatchObject({ status: 'applied' });
  expect(await manage('occupancy.replace', { occupancyGeneration: 1, mode: 'carry', selection: select(accounts.codex) }))
    .toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  await expect(f.roleCall(oldToken, 'assignments.claim', pm, { assignmentId: first }, 2)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await mail(pm, 'after-carry');
  await done(pm, 'after-carry');
  expect(lines('session-settings').at(-1).params.baseInstructions).toContain('retain-source-marker');
  async function deliver(assignmentId: string, messageId: string) {
    const result = await f.roleCall(token(pm), 'assignments.deliver', pm, { assignmentId, messageId, claimVersion: 2,
      body: messageId, artifacts: [] });
    expect(result).toMatchObject({ result: { assignmentId, mail: { role: parent, messageId } } });
    const view = await f.query('assignments.read', f.company, { assignmentId });
    expect(view.deliveries.some((d: any) => d.delivery.mail.messageId === messageId)).toBe(true);
    return view.version;
  }
  await deliver(first, 'first-delivery');
  const second = await offer('assignment-clear');
  await done(pm, 'assignment-clear');
  await f.roleCall(token(pm), 'assignments.claim', pm, { assignmentId: second }, 1);
  await f.authorise('approvals.setRules', 'approvals.rules:' + f.company.companyId,
    { rules: [{ ruleId: 'publish', operation: 'item/commandExecution/requestApproval', parameters: { command: 'publish' } }] }, 0);
  await mail(pm, 'callbacks');
  const approval = () => f.db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.approval' AND value_json->>'$.state'='pending'").get();
  await until(() => expect(approval()).toBeDefined());
  const oldCard = JSON.parse(String(approval()!.value_json));
  expect(await manage('occupancy.replace', { occupancyGeneration: 2, mode: 'clear', selection: select(accounts.agy) }))
    .toMatchObject({ status: 'applied', result: { occupancyGeneration: 3 } });
  const card = await f.query('approvals.read', f.company, { approvalId: oldCard.approvalId });
  expect(card.approval.state).toBe('requestClosed');
  await mail(pm, 'after-clear');
  await done(pm, 'after-clear');
  const received = JSON.stringify(lines('session-settings').at(-1).params);
  expect(received).toContain('memory.graph');
  expect(received).not.toContain('retain-source-marker');
  const manager = row('occupancy.current', parent.roleId);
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

export async function proveAccountAdmission(f: Fixture) {
  const { role, register, select, bind, mail, done, row } = publicFixture(f);
  const a = role('pm'), b = role('ceo'), other = await register('codex');
  const status = (target: RoleAddress) => f.query('occupancy.recoveryStatus', target, {});
  const dir = join(f.root, 'account');
  const sample = { ordinaryUsageAllowed: false, rateLimits: { credits: { hasCredits: true, unlimited: false, balance: '2' } } };
  writeFileSync(join(dir, 'fixture-status'), JSON.stringify(sample));
  await bind(a, f.accountRef); await bind(b, other);
  await mail(a, 'ordinary'); await mail(b, 'independent');
  await done(a, 'ordinary'); await done(b, 'independent');
  await until(async () => expect((await status(a)).account.state).toBe('exhausted'));
  expect((await status(b)).account.accountRef).toBe(other);
  await mail(a, 'credit-mail');
  await until(async () => expect((await status(a)).pendingWakeId).toBe('credit-mail'));
  expect(row('execution.mailInput', JSON.stringify(['credit-mail', a.roleId]))?.attemptId).toBeFalsy();
  const limit = { scope: { kind: 'accountCredits', scopeId: f.accountRef, currency: 'CREDIT' }, limit: 1000000, creditsEnabled: true };
  await f.authorise('budget.setLimit', 'budget.limit:accountCredits:' + f.accountRef, { limit }, 0);
  const credited = await done(a, 'credit-mail');
  const ledger = await f.query('budget.read', f.company, { ...f.scope, accountRef: f.accountRef, includeAccountLimits: true });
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
  expect(row('owner-inbox.item', loginItem)).toMatchObject({ status: 'open', body: expect.stringContaining(f.accountRef) });
  const businessBudget = (amount: number, version: number) => f.authorise('budget.setLimit', 'budget.limit:business:business',
    { limit: { scope: { kind: 'business', scopeId: 'business', currency: 'USD' }, limit: amount } }, version);
  await businessBudget(0, 0);
  unlinkSync(join(dir, 'fixture-login')); unlinkSync(join(dir, 'fixture-status'));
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
  unlinkSync(join(dir, 'fixture-status'));
  expect(await f.cmd('occupancy.resume', a, {}, 1)).toMatchObject({ status: 'applied' });
  const normal = await done(a, 'after-quota');
  expect(row('execution.accountRecovery', normal.binding.round.attemptId)).toMatchObject({ accountRef: f.accountRef });
  const hold = row('budget.consumption', 'round/' + normal.binding.round.attemptId);
  expect(row('budget.reservation', hold.intentId)).not.toHaveProperty('creditsHold');
  const switched = await f.cmd('occupancy.bindAccount', a, { scope: f.scope, mode: 'clear', occupancyGeneration: 1,
    selection: select(other) }, 1);
  expect(switched).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  const id = randomUUID(); await mail(a, id);
  expect((await done(a, id)).binding.accountRef).toBe(other);
  const evidence = await f.cmd('occupancy.registerAccount', f.company, { driverId: 'codex', authMode: 'subscription',
    execution: f.local, configRef: 'official' });
  expect(evidence.result).toMatchObject({ accountRef: f.accountRef, registration: { identityEvidenceRef: expect.any(String) } });
  const api = (await f.cmd('occupancy.registerAccount', f.company, { driverId: 'codex', authMode: 'apiKey',
    execution: f.local, configRef: 'codex-api' })).result.accountRef;
  const switchedToKey = await f.cmd('occupancy.bindAccount', a, { scope: f.scope, mode: 'clear', occupancyGeneration: 2,
    selection: select(api) }, 2);
  expect(switchedToKey).toMatchObject({ result: { occupancyGeneration: 3 } });
  await mail(a, 'explicit-api');
  const apiRound = await done(a, 'explicit-api');
  expect(apiRound.binding.accountRef).toBe(api);
  const cost = row('budget.consumption', 'round/' + apiRound.binding.round.attemptId);
  expect(row('budget.reservation', cost.intentId)).toMatchObject({ accountMoney: true, reservedMicros: 17, currency: 'USD' });
}
