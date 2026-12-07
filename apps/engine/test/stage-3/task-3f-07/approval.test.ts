import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { BroadcastChannel } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { trustRef } from '@rawdesk/privacy/device-trust';
import type { ManagedToolSource } from '@rawdesk/system-integrations/git/managed-tools';
import { approvalDecisionCommands, managedToolActions, notifyDecisions } from '../../../src/execution/approval-commands.js';
import * as transport from '../../../src/execution/broker.js';
import { put } from '../../../src/execution/wake.js';
import { deviceWriter } from '../../../src/runtime/device-routes.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import type { Start } from '../../../src/runtime/writer-config.js';
import { editor, fixture, host, link, opened, owner, route, world } from '../task-21/fixture.js';

async function pending() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const { round, tree, launch, permit, caller } = opened(f);
  const peer = route(link.connectionGeneration, link.engineLaunchId, permit.binding.accountRef);
  const options = { launch: link.engineLaunchId, instance: host } as Start;
  const committed = { postMessage: vi.fn() } as unknown as BroadcastChannel;
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const deps = { options, world, db: f.db, writer, commit: worldCommit(writer, world, owner), committed };
  const approvals = managedToolActions(deps);
  const actionId = JSON.stringify([round.attemptId, 'action', tree.launchId, 'call']);
  const source: ManagedToolSource = { tree, round, coverage: [], binding: { actionId, parameterDigest: 'original',
    expiresAtMs: Date.now() + 60_000, request: { kind: 'session', requestId: 'call', connectionId: tree.launchId } },
    observed: { operation: 'test.publish', parameters: { file: 'proof' }, target: { kind: 'object', objectId: 'proof', version: '1' } } };
  const observed = { peer, launch, source };
  const broker = vi.spyOn(transport, 'broker').mockResolvedValue(observed);
  onTestFinished(() => broker.mockRestore());
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: world, publicKey, controlId: 'test-owner' };
  function signed(method: string, targetId: string, expectedVersion: number, params: Record<string, unknown>): WireCommandEnvelope {
    const command = { protocolMajor: 1, commandId: randomUUID(), target: world, method, expectedVersion, params };
    const challenge = issueOwnerChallenge(f.writer, { protocolMajor: 1, target: world, method: 'owner.challenge', commandId: randomUUID(),
      params: challengeRequest(command, targetId) }, owner, control);
    if ('error' in challenge) throw Error(JSON.stringify(challenge.error));
    const signature = sign('sha256', Buffer.from(canonicalOwnerJSON(challenge.result)), privateKey).toString('base64');
    return { ...command, params: { ...params, proof: { challenge: challenge.result, signature } } };
  }
  const changed = vi.fn();
  const decisions = approvalDecisionCommands({ ...deps, decisionsChanged: changed, schedule() {} });
  const send = (command: WireCommandEnvelope, actor: AuthenticatedCaller = owner) =>
    decisions[command.method]!(command, actor, actor.principal === 'owner' ? control : undefined);
  expect(await send(signed('approvals.setRules', 'approvals.rules:' + world.worldId, 0, { rules: [{ operation: source.observed.operation, ruleId: 'count' }] })))
    .toMatchObject({ status: 'applied' });
  expect(await approvals.peerManagedTool!({ peer, launch, value: { method: 'admit', source } }))
    .toMatchObject({ kind: 'card', card: { approval: { state: 'pending' } } });
  const card = () => f.write(tx => readApprovalCard(tx, { actionId }, owner));
  const { version, approval: { approvalId }, action: { bindingDigest } } = card();
  const approve = signed('approvals.approve', approvalId, version, { approvalId, actionId, bindingDigest });
  changed.mockClear(); broker.mockClear();
  return { f, caller, observed, actionId, deps, permit, broker, control, send, signed, card, changed, approve };
}

it('returns the authenticated original approval receipt after the peer goes offline, without notifying a second time', async () => {
  const { f, approve, send, broker, changed, deps } = await pending();
  const writes = vi.spyOn(deps.writer, 'commit');
  const first = await send(approve);
  expect(first).toMatchObject({ status: 'applied', result: { decisionId: expect.any(String), outcome: 'approved' } });
  broker.mockRejectedValue(new transport.BrokerNotConnected('offline'));
  expect(await send(approve)).toEqual(first);
  expect(await send({ ...approve, params: { ...approve.params, bindingDigest: 'different' } })).toMatchObject({ status: 'failed' });
  expect(writes.mock.calls.map(([command]) => command.method)).toEqual(Array(3).fill('approvals.approve'));
  expect(broker).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='approvals.decision'").get()?.n).toBe(1);
});

it('audits an approve request from a role with a revoked token and returns a failed receipt', async () => {
  const { f, caller, send, approve, card, changed, broker } = await pending();
  f.write(tx => tx.apply(revokeSessionTokens(tx, [caller.session.tokenDigest])));
  expect(await send(approve, caller)).toEqual({ commandId: approve.commandId, status: 'failed',
    error: { code: 'ACCESS_DENIED', location: 'owner.control', retry: 'none', correlationId: approve.commandId } });
  const audits = f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='owner.audit'
    AND value_json->>'$.commandId'=?`).all(approve.commandId);
  expect(audits.map(row => JSON.parse(String(row.value_json)))).toEqual([expect.objectContaining({
    identityKind: 'role', subjectId: caller.subjectId, operation: 'approvals.approve',
    targetRef: approve.params.approvalId, result: 'denied',
  })]);
  expect(card().approval.state).toBe('pending');
  expect(changed).not.toHaveBeenCalled();
  expect(broker).not.toHaveBeenCalled();
});

it('closes an in-flight approval in the unpair commit before a late original observation can release it', async () => {
  const { f, observed, deps, approve, send, signed, control, broker, card, changed } = await pending();
  const entered = Promise.withResolvers<void>(), observation = Promise.withResolvers<typeof observed>();
  broker.mockImplementationOnce(async () => { entered.resolve(); return observation.promise; });
  const decision = send(approve);
  await entered.promise;
  const trust = trustRef(observed.peer.execution);
  const revoke = signed('devices.unpair', trust.domain + ':' + trust.id, 1, { subject: observed.peer.subject });
  const devices = deviceWriter(deps.options, world, f.db, f.writer, deps.commit, async () => { throw Error('Unexpected remote world read'); }, deps.committed);
  const revoked = await devices.change(revoke, owner, control);
  observation.resolve(observed);
  expect(revoked).toMatchObject({ status: 'applied' });
  expect(await decision).toMatchObject({ status: 'failed' });
  const { approval } = card();
  expect(approval.state).toBe('requestClosed');
  const sequence = (domain: string, id: string) =>
    f.db.prepare('SELECT commit_sequence AS seq FROM current_rows WHERE domain=? AND id=?').get(domain, id)?.seq;
  expect(sequence('approvals.approval', approval.approvalId)).toBe(sequence(trust.domain, trust.id));
  expect(card().consumption).toBeUndefined();
  expect(card().decision).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
});

it('requires the budget consumption for the same attempt before a peer approval can release', async () => {
  const { f, observed, deps, permit, send, approve, broker, card } = await pending();
  // The reattached host presents a launch with the right permit ID but the wrong consumption.
  // Keep the actual reservation and its single consumption intact.
  const launch = { ...observed.launch, permit: { ...permit, consumptionId: 'other-charge' } };
  f.write(tx => put(tx, { domain: 'execution.remoteLaunch', id: observed.source.round.attemptId }, launch));
  await expect(managedToolActions(deps).peerManagedTool!({
    peer: observed.peer, launch, value: { method: 'admit', source: observed.source },
  })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  broker.mockResolvedValue({ ...observed, launch });
  expect(await send(approve)).toMatchObject({ status: 'failed' });
  expect(card().decision).toBeUndefined();
});

it('notifies only the live attempt that owns the original approval', async () => {
  const { actionId, deps, observed } = await pending();
  const own = vi.fn(), other = vi.fn(), later = vi.fn();
  const controls = new Map([[editor.roleId, { attemptId: observed.source.round.attemptId, permissions: own, drive: () => undefined }],
    ['other', { attemptId: 'other', permissions: other, drive: () => undefined }]]);
  const notify = notifyDecisions(deps.options, world, controls, deps.db);
  notify(actionId);
  controls.set(editor.roleId, { attemptId: 'new-attempt', permissions: later, drive: () => undefined });
  notify(actionId);
  expect(own).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(later).not.toHaveBeenCalled();
});
