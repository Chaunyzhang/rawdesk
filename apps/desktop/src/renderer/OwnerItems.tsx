import { useEffect, useState, type ReactNode } from 'react';
import type { CommandError, CompanyAddress, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { Outcome } from '../preload/mail.js';
import type { OwnerApi } from '../preload/owner.js';
import { errorMessage, type Locale } from './errors.js';
import { roleName } from './names.js';

const words = {
  zh: {
    inbox: '找老板的事', empty: '现在没有找老板的事。', open: '待处理', resolved: '已处理', item: '事项号', from: '来自',
    conversation: '对话', ownerChat: '和老板的对话', openSource: '打开原聊天', openInbox: '在收件箱查看', retry: '重新读取', loading: '正在读取…',
  },
  en: {
    inbox: 'Owner items', empty: 'Nothing needs you right now.', open: 'Open', resolved: 'Resolved', item: 'Item', from: 'From',
    conversation: 'Conversation', ownerChat: 'Chat with the owner', openSource: 'Open the original chat', openInbox: 'View in inbox', retry: 'Read again', loading: 'Loading…',
  },
};

const kindText: Record<string, Record<Locale, string>> = {
  'budget.alert': { zh: '预算提醒', en: 'Budget alert' },
  approval: { zh: '审批', en: 'Approval' },
};

export const kindLabel = (kind: string, locale: Locale) => kindText[kind]?.[locale] ?? kind;

// Where the same item lives in its source chat.
export interface ItemSource {
  itemId: string;
  role: RoleAddress;
  conversationId: string;
}

export const sourceOf = (item: InboxItem): ItemSource =>
  ({ itemId: item.itemId, role: item.sourceRole, conversationId: item.conversationId });

const sameRole = (a: RoleAddress, b: RoleAddress) =>
  a.companyId === b.companyId && a.deviceId === b.deviceId && a.instanceId === b.instanceId && a.roleId === b.roleId;

// The items a role's chat shows: those it raised, optionally narrowed to one conversation.
export const itemsInChat = (items: readonly InboxItem[], role: RoleAddress, conversationId?: string) =>
  items.filter(item => sameRole(item.sourceRole, role) && (conversationId === undefined || item.conversationId === conversationId));


// One item as both places show it. Another kind of card (an approval) can replace the body.
export function ItemCard({ item, roles, locale, focused, card, action }: {
  item: InboxItem; roles: readonly RoleSummary[]; locale: Locale; focused?: boolean | undefined;
  card?: ReactNode; action?: ReactNode;
}) {
  const text = words[locale];
  return (
    <article aria-current={focused ? 'true' : undefined} data-item-id={item.itemId}>
      <header>
        <strong>{kindLabel(item.kind, locale)}</strong> · {item.status === 'open' ? text.open : text.resolved}
        {' · '}{text.from} {roleName(roles, item.sourceRole)} · {
          // The owner chat's id is made of the role id; it is named instead.
          item.conversationId === `owner/${item.sourceRole.roleId}` ? text.ownerChat : `${text.conversation} ${item.conversationId}`}
      </header>
      {card ?? <p style={{ whiteSpace: 'pre-wrap' }}>{item.body}</p>}
      <small>{text.item} {item.itemId}</small>
      {action}
    </article>
  );
}

export interface InboxBodyProps {
  items: readonly InboxItem[];
  roles: readonly RoleSummary[];
  locale: Locale;
  focusItemId?: string | undefined;
  onOpenSource(source: ItemSource): void;
  // Returns the card for item kinds that have their own view, such as approvals. The card calls onChanged
  // when it changed an item, and the list reads its items again.
  cardFor?(item: InboxItem, onChanged: () => void): ReactNode | undefined;
  onChanged?(): void;
}

// The unified inbox. Each item opens the chat it came from with the same item id.
export function OwnerItemsBody({ items, roles, locale, focusItemId, onOpenSource, cardFor, onChanged }: InboxBodyProps) {
  const text = words[locale];
  return (
    <section aria-label={text.inbox}>
      <h2>{text.inbox}</h2>
      {items.length === 0 ? <p>{text.empty}</p> : (
        <ol>
          {items.map(item => (
            <li key={item.itemId}>
              <ItemCard
                item={item} roles={roles} locale={locale} focused={item.itemId === focusItemId}
                card={cardFor?.(item, () => onChanged?.())}
                action={<button type="button" onClick={() => onOpenSource(sourceOf(item))}>{text.openSource}</button>}
              />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export interface ChatItemsBodyProps {
  items: readonly InboxItem[];
  roles: readonly RoleSummary[];
  locale: Locale;
  focusItemId?: string | undefined;
  onOpenInbox(itemId: string): void;
  cardFor?(item: InboxItem, onChanged: () => void): ReactNode | undefined;
  onChanged?(): void;
}

// The same items inside the source chat. Each opens the inbox at the same item id.
export function ChatItemsBody({ items, roles, locale, focusItemId, onOpenInbox, cardFor, onChanged }: ChatItemsBodyProps) {
  const text = words[locale];
  if (items.length === 0) return null;
  return (
    <ol aria-label={text.inbox}>
      {items.map(item => (
        <li key={item.itemId}>
          <ItemCard
            item={item} roles={roles} locale={locale} focused={item.itemId === focusItemId}
            card={cardFor?.(item, () => onChanged?.())}
            action={<button type="button" onClick={() => onOpenInbox(item.itemId)}>{text.openInbox}</button>}
          />
        </li>
      ))}
    </ol>
  );
}

// Reads every page. A focused item missing from the list (resolved meanwhile, say) is read by its id.
export async function loadItems(
  api: Pick<OwnerApi, 'inboxList' | 'inboxRead'>, company: CompanyAddress, businessId?: string, focusItemId?: string,
): Promise<Outcome<InboxItem[]>> {
  const byId = new Map<string, InboxItem>();
  let cursor: string | undefined;
  do {
    const page = await api.inboxList(company, {
      ...(businessId === undefined ? {} : { businessId }), ...(cursor === undefined ? {} : { cursor }),
    });
    if (!page.ok) return page;
    for (const item of page.value.items) byId.set(item.itemId, item);
    cursor = page.value.position.nextCursor;
  } while (cursor !== undefined);
  if (focusItemId !== undefined && !byId.has(focusItemId)) {
    const focused = await api.inboxRead(company, focusItemId);
    if (focused.ok) byId.set(focused.value.itemId, focused.value);
  }
  return { ok: true, value: [...byId.values()] };
}

function useItems(api: OwnerApi, company: CompanyAddress, businessId: string | undefined, focusItemId: string | undefined) {
  const [items, setItems] = useState<InboxItem[]>();
  const [error, setError] = useState<CommandError>();
  const [reads, setReads] = useState(0);
  const { companyId, deviceId, instanceId } = company;

  // Another company or business starts empty. Reading again keeps the list on screen until it returns.
  useEffect(() => {
    setItems(undefined);
    setError(undefined);
  }, [companyId, deviceId, instanceId, businessId]);

  useEffect(() => {
    let current = true;
    void loadItems(api, { companyId, deviceId, instanceId }, businessId, focusItemId).then(outcome => {
      if (!current) return;
      if (outcome.ok) setItems(outcome.value);
      setError(outcome.ok ? undefined : outcome.error);
    });
    return () => {
      current = false;
    };
  }, [api, companyId, deviceId, instanceId, businessId, focusItemId, reads]);

  return { items, error, reload: () => setReads(count => count + 1) };
}

export function OwnerItems({ api, company, businessId, roles, locale, focusItemId, onOpenSource, cardFor }: {
  api: OwnerApi; company: CompanyAddress; businessId?: string | undefined;
} & Omit<InboxBodyProps, 'items' | 'onChanged'>) {
  const text = words[locale];
  const { items, error, reload } = useItems(api, company, businessId, focusItemId);
  return (
    <div>
      {error && <p role="alert">{errorMessage(error, locale)} <button type="button" onClick={reload}>{text.retry}</button></p>}
      {items ? (
        <OwnerItemsBody
          items={items} roles={roles} locale={locale} focusItemId={focusItemId} onOpenSource={onOpenSource}
          onChanged={reload} {...(cardFor ? { cardFor } : {})}
        />
      ) : !error && <p>{text.loading}</p>}
    </div>
  );
}

export function ChatItems({ api, role, conversationId, roles, locale, focusItemId, onOpenInbox, cardFor }: {
  api: OwnerApi; role: RoleAddress; conversationId?: string | undefined;
} & Omit<ChatItemsBodyProps, 'items' | 'onChanged'>) {
  const text = words[locale];
  const company = { companyId: role.companyId, deviceId: role.deviceId, instanceId: role.instanceId };
  const { items, error, reload } = useItems(api, company, undefined, focusItemId);
  return (
    <div>
      {error && <p role="alert">{errorMessage(error, locale)} <button type="button" onClick={reload}>{text.retry}</button></p>}
      {items && (
        <ChatItemsBody
          items={itemsInChat(items, role, conversationId)} roles={roles} locale={locale} focusItemId={focusItemId}
          onOpenInbox={onOpenInbox} onChanged={reload} {...(cardFor ? { cardFor } : {})}
        />
      )}
    </div>
  );
}
