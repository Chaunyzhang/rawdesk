import { readFileSync } from 'node:fs';
import { expect, expectTypeOf, it } from 'vitest';
import type { ReceiptRef, RoleAddress } from '@rawdesk/contracts/base';
import type { RevealDelivery } from '@rawdesk/contracts/collaboration';
import { operations as base } from '@rawdesk/contracts/base';
import { getValidator as legacyMail } from '@rawdesk/contracts/base/validate';
import { operations } from '@rawdesk/contracts/collaboration/operations';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { operations as owner } from '@rawdesk/contracts/owner/operations';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { getValidator as legacyWork } from '@rawdesk/contracts/work/validate';

const company = { deviceId: 'mac', instanceId: 'dev', companyId: 'studio' };
const role = { ...company, roleId: 'editor' };
const workspace = { ownerDeviceId: 'mac', rootId: 'books', relativePath: '.' };
const business = { scope: 'business', companyId: 'studio', businessId: 'books' };
const envelope = (method: string, params: object, target = company) => ({ protocolMajor: 1, commandId: 'cmd', method, target, params });
const validate = getValidator();

it('publishes each method once and leaves legacy mail and delivery handlers on their original request shapes', () => {
  const catalogs = [base, work, intervention, owner, operations];
  const families = {
    conversation: ['open', 'setMembers', 'send', 'read', 'subscribe', 'deliveryStatus'],
    assignments: ['dispatch', 'claim', 'transfer', 'withdraw', 'returnForRework', 'deliver', 'putTodo', 'setGraph', 'read'],
    inbox: ['requestMaterial', 'ask', 'reply', 'withdraw', 'list', 'read'],
    wakeups: ['wait', 'schedule', 'update', 'remove', 'subscribeSource', 'setLoop', 'status'],
    notifications: ['configure', 'status'], activity: ['query', 'subscribe'],
  };
  for (const [family, names] of Object.entries(families)) for (const name of names) {
    expect(catalogs.filter(c => Object.hasOwn(c, family + '.' + name))).toHaveLength(1);
  }
  const send = (params: object) => envelope('conversation.send', params);
  const legacy = send({ conversationId: 'chat', messageId: 'old', workspace, body: 'hello', recipients: [role] });
  expect(legacyMail()(legacy)).toBe(true);
  expect(validate(legacy)).toBe(true);
  for (const params of [
    { kind: 'post', conversationId: 'chat', messageId: 'm', body: 'hello', mentions: [role] },
    { kind: 'blindReply', conversationId: 'chat', replyId: 'answer', body: 'private', sourceRefs: [{ holder: { deviceId: 'mac', instanceId: 'dev' }, sourceId: 'private-source' }] },
    { kind: 'reveal', conversationId: 'chat', replyId: 'answer', memberVersion: 2, recipients: [role], messageId: 'published' },
  ]) {
    expect(validate(send(params))).toBe(true);
    expect(legacyMail()(send(params))).toBe(false);
  }
  expect(legacyMail()(send({ ...legacy.params, kind: 'blindReply' }))).toBe(false);
  const deliver = { assignmentId: 'a', messageId: 'd', body: 'done', artifacts: [], claimVersion: 2 };
  expect(legacyWork()(envelope('assignments.deliver', deliver, role))).toBe(true);
  const transferred = envelope('assignments.deliver', { ...deliver, stateVersion: 4 }, role);
  expect(validate(transferred)).toBe(true);
  expect(legacyWork()(transferred)).toBe(false);
});

it('takes the transfer and withdrawal comparison version from the action parameters', () => {
  for (const [method, extra] of [['assignments.transfer', { toRole: role }], ['assignments.withdraw', {}]] as const) {
    const params = { actionId: 'act', assignmentId: 'order', reason: 'change', ...extra };
    expect(validate(envelope(method, { ...params, stateVersion: 2 }, role))).toBe(true);
    expect(validate({ ...envelope(method, params, role), expectedVersion: 2 })).toBe(false);
    expect(validate({ ...envelope(method, { ...params, stateVersion: 2 }, role), expectedVersion: 2 })).toBe(false);
  }
});

it('generates a complete reveal delivery without merging it with an ordinary recipient receipt', () => {
  expectTypeOf<RevealDelivery>().toEqualTypeOf<{ conversationId: string; replyId: string; memberVersion: number;
    mail: { conversationId: string; messageId: string; role: RoleAddress }; receipt: ReceiptRef }>();
  for (const ext of ['ts', 'rs']) {
    const types = readFileSync(new URL('../../../generated/collaboration/types.' + ext, import.meta.url), 'utf8');
    expect(types).not.toMatch(/(?:export type|pub struct) (?:RecipientReceipt|ConversationSendParams|ConversationSendResult|DeliveryParams)\b/);
  }
  const rust = readFileSync(new URL('../../../generated/collaboration/types.rs', import.meta.url), 'utf8');
  const reveal = rust.match(/pub struct RevealDelivery \{([^}]*)}/)?.[1];
  expect(reveal).toBeDefined();
  expect(reveal).not.toContain('Option<');
});

it('preserves a card’s authored report, individual materials, choices, typed replies and source receipt', () => {
  const recipient = { ...company, kind: 'owner', subjectId: 'owner' };
  const question = {
    itemId: 'item', conversationId: 'press', messageId: 'ask', recipient, body: 'Two proofs are ready.',
    options: ['Print A', 'Print B'], materials: [{ content: 'Cover', reason: 'Print proof' }]
  };
  expect(validate(envelope('inbox.requestMaterial', question, role))).toBe(true);
  expect(validate(envelope('inbox.requestMaterial', { ...question, materials: [{ content: 'Cover' }] }, role))).toBe(false);
  const { materials: _materials, ...card } = question;
  expect(validate(envelope('inbox.ask', { ...card, requestKind: 'decision' }, role))).toBe(true);
  const origin = { itemId: 'item', messageId: 'response', causeKind: 'message', causeId: 'ask', recordId: 'original' };
  for (const reply of [{ kind: 'forward', invitee: role }, { kind: 'opinion', body: 'Use B' },
  { kind: 'decision', option: 'Print B' }, { kind: 'decision', body: 'Please combine them' }, { kind: 'answer', body: 'Attached' }]) {
    expect(validate({ ...envelope('inbox.reply', { ...origin, ...reply }), expectedVersion: 2 })).toBe(true);
  }
  expect(validate({ ...envelope('inbox.reply', { ...origin, kind: 'decision', invitee: role }), expectedVersion: 2 })).toBe(false);
  expect(getValidator('owner.json#/definitions/InboxItem')({
    ...business, kind: 'question', status: 'resolved', resolution: 'answered', visibility: 'business', itemId: 'item', createdAtMs: 1000,
    conversationId: 'press', sourceRole: role, sourceId: 'ask', body: question.body, options: question.options,
    responses: [{
      kind: 'decision', author: recipient, option: 'Print B', mail: { role, conversationId: 'press', messageId: 'response' },
      causeKind: 'message', causeId: 'ask', recordId: 'original', receipt: { commandId: 'cmd', commitSequence: 7 }
    }],
  })).toBe(true);
});

it('carries nested wait conditions, local calendar policies and a single overlapping-page protocol', () => {
  const wait = (condition: object) => validate(envelope('wakeups.wait', { waitId: 'wait', scope: business, condition }, role));
  const quorum = { kind: 'quorum', sources: ['editor', 'artist'], dedupeKey: 'sourceId', count: 2 };
  expect(wait({ kind: 'anyOf', conditions: [{ kind: 'allOf', conditions: [quorum] }, { kind: 'deadline', atMs: 42000 }] })).toBe(true);
  expect(wait({ ...quorum, sources: ['editor', 'editor'] })).toBe(false);
  expect(wait({ kind: 'deadline', conditions: [quorum] })).toBe(false);
  const rule = {
    ruleId: 'first', scope: business, localTime: '2026-11-01T01:30', timeZone: 'America/Los_Angeles',
    recurrence: 'FREQ=MONTHLY', overlap: 'both', gap: 'skip', missed: 'coalesce', prompt: 'Check proofs.'
  };
  expect(validate(envelope('wakeups.schedule', rule, role))).toBe(true);
  const source = { sourceId: 'books', scope: business, workspace, executable: '/opt/read-orders', argv: ['--page'], credentialRefs: ['orders'] };
  expect(validate(envelope('wakeups.subscribeSource', source, role))).toBe(true);
  expect(validate(envelope('wakeups.subscribeSource', { ...source, scope: { scope: 'company', companyId: 'studio' } }, role))).toBe(false);
  expect(validate({ ...envelope('wakeups.remove', { sourceId: 'books' }, role), expectedVersion: 3 })).toBe(true);
  const page = getValidator('#/definitions/SourcePage');
  expect(page({ events: [{ eventId: 'new', occurredAt: 7, payload: null }], nextCursor: { partition: [1, 3] } })).toBe(true);
  expect(page({ events: [], nextCursor: null })).toBe(true);
  expect(page({ events: [{ occurredAt: 7, payload: {} }], nextCursor: null })).toBe(false);
  expect(page({ events: [] })).toBe(false);
});
