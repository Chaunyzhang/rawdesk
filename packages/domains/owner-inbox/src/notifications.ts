import type { MessageAuthor } from '@rawdesk/contracts/base';
import type { NotificationEvents, NotificationIntent, NotificationSettings, NotificationStatus } from '@rawdesk/contracts/collaboration';
import type { InboxItem } from '@rawdesk/contracts/owner';

type Ref = { domain: string; id: string };
type Reader = {
  world: { worldId: string };
  readRow(ref: Ref): { version: number; value: Record<string, unknown> } | undefined;
};
export type FullNotificationSettings = Required<NotificationSettings>;
type Event = keyof NotificationStatus['kinds'];

function targetKey({ deviceId, instanceId, worldId, kind, subjectId }: MessageAuthor) {
  return [deviceId, instanceId, worldId, kind, subjectId];
}

export const notificationSettingsRef = (worldId: string) => ({ domain: 'notifications.settings', id: worldId });

// What the owner has to act on and what went wrong notify from the start; the rest waits until the owner turns it on.
export const defaultNotificationSettings: FullNotificationSettings = {
  enabled: true, sound: false, events: { ownerAction: true, done: false, problems: true, system: false }, mutedRoles: [],
};

// The inbox item kinds behind each event. Kinds left out, such as organization.changed, never notify.
// done has no inbox kinds: deliveries and RAW replies are found in conversations.
export const notificationKinds: NotificationStatus['kinds'] = {
  ownerAction: ['approval', 'material', 'question', 'decision', 'execution.formPending', 'execution.permissionPending'],
  problems: ['execution.VENDOR_ERROR', 'execution.ACCOUNT_LOGIN_REQUIRED', 'execution.ACCOUNT_QUOTA_EXHAUSTED',
    'execution.accountMissing', 'execution.invalidReport', 'execution.unsent', 'execution.processStopFailed', 'budget.alert'],
  system: ['execution.accountSwitched', 'runtime.failed', 'runtime.buildFailed'],
};

export function notificationEvent(kind: string): Event | undefined {
  return (Object.keys(notificationKinds) as Event[]).find(event => notificationKinds[event].includes(kind));
}

// Settings saved before events and mutedRoles existed, or a change that leaves them out, keep the rest as they are.
export function fullSettings(settings: NotificationSettings, base = defaultNotificationSettings): FullNotificationSettings {
  return { enabled: settings.enabled, sound: settings.sound, events: { ...(settings.events ?? base.events) },
    mutedRoles: [...new Set(settings.mutedRoles ?? base.mutedRoles)].sort() };
}

export function notificationStatus(tx: Reader): NotificationStatus & { settings: FullNotificationSettings } {
  const row = tx.readRow(notificationSettingsRef(tx.world.worldId));
  return { settings: fullSettings(row ? row.value as NotificationSettings : defaultNotificationSettings),
    version: row?.version ?? 0, kinds: notificationKinds };
}

// Whether an item of this kind from this role notifies. A muted role's items still reach the inbox.
export function notifies(settings: FullNotificationSettings, kind: string, roleId: string) {
  const event = notificationEvent(kind);
  return (settings.enabled || settings.sound) && event !== undefined && settings.events[event] && !settings.mutedRoles.includes(roleId);
}

export function sameNotificationSettings(a: FullNotificationSettings, b: FullNotificationSettings) {
  return a.enabled === b.enabled && a.sound === b.sound && a.mutedRoles.length === b.mutedRoles.length && a.mutedRoles.every((id, i) => id === b.mutedRoles[i]) &&
    (Object.keys(b.events) as (keyof NotificationEvents)[]).every(event => a.events[event] === b.events[event]);
}

export function configureNotifications(tx: Reader, change: NotificationSettings) {
  const ref = notificationSettingsRef(tx.world.worldId);
  const previous = notificationStatus(tx);
  const settings = fullSettings(change, previous.settings);
  if (sameNotificationSettings(settings, previous.settings)) return { result: previous, rows: [] };
  const version = previous.version + 1;
  return { result: { ...previous, version, settings }, rows: [{ ref, expectedVersion: previous.version, next: { version, value: settings } }] };
}

export function registerNotification(tx: Reader, item: InboxItem, itemVersion: number, target: MessageAuthor) {
  const { settings } = notificationStatus(tx);
  if (!notifies(settings, item.kind, item.sourceRole.roleId)) return [];
  const { itemId, conversationId, sourceRole } = item;
  const ref = { domain: 'notifications.intent', id: JSON.stringify([itemId, itemVersion, ...targetKey(target)]) };
  if (tx.readRow(ref)) return [];
  const value: NotificationIntent = { itemId, itemVersion, target, conversationId, sourceRole };
  return [{ ref, expectedVersion: 0, next: { version: 1, value } }];
}
