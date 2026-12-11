import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { executeApprovalOwnerChange, readApprovalCard, requestApprovalHandler } from '@rawdesk/command-runtime/managed-action';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { lookupTool, approvalDecisionCommands, managedToolActions, notifyDecisions, notifyRemoteDecision } from '../../src/execution/approval-commands.js';
import { closePeerApprovals, recordRemoteToolReport, reconcilePeerApproval } from '../../src/execution/peer-approval.js';
import { workCommands } from '../../src/execution/work-commands.js';
import { interruptHandler } from '../../src/execution/intervene.js';
import type { RoundRef } from '@rawdesk/contracts/round';
import { reconcileAction } from '../../src/execution/provider-requests.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { put } from '../../src/execution/wake.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { worldReaders, sessionReadContext } from '../../src/runtime/readers.js';
import { controls as ownerControls } from '../../src/runtime/owner-control.js';
import { worldFile, type Start } from '../../src/runtime/writer-config.js';
import { world, host, owner } from './world.js';
import { borrowMemoryWorldDb } from './db-pool.js';

export function approvalWorld(root: string, inProcess = false, controls = new Map()) {
  const db = inProcess
    ? borrowMemoryWorldDb(world, false).db
    : openWorldDatabase({ world, path: join(root, 'world.sqlite'), testSkipSync: true });
  const writer = worldTransactions(db, world);
  const commit = worldCommit(writer, world, owner);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: world, controlId: 'test-owner', publicKey };
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'host-process' } as Start;
  const committed = new BroadcastChannel(randomUUID());
  const deps = { options, world, db, writer, commit, committed };
  const commands = approvalDecisionCommands({ ...deps, decisionsChanged: inProcess ? () => {} : notifyDecisions(options, world, controls, db), schedule() {} });
  const card = (actionId: string) => commit('test.card', tx => readApprovalCard(tx, { actionId }, owner));
  function signed(method: string, targetId: string, expectedVersion: number, params: Record<string, unknown>) {
    const command = { protocolMajor: 1, commandId: randomUUID(), method, target: world, expectedVersion, params };
    const challenge = issueOwnerChallenge(writer, { protocolMajor: 1, target: world, commandId: randomUUID(), method: 'owner.challenge', params: challengeRequest(command, targetId) }, owner, control);
    if ('error' in challenge) throw Error(JSON.stringify(challenge.error));
    const proof = { challenge: challenge.result, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge.result)), privateKey).toString('base64') };
    return { ...command, params: { ...params, proof } };
  }
  async function send(command: WireCommandEnvelope) {
    return await commands[command.method]!(command, owner, control) as { status: string; error?: unknown };
  }
  return { commit, card, send,
    toolResult(report: Parameters<typeof recordRemoteToolReport>[2]) {
      commit('test.result', tx => recordRemoteToolReport(db, tx, report));
    },
    audit(commandId: string) {
      return db.prepare("SELECT value_json->>'$.result' AS result FROM current_rows WHERE domain='owner.audit' AND value_json->>'$.commandId'=?").all(commandId);
    },
    observedRequest(actionId: string, observed: Parameters<typeof lookupTool>[0]) {
      return commit('test.request', tx => requestApprovalHandler(lookupTool(observed)).decide(tx, {
        protocolMajor: 1, commandId: randomUUID(), method: 'approvals.request', target: world, params: { actionId }
      }, owner));
    },
    observedCard(actionId: string, observed: Parameters<typeof lookupTool>[0]) {
      return commit('test.card', tx => readApprovalCard(tx, { actionId }, owner, lookupTool(observed)));
    },
    interrupt(round: RoundRef) {
      const work = workCommands({ ...deps, mutations: new Map([['occupancy.interrupt', interruptHandler]]),
        artifactStore: {} as never, liveControls: controls, schedule() {},
        decisionsChanged: (id, execution) => notifyRemoteDecision(options, world, execution, id) });
      return work.handlers.get('occupancy.interrupt')!({ protocolMajor: 1, commandId: randomUUID(),
        method: 'occupancy.interrupt', target: round.role, params: { round } }, owner);
    },
    correction(reason: string) {
      return db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND value_json->>'$.body' LIKE ?").all('%' + reason)
        .map(row => JSON.parse(String(row.value_json)));
    },
    async publicCard(actionId: string, entry: URL) {
      const readers = createFinalReaders(entry);
      const directory = dirname(worldFile(options, world.worldId));
      mkdirSync(dirname(directory), { recursive: true });
      if (!existsSync(directory)) symlinkSync(root, directory, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const read = worldReaders(options, ownerControls(options, new SharedArrayBuffer(197)), readers)['approvals.read']!;
        const context = sessionReadContext(world, () => { throw Error('Unexpected snapshot'); });
        const wire = { protocolMajor: 1, method: 'approvals.read', target: world, commandId: randomUUID(), params: { actionId } };
        for await (const response of read(wire, { ...context, caller: owner })) return response;
      } finally { await readers.closeFinalReaders(); }
    },
    decideHere(command: ReturnType<typeof signed>, observed: Parameters<typeof lookupTool>[0]) {
      return executeApprovalOwnerChange(writer, command as Parameters<typeof executeApprovalOwnerChange>[1], owner, control, lookupTool(observed));
    }, action: managedToolActions(deps).peerManagedTool!,
    decision(actionId: string, reason?: string) {
      const { version, approval: { approvalId }, action: { bindingDigest } } = card(actionId);
      return signed(reason ? 'approvals.reject' : 'approvals.approve', approvalId, version,
        { approvalId, actionId, bindingDigest, ...(reason && { reason }) });
    },
    rules(operation: string) { return send(signed('approvals.setRules', 'approvals.rules:' + world.worldId, 0, { rules: [{ operation, ruleId: 'count' }] })); },
    lost(execution: typeof host, generation: number) { commit('test.lost', tx => closePeerApprovals(db, tx, execution, generation)); },
    reconnect(execution: typeof host, generation: number) { commit('test.reconnect', tx => put(tx, {
      domain: 'devices.connection', id: JSON.stringify([execution.deviceId, execution.instanceId]) }, { connectionGeneration: generation, trustVersion: 1 })); },
    async check(actionId: string, sourceRef?: string) {
      const { binding } = card(actionId).action, { round } = binding.originalAction;
      const command = { protocolMajor: 1, method: 'actions.reconcile', target: round.role, commandId: randomUUID(),
        params: { actionId, originalRequestId: binding.request.kind === 'session' ? binding.request.requestId : binding.request.vendorRequestId, round, disposition: 'check', ...(sourceRef && { sourceRef }) } };
      const handler = reconcileAction(db);
      await reconcilePeerApproval(options, db, commit, command, owner, handler);
      const result = commit('test.result', tx => handler.decide(tx, command, owner));
      if ('error' in result) throw Error(JSON.stringify(result.error));
      return result.result;
    },
    close() { committed.close(); db.close(); }
  };
}
