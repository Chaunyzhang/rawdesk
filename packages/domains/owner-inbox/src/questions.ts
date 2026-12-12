import type { ExecutionScope, MessageAuthor, ReceiptRef } from '@rawdesk/contracts/base';
import type { AskParams, RequestMaterialParams } from '@rawdesk/contracts/collaboration';
import type { InboxItem, ItemResponse, ScopeGrant } from '@rawdesk/contracts/owner';
import type { MailboxRef } from '@rawdesk/contracts/work';

export const inboxItemRef = (id: string) => ({ domain: 'owner-inbox.item', id });

type Question = InboxItem & {
  kind: 'question' | 'decision' | 'material';
  origin: MailboxRef;
  recipient: MessageAuthor;
  version: number;
};

export function openQuestion(params: AskParams | RequestMaterialParams, origin: MailboxRef,
  scope: ExecutionScope, receipt: ReceiptRef): Question {
  const { itemId, body, recipient, options, recordId } = params;
  return {
    ...scope, itemId, kind: 'materials' in params ? 'material' : params.requestKind ?? 'question',
    sourceRole: origin.role, sourceId: origin.messageId, conversationId: origin.conversationId,
    origin, recipient, body, status: 'open', version: 1, receipt,
    visibility: scope.scope,
    ...(options !== undefined && { options }), ...(recordId !== undefined && { recordId }),
    ...('materials' in params && { materials: params.materials }),
  };
}

export function isQuestion(item: InboxItem): item is Question {
  return (item.kind === 'question' || item.kind === 'decision' || item.kind === 'material') &&
    !!item.origin && !!item.recipient && item.version !== undefined;
}

export function withdrawQuestion(item: Question, reason?: string): Question {
  return {
    ...item, version: item.version + 1, status: 'resolved', resolution: 'withdrawn',
    ...(item.questionState && { questionState: 'withdrawn' }),
    ...(reason && { withdrawalReason: reason }),
  };
}

export function appendResponse(item: Question, response: ItemResponse): Question {
  const responses = [...item.responses ?? [], response];
  if (response.kind === 'withdraw') return { ...withdrawQuestion(item, response.body), responses };
  const resolution = response.kind === 'answer' || response.kind === 'decision' ? 'answered' : undefined;
  return {
    ...item, version: item.version + 1, responses,
    ...(resolution && { status: 'resolved', resolution }),
    ...(resolution && item.questionState && { questionState: resolution }),
  };
}

// A grant decision is visible in the requesting chat, including a scheduled
// round with no originating message. Only a real mailbox origin accepts replies.
export function grantQuestion(grant: Omit<ScopeGrant, 'granted'>, itemId: string, source: MailboxRef, hasMessage: boolean,
  unavailable: boolean): InboxItem {
  const { role, conversationId, messageId } = source;
  const { deviceId, instanceId, worldId } = role;
  const resource = grant.resourceKind === 'browserIdentity' ? '浏览身份' : '凭据';
  const target = grant.execution;
  const scopeLabel = grant.scope === 'node' ? grant.scopeId! : '世界';
  return { itemId, kind: 'decision', scope: grant.scope, worldId: grant.worldId, ...(grant.scopeId !== undefined && { scopeId: grant.scopeId }),
    conversationId, sourceRole: role, sourceId: messageId, status: 'open', version: 1, visibility: grant.scope,
    body: `${scopeLabel} · ${target.deviceId}/${target.instanceId} · ${resource} ${grant.credentialRef}：${unavailable ? '已授权，凭据值不可用' : '请求本人授权'}`,
    ...(hasMessage && { origin: source, recipient: { deviceId, instanceId, worldId, kind: 'owner', subjectId: 'owner' },
      options: ['拒绝'] }) };
}
