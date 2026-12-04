import type { MessageAuthor, ReceiptRef } from '@rawdesk/contracts/base';
import type { AskParams, RequestMaterialParams } from '@rawdesk/contracts/collaboration';
import type { InboxItem, ItemResponse } from '@rawdesk/contracts/owner';
import type { MailboxRef } from '@rawdesk/contracts/work';

export const inboxItemRef = (id: string) => ({ domain: 'owner-inbox.item', id });

type Question = InboxItem<'wire'> & {
  kind: 'question' | 'decision' | 'material';
  origin: MailboxRef;
  recipient: MessageAuthor;
  version: number;
};

export function openQuestion(params: AskParams | RequestMaterialParams, origin: MailboxRef,
  scope: Pick<InboxItem<'wire'>, 'scope' | 'companyId' | 'businessId'>, receipt: ReceiptRef): Question {
  const { itemId, body, recipient, options, recordId } = params;
  return {
    ...scope, itemId, kind: 'materials' in params ? 'material' : params.requestKind ?? 'question',
    sourceRole: origin.role, sourceId: origin.messageId, conversationId: origin.conversationId,
    origin, recipient, body, status: 'open', version: 1, receipt,
    visibility: scope.scope === 'company' ? 'company' : 'business',
    ...(options !== undefined && { options }), ...(recordId !== undefined && { recordId }),
    ...('materials' in params && { materials: params.materials }),
  };
}

export function isQuestion(item: InboxItem<'wire'>): item is Question {
  return (item.kind === 'question' || item.kind === 'decision' || item.kind === 'material') &&
    !!item.origin && !!item.recipient && item.version !== undefined;
}

export function appendResponse(item: Question, response: ItemResponse): Question {
  const resolution = response.kind === 'withdraw' ? 'withdrawn'
    : response.kind === 'answer' || response.kind === 'decision' ? 'answered' : undefined;
  return {
    ...item, version: item.version + 1, responses: [...item.responses ?? [], response],
    ...(resolution && { status: 'resolved', resolution }),
  };
}
