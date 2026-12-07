import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { executeApprovalOwnerChange, readApprovalCard, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import type * as D from '@rawdesk/contracts/driver';
import type { ReconcileParams } from '@rawdesk/contracts/harness';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { put } from '../../../src/execution/wake.js';
import { reconcileAction, takePermissionReply } from '../../../src/execution/provider-requests.js';
import { business, world, editor, fixture, host, owner, repo } from '../task-4/fixture.js';

export const link = { local: host, peer: host, engineLaunchId: 'engine', connectionGeneration: 1 };
export const header = (requestId: string): D.FrameHeader => ({ protocolMajor: 1, sender: host, receiver: host,
  engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration, requestId });
export const scope = business('a');

export function running(accept = true, setupAccount?: (f: ReturnType<typeof fixture>) => Parameters<ReturnType<typeof fixture>['open']>[4]) {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const openAccount = setupAccount?.(f);
  f.post(scope, 'start', repo, editor);
  const opened = f.open(editor, scope, repo, true, openAccount);
  const { frame, round } = opened;
  const { tree, permit } = frame;
  const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
  const session = { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' };
  function report(data: Parameters<typeof ingestInterventionReport>[5]) {
    return f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, tree, data, 1000));
  }
  function openV2() {
    return report({ kind: 'driver.roundOpenedV2', header: header('opened-v2'), openRequestId: frame.header.requestId,
      session, target, sourceRef: 'raw/open', runtime: { driverId: 'fixture', platform: process.platform, authMode: 'subscription',
        execution: host, configurationDigest: 'cfg', accountRef: permit.binding.accountRef, accountConfigVersion: permit.binding.accountConfigVersion },
      workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath } });
  }
  if (accept) { f.accept(frame, false); openV2(); }
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  const check = (originalRequestId: string, disposition: 'check' | 'abandon' = 'check', params: Partial<ReconcileParams> = {}) =>
    execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'actions.reconcile',
      params: { originalRequestId, disposition, round, ...params } }, owner, reconcileAction(f.db));
  const permission: D.ApprovalPending = { kind: 'driver.approvalPending', target, header: header('ask'),
    vendorRequestId: 'request', toolCallId: 'tool', parameterDigest: 'args-1', sourceRef: 'raw/tool' };
  const actionId = JSON.stringify([round.attemptId, 'action', permission.sourceRef, permission.toolCallId]);
  const action: LiveManagedAction = { binding: { ...scope, execution: host, actionId, operation: 'files.publish',
    target: { kind: 'object', objectId: 'file', version: 'v1' }, request: { kind: 'vendor', target,
      vendorRequestId: permission.vendorRequestId, toolCallId: permission.toolCallId }, parameterDigest: permission.parameterDigest,
    originalAction: { sourceId: actionId, ...scope, originalRef: permission.sourceRef, round, holder: host, commandId: 'start',
      causeId: 'start', settingsVersion: permit.binding.settingsVersion }, expiresAtMs: 2000,
    mailbox: { role: editor, conversationId: opened.intent.conversationId, messageId: 'approval-mail' } }, parameters: {}, coverage: [] };
  return { ...f, ...opened, target, session, check, openV2, action, permission, report, row };
}

export function requested(f: ReturnType<typeof running>, child?: D.SubagentRef) {
  f.report(f.permission);
  if (child) f.report({ kind: 'driver.subagent', session: f.session, target: f.target, header: header('child'),
    event: 'approvalPending', requestId: f.permission.vendorRequestId, child, sourceRef: 'raw/child' });
  f.write(tx => {
    put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1, rules: [{ ruleId: 'publish', operation: f.action.binding.operation }] });
    takePermissionReply(tx, link, f.session, f.permission, f.action, child, 'waiting', 1000);
  });
}

export function signedDecision(f: ReturnType<typeof running>, outcome: 'approve' | 'reject', now = () => 1000) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: world, controlId: 'test-owner', publicKey };
  const lookup = (_tx: unknown, actionId: string) => actionId === f.action.binding.actionId ? f.action : undefined;
  const approvalId = 'approval/' + f.action.binding.actionId;
  const card = f.write(tx => readApprovalCard(tx, { approvalId }, owner, lookup, now()));
  const params = { approvalId, actionId: f.action.binding.actionId, bindingDigest: card.action.bindingDigest };
  const base = { protocolMajor: 1, target: world, commandId: 'decision', expectedVersion: card.version };
  const command = outcome === 'approve' ? { ...base, method: 'approvals.approve' as const, params } :
    { ...base, method: 'approvals.reject' as const, params: { ...params, reason: '请先核对交付文件' } };
  const challenge = issueOwnerChallenge(f.writer, { protocolMajor: 1, target: world, commandId: 'challenge', method: 'owner.challenge',
    params: challengeRequest(command, approvalId) }, owner, control, now);
  if ('error' in challenge) throw Error(JSON.stringify(challenge.error));
  const proof = { challenge: challenge.result, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge.result)), privateKey).toString('base64') };
  const signed = command.method === 'approvals.reject' ? { ...command, params: { ...command.params, proof } }
    : { ...command, params: { ...params, proof } };
  return { signed, control, lookup, approvalId };
}

export function decide(f: ReturnType<typeof running>, outcome: 'approve' | 'reject') {
  const now = () => 1000;
  const { signed, control, lookup, approvalId } = signedDecision(f, outcome, now);
  const decision = executeApprovalOwnerChange(f.writer, signed, owner, control, lookup, now);
  if ('error' in decision) throw Error(JSON.stringify(decision.error));
  return { lookup, decision: decision.result, approvalId };
}
