import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { canonicalJson, macOSLayout, type CompanyAddress, type Receipt, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ApprovalCard } from '@rawdesk/contracts/approval';
import { getValidator as approvalSchema } from '@rawdesk/contracts/approval/validate';
import type { BudgetLimit, OwnerChallenge, ScopeGrant } from '@rawdesk/contracts/owner';
import { getValidator as ownerSchema } from '@rawdesk/contracts/owner/validate';
import { connectLocal, localFailure } from '@rawdesk/device-transport/local';
import { ensureOwnerRegistration, signOwnerChallenge } from './owner-service.js';

type Change = { method: string; targetId: string; expectedVersion: number; params: Record<string, unknown>; binding?: string };
const invalid = () => localFailure('INVALID_ARGUMENT');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function settings(command: string, input: string, version: string | undefined, target: CompanyAddress): Change {
  if (!version || !/^\d+$/.test(version) || !Number.isSafeInteger(Number(version))) throw invalid();
  const expectedVersion = Number(version);
  const params = JSON.parse(input);
  if (command === 'set-limit' && ownerSchema('round.json#/definitions/BudgetLimit')(params?.limit)) {
    const { kind, scopeId, windowId } = (params.limit as BudgetLimit).scope;
    return { method: 'budget.setLimit', params, expectedVersion, targetId: ['budget.limit', kind, scopeId, ...(windowId ? [windowId] : [])].join(':') };
  }
  if (command === 'set-grant' && ownerSchema('#/definitions/ScopeGrant')(params?.grant)) {
    const { businessId, execution, credentialRef } = params.grant as ScopeGrant;
    return { method: 'privacy.setGrant', params, expectedVersion,
      targetId: ['privacy.grant', businessId, execution.deviceId, execution.instanceId, credentialRef].join(':') };
  }
  if (command === 'set-rules' && approvalSchema('#/definitions/RuleSet')({ rules: params?.rules, version: expectedVersion })) {
    return { method: 'approvals.setRules', targetId: 'approvals.rules:' + target.companyId, expectedVersion, params };
  }
  throw invalid();
}

type OwnerClient = {
  query(request: WireCommandEnvelope): Promise<ApprovalCard<'wire'>>;
  command(request: WireCommandEnvelope): Promise<Receipt>;
};

async function decision(client: OwnerClient, target: CompanyAddress, approvalId: string, reason?: string): Promise<Change> {
  const card = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read', target, params: { approvalId } });
  const { bindingDigest } = card.action;
  const binding = canonicalJson(card.action.binding);
  const params = { approvalId, actionId: card.approval.actionId, bindingDigest, ...(reason !== undefined && { reason }) };
  return { method: reason === undefined ? 'approvals.approve' : 'approvals.reject',
    targetId: approvalId, params, expectedVersion: card.version, binding };
}

export async function runOwnerCli(args: string[], checkInstance: (id: string) => void) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    instance: { type: 'string' }, company: { type: 'string' }, approval: { type: 'string' }, reason: { type: 'string' },
    params: { type: 'string' }, 'expected-version': { type: 'string' }, 'command-id': { type: 'string' }, json: { type: 'boolean' },
  } });
  const instanceId = values.instance ?? process.env.RAWDESK_INSTANCE_ID ?? process.env.RAWDESK_INSTANCE;
  const [group, command] = positionals;
  if (!instanceId || !values.company || group !== 'owner' || positionals.length !== 2) throw invalid();
  checkInstance(instanceId);
  const endpoint = { instanceId, instanceRoot: process.env.RAWDESK_INSTANCE_ROOT ?? macOSLayout.instanceRoot(homedir(), instanceId) };
  const client = await connectLocal(endpoint);
  const target = { ...client.instance, companyId: values.company };
  const publicClient = client as unknown as OwnerClient;
  let change: Change;
  if (command === 'approve' || command === 'reject') {
    if (!values.approval || values.params !== undefined || values['expected-version'] !== undefined ||
        (command === 'approve' ? values.reason !== undefined : !values.reason?.trim())) throw invalid();
    change = await decision(publicClient, target, values.approval, values.reason);
  } else {
    if (values.reason !== undefined || values.approval !== undefined || !values.params || !command) throw invalid();
    change = settings(command, values.params, values['expected-version'], target);
  }
  const { method, params, expectedVersion } = change;
  const details = canonicalJson({ method, params, target, expectedVersion });
  const request = { operation: method, operationDigest: hash(details), targetVersion: expectedVersion, targetId: change.targetId };
  await ensureOwnerRegistration(endpoint);
  const issued = await publicClient.command({ protocolMajor: 1, commandId: randomUUID(), method: 'owner.challenge', target, params: request });
  if ('error' in issued) throw { error: issued.error };
  const challenge = issued.result as OwnerChallenge;
  const proof = await signOwnerChallenge(endpoint, challenge, details, change.binding);
  return publicClient.command({ protocolMajor: 1, commandId: values['command-id'] ?? randomUUID(), method, target, expectedVersion,
    params: { ...params, proof } });
}
