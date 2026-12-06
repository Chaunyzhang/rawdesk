import { expect, it, vi } from 'vitest';
import { linkChannels } from '../../src/preload/links.js';

vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));
const { externalUrl, mountLinks } = await import('../../src/main/links.js');

it('passes only plain http(s) addresses', () => {
  expect(externalUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
  expect(externalUrl('http://example.com')).toBe('http://example.com/');
  for (const bad of [
    'file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@b.c', 'vscode://open', 'smb://host/share',
    'https://user:pass@example.com', '/relative', 'not a url', '', 42, undefined, `https://e.com/${'a'.repeat(2048)}`,
  ]) expect(externalUrl(bad)).toBeUndefined();
});

it('opens allowed links and refuses the rest without opening anything', async () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const opened: string[] = [];
  mountLinks({ handle: (channel, run) => { handlers.set(channel, run as never); } }, async url => { opened.push(url); });
  const open = handlers.get(linkChannels.open)!;
  await expect(open({}, 'https://example.com')).resolves.toBe(true);
  await expect(open({}, 'file:///Users')).resolves.toBe(false);
  expect(opened).toEqual(['https://example.com/']);
});
