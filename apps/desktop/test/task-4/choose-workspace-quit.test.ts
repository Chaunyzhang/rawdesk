import type { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CreateWorldRequest, CreatedOrganization } from '@rawdesk/contracts/base';
import type { DeskState, Outcome } from '../../src/preload/mail.js';

type Picked = { canceled: boolean, filePaths: string[] };

// A main-process stand-in: one app, the windows it opens, the IPC handlers and a folder dialog the test answers.
const fake = vi.hoisted(() => ({
  app: undefined as unknown as EventEmitter,
  windows: [] as EventEmitter[],
  handlers: new Map<string, (event: unknown) => Promise<Outcome<DeskState>>>(),
  answer: undefined as ((picked: Picked) => void) | undefined,
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  fake.app = Object.assign(new EventEmitter(), {
    setPath: () => undefined, requestSingleInstanceLock: () => true, quit: () => undefined,
    whenReady: async () => undefined,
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
    ipcMain: { handle: (channel: string, run: (event: unknown) => Promise<Outcome<DeskState>>) => fake.handlers.set(channel, run) },
    dialog: { showOpenDialog: () => new Promise<Picked>(resolve => { fake.answer = resolve; }) },
  };
});

const { mailChannels } = await import('../../src/preload/mail.js');
const { selectInstance, startShell, workspaceRootsFile } = await import('../../src/main/shell.js');
type LocalClient = import('../../src/main/shell.js').LocalClient;

const instance = { deviceId: 'mac-1', instanceId: 'quit-test' };
const company = { ...instance, worldId: 'company-1' };

async function startDesk() {
  const home = mkdtempSync(join(tmpdir(), 'rawdesk-desk-'));
  const root = join(home, 'Library/Application Support/RawDesk/instances', instance.instanceId);
  mkdirSync(root, { recursive: true });
  vi.stubEnv('HOME', home);
  const created: CreateWorldRequest[] = [];
  const client = {
    instance,
    command: async (request: CreateWorldRequest) => {
      created.push(request);
      const result: CreatedOrganization = { world: company, roles: [], version: 1, workspace: request.params.workspace };
      return { commandId: request.commandId, status: 'received', commitSequence: 1, result };
    },
    query: async () => ({ worlds: [] }),
  };
  const shell = startShell(async () => client as unknown as LocalClient, ['RawDesk', `--instance=${instance.instanceId}`, `--instance-root=${root}`])!;
  vi.unstubAllEnvs();
  await Promise.resolve();
  const window = fake.windows.at(-1) as EventEmitter & { webContents: unknown };
  const choose = () => fake.handlers.get(mailChannels.chooseWorkspace)!({ sender: window.webContents });
  return { roots: workspaceRootsFile(shell.instance.instanceRoot), created, window, choose };
}

// Measured on SIGTERM with the dialog open: before-quit, then the window's close, then the dialog resolves
// "not canceled" with its default folder, and only then the window is destroyed.
it('does not register the default folder when quitting ends the open dialog', async () => {
  const desk = await startDesk();
  const choosing = desk.choose();
  fake.app.emit('before-quit');
  desk.window.emit('close');
  fake.answer!({ canceled: false, filePaths: [tmpdir()] });
  await choosing;
  expect(existsSync(desk.roots)).toBe(false);
  expect(desk.created).toEqual([]);
});

it('registers the chosen folder and creates the company', async () => {
  const desk = await startDesk();
  const folder = mkdtempSync(join(tmpdir(), 'rawdesk-biz-'));
  const choosing = desk.choose();
  fake.answer!({ canceled: false, filePaths: [folder] });
  const outcome = await choosing;
  expect(outcome).toMatchObject({ ok: true, value: { company: { world: company }, workspacePath: realpathSync(folder) } });
  expect(desk.created).toHaveLength(1);
});

it('selects the native account root for prod and requires a directory override for a different HOME', () => {
  const home = mkdtempSync(join(tmpdir(), 'desktop-root-'));
  const account = userInfo().homedir;
  try {
    expect(selectInstance(['--instance=prod'], home, account).instanceRoot)
      .toBe(join(account, 'Library/Application Support/RawDesk/instances/prod'));
    expect(() => selectInstance(['--instance=dev'], home, account)).toThrow('INSTANCE_MISMATCH');
    const file = join(home, 'file');
    writeFileSync(file, '');
    expect(() => selectInstance(['--instance=dev', '--instance-root=' + file], home, account)).toThrow('INSTANCE_MISMATCH');
    expect(() => selectInstance(['--instance=dev', '--instance-root', home], home, account)).toThrow('INSTANCE_MISMATCH');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
