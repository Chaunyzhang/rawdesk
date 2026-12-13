import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { executionDeliveries } from '../../src/execution/peer-delivery.js';
import { workCommands } from '../../src/execution/work-commands.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { owner } from './world.js';
import { expect } from 'vitest';
import { fixture, account, business, global, office, repo, host, editor, world } from './world.js';
import { takeOpen, consumeOpenPermit, confirmTree } from '../../src/execution/dispatch.js';
import { settingsFor, prepareRoleSession } from '../../src/execution/role-input.js';
import { put, prepareMailWake, attemptRef } from '../../src/execution/wake.js';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { issueSessionToken, sessionCaller, sessionDigest, tokenRef } from '@rawdesk/command-runtime/session-caller';
import { seatChange } from '../../src/execution/peer-placement.js';
import { peerRoundAction } from '../../src/execution/peer-round-actions.js';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { trustRef } from '@rawdesk/privacy/device-trust';

export const scope = business('a');
export const execution = { deviceId: 'executor', instanceId: 'exec-instance' };
export const link = { local: host, peer: execution, engineLaunchId: 'writer', connectionGeneration: 1 };
export const peer = { mode: 'executor' as const, address: execution, fingerprint: 'a'.repeat(64), allowedWorlds: [world] };
export function route(generation: number, writer: string, accountRef: string) {
  return { execution, world, engineLaunchId: writer, connectionGeneration: generation, trustVersion: 1, estimate: { estimatedMicros: 20, windows: [] },
    subject: { peer, connectionGeneration: generation }, accountRef, commandVersions: { 'execution.openRound': 1 } };
}
const price = { effectiveFromMs: 0, sourceRef: 'published', vendor: 'codex', version: 'catalog', currency: 'USD', tokensPerUnit: 1_000_000,
  models: [{ model: 'base', rates: { input: 1_000_000, output: 1_000_000, cacheCreation: 0, cacheRead: 0 } }] };

export function opened(f: ReturnType<typeof fixture>, roundScope = scope) {
  const budget = createBudgetPort();
  if (roundScope.scope === 'world') {
    f.write(tx => f.configure(tx, editor, global, '世界岗', 2));
    expect(f.post(global, 'world-wake', office, editor).status).toBe('received');
  }
  const offered = f.offer(scope, 'original', repo);
  expect(offered.status).toBe('applied');
  const { round, tree, permit, caller, launch } = f.write(tx => {
    put(tx, { domain: 'budget.priceCatalog', id: JSON.stringify(['codex', 'USD']) }, { tableIds: [JSON.stringify(['codex', 'USD', 'catalog'])] });
    put(tx, { domain: 'budget.priceTable', id: JSON.stringify(['codex', 'USD', 'catalog']) }, price);
    const workspace = { ...repo, ownerDeviceId: execution.deviceId };
    const input = settingsFor(tx, editor, { scope: roundScope, workspace });
    const registered = registerAccount(tx, { execution, driverId: 'codex', configRef: 'isolated-test', authMode: 'subscription' });
    tx.apply(registered.changes);
    put(tx, trustRef(execution), { peer, paired: true, decisionId: 'paired', connectionGeneration: 1 });
    const seat = prepareRoleSession(f.db, tx, editor, input, { ...account, accountRef: registered.result.accountRef, execution }, { hotReload: true })!;
    tx.apply(seatChange(tx, editor, seat.occupancyGeneration, execution, workspace));
    const round = { role: editor, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration, roundId: 'r', attemptId: 'attempt' };
    const tree = { treeId: 'tree', treeGeneration: 1, launchId: seat.sessionId };
    prepareMailWake(f.db, tx, budget, { round, tree, workspace, roleInput: input, credentialRefs: [],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } } });
    const header = { protocolMajor: 1, requestId: round.attemptId, engineLaunchId: link.engineLaunchId, connectionGeneration: 1, sender: host, receiver: execution };
    const challenge = { kind: 'tree.challenge' as const, tree, challenge: 'nonce', header };
    const frame = takeOpen(tx, round.attemptId, link, challenge, 'build')!;
    const launch = { tree, header, permit: frame.permit, parameterDigest: openRoundDigest(frame), workspace: frame.workspace };
    put(tx, { domain: 'execution.remoteLaunch', id: round.attemptId }, launch);
    put(tx, { domain: 'execution.peerOpenContext', id: round.attemptId }, { open: frame, account: registered.result, challenge, credentialNames: {} });
    const peerRoute = route(1, link.engineLaunchId, registered.result.accountRef);
    const checkpoint = { kind: 'driver.checkpoint', driverLaunchId: 'fixture-driver', tree, positions: [],
      capabilities: { permissionReply: true, formReply: true, interrupt: true, intervene: true, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
      challenge: challenge.challenge, header: { ...header, sender: execution, receiver: host } };
    expect(peerRoundAction(tx, f.db, peerRoute, launch, 'report', checkpoint)).toMatchObject({ issued: { kind: 'driver.openRoundV2' } });
    confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, challenge: 'nonce',
      header: { ...header, sender: execution, receiver: host }, bootId: 'boot', executableDigest: 'a'.repeat(64),
      fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    expect(consumeOpenPermit(tx, budget, frame.permit)).toBe('consumed');
    put(tx, attemptRef(round.attemptId), { ...tx.readRow(attemptRef(round.attemptId))!.value, state: 'inRound' });
    const issued = issueSessionToken({ ...roundScope, execution, tree, role: editor, occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId });
    tx.apply(issued.changes);
    const caller = sessionCaller(tx.readRow(tokenRef(sessionDigest(issued.secret)))!.value as import('@rawdesk/contracts/work').SessionToken);
    return { round, tree, permit: frame.permit, caller, launch };
  });
  if (!('result' in offered)) throw Error('Fixture assignment was rejected');
  return { assignmentId: (offered.result.assignment as { assignmentId: string }).assignmentId, round, tree, permit, caller, budget, launch };
}


export function deliveryCommands(f: ReturnType<typeof fixture>, instanceRoot: string, transfer?: Parameters<typeof executionDeliveries>[5]) {
  const options = { launch: 'writer', instance: host, endpoint: { instanceRoot, instanceId: host.instanceId } } as Start;
  const commit = worldCommit(f.writer, world, owner);
  const delivery = executionDeliveries(options, world, f.db, commit, f.writer, transfer);
  const unused = () => { throw Error('Unexpected local worktree operation'); };
  const assignments = assignmentHandlers({ executionDelivery: delivery.record, settingsFor: unused, sessions: { revoke: unused },
    artifacts: { registered: unused } });
  const { handlers } = workCommands({ options, world, db: f.db, writer: f.writer, commit, delivery,
    mutations: new Map(Object.entries(assignments)), liveControls: new Map(), committed: { postMessage() {} },
    schedule() {} } as unknown as Parameters<typeof workCommands>[0]);
  return { options, run: (wire: WireCommandEnvelope, caller: AuthenticatedCaller) => handlers.get(wire.method)!(wire, caller) };
}

export function setExecutionTrust(f: ReturnType<typeof fixture>, actual: typeof peer, paired: boolean) {
  f.write(tx => put(tx, trustRef(execution), { ...tx.readRow(trustRef(execution))!.value, peer: actual, paired }));
}
export { world, editor, fixture, host, owner };
export { createFinalReaders } from '../../src/runtime/final-reader.js';
export { worldFile } from '../../src/runtime/writer-config.js';
export { worldReaders } from '../../src/runtime/readers.js';

export function openedLocal(f: ReturnType<typeof fixture>) {
  const offer = f.offer(scope, 'local-offer', repo);
  if (!('result' in offer)) throw Error('Local offer failed');
  const { frame, round } = f.open(editor, scope, repo);
  f.accept(frame);
  const caller = f.write(tx => {
    const issued = issueSessionToken({ ...scope, role: editor, sessionId: round.sessionId,
      tree: frame.tree, occupancyGeneration: round.occupancyGeneration, execution: host });
    tx.apply(issued.changes);
    return sessionCaller(tx.readRow(tokenRef(sessionDigest(issued.secret)))!.value as import('@rawdesk/contracts/work').SessionToken);
  });
  return { caller, assignmentId: (offer.result.assignment as { assignmentId: string }).assignmentId };
}
