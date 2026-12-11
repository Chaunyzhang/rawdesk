import { BrowserWindow, Notification, shell as system } from 'electron';
import { notifyChannels, type NotifyInfo, type NotifyRequest, type NotifyResult } from '../preload/notify.js';
import type { Shell } from './shell.js';

// Fixed addresses only: the renderer cannot choose what is opened.
const settingsPages: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
  win32: 'ms-settings:notifications',
};

// No answer from the system within this time counts as refused, so the desk shows its own card.
const answerMs = 3000;

const text = (raw: unknown, max: number) => (typeof raw === 'string' && raw.trim() ? raw.slice(0, max) : undefined);

export function notifyRequest(raw: unknown): NotifyRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const tag = text(r['tag'], 256);
  const title = text(r['title'], 256);
  const body = typeof r['body'] === 'string' ? r['body'].slice(0, 1024) : '';
  if (!tag || !title) return undefined;
  return { tag, title, body, sound: r['sound'] === true };
}

// Shown notifications stay referenced until they close, so their click handlers are not collected.
const live = new Set<Notification>();

export function mountNotify(shell: Pick<Shell, 'handle'>): void {
  shell.handle(notifyChannels.info, (): NotifyInfo => ({ supported: Notification.isSupported(), settings: !!settingsPages[process.platform] }));

  shell.handle(notifyChannels.openSettings, async () => {
    const page = settingsPages[process.platform];
    if (!page) return false;
    await system.openExternal(page);
    return true;
  });

  shell.handle(notifyChannels.show, (event, raw: unknown) =>
    new Promise<NotifyResult>(resolve => {
      const request = notifyRequest(raw);
      if (!request) return resolve('invalid');
      if (!Notification.isSupported()) return resolve('unsupported');
      let settled = false;
      const settle = (result: NotifyResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const note = new Notification({ title: request.title, body: request.body, silent: !request.sound });
      live.add(note);
      note.on('show', () => settle('shown'));
      note.on('failed', () => {
        live.delete(note);
        settle('failed');
      });
      note.on('close', () => live.delete(note));
      note.on('click', () => {
        live.delete(note);
        const window = BrowserWindow.fromWebContents(event.sender);
        if (window?.isMinimized()) window.restore();
        window?.show();
        window?.focus();
        if (!event.sender.isDestroyed()) event.sender.send(notifyChannels.click, request.tag);
      });
      const timer = setTimeout(() => settle('failed'), answerMs);
      note.show();
    }),
  );
}
