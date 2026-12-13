import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('keeps the real desk as the default even if a page advertises the old preview flag', async () => {
  const { theDesk, installPreviewDesk } = await import('../../src/ui/features/desk/desk.js');
  const { RealDesk } = await import('../../src/ui/features/desk/real.js');
  vi.spyOn(RealDesk.prototype as unknown as { start(): Promise<void> }, 'start').mockResolvedValue(undefined);
  vi.stubGlobal('window', { rawdeskPreview: true });
  const first = theDesk();
  expect(first).toBeInstanceOf(RealDesk);
  expect(first.world.organization.worlds).toEqual([]);
  expect(theDesk()).toBe(first);
  expect(() => installPreviewDesk(vi.fn())).toThrow('Desk already mounted');
});

it('creates the browser demo only on demand and keeps it through remounts', async () => {
  const { theDesk, installPreviewDesk } = await import('../../src/ui/features/desk/desk.js');
  const { LiveDesk } = await import('../../src/ui/features/desk/live.js');
  const create = vi.fn(() => new LiveDesk());
  installPreviewDesk(create);
  expect(create).not.toHaveBeenCalled();
  expect(theDesk()).toBeInstanceOf(LiveDesk);
  expect(theDesk()).toBe(theDesk());
  expect(create).toHaveBeenCalledTimes(1);
});

it('does not build a sample world when the preview opens its live page', async () => {
  const { worlds } = await import('../../src/ui/features/desk/fixtures.js');
  const { App } = await import('../../src/ui/app/App.js');
  const { Live } = await import('../../src/ui/app/Live.js');
  const typical = vi.spyOn(worlds, 'typical', 'get');
  expect(App({ screen: 'live' })?.type).toBe(Live);
  expect(typical).not.toHaveBeenCalled();
});
