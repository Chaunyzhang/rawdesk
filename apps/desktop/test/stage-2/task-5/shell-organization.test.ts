import type { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

type Picked = { canceled: boolean; filePaths: string[] };

// A main-process stand-in: one app, its window, the IPC handlers and a folder dialog the test answers.
const fake = vi.hoisted(() => ({
  app: undefined as unknown as EventEmitter,
  windows: [] as EventEmitter[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  answer: undefined as ((picked: Picked) => void) | undefined,
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  fake.app = Object.assign(new EventEmitter(), {
    setPath: () => undefined, requestSingleInstanceLock: () => true, quit: () => undefined, whenReady: async () => undefined,
  });
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: () => undefined });
    constructor() {
      super();
      fake.windows.push(this);
    }
    loadFile = async () => undefined;
  }
  return {
    app: fake.app, powerMonitor: new EventEmitter(), BrowserWindow,
    ipcMain: { handle: (channel: string, run: (event: unknown, ...args: unknown[]) => Promise<unknown>) => fake.handlers.set(channel, run) },
    dialog: { showOpenDialog: () => new Promise<Picked>(resolve => { fake.answer = resolve; }) },
  };
});

const { organizationChannels, startShell, workspaceRootsFile } = await import('../../../src/main/shell.js');
type LocalClient = import('../../../src/main/shell.js').LocalClient;

// The device id comes from the handshake, not from the window or the folder.
const instance = { deviceId: 'mac-handshake', instanceId: 'task5-shell' };
const company = { ...instance, worldId: 'company-1' };
const conflict = { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location: 'organization', correlationId: 'c-1' };
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startDesk(answer: (request: { method: string }) => Promise<unknown>, subscribe?: () => unknown) {
  const home = mkdtempSync(join(tmpdir(), 'rawdesk-task5-'));
  scratch.push(home);
  const root = join(home, 'Library/Application Support/RawDesk/instances', instance.instanceId);
  mkdirSync(root, { recursive: true });
  vi.stubEnv('HOME', home);
  const requests: unknown[] = [];
  const client = {
    instance, subscribe,
    command: async (request: { method: string }) => { requests.push(request); return answer(request); },
    query: async (request: { method: string }) => { requests.push(request); return answer(request); },
  };
  const shell = startShell(async () => client as unknown as LocalClient, ['RawDesk', `--instance=${instance.instanceId}`, `--instance-root=${root}`])!;
  vi.unstubAllEnvs();
  await Promise.resolve();
  const window = fake.windows.at(-1) as EventEmitter & { webContents: unknown };
  const call = (channel: string, ...args: unknown[]) => fake.handlers.get(channel)!({ sender: window.webContents }, ...args);
  return { home, roots: workspaceRootsFile(shell.instance.instanceRoot), requests, window, call };
}

it('registers only a folder the owner picked, under the handshake device id', async () => {
  const desk = await startDesk(async () => ({}));
  const folder = mkdtempSync(join(desk.home, 'business-'));

  const cancelled = desk.call(organizationChannels.chooseFolder);
  fake.answer!({ canceled: true, filePaths: [] });
  expect(await cancelled).toEqual({ ok: true, value: undefined });
  expect(existsSync(desk.roots)).toBe(false);

  const picked = desk.call(organizationChannels.chooseFolder);
  fake.answer!({ canceled: false, filePaths: [folder] });
  const outcome = await picked as { ok: true; value: { ownerDeviceId: string; rootId: string; localPath: string } };
  expect(outcome.value).toMatchObject({ ownerDeviceId: 'mac-handshake', localPath: realpathSync(folder) });
  expect(JSON.parse(readFileSync(desk.roots, 'utf8'))).toEqual([outcome.value]);
  expect(await desk.call(organizationChannels.folders)).toEqual([outcome.value]);

  // The same folder keeps its root id, so a resent change names the same root.
  const again = desk.call(organizationChannels.chooseFolder);
  fake.answer!({ canceled: false, filePaths: [folder] });
  expect(await again).toEqual(outcome);

  // Quitting closes the window first; the dialog then answers with its default folder, which is no choice.
  const quitting = desk.call(organizationChannels.chooseFolder);
  desk.window.emit('close');
  fake.answer!({ canceled: false, filePaths: [mkdtempSync(join(desk.home, 'default-'))] });
  expect(await quitting).toEqual({ ok: true, value: undefined });
  expect(JSON.parse(readFileSync(desk.roots, 'utf8'))).toHaveLength(1);
  expect(desk.requests).toEqual([]);
});

it('only returns a watermark for an opened world on the connected instance', async () => {
  const current = { world: company, commitSequence: 8 };
  const status = { engineLaunchId: 'launch-2', instance, worlds: [
    { world: { ...company, worldId: 'other' }, commitSequence: 34 }, current,
  ] };
  const desk = await startDesk(async request =>
    request.method === 'runtime.status' ? status : { worlds: [{ world: company, roles: [] }] });
  expect(await desk.call('runtime:watermark', company.worldId)).toMatchObject({ ok: false });
  expect(desk.requests).toHaveLength(0);
  await desk.call('mail:current');
  expect(await desk.call('runtime:watermark', 'other')).toMatchObject({ ok: false });
  expect(await desk.call('runtime:watermark', company.worldId)).toEqual({
    ok: true, value: { engineLaunchId: 'launch-2', commitSequence: 8 },
  });
  expect(desk.requests[1]).toMatchObject({ method: 'runtime.status', target: instance, params: {} });
  current.world = { ...company, deviceId: 'other' };
  expect(await desk.call('runtime:watermark', company.worldId)).toMatchObject({
    ok: false, error: { code: 'INSTANCE_MISMATCH' },
  });
});

it('sends organization and Skill operations with the renderer command id and keeps it on failure', async () => {
  const answers: (() => Promise<unknown>)[] = [
    async () => ({ commandId: 'cmd-1', status: 'applied', commitSequence: 3, result: { version: 5 } }),
    async () => { throw { error: conflict }; },
    async () => { throw new Error('socket closed'); },
    async () => ({ revisions: [], position: {} }),
  ];
  const desk = await startDesk(() => answers.shift()!());
  const update = {
    method: 'organization.update', target: company, expectedVersion: 4,
    params: { subject: { kind: 'node', id: 'biz-a' }, changes: { responsibility: 'x' } },
  };
  expect(await desk.call(organizationChannels.command, { ...update, commandId: 'cmd-1' }))
    .toEqual({ commandId: 'cmd-1', status: 'applied', commitSequence: 3, result: { version: 5 } });
  expect(desk.requests[0]).toEqual({ protocolMajor: 1, commandId: 'cmd-1', ...update });

  const install = { method: 'extensions.installSkill', target: company, params: { source: { ownerDeviceId: 'mac-handshake', rootId: 'r', relativePath: '.' } } };
  expect(await desk.call(organizationChannels.command, { ...install, commandId: 'cmd-2' }))
    .toEqual({ commandId: 'cmd-2', status: 'failed', error: conflict });
  // A lost connection leaves the outcome unknown under the same id.
  expect(await desk.call(organizationChannels.command, { ...install, commandId: 'cmd-2' }))
    .toMatchObject({ commandId: 'cmd-2', status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand' } });

  const list = { method: 'revisions.list', target: company, params: { subject: { kind: 'role', id: 'ceo' } } };
  expect(await desk.call(organizationChannels.query, list)).toEqual({ ok: true, value: { revisions: [], position: {} } });
  expect(desk.requests[3]).toMatchObject({ protocolMajor: 1, ...list });

  // Other groups, the wrong kind and a command without its own id never reach the engine.
  expect(await desk.call(organizationChannels.command, { method: 'conversation.send', target: company, params: {}, commandId: 'cmd-3' }))
    .toMatchObject({ commandId: 'cmd-3', status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(await desk.call(organizationChannels.query, update)).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
  expect(await desk.call(organizationChannels.command, update)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  // Inherited names are not operations.
  expect(await desk.call(organizationChannels.query, { ...list, method: 'toString' })).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
  expect(await desk.call(organizationChannels.command, { ...update, method: '__proto__', commandId: 'cmd-4' }))
    .toMatchObject({ commandId: 'cmd-4', status: 'failed', error: { code: 'ACCESS_DENIED' } });
  // A company is created only from the folder the owner picks; here create must name a company.
  const member = { kind: 'role', id: 'qa', displayName: '测试', executionScope: { scope: 'world', worldId: 'company-1' } };
  for (const target of [instance, { ...instance, worldId: '' }, null]) {
    expect(await desk.call(organizationChannels.command, { method: 'organization.create', target, params: member, expectedVersion: 0, commandId: 'cmd-5' }))
      .toMatchObject({ commandId: 'cmd-5', status: 'failed', error: { code: 'ACCESS_DENIED' } });
  }
  expect(desk.requests).toHaveLength(4);
  answers.push(async () => ({ commandId: 'cmd-6', status: 'applied', commitSequence: 4, result: { kind: 'role', id: 'qa', version: 1 } }));
  await desk.call(organizationChannels.command, { method: 'organization.create', target: company, params: member, expectedVersion: 0, commandId: 'cmd-6' });
  expect(desk.requests[4]).toEqual({
    protocolMajor: 1, commandId: 'cmd-6', method: 'organization.create', target: company, params: member, expectedVersion: 0,
  });
});

it('restricts world feeds to opened worlds and invalidates the iterator on OS resume', async () => {
  const pending = Promise.withResolvers<IteratorResult<unknown>>();
  const finish = vi.fn(() => { pending.resolve({ done: true, value: undefined }); });
  const subscribe = vi.fn(() => ({ [Symbol.asyncIterator]: () => ({ next: () => pending.promise, return: finish }) }));
  const desk = await startDesk(async () => ({ worlds: [{ world: company, roles: [] }] }), subscribe);
  const send = vi.fn();
  Object.assign(desk.window.webContents as object, { send, isDestroyed: () => false });
  await desk.call('mail:current');
  await desk.call('runtime:follow', 'wrong', 'other');
  expect(subscribe).not.toHaveBeenCalled();
  await desk.call('runtime:follow', 'live', company.worldId);
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
  const { powerMonitor } = await import('electron');
  powerMonitor.emit('resume');
  expect(finish).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith('runtime:closed', 'live');
  desk.window.emit('closed');
  expect(finish).toHaveBeenCalledOnce();
});
