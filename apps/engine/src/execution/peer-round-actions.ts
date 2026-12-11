import { registerPeerSession, revokePeerSession } from '../mcp/peer-rpc.js';
import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import { type OpenRound, openRoundDigest } from '@rawdesk/contracts/harness';
import type { DriverCheckpoint, OpenRoundRejected } from '@rawdesk/contracts/driver';
import { type WriteTransaction } from '@rawdesk/command-runtime/ports';
import { rejectRound } from '@rawdesk/command-runtime/admit-round';
import { roundDeliveryRef, returnUnsentDelivery } from '@rawdesk/conversations/delivery';
import { randomUUID } from 'node:crypto';
import { holdsRound } from './round-control.js';
import { lookupIssuedIntervention } from './intervene.js';
import { confirmRoundReconnect, confirmTree, consumeOpenPermit, markUnconfirmed } from './dispatch.js';
import { budgetFor } from './round-config.js';
import { resolveInvalidReport } from './ingest.js';
import { isResumeRefusal, recordResumeRefusal } from './round-admission.js';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { authenticated, launchRef, type Launch, type PeerLink, type PeerOpenContext } from './peer-placement.js';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { grantRef as resourceGrant } from '@rawdesk/privacy/grant';
import { injectPeerGrants, scopedCredentialValue, type HeldCredential } from './peer-grants.js';
import { replaceProviderHost } from './provider-requests.js';
import { intentRef, openInputRef, put, reconnectRef, requeueUnsentMail, type MailIntent } from './wake.js';

const validRejection = getValidator('#/definitions/OpenRoundRejected') as (value: unknown) => value is OpenRoundRejected;
const validDriverFrame = getValidator() as (value: unknown) => value is {
  kind: string; target?: { round: { attemptId: string } }; attemptId?: string;
};

export function peerRoundAction(tx: WriteTransaction, db: DatabaseSync, peer: PeerLink, launch: Launch,
  method: string, params: any) {
  const { header, permit, tree } = launch;
  const { round, execution } = permit.binding;
  const id = round.attemptId;
  const invalid = () => { throw Error('Remote round or live connection mismatch'); };
  if (!equal(tx.readRow(launchRef(id))?.value, launch) || !authenticated(tx, execution, peer)) return invalid();
  const scope = readExecutionScope(tx.world.worldId, permit.binding);
  const link = { local: header.sender, peer: execution, engineLaunchId: peer.engineLaunchId, connectionGeneration: peer.connectionGeneration };
  const ref = { domain: 'execution.peerHandshake', id };
  const stored = tx.readRow({ domain: 'execution.peerOpenContext', id })?.value as (PeerOpenContext & { open: OpenRound }) | undefined;
  if (!stored) return invalid();
  const { challenge, open, credentialNames } = stored;
  const checkpoint = tx.readRow(ref)?.value.checkpoint as DriverCheckpoint | undefined;
  const originalLink = header.engineLaunchId === peer.engineLaunchId && header.connectionGeneration === peer.connectionGeneration;
  const consumed = !!tx.readRow({ domain: 'budget.permitUse', id: permit.permitId });
  if (method === 'resume') {
    if (!consumed) return invalid();
    const request = { kind: 'tree.challenge' as const, tree, challenge: randomUUID(), header: { ...header, requestId: randomUUID(),
      engineLaunchId: peer.engineLaunchId, connectionGeneration: peer.connectionGeneration } };
    const previous = tx.readRow(reconnectRef(id))?.value;
    const bound = previous?.request as import('@rawdesk/contracts/tree').TreeChallenge | undefined;
    const active = holdsRound(db, round);
    if (bound?.header.engineLaunchId === peer.engineLaunchId && bound.header.connectionGeneration === peer.connectionGeneration)
      return { request: bound, active };
    put(tx, reconnectRef(id), { request });
    return { request, active };
  }
  if (method === 'reconnectCheckpoint') {
    if (!consumed || !checkpoint || params.checkpoint?.driverLaunchId !== checkpoint.driverLaunchId) return invalid();
    confirmRoundReconnect(tx, id, link, params.identity, params.checkpoint);
    const attempt = tx.readRow({ domain: 'occupancy.attempt', id })?.value;
    if (!params.checkpoint.liveRound && attempt && !attempt.terminalSourceId && attempt.state !== 'terminated')
      markUnconfirmed(tx, { attemptId: id, reason: '原宿主未报告进行中的轮次，等待原轮终态' });
    put(tx, ref, { checkpoint: params.checkpoint });
    return {};
  }
  if (method === 'retainedReport') {
    const request = tx.readRow(reconnectRef(id))?.value.request as import('@rawdesk/contracts/tree').TreeChallenge | undefined;
    if (!consumed || !request || request.challenge !== params.challenge || request.header.engineLaunchId !== peer.engineLaunchId ||
        request.header.connectionGeneration !== peer.connectionGeneration || !checkpoint || params.driverLaunchId !== checkpoint.driverLaunchId ||
        !validDriverFrame(params.report) || (params.report.kind !== 'driver.controlResponse' && (params.report.target?.round?.attemptId ?? params.report.attemptId) !== id)) return invalid();
    return { forward: true as const, link, tree, attemptId: id, report: params.report };
  }
  if (method === 'recoveryUnknown') {
    if (!consumed) return invalid();
    const attempt = tx.readRow({ domain: 'occupancy.attempt', id })?.value;
    if (attempt && !attempt.terminalSourceId && attempt.state !== 'terminated' && attempt.state !== 'needsReconciliation')
      markUnconfirmed(tx, { attemptId: id, reason: '原宿主或原进程尚未确认，等待核对原轮' });
    return true;
  }
  const confirmed = tx.readRow(reconnectRef(id))?.value.identity as import('@rawdesk/contracts/tree').TreeIdentityReport | undefined;
  const resumed = consumed && confirmed?.header.engineLaunchId === peer.engineLaunchId &&
    confirmed.header.connectionGeneration === peer.connectionGeneration;
  if (method === 'issuedIntervention') {
    if ((!originalLink && !resumed) || !consumed || (typeof params.id !== 'string' &&
        (params.id?.resolveFormCredentials !== true || typeof params.id.credentialRef !== 'string'))) return invalid();
    return lookupIssuedIntervention(tx, params.id, round, link);
  }
  if (method === 'reconnectReport') {
    if (!resumed || !checkpoint) return invalid();
    if (!validDriverFrame(params) || (params.kind !== 'driver.controlResponse' && (params.target?.round?.attemptId ?? params.attemptId) !== id)) return invalid();
    return { forward: true as const, link, tree, attemptId: id, report: params };
  }
  if (!originalLink) return invalid();
  if (method === 'failed') {
    const attemptRow = tx.readRow({ domain: 'occupancy.attempt', id })?.value;
    if (attemptRow?.state === 'terminated' || attemptRow?.state === 'released') return true;
    if (consumed || params.uncertain || attemptRow?.inputState === 'vendorAccepted' || attemptRow?.inputState === 'consumed' || tx.readRow(openInputRef(id))) {
      markUnconfirmed(tx, { attemptId: id, reason: '执行机原尝试待核对' });
    } else {
      const reservation = tx.readRow({ domain: 'budget.reservation', id: permit.intentId })?.value;
      if (reservation?.state === 'released') return true;
      // A resume refusal arrives with the executor's structured receipt for this original open.
      const refused = params.rejection !== undefined ? params.rejection as OpenRoundRejected : undefined;
      if (refused && (!validRejection(refused) || refused.attemptId !== id || refused.permitId !== permit.permitId ||
          refused.header.requestId !== header.requestId || !isResumeRefusal(refused.error))) return invalid();
      const rejection = refused ?? { kind: 'driver.openRejected' as const, attemptId: id, permitId: permit.permitId,
        dispatch: 'notSent' as const, header: { ...header, sender: execution, receiver: header.sender },
        error: { code: 'HOST_OFFLINE' as const, retry: 'none' as const, location: 'execution.openRound', correlationId: header.requestId } };
      tx.apply(rejectRound(tx, launch, rejection));
      revokePeerSession(tx, { tree, execution, round });
      const intent = tx.readRow(intentRef(id))!.value as MailIntent;
      requeueUnsentMail(tx, intent);
      for (const messageId of intent.messageIds) {
        if (!tx.readRow(roundDeliveryRef(messageId, round.role))?.value.round) continue;
        const change = returnUnsentDelivery(tx, messageId, round);
        if (change) tx.apply(change);
      }
      if (refused) recordResumeRefusal(tx, intent, refused.error, launch);
      else resolveInvalidReport(tx, id, '执行机已确认拒绝原启动，预留已释放。');
      put(tx, { domain: 'execution.peerReceipt', id }, { state: 'rejected', requestId: header.requestId });
    }
    return true;
  }
  const beforeInput = method === 'credentials' || method === 'confirm' || method === 'consume' ||
    (method === 'report' && params?.kind === 'driver.checkpoint');
  if (beforeInput) {
    const seat = tx.readRow({ domain: 'occupancy.current', id: round.role.roleId })?.value;
    const attemptRef = { domain: 'occupancy.attempt', id };
    const attempt = tx.readRow(attemptRef)?.value;
    const account = readRegisteredAccount(tx, permit.binding.accountRef);
    if (!account || account.suspectedIdentitySourceRef || !equal(account.account, stored.account) ||
        !attempt || attempt.terminalSourceId || seat?.attemptId !== id || seat.sessionId !== round.sessionId ||
        seat.occupancyGeneration !== round.occupancyGeneration || !['starting','needsReconciliation'].includes(String(attempt.state))) {
      if (method === 'consume' && !tx.readRow({ domain: 'budget.permitUse', id: permit.permitId })) return 'notSent';
      return invalid();
    }
    // A lost admission ACK may race the first authenticated callback from the original root.
    if (attempt.state === 'needsReconciliation') put(tx, attemptRef, { ...attempt, state: 'starting' });
  }
  if (method === 'report' && params?.kind === 'driver.checkpoint') {
    const checked = params as DriverCheckpoint;
    if (!getValidator('#/definitions/DriverCheckpoint')(params) || !equal(checked.tree, tree) ||
        checked.challenge !== challenge.challenge || !equal(checked.header, { ...challenge.header, sender: execution, receiver: header.sender }) ||
        (checkpoint && !equal(checkpoint, params))) return invalid();
    const parameterDigest = openRoundDigest(open);
    if (parameterDigest !== launch.parameterDigest) return invalid();
    put(tx, ref, { checkpoint: params });
    replaceProviderHost(tx, id, tree, checked.driverLaunchId);
    put(tx, { domain: 'execution.hostCommands', id: tree.launchId }, {
      tree, driverLaunchId: checked.driverLaunchId, link, capabilities: checked.capabilities,
    });
    const issuedOpen = { ...open, kind: 'driver.openRoundV2' as const, parameterDigest };
    return { open: issuedOpen, issued: { kind: issuedOpen.kind, parameterDigest,
      originalRequestId: header.requestId, tree, permit, workspace: open.workspace, inputs: open.inputs } };
  }
  if (!checkpoint) return invalid();
  const grantRef = { domain: 'execution.peerGrantDelivery', id };
  if (method === 'credentials') {
    if (params.driverLaunchId !== checkpoint.driverLaunchId || tx.readRow(grantRef)) return invalid();
    const environment: Record<string, string> = Object.create(null);
    const audits: Record<string, string> = Object.create(null);
    const held: HeldCredential[] = [];
    const result = injectPeerGrants(tx, { world: tx.world, round, tree, execution, ...scope,
      trustVersion: peer.trustVersion, subject: peer.subject, connectionGeneration: peer.connectionGeneration,
      signal: new AbortController().signal, processKind: 'root', encrypted: true, resident: params.resident,
      inject(name, value, version, valueStamp) { environment[credentialNames[name]!] = value; held.push({ credentialRef: name, version, valueStamp }); },
      pendingAudit(name, auditId) { audits[name] = auditId; },
    }, scope => Object.hasOwn(credentialNames, scope.credentialRef) ? scopedCredentialValue(tx, scope) : undefined);
    if (result.status === 'replaceProcess') return { ...result };
    if (params.resident !== 'unknown') held.push(...params.resident.credentials);
    put(tx, grantRef, { audits, held, confirmed: false, driverLaunchId: checkpoint.driverLaunchId });
    return { ...result, environment, held };
  }
  if (method === 'confirm') {
    const identity = params.identity as import('@rawdesk/contracts/tree').TreeIdentityReport;
    const delivery = tx.readRow(grantRef)?.value;
    if (!delivery || params.driverLaunchId !== checkpoint.driverLaunchId || delivery.driverLaunchId !== checkpoint.driverLaunchId ||
        !Array.isArray(params.names) || !equal([...params.names].sort(), Object.keys(delivery.audits as object).map(key => credentialNames[key]).sort()) ||
        !treeValidator('#/definitions/TreeIdentityReport')(identity)) return invalid();
    confirmTree(tx, id, link, identity);
    registerPeerSession(tx, launch, params.cliTokenDigest, params.mcpTokenDigest);
    if (!delivery.confirmed) {
      for (const auditId of Object.values(delivery.audits as Record<string,string>)) {
        const auditRef = { domain: 'privacy.injectionAudit', id: auditId };
        const audit = tx.readRow(auditRef)?.value;
        if (audit?.result !== 'effectUnknown' || audit.attemptId !== id) return invalid();
        put(tx, auditRef, { ...audit, result: 'injected' });
      }
      put(tx, grantRef, { ...delivery, confirmed: true });
    }
    return true;
  }
  if (method === 'consume') {
    const delivery = tx.readRow(grantRef)?.value;
    if (!delivery?.confirmed || !equal(params, permit) || !tx.readRow({ domain: 'execution.send', id })?.value.identity) return invalid();
    if (!(delivery.held as { credentialRef: string; version: number }[]).every(({ credentialRef, version }) => {
      const row = tx.readRow(resourceGrant({ ...scope, execution, credentialRef }));
      return row?.version === version && row.value.granted === true;
    })) return 'notSent';
    const result = consumeOpenPermit(tx, budgetFor(), permit);
    if (result === 'consumed') {
      resolveInvalidReport(tx, id, '执行机原尝试已消费开轮凭证。');
      put(tx, { domain: 'execution.peerReceipt', id }, { state: 'accepted', requestId: header.requestId });
    }
    return result;
  }
  if (method === 'report') {
    if (!validDriverFrame(params)) return invalid();
    // Control responses have only a vendor request ID. The outer launch binds the attempt for ingestControlResponse.
    if (params.kind !== 'driver.controlResponse' && (params.target?.round?.attemptId ?? params.attemptId) !== id) return invalid();
    return { forward: true as const, link, tree, attemptId: id, report: params };
  }
  return invalid();
}
