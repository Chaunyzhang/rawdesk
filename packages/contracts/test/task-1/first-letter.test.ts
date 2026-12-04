import { expect, it } from 'vitest';
import {
  operations, type CommandEnvelope, type CompanyAddress, type Message, type RoleAddress, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { getValidator as interventionValidator } from '@rawdesk/contracts/intervention/validate';

const instance = { deviceId: 'mac-1', instanceId: 'dev' };
const company = { ...instance, companyId: 'company-1' };
const recipient = { ...company, roleId: 'role-1' };
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'root-1', relativePath: '.' };

function sendLetter(target: CompanyAddress, recipient: RoleAddress, workspace: WorkspaceRef):
  CommandEnvelope<'conversation.send'> {
  return {
    protocolMajor: 1, commandId: 'send-1', method: 'conversation.send', target, expectedVersion: 4,
    params: {
      conversationId: 'chat-1', messageId: 'letter-1', body: '请读这封信。', recipients: [recipient], workspace,
    },
  };
}

function readMailbox(target: RoleAddress): CommandEnvelope<'conversation.read'> {
  return {
    protocolMajor: 1, commandId: 'read-1', method: 'conversation.read', target,
    params: { conversationId: 'chat-1' },
  };
}

it('compiles send and read callers against the same public envelope', () => {
  const send = sendLetter(company, recipient, workspace);
  const read = readMailbox(recipient);
  const requests: CommandEnvelope[] = [send, read];

  expect(requests.map(request => request.commandId)).toEqual(['send-1', 'read-1']);
  expect(send.expectedVersion).toBe(4);
  expect(send.params.workspace).toEqual(workspace);
  expect(send.params.recipients).toContainEqual(read.target);
  expect(operations[send.method].cli).toEqual(['conversation', 'send']);
  expect(operations[read.method].mcp).toBe('conversation_read');
});

it('accepts discovery and runtime queries on the instance before a client knows any company', () => {
  const query = { protocolMajor: 1, commandId: 'query-1', target: instance, params: {} };
  const read = { ...query, method: 'organization.read' } satisfies CommandEnvelope<'organization.read'>;
  const status = { ...query, method: 'runtime.status' } satisfies CommandEnvelope<'runtime.status'>;
  const validateRequest = getValidator();
  expect(validateRequest(read)).toBe(true);
  expect(validateRequest(status)).toBe(true);

  const roster = { company, version: 2, roles: [{ address: recipient, displayName: 'CEO' }], workspace };
  expect(getValidator(operations[read.method].result)({ companies: [roster] })).toBe(true);
  expect(getValidator(operations[status.method].result)({
    instance, engineLaunchId: 'launch-1', buildId: 'build-1', companies: [{ company, commitSequence: 7 }],
  })).toBe(true);
});

it('validates an owner-only reply and locates an invalid field in the original schema', () => {
  const reply = sendLetter(company, recipient, workspace);
  reply.params = { ...reply.params, conversationId: 'owner/role-1', recipients: [] };
  const stored: Message = {
    ...reply.params, commandId: reply.commandId, commitSequence: 7, memberVersion: 1,
    sender: { ...company, kind: 'role', subjectId: recipient.roleId },
  };
  expect(getValidator()(reply)).toBe(true);
  expect(getValidator('#/definitions/Message')(stored)).toBe(true);

  const validateParams = getValidator(operations[reply.method].params);
  expect(validateParams({ ...reply.params, workspace: { rootId: 'root-1', relativePath: '.' } })).toBe(false);
  expect(validateParams.errors).toContainEqual(expect.objectContaining({
    instancePath: '/workspace', schemaPath: expect.stringMatching(/\/required$/),
    params: { missingProperty: 'ownerDeviceId' },
  }));
});

it('reads legacy causes and requires an ID and a known kind for typed causes', () => {
  const { params, commandId } = sendLetter(company, recipient, workspace);
  const message: Message = { ...params, commandId, commitSequence: 1, memberVersion: 1,
    sender: { ...company, kind: 'owner', subjectId: 'owner' } };
  for (const [definition, fields] of [['SendMessageParams', params], ['Message', message]] as const) {
    const valid = getValidator('#/definitions/' + definition);
    expect(valid(fields)).toBe(true);
    expect(valid({ ...fields, causeId: 'old' })).toBe(true);
    expect(valid({ ...fields, causeKind: 'assignment' })).toBe(false);
    expect(valid({ ...fields, causeKind: 'unknown', causeId: 'id' })).toBe(false);
    for (const causeKind of ['message', 'assignment', 'correction', 'action'])
      expect(valid({ ...fields, causeKind, causeId: 'id' })).toBe(true);
  }
});

it('requires exactly one selector for delivery status', () => {
  const valid = interventionValidator();
  const request = { protocolMajor: 1, commandId: 'read', method: 'conversation.deliveryStatus', target: recipient };
  expect(valid({ ...request, params: {} })).toBe(false);
  expect(valid({ ...request, params: { commandId: 'cmd', conversationId: 'chat' } })).toBe(false);
  expect(valid({ ...request, params: { commandId: 'cmd' } })).toBe(true);
  expect(valid({ ...request, params: { conversationId: 'chat' } })).toBe(true);
});

it('distinguishes system and role authors with the same subject, and preserves both approval request views', async () => {
  const author = getValidator('#/definitions/MessageAuthor');
  const sameSubject = { ...company, subjectId: 'runtime' };
  expect(author({ ...sameSubject, kind: 'system' })).toBe(true);
  expect(author({ ...sameSubject, kind: 'role' })).toBe(true);
  expect(author({ ...sameSubject, kind: 'other' })).toBe(false);

  type Views = import('@rawdesk/contracts/approval/operations').OperationTypes;
  type Wire = import('@rawdesk/contracts/approval/operations').OperationTypes<'wire'>;
  const legacy: Views['approvals.request']['params'] = { operation: 'Read', actionId: 'action',
    target: { kind: 'object', objectId: 'file', version: '1' }, parameters: {} };
  const draft: Wire['approvals.request']['params'] = { operation: 'Read', target: { kind: 'object', objectId: 'file' }, report: 'ready' };
  const { getValidator: approval } = await import('@rawdesk/contracts/approval/validate');
  for (const params of [legacy, draft]) expect(approval('#/definitions/ApprovalRequestInput')(params)).toBe(true);
  const legacyResult = (result: Views['approvals.request']['result']) => result.approvalId;
  expect(legacyResult({ approvalId: 'approved', actionId: 'action', itemId: 'item', state: 'pending' })).toBe('approved');
  const registered: Wire['approvals.request']['result'] = { attemptId: 'round', reportId: 'report' };
  expect(approval('#/definitions/ApprovalRequestResult')(registered)).toBe(true);
});
