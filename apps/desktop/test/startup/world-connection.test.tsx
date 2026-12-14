import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { createDiagnostics } from '@rawdesk/diagnostics/log';
import { localFailure } from '@rawdesk/device-transport/local';
import type { ConnectLocal, LocalClient } from '../../src/main/shell.js';
import * as diagnostics from '../../src/main/diagnostics.js';
import { startShell } from '../../src/main/shell.js';
import { createMailApi } from '../../src/preload/mail.js';
import { RealDesk, setupProps } from '../../src/ui/features/desk/index.js';
import { SetupPage } from '../../src/ui/pages/SetupPage.js';
import { Setup } from '../../src/ui/extensions/pro/root/ProApp.js';

const fixture = vi.hoisted(() => ({
  sender: { on() {}, setWindowOpenHandler() {} },
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  commands: [] as string[][],
}));
vi.mock('electron', () => ({
  app: { on() {}, setPath() {}, requestSingleInstanceLock: () => true, whenReady: async () => {} },
  powerMonitor: { on() {}, removeListener() {} },
  BrowserWindow: class { webContents = fixture.sender; on() {} once() {} async loadFile() {} },
  ipcMain: { handle: (channel: string, run: (...args: unknown[]) => Promise<unknown>) => fixture.handlers.set(channel, run) },
}));
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(),
  userInfo: () => ({ homedir: process.env.HOME }),
}));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile(file: string, args: string[], _options: unknown, done: (error: unknown) => void) {
    fixture.commands.push([file, ...args]);
    done(args[0] === 'print' ? { code: 113 } : null);
  },
}));
vi.mock('@rawdesk/device-transport/local', async original => ({
  ...await original<typeof import('@rawdesk/device-transport/local')>(),
  socketPath: () => '/tmp/rd-test/s.sock',
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fixture.commands.length = 0;
});

async function open(connect: ConnectLocal, prod = false) {
  vi.useFakeTimers();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dev-world-')));
  const instanceId = prod ? 'prod' : basename(root);
  const directory = prod ? join(root, 'Library/LaunchAgents') : root;
  mkdirSync(directory, { recursive: true });
  const plist = join(directory, `com.rawdesk.supervisor.${instanceId}.plist`);
  writeFileSync(plist, '');
  vi.stubEnv('HOME', root);
  const log = createDiagnostics({ component: 'desktop', root, launchId: 'test', build: 'test' });
  vi.spyOn(diagnostics, 'desktopDiagnostics').mockReturnValue(log);
  startShell(connect, ['RawDesk', `--instance=${instanceId}`, ...(prod ? [] : [`--instance-root=${root}`])]);
  await Promise.resolve();
  const rawdeskMail = createMailApi({
    invoke: (channel, ...args) => fixture.handlers.get(channel)!({ sender: fixture.sender }, ...args),
    on: () => undefined as never, removeListener: () => undefined as never,
  });
  vi.stubGlobal('window', { rawdeskMail });
  const desk = new RealDesk();
  const records = async () => {
    await log.flush();
    const dir = join(root, 'logs/ops/desktop');
    return readdirSync(dir).flatMap(file => readFileSync(join(dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
  };
  return { desk, records, plist, async [Symbol.asyncDispose]() { await log.flush(); rmSync(root, { recursive: true, force: true }); } };
}

it('reports an offline supervisor in both interfaces and retries the world read without reopening the window', async () => {
  let offline = true;
  await using session = await open(async ({ instanceId }) => {
    if (offline) throw localFailure('HOST_OFFLINE');
    return { instance: { instanceId }, query: async () => ({ worlds: [] }) } as unknown as LocalClient;
  });
  const { desk } = session;
  await vi.advanceTimersByTimeAsync(0);
  expect(desk.phase.kind).toBe('error');
  const props = setupProps(desk, 'error');
  expect(props.message).toBeTruthy();
  for (const Page of [SetupPage, Setup]) {
    const html = renderToStaticMarkup(<Page {...props} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain(props.message);
    expect(html.match(/<button/g)).toHaveLength(process.platform === 'darwin' ? 2 : 1);
  }
  offline = false;
  props.onRetry();
  expect(desk.phase.kind).toBe('loading');
  await vi.advanceTimersByTimeAsync(0);
  expect(desk.phase.kind).toBe('setup');
  expect(await session.records()).toEqual(expect.arrayContaining([
    expect.objectContaining({ at: '/tmp/rd-test/s.sock', result: 'waiting' }),
    expect.objectContaining({ at: '/tmp/rd-test/s.sock', result: 'failed', code: 'HOST_OFFLINE', durationMs: 0 }),
    expect.objectContaining({ result: 'retry' }),
    expect.objectContaining({ result: 'ready' }),
  ]));
});

it.each(['supervisor', 'engine'])('bounds a stalled %s and records its address and elapsed time', async stage => {
  let pending: AbortSignal | undefined;
  await using session = await open(async ({ instanceId }, _, signal) => {
    if (stage === 'supervisor') {
      pending = signal;
      return new Promise<never>(() => {});
    }
    return {
      instance: { instanceId },
      query(_request: unknown, readSignal: AbortSignal, onEngine: (address: string) => void) {
        pending = readSignal;
        onEngine('/tmp/rd-test/e-123.sock');
        return new Promise<never>(() => {});
      },
    } as unknown as LocalClient;
  });
  await vi.advanceTimersByTimeAsync(4999);
  expect(session.desk.phase.kind).toBe('loading');
  await vi.advanceTimersByTimeAsync(1);
  expect(session.desk.phase.kind).toBe('error');
  expect(pending?.aborted).toBe(true);
  expect(await session.records()).toContainEqual(expect.objectContaining({
    segment: stage, result: 'timeout', code: 'TIMEOUT', durationMs: 5000,
    at: stage === 'engine' ? '/tmp/rd-test/e-123.sock' : '/tmp/rd-test/s.sock',
  }));
});

it.runIf(process.platform === 'darwin')('bootstraps the selected development instance only on request, then reads the world', async () => {
  await using session = await open(async ({ instanceId }) => {
    if (!fixture.commands.length) throw localFailure('HOST_OFFLINE');
    return { instance: { instanceId }, query: async () => ({ worlds: [] }) } as unknown as LocalClient;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.commands).toEqual([]);
  setupProps(session.desk, 'error').onStart!();
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.commands.at(-1)).toEqual(['/bin/launchctl', 'bootstrap', `gui/${process.getuid!()}`, session.plist]);
  expect(session.desk.phase.kind).toBe('setup');
  expect(await session.records()).toContainEqual(expect.objectContaining({ result: 'start' }));
});

it.runIf(process.platform === 'darwin')('starts an installed production agent without re-registering or killing it', async () => {
  await using session = await open(async ({ instanceId }) => {
    if (!fixture.commands.length) throw localFailure('HOST_OFFLINE');
    return { instance: { instanceId }, query: async () => ({ worlds: [] }) } as unknown as LocalClient;
  }, true);
  await vi.advanceTimersByTimeAsync(0);
  setupProps(session.desk, 'error').onStart!();
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.commands).toEqual([['/bin/launchctl', 'kickstart', `gui/${process.getuid!()}/com.rawdesk.supervisor.prod`]]);
  expect(session.desk.phase.kind).toBe('setup');
});
