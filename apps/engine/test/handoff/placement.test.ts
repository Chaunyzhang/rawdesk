import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { actionFor, consume } from '@rawdesk/approvals/decision';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { admitRound } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { placementStatus } from '@rawdesk/command-runtime/harness-ports';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { registerSessionToken, revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { PlacementReceipt } from '@rawdesk/contracts/harness';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { SessionToken } from '@rawdesk/contracts/work';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { accountBindingRef, readAccountBinding, readRegisteredAccount, registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant, bind, finishAttempt, prepareOccupant, type Occupant } from '@rawdesk/occupancy/attempt';
import { claimHandoffInput } from '@rawdesk/occupancy/handoff';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { missingAccountNotice } from '../../src/execution/account-config.js';
import { placementCommands, placementExecution, type placementWorker } from '../../src/execution/handoff-worker.js';
import { interruptHandler, recordMailSend, takeHarnessMail } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { attemptRef, available, batchRef, deliveryRef, inputRef, intentRef, prepareMailWake, put } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { account, business, ceo, world, editor, fixture, host, owner, repo, studio } from '../support/world.js';
import { decide, header, link, requested, running } from '../support/role-commands.js';

const scope = business('a');
const peer = { ...world, roleId: 'peer' };
const token: SessionToken = { ...scope, role: peer, execution: host, occupancyGeneration: 1,
  sessionId: 'peer-session', tree: { launchId: 'peer', treeId: 'peer', treeGeneration: 1 },
  tokenDigest: 'peer-key', revoked: false };
const unused = (): never => { throw new Error('Unexpected external operation'); };
const capacity = { configurationDigest: 'config-target', contextTokens: 16000, outputReserveTokens: 256,
  estimateMarginTokens: 256, toolDescriptions: 'memory.graph' };

function proof(db: ReturnType<typeof openWorldDatabase>, release: Parameters<typeof placementWorker>[2] = async () => {}) {
  const writer = worldTransactions(db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  const old = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: {
    revoke(tx, role, generation) {
      const keys = db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.role.roleId'=?
        AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`).all(role.roleId, generation);
      return revokeSessionTokens(tx, keys.map(row => String(row.id)));
    },
  } });
  const services: Parameters<typeof placementCommands>[1] & Pick<AccountCommandPorts, 'agentLogin'> = { closeWorker: old['occupancy.close'],
    agentLogin(tx, _agent, _prev, loginRef) {
      const acc = loginRef ? readRegisteredAccount(tx, loginRef)?.account : undefined;
      return acc && { registration: acc.registration, accountRef: acc.accountRef };
    },
    resolveTarget(_tx, target) {
      const driverId = target.account?.registration.driverId ?? 'fixture';
      const model = target.selection.model ?? driverId + '-default';
      if (model !== account.model && !model.startsWith(driverId + '-')) return;
      return { ...account, accountRef: target.selection.accountRef, driverId, model, carry: capacity };
    }, canReadArtifact: () => true };
  const handlers = placementCommands(db, services);
  function command(method: keyof typeof handlers, target: RoleAddress, params: Record<string, unknown>,
    options: { id?: string; caller?: AuthenticatedCaller; version?: number } = {}) {
    const wire: WireCommandEnvelope = { method, commandId: options.id ?? randomUUID(), protocolMajor: 1, target, params,
      ...(options.version !== undefined && { expectedVersion: options.version }) };
    return execute(writer, wire, options.caller ?? owner, handlers[method]);
  }
  function registered(driverId: string, root: string) {
    return commit('test.register', tx => {
      const decision = registerAccount(tx, { driverId, configRef: root, authMode: 'subscription', execution: host });
      tx.apply(decision.changes);
      return decision.result.accountRef;
    });
  }
  const read = (domain: string, id: string) => commit('test.read', tx => tx.readRow({ domain, id })?.value);
  return { command, registered, read, commit, worker: placementExecution(db, writer, commit, services, release), writer, old };
}

function result(receipt: Receipt) {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result;
}
const idOf = (receipt: Receipt) => String(result(receipt).handoffId);

function wakeRequest(round: RoundRef) {
  return { round, tree: { treeId: round.sessionId, launchId: round.sessionId, treeGeneration: 1 }, workspace: studio,
    credentialRefs: [], estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10,
      windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } } };
}

it('keeps the selected model and session when the next round sees an inherited model after a completed first round', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const registered = p.registered('target', 'model-root');
  const seat = result(p.command('occupancy.start', editor, { occupancyGeneration: 0,
    selection: { accountRef: registered, model: 'target-selected' } }));
  const first = { role: editor, occupancyGeneration: 1, sessionId: String(seat.sessionId), roundId: 'first', attemptId: 'first' };
  const second = { ...first, attemptId: 'second', roundId: 'second' };
  f.write(tx => {
    tx.apply(admitRound(tx, f.budget, first, wakeRequest(first).estimate).changes);
    tx.apply(finishAttempt(tx, first, 'first/terminal'));
  });
  f.write(tx => {
    const { role, sessionId, occupancyGeneration, attemptId, ...settings } = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
    expect(attemptId).toBe(first.attemptId);
    const prepared = prepareOccupant(tx, role, { ...settings, model: 'source-model' }, { hotReload: false })!;
    expect(prepared).toMatchObject({ sessionId, occupancyGeneration });
    tx.apply(prepared.changes);
    const next = admitRound(tx, f.budget, second, wakeRequest(second).estimate);
    expect(next).toMatchObject({ admitted: true, permit: { binding: { model: 'target-selected', round: second } } });
    tx.apply(next.changes);
  });
});

it('rejects an unregistered account on start and replace before and after H-39 selection', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const unregistered = { accountRef: 'unregistered', driverId: 'fixture', model: account.model };
  expect(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: unregistered })).toMatchObject({ error: { code: 'NOT_FOUND' } });
  const accountRef = p.registered('selected', 'selected-root');
  result(p.command('occupancy.selectAgent', editor, { scope, occupancyGeneration: 0, agent: { driverId: 'selected', execution: host }, loginRef: accountRef }, { version: 0 }));
  expect(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: unregistered })).toMatchObject({ error: { code: 'NOT_FOUND' } });
  const active = result(p.command('occupancy.start', editor, { occupancyGeneration: 0 }));
  expect(p.command('occupancy.replace', editor, { occupancyGeneration: 1, selection: unregistered, carryContext: true }))
    .toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(p.worker.pending()).toEqual([]);
  expect(p.read('occupancy.current', editor.roleId)).toMatchObject({ sessionId: active.sessionId, occupancyGeneration: 1, accountRef });
  expect(p.commit('test.binding', tx => readAccountBinding(tx, editor, scope))).toMatchObject({ selection: { accountRef }, occupancyGeneration: 1 });
});

it.each(['start', 'reset', 'carry'] as const)('keeps the published session for the first non-hot-reload prepareRoleSession (%s)', async step => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const accountRef = p.registered('target', 'target-root');
  const selection = { accountRef, model: 'target-selected' };
  if (step !== 'start') f.write(tx => tx.apply(assignOccupant(tx, editor, { ...scope, ...account,
    ...(step === 'reset' && { accountRef, driverId: 'target', model: 'target-selected' }),
    sessionId: 'old', settingsVersion: 'old', relationVersion: 0 }, 0)));
  const active = step === 'start' ? result(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection })) :
    step === 'reset' ? (await p.worker.resume(idOf(p.command('occupancy.reset', editor, { occupancyGeneration: 1 }))))! :
    (await p.worker.resume(idOf(p.command('occupancy.replace', editor, { occupancyGeneration: 1, selection, carryContext: true }))))!;
  f.write(tx => {
    const input = settingsFor(tx, editor, { scope });
    const session = prepareRoleSession(f.db, tx, editor, input, { ...account, accountRef }, { hotReload: false });
    expect(session).toEqual({ sessionId: active.sessionId, occupancyGeneration: active.occupancyGeneration });
    expect(tx.readRow({ domain: 'occupancy.current', id: editor.roleId })?.value.relationVersion).toBe(input.relationVersion);
  });
});

it('allows an authenticated peer to start and reset a permanent seat, rejects stale generations and keeps its mailbox', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  f.write(tx => {
    f.configure(tx, peer, scope, '平级岗位', 1);
    tx.apply(registerSessionToken(token, token.tokenDigest));
  });
  const caller = sessionCaller(token);
  const accountRef = p.registered('fixture', 'editor-slot');
  result(p.command('occupancy.selectAgent', editor, { scope, occupancyGeneration: 0, agent: { driverId: 'fixture', execution: host }, loginRef: accountRef }, { version: 0 }));
  const start = p.command('occupancy.start', editor, { occupancyGeneration: 0 }, { caller });
  expect(result(start)).toMatchObject({ role: editor, state: 'active', occupancyGeneration: 1 });
  f.post(scope, 'letter', studio, editor);
  const reset = p.command('occupancy.reset', editor, { occupancyGeneration: 1 }, { caller, id: 'peer-reset' });
  const id = idOf(reset);
  expect(reset).toMatchObject({ status: 'received', result: { state: 'pendingHandoff', occupancyGeneration: 1 } });
  expect(p.read('occupancy.handoff', id)).toMatchObject({ operation: 'reset',
    operator: { principal: 'role', subjectId: peer.roleId, sourceGeneration: 1, source: host } });
  const finished = await p.worker.handlers.get('occupancy.reset')!({ method: 'occupancy.reset', protocolMajor: 1,
    commandId: 'peer-reset', target: editor, params: { occupancyGeneration: 1 } }, caller);
  expect(finished.status).toBe('applied');
  const published = result(finished);
  expect(published).toMatchObject({ state: 'active', occupancyGeneration: 2 });
  expect(published.sessionId).not.toBe(result(start).sessionId);
  // The closed handoff left no step. Replaying the original command returns its terminal receipt.
  expect(p.read('occupancy.handoff', id)).toBeUndefined();
  expect(p.command('occupancy.reset', editor, { occupancyGeneration: 1 }, { caller, id: 'peer-reset' })).toEqual(finished);
  expect(p.command('occupancy.reset', editor, { occupancyGeneration: 1 }, { caller })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(p.read('occupancy.handoffInput', id)?.input).toEqual({ mode: 'clear', mailbox: editor,
    settings: expect.any(String), settingsVersion: expect.any(String), memoryTools: ['memory.graph'] });
  expect(available(f.db, editor).map(m => m.messageId)).toEqual(['letter']);
  expect(p.command('occupancy.reset', { ...editor, worldId: 'other' }, { occupancyGeneration: 2 }, { caller }))
    .toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
});

it('resumes the original handoff from disk after release loses its reply, and publishes one selected account and generation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-placement-'));
  const path = join(dir, 'world.sqlite');
  let db: ReturnType<typeof openWorldDatabase> | undefined;
  try {
    const open = () => openWorldDatabase({ path, world, testSkipFullfsync: true });
    db = open();
    let p = proof(db, async seat => {
      expect(seat).toEqual({ role: editor, occupancyGeneration: 1, execution: host, trees: [] });
      throw new Error('release acknowledgement lost');
    });
    p.commit('test.world', tx => {
      put(tx, { domain: 'organization.world', id: world.worldId }, {
        office: studio,
        organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId }, office: studio } },
      });
      const aRoots = { preferredRoot: studio, roots: [{ kind: 'folder', workspace: studio }] };
      put(tx, { domain: 'organization.node', id: 'a' }, {
        roots: aRoots,
        organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
          values: { executionScope: scope, roots: aRoots } },
      });
      put(tx, { domain: 'organization.role', id: editor.roleId }, {
        address: editor,
        displayName: '编辑',
        ...scope,
        organization: { archived: false, values: { displayName: '编辑', executionScope: scope } },
      });
    });
    const a = p.registered('source', 'source-login'), b = p.registered('target', 'other-login');
    const first = result(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef: a, model: 'source-primary' } }));
    const replace = { occupancyGeneration: 1, selection: { accountRef: b }, carryContext: true };
    expect(p.command('occupancy.replace', editor, { ...replace, selection: { accountRef: b, model: 'source-primary' } }))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(p.worker.pending()).toEqual([]);
    const accepted = p.command('occupancy.replace', editor, replace, { id: 'switch' });
    const id = idOf(accepted);
    expect(p.command('occupancy.replace', editor, { ...replace, carryContext: true })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(p.command('occupancy.selectAgent', editor, { scope, occupancyGeneration: 1, agent: { driverId: 'target', execution: host }, loginRef: b, carryContext: true }, { version: 1 })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    await expect(p.worker.resume(id)).rejects.toThrow('acknowledgement lost');
    expect(p.read('occupancy.current', editor.roleId)).toMatchObject({ sessionId: first.sessionId, occupancyGeneration: 1 });
    expect(p.commit('test.read', tx => readAccountBinding(tx, editor, scope))).toMatchObject({ selection: { accountRef: a }, version: 1 });
    db.close();
    db = open();
    let releases = 0;
    p = proof(db, async () => { releases++; });
    expect(p.worker.pending()).toEqual([id]);
    expect(p.command('occupancy.replace', editor, replace, { id: 'switch' })).toEqual(accepted);
    const oldRound = { role: editor, occupancyGeneration: 1, sessionId: String(first.sessionId), attemptId: 'late', roundId: 'late' };
    expect(() => p.commit('test.old', tx => bind(tx, oldRound))).toThrow();
    const [left, right] = (await Promise.all([p.worker.resume(id), p.worker.resume(id)])) as [PlacementReceipt, PlacementReceipt];
    expect(releases).toBe(1);
    expect(left).toEqual(right);
    expect(left).toMatchObject({ state: 'active', occupancyGeneration: 2, handoffId: id });
    expect(left.sessionId).not.toBe(first.sessionId);
    expect(p.worker.pending()).toEqual([]);
    expect(p.read('occupancy.current', editor.roleId)).toMatchObject({ sessionId: left.sessionId, accountRef: b, model: 'target-default' });
    p.commit('test.prepare', tx => {
      const { role, sessionId, occupancyGeneration, ...settings } = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
      const selected = prepareOccupant(tx, role, { ...settings, model: 'source-primary' }, { hotReload: true })!;
      expect(selected).toMatchObject({ sessionId, occupancyGeneration, changes: { rows: [] } });
    });
    expect(p.commit('test.read', tx => readAccountBinding(tx, editor, scope))).toEqual({
      role: editor, scope, version: 2, occupancyGeneration: 2, selection: { accountRef: b, driverId: 'target' } });
    expect(p.read('occupancy.handoffInput', id)?.input).toMatchObject({ mode: 'carry', handoffId: id, digest: expect.any(String) });
    const watermarkBefore = watermark(db);
    const releasesBefore = releases;
    // The handoff step closed with the publication. The original command now answers with the same terminal.
    expect(p.read('occupancy.handoff', id)).toBeUndefined();
    expect(await p.worker.resume(id)).toBeUndefined();
    expect(p.command('occupancy.replace', editor, replace, { id: 'switch' })).toMatchObject({ status: 'applied', actionId: id, result: left });
    expect(watermark(db)).toBe(watermarkBefore);
    expect(releases).toBe(releasesBefore);
    expect(() => p.commit('test.old', tx => bind(tx, oldRound))).toThrow();
  } finally { try { if (db?.isOpen) db.close(); } finally { rmSync(dir, { recursive: true, force: true }); } }
});

it('hands over unconfirmed sends to the incoming session, releases its approvals and tokens, and bills a late terminal there', async () => {
  const f = running();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1001);
  onTestFinished(() => clock.mockRestore());
  const p = proof(f.db, async seat => {
    expect(seat).toEqual({ role: editor, occupancyGeneration: 1, execution: host, trees: [f.frame.tree] });
  });
  requested(f);
  const { decision, approvalId } = decide(f, 'approve');
  expect(f.row('approvals.approval', approvalId)?.state).toBe('approved');
  f.write(tx => tx.apply(registerSessionToken({ ...scope, role: editor, sessionId: f.round.sessionId,
    occupancyGeneration: 1, tree: f.frame.tree, execution: host }, 'outgoing-token')));
  f.post(scope, 'uncertain', repo, editor);
  const mail = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  f.write(tx => recordMailSend(tx, mail, { state: 'possiblySent', sourceRef: 'host/write' }));
  f.post(scope, 'unsent', repo, editor);
  const missing = f.write(tx => {
    const notice = missingAccountNotice(tx, editor, scope);
    tx.apply(notice);
    return notice.rows[0]!.ref;
  });
  const nextAccount = p.registered('next', 'new-root');
  const switched = p.command('occupancy.selectAgent', editor, { scope, agent: { driverId: 'next', execution: host }, loginRef: nextAccount, model: null,
    occupancyGeneration: 1, carryContext: true }, { version: 0 });
  const id = idOf(switched);
  expect(f.row(missing.domain, missing.id)?.status).toBe('open');
  expect(f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))).toBeUndefined();
  expect(p.read('session.token', 'outgoing-token')?.revoked).toBe(true);
  const late = { ...token, role: editor, sessionId: f.round.sessionId, tree: f.frame.tree, tokenDigest: 'late-registration' };
  f.write(tx => tx.apply(registerSessionToken(late, late.tokenDigest)));
  expect(() => p.command('occupancy.start', ceo, { occupancyGeneration: 0 }, { caller: sessionCaller(late) }))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  expect(f.row('approvals.approval', approvalId)?.state).toBe('requestClosed');
  expect(f.row('approvals.approval', approvalId)?.consumptionId).toBeUndefined();
  expect(() => f.write(tx => consume(tx, approvalId, decision.decisionId,
    actionFor(tx, f.action.binding.actionId).binding, 'stale-approval', 1001))).toThrow('approvals.consume');
  const newSeat = (await p.worker.resume(id))!;
  expect(f.row(missing.domain, missing.id)?.status).toBe('resolved');
  const sequence = f.db.prepare('SELECT commit_sequence FROM current_rows WHERE domain=? AND id=?');
  const binding = accountBindingRef(editor, scope);
  expect(sequence.get(missing.domain, missing.id)).toEqual(sequence.get(binding.domain, binding.id));
  expect(p.read('session.token', late.tokenDigest)?.revoked).toBe(true);
  expect(p.commit('test.read', tx => readAccountBinding(tx, editor, scope))).toMatchObject({
    selection: { accountRef: nextAccount, model: null }, occupancyGeneration: 2 });
  expect(f.row('conversations.roundDelivery', roundDeliveryRef('start', editor).id)).toMatchObject({ state: 'consumed', round: f.round });
  // The uncertain send goes to the incoming session with a note instead of staying on the old attempt (boss 2026-12-09).
  expect(f.row('conversations.roundDelivery', roundDeliveryRef('uncertain', editor).id)).toEqual(expect.objectContaining({ state: 'nextRound' }));
  expect(f.row('execution.handOver', roundDeliveryRef('uncertain', editor).id)).toMatchObject({ fromAttemptId: f.round.attemptId, count: 1 });
  expect(available(f.db, editor).map(m => m.messageId)).toEqual(['uncertain', 'unsent']);
  const round = { role: editor, occupancyGeneration: 2, sessionId: newSeat.sessionId!, roundId: 'next', attemptId: 'next' };
  f.write(tx => {
    const admitted = prepareMailWake(f.db, tx, f.budget, { round, workspace: repo, tree: { ...f.frame.tree, launchId: 'new-tree' },
      credentialRefs: [], estimate: { intentId: 'next', currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1001, sourceRef: 'estimate' } } });
    expect(admitted?.messageIds).toEqual(['uncertain', 'unsent']);
    expect(admitted?.notice?.prompt).toContain('- uncertain');
    const first = claimHandoffInput(tx, round)!;
    expect(first.input.mode).toBe('carry');
    expect(first.changes.rows).toEqual([]);
  });
  f.report({ kind: 'driver.terminal', target: f.target, header: header('late-end'), sourceRef: 'provider/end', state: 'completed',
    reading: { consumptionId: f.frame.permit.consumptionId, sourceId: 'late-usage', model: f.frame.permit.binding.model,
      tokens: { output: 9 }, basis: { kind: 'reported', observedAtMs: 1100, sourceRef: 'meter' } } });
  expect(f.row('occupancy.current', editor.roleId)).toMatchObject({ attemptId: 'next', accountRef: nextAccount });
  expect(f.row('occupancy.attempt', f.round.attemptId)).toMatchObject({ terminalSourceId: 'provider/end' });
  expect(f.row('budget.reservation', f.intent.intentId)).toMatchObject({
    state: 'settled', permit: { binding: { accountRef: account.accountRef, round: f.round } } });
  const usage = f.row('budget.usageSource', JSON.stringify([f.frame.permit.consumptionId, 'late-usage']));
  expect(f.row('budget.usage', String(usage?.evidenceId))).toMatchObject({ reading: {
    consumptionId: f.frame.permit.consumptionId, tokens: { output: 9 } } });
});

it.each(['reserved', 'handed to host'])('withdraws an unused permit (%s) and lets the successor reserve the same letters once', async phase => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const accountRef = p.registered('fixture', 'editor-slot');
  const original = result(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef } }));
  f.post(scope, 'pending', studio, editor);
  const round = { role: editor, sessionId: String(original.sessionId), occupancyGeneration: 1, roundId: 'first', attemptId: 'first' };
  const tree = { treeId: 'tree', launchId: 'launch', treeGeneration: 1 };
  const request = { round, tree, workspace: studio, credentialRefs: [], estimate: { intentId: 'first', estimatedMicros: 10, currency: 'USD',
    windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } } };
  expect(f.write(tx => prepareMailWake(f.db, tx, f.budget, request))?.messageIds).toEqual(['pending']);
  const open = phase === 'handed to host' ? f.write(tx => takeOpen(tx, 'first', link,
    { kind: 'tree.challenge', header: header('open'), tree, challenge: 'nonce' }, 'build')) : undefined;
  if (phase === 'handed to host') expect(open).toBeDefined();
  const reset = p.command('occupancy.reset', editor, { occupancyGeneration: 1 });
  expect(p.read('occupancy.interrupt', round.attemptId)).toBeUndefined();
  expect(p.read('occupancy.interruptCommand', JSON.stringify([editor.roleId, reset.commandId]))).toBeUndefined();
  expect(f.db.prepare("SELECT count(*) n FROM events WHERE event_json ->> '$.kind'='occupancy.interrupt'").get()?.n).toBe(0);
  if (open) expect(() => f.write(tx => consumeOpenPermit(tx, f.budget, open.permit))).toThrow();
  expect(p.read('budget.reservation', 'first')).toMatchObject({ state: 'released' });
  expect(p.read(attemptRef('first').domain, 'first')?.state).toBe('released');
  expect(f.write(tx => takeOpen(tx, 'first', link, { kind: 'tree.challenge', header: header('old'), tree, challenge: 'nonce' }, 'build')))
    .toBeUndefined();
  const published = (await p.worker.resume(idOf(reset)))!;
  const next = { ...round, sessionId: published.sessionId!, occupancyGeneration: 2, attemptId: 'second', roundId: 'second' };
  f.write(tx => {
    const retried = { ...request, round: next, estimate: { ...request.estimate, intentId: 'second' } };
    expect(prepareMailWake(f.db, tx, f.budget, retried)?.messageIds).toEqual(['pending']);
    expect(prepareMailWake(f.db, tx, f.budget, retried)?.round).toEqual(next);
    expect(tx.readRow(inputRef(deliveryRef('pending', editor.roleId)))?.value.attemptId).toBe('second');
  });
  expect(p.read('budget.reservation', 'second')?.state).toBe('reserved');
});

it('withdraws an unused non-mail wake without a mailbox marker or an interrupt record', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const accountRef = p.registered('fixture', 'editor-slot');
  const seat = result(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef } }));
  const round = { role: editor, occupancyGeneration: 1, sessionId: String(seat.sessionId), roundId: 'scheduled', attemptId: 'scheduled' };
  const request = wakeRequest(round);
  f.write(tx => {
    const decision = admitRound(tx, f.budget, round, request.estimate);
    expect(decision.admitted).toBe(true);
    tx.apply(decision.changes);
    put(tx, intentRef(round.attemptId), { round, tree: request.tree, execution: host, scope, workspace: studio,
      commandId: 'schedule', causeId: 'occurrence', intentId: request.estimate.intentId,
      conversationId: 'schedule', credentials: [], messageIds: [] });
  });
  expect(p.read('wakeups.mail', editor.roleId)).toBeUndefined();
  const reset = p.command('occupancy.reset', editor, { occupancyGeneration: 1 });
  expect(await p.worker.resume(idOf(reset))).toMatchObject({ state: 'active', occupancyGeneration: 2 });
  expect(p.read('occupancy.attempt', round.attemptId)?.state).toBe('released');
  expect(p.read('budget.reservation', request.estimate.intentId)?.state).toBe('released');
  expect(p.read('occupancy.interrupt', round.attemptId)).toBeUndefined();
  expect(p.read('wakeups.mail', editor.roleId)).toBeUndefined();
});

it('returns the first input to the next attempt, preserving a peer’s genuine interrupt when the owner reuses its command ID', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const accountRef = p.registered('fixture', 'editor-slot');
  const seat = result(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef } }));
  const first = { role: editor, occupancyGeneration: 1, sessionId: String(seat.sessionId), roundId: 'first', attemptId: 'first' };
  const next = { ...first, roundId: 'retry', attemptId: 'retry' };
  f.post(scope, 'letter', studio, editor);
  const original = f.write(tx => {
    tx.apply(registerSessionToken(token, token.tokenDigest));
    expect(prepareMailWake(f.db, tx, f.budget, wakeRequest(first))?.round).toEqual(first);
    return claimHandoffInput(tx, first)!.input;
  });
  const commandId = 'same-id';
  const interrupt = execute(p.writer, { protocolMajor: 1, method: 'occupancy.interrupt', commandId, target: editor,
    params: { round: first } }, sessionCaller(token), interruptHandler);
  expect(result(interrupt)).toMatchObject({ cancelState: 'withdrawnBeforeSend', round: first });
  f.write(tx => {
    expect(claimHandoffInput(tx, first)).toBeUndefined();
    expect(prepareMailWake(f.db, tx, f.budget, wakeRequest(next))?.round).toEqual(next);
    expect(claimHandoffInput(tx, next)?.input).toEqual(original);
    expect(claimHandoffInput(tx, first)).toBeUndefined();
  });
  const reset = p.command('occupancy.reset', editor, { occupancyGeneration: 1 }, { id: commandId, caller: owner });
  expect(await p.worker.resume(idOf(reset))).toMatchObject({ state: 'active', occupancyGeneration: 2 });
  expect(p.read('occupancy.interruptCommand', JSON.stringify([editor.roleId, commandId]))).toEqual({ attemptId: first.attemptId });
  expect(p.read('occupancy.interrupt', first.attemptId)).toEqual(result(interrupt));
  expect(p.read('occupancy.interrupt', next.attemptId)).toBeUndefined();
  expect(available(f.db, editor).map(mail => mail.messageId)).toEqual(['letter']);
});

it('retains each letter’s best evidence when the vendor acknowledges only part of an in-flight batch', async () => {
  const f = running();
  const p = proof(f.db);
  f.post(scope, 'accepted', repo, editor);
  f.post(scope, 'unconfirmed', repo, editor);
  const batch = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  f.write(tx => recordMailSend(tx, batch, { state: 'possiblySent', sourceRef: 'host/write' }));
  f.report({ kind: 'driver.accepted', target: f.target, header: header('vendor-ack'), vendorRequestId: batch.originalRequestId,
    messageIds: ['accepted'], evidenceRef: 'vendor/accept' });
  const receipt = (id: string) => f.row('conversations.roundDelivery', roundDeliveryRef(id, editor).id);
  expect(receipt('accepted')).toMatchObject({ state: 'vendorAccepted', evidenceRef: 'vendor/accept' });
  const replacement = p.registered('fixture', 'replacement');
  await p.worker.resume(idOf(p.command('occupancy.replace', editor, { occupancyGeneration: 1, selection: { accountRef: replacement }, carryContext: true })));
  // Both go to the incoming session with a note (boss 2026-12-09); the batch keeps each letter's evidence.
  expect(receipt('accepted')).toEqual(expect.objectContaining({ state: 'nextRound' }));
  expect(receipt('unconfirmed')).toEqual(expect.objectContaining({ state: 'nextRound' }));
  expect(f.row(batchRef(batch.header.requestId).domain, batch.header.requestId)?.letters).toMatchObject({
    accepted: { state: 'needsReconciliation', evidenceRef: 'vendor/accept' },
    unconfirmed: { state: 'needsReconciliation', evidenceRef: 'host/write' } });
  expect(available(f.db, editor).map(mail => mail.messageId)).toEqual(['accepted', 'unconfirmed']);
});

it('returns deliveries on the original assignment through replacement, pause, account exhaustion, reset and close', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const parentAccount = p.registered('office', 'manager');
  const manager = result(p.command('occupancy.start', ceo, { occupancyGeneration: 0, selection: { accountRef: parentAccount } }));
  const editorAccount = p.registered('fixture', 'editor-slot');
  result(p.command('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef: editorAccount } }));
  const offered = result(f.offer(scope, 'offer', repo)) as { assignment: { assignmentId: string } };
  const { assignmentId } = offered.assignment;
  const work = (method: 'assignments.claim' | 'assignments.putTodo' | 'assignments.deliver' | 'occupancy.pause', role: RoleAddress,
    params: Record<string, unknown>, expectedVersion?: number) => execute(p.writer, { protocolMajor: 1, commandId: randomUUID(),
      target: role, method, params, ...(expectedVersion !== undefined && { expectedVersion }) }, owner, p.old[method]);
  expect(work('assignments.claim', editor, { assignmentId }, 1).status).toBe('applied');
  const todo = { assignmentId, todoId: 'draft', title: '交初稿', status: '进行中' };
  expect(work('assignments.putTodo', editor, todo, 0).status).toBe('applied');
  f.write(tx => {
    put(tx, { domain: 'occupancy.accountStatus', id: parentAccount }, { accountRef: parentAccount, state: 'exhausted',
      observedAtMs: 1000, sourceRef: 'office/window' });
    const blocked = admitRound(tx, f.budget, { role: ceo, occupancyGeneration: 1, sessionId: String(manager.sessionId),
      roundId: 'parent-wake', attemptId: 'parent-wake' }, { intentId: 'parent-wake', currency: 'USD', estimatedMicros: 10,
      windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1000 } });
    expect(blocked).toMatchObject({ admitted: false, accountState: { accountRef: parentAccount, state: 'exhausted' } });
  });
  const parent = p.command('occupancy.replace', ceo, { occupancyGeneration: 1, selection: { accountRef: parentAccount }, carryContext: true });
  expect(p.read('occupancy.dispatch', ceo.roleId)).toMatchObject({ paused: true, version: 1 });
  expect(work('occupancy.pause', ceo, {}, 1).status).toBe('applied');
  expect(p.read('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1 });
  await p.worker.resume(idOf(p.command('occupancy.reset', editor, { occupancyGeneration: 1 })));
  const delivery = result(work('assignments.deliver', editor, { assignmentId, messageId: 'draft', claimVersion: 2,
    body: '初稿已交', artifacts: [] }));
  expect(delivery).toMatchObject({ assignmentId, sender: { role: editor, occupancyGeneration: 2 }, mail: { role: ceo, messageId: 'draft' } });
  expect(await p.worker.resume(idOf(parent))).toMatchObject({ state: 'active', occupancyGeneration: 2 });
  const before = p.read('organization.role', editor.roleId);
  const closed = p.command('occupancy.close', editor, { occupancyGeneration: 2, kind: 'placement' }, { version: 1 });
  expect(await p.worker.resume(idOf(closed))).toMatchObject({ state: 'closed', occupancyGeneration: 2 });
  expect(p.read('organization.role', editor.roleId)).toEqual(before);
  expect(p.read('occupancy.current', editor.roleId)).not.toHaveProperty('sessionId');
  expect(p.read('occupancy.dispatch', ceo.roleId)?.paused).toBe(true);
  const rows = f.db.prepare('SELECT domain,id,version,value_json FROM current_rows').all().map(row => ({
    ref: { domain: String(row.domain), id: String(row.id) }, row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
  }));
  const view = workViews({ watermark: watermark(f.db), rows }, () => undefined)['assignments.read']({
    protocolMajor: 1, commandId: 'read-offer', target: world, method: 'assignments.read', params: { assignmentId } });
  expect(view).toMatchObject({ assignment: { assignmentId, origin: { role: ceo, messageId: 'offer' } }, todos: [todo], deliveries: [{ delivery }] });
  expect(p.read('occupancy.dispatch', editor.roleId)?.paused).toBe(true);
  const status = p.commit('test.status', tx => placementStatus(tx, { role: editor, commitSequence: tx.commitSequence - 1, paused: true }));
  expect(status.occupancyGeneration).toBeUndefined();
  expect(p.command('occupancy.start', editor, { occupancyGeneration: 2 })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(result(p.command('occupancy.start', editor, { occupancyGeneration: 0 }))).toMatchObject({ occupancyGeneration: 3 });
  expect(p.read('occupancy.dispatch', editor.roleId)?.paused).toBe(false);
});

it('preserves the original untagged H-4 Worker receipt, archive and worktree history', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const p = proof(f.db);
  const spawned = assignmentHandlers({ settingsFor: () => ({ ...account, relationVersion: 1, settingsVersion: '1' }),
    artifacts: { registered: unused }, sessions: { revoke: unused } });
  const worker = result(execute(p.writer, { method: 'organization.spawnWorker', target: editor, commandId: 'spawn', protocolMajor: 1,
    params: { baseRoleId: editor.roleId, displayName: '编辑替班' } }, owner, spawned['organization.spawnWorker']));
  const role = worker.role as RoleAddress;
  const directory = { workspace: repo, volumeId: 'volume', fileId: 'directory' };
  const worktree = { worktreeId: 'checkout', holder: host, worker: role, state: 'active', version: 1,
    repository: directory, checkout: directory, baseCommit: 'a'.repeat(40) };
  f.write(tx => put(tx, { domain: 'workspaces.worktree', id: 'checkout' }, worktree));
  const receipt = p.command('occupancy.close', role, { occupancyGeneration: 1 }, { id: 'collect', version: 1 });
  expect(result(receipt)).toEqual({ ...worker, archived: true, version: 2 });
  expect(receipt.status).toBe('applied');
  const [handoff] = p.worker.pending();
  await p.worker.resume(handoff!);
  expect(p.read('organization.worker', role.roleId)).toEqual(result(receipt));
  expect(p.read('workspaces.worktree', 'checkout')).toEqual(worktree);
  expect(p.command('occupancy.close', role, { occupancyGeneration: 1 }, { id: 'collect', version: 1 })).toEqual(receipt);
});

it('records verified resource exit on replacement and excludes previous generations from current role activity', async () => {
  const f = running(), p = proof(f.db);
  const { observeBackgroundTool, sessionResources } = await import('../../src/execution/subagent-reports.js');
  const { openRoleActivityRead } = await import('@rawdesk/sqlite-store/role-activity-read');
  f.write(tx => observeBackgroundTool(tx, { kind: 'tool', target: f.target, requestId: 'background', state: 'live', sourceRef: 'raw/start' }));
  const replacement = p.registered('fixture', 'replacement');
  await p.worker.resume(idOf(p.command('occupancy.replace', editor, { occupancyGeneration: 1, selection: { accountRef: replacement }, carryContext: true })));
  expect(sessionResources(f.db, f.round.sessionId)).toEqual([]);
  const reader = openRoleActivityRead(f.db, { world, roleId: editor.roleId }, { trustedOwner: true, author: { ...world, kind: 'owner', subjectId: 'owner' } });
  expect(reader.readRole(editor.roleId).resources).toEqual([]);
});
