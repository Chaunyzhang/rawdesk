import { expect, it } from 'vitest';
import { configureNotifications, defaultNotificationSettings, notificationEvent, notificationStatus, notifies } from '../../src/notifications.js';

const world = { worldId: 'studio' };
const reader = (value?: Record<string, unknown>) => ({ world, readRow: () => value && { version: 3, value } });

it('sorts inbox kinds into events, and leaves organization notices out', () => {
  expect(['question', 'material', 'execution.permissionPending', 'budget.alert', 'execution.ACCOUNT_QUOTA_EXHAUSTED',
    'execution.accountMissing', 'runtime.buildFailed', 'organization.changed'].map(kind => notificationEvent(kind) ?? null))
    .toEqual(['ownerAction', 'ownerAction', 'ownerAction', 'problems', 'problems', 'problems', 'system', null]);
});

it('notifies only of events that are on, from roles that are not muted, and only while notifications or sound are on', () => {
  const settings = defaultNotificationSettings;
  expect(['question', 'budget.alert', 'runtime.failed', 'organization.changed'].map(kind => notifies(settings, kind, 'editor')))
    .toEqual([true, true, false, false]);
  expect(notifies({ ...settings, events: { ...settings.events, system: true } }, 'runtime.failed', 'editor')).toBe(true);
  expect(notifies({ ...settings, events: { ...settings.events, problems: false } }, 'budget.alert', 'editor')).toBe(false);
  expect(notifies({ ...settings, mutedRoles: ['editor'] }, 'question', 'editor')).toBe(false);
  expect(notifies({ ...settings, mutedRoles: ['editor'] }, 'question', 'lead')).toBe(true);
  expect(notifies({ ...settings, enabled: false, sound: false }, 'question', 'editor')).toBe(false);
  expect(notifies({ ...settings, enabled: false, sound: true }, 'question', 'editor')).toBe(true);
});

it('fills events and muted roles of an older saved setting with the defaults', () => {
  expect(notificationStatus(reader({ enabled: false, sound: true }))).toMatchObject({ version: 3,
    settings: { enabled: false, sound: true, events: defaultNotificationSettings.events, mutedRoles: [] } });
});

it('keeps events and muted roles a change leaves out, and sorts and dedupes muted roles', () => {
  const saved = reader({ ...defaultNotificationSettings, events: { ...defaultNotificationSettings.events, done: true }, mutedRoles: ['lead'] });
  expect(configureNotifications(saved, { enabled: true, sound: true })).toMatchObject({
    result: { version: 4, settings: { sound: true, events: { done: true }, mutedRoles: ['lead'] } } });
  expect(configureNotifications(saved, { enabled: true, sound: false, mutedRoles: ['writer', 'editor', 'writer'] }).rows)
    .toMatchObject([{ expectedVersion: 3, next: { version: 4, value: { mutedRoles: ['editor', 'writer'] } } }]);
  expect(configureNotifications(saved, { enabled: true, sound: false })).toMatchObject({ result: { version: 3 }, rows: [] });
});
