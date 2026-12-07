import type { MessageAuthor } from '@rawdesk/contracts/base';
import type { NotificationIntent, NotificationSettings, NotificationStatus } from '@rawdesk/contracts/collaboration';
import type { InboxItem } from '@rawdesk/contracts/owner';

type Ref = { domain: string; id: string };
type Reader = {
  company: { companyId: string };
  readRow(ref: Ref): { version: number; value: Record<string, unknown> } | undefined;
};

function targetKey({ deviceId, instanceId, companyId, kind, subjectId }: MessageAuthor) {
  return [deviceId, instanceId, companyId, kind, subjectId];
}

export const notificationSettingsRef = (companyId: string) => ({ domain: 'notifications.settings', id: companyId });

export function notificationStatus(tx: Reader): NotificationStatus {
  const row = tx.readRow(notificationSettingsRef(tx.company.companyId));
  return row ? { settings: row.value as NotificationSettings, version: row.version }
    : { settings: { enabled: false, sound: false }, version: 0 };
}

export function configureNotifications(tx: Reader, settings: NotificationSettings) {
  const ref = notificationSettingsRef(tx.company.companyId);
  const previous = notificationStatus(tx);
  if (settings.enabled === previous.settings.enabled && settings.sound === previous.settings.sound) {
    return { result: previous, rows: [] };
  }
  const version = previous.version + 1;
  return { result: { version, settings }, rows: [{ ref, expectedVersion: previous.version, next: { version, value: settings } }] };
}

export function registerNotification(tx: Reader, item: InboxItem<'wire'>, itemVersion: number, target: MessageAuthor) {
  const { settings } = notificationStatus(tx);
  if (!settings.enabled && !settings.sound) return [];
  const { itemId, conversationId, sourceRole } = item;
  const ref = { domain: 'notifications.intent', id: JSON.stringify([itemId, itemVersion, ...targetKey(target)]) };
  if (tx.readRow(ref)) return [];
  const value: NotificationIntent = { itemId, itemVersion, target, conversationId, sourceRole };
  return [{ ref, expectedVersion: 0, next: { version: 1, value } }];
}
