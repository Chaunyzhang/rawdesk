import { shell as system } from 'electron';
import { linkChannels } from '../preload/links.js';
import type { Shell } from './shell.js';

// Links in agent replies open in the owner's default browser. Only plain http(s) addresses pass:
// no other schemes (file:, javascript:, custom app handlers), no embedded credentials, no oversized input.
export function externalUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username || url.password) return undefined;
  return url.href;
}

export function mountLinks(shell: Pick<Shell, 'handle'>, open: (url: string) => Promise<void> = url => system.openExternal(url)): void {
  shell.handle(linkChannels.open, async (_, raw: unknown) => {
    const url = externalUrl(raw);
    if (!url) return false;
    await open(url);
    return true;
  });
}
