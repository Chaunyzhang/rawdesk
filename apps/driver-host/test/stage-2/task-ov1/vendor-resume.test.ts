import { Duplex } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { device, header, setup } from '../task-7/fixtures.js';
import { HostedSessions } from '../../../src/sessions.js';
import { vendorSession, type VendorBoot } from '../../../src/vendor-session.js';

vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), createConnection() {
  const socket = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  queueMicrotask(() => socket.emit('connect'));
  return socket;
} }));
vi.mock('../../../src/vendor-adapter.js', () => ({
  vendorAdapter: (_driver: string, port: { milestone(step: object): Promise<void> }) => ({
    async initialize() {
      await port.milestone({ phase: 'initialized', sourceRef: 'init' });
      await port.milestone({ phase: 'sessionReady', vendorSessionId: 'v', sourceRef: 'resume-ack' });
      return { sessionId: 'v', sourceRef: 'resume-ack' };
    }, fail() {},
  }),
}));
it('releases the cold-start holder on verified native resume without business input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-ov1-'));
  const { open, tree, workspace } = setup('editor', 'fixture');
  const target = { round: open.permit.binding.round, vendorSessionId: 'v', vendorConnectionGeneration: 1 };
  const boundary = { target, sessionId: open.permit.binding.round.sessionId, generation: 2, checkpoint: join(root, 'cut') };
  const boot: VendorBoot = { open, boundary, resume: { generation: 2, vendorSessionId: 'v' }, registration: { ...device, engineLaunchId: 'e' },
    cwd: root, sockets: root, challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' },
    checkpoint: join(root, 'driver.json'), workspaceIdentity: { workspace, volumeId: 'd', fileId: 'f' },
    config: { executable: '/fixture', configDir: root, model: 'fixture', settingsVersion: '1', systemPrompt: '', driverVersion: '1',
      account: { version: 1, accountRef: open.permit.binding.accountRef,
        registration: { execution: device, authMode: 'subscription', driverId: 'agy', configRef: 'fixture' } } } };
  let session: Awaited<ReturnType<typeof vendorSession>> | undefined;
  const resources: unknown[] = [];
  try {
    await writeFile(boundary.checkpoint, JSON.stringify({ sealedCut: { target, positions: [] } }));
    session = await vendorSession(boot, new HostedSessions('agy', '1', 'host'), async <T>(method: string, params?: unknown) => {
      if (method === 'resource') resources.push(params);
      else if (!['credentials', 'launch'].includes(method)) throw Error(method);
      return {} as T;
    }, () => {});
    await session.prepareResume([]);
    expect(resources).toContainEqual({ milestone: { phase: 'ready', sourceRef: 'resume-ack' } });
  } finally { await session?.close(); await rm(root, { recursive: true, force: true }); }
});
