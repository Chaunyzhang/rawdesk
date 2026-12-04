import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { expect, it } from 'vitest';
import { HostedSessions } from '../../../src/sessions.js';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { vendorSession, type VendorBoot } from '../../../src/vendor-session.js';
import { device, header, setup } from '../task-7/fixtures.js';

it('rejects a failed launch before claiming the permit or recording possiblySent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wire-vendor-prepare-'));
  const { open, tree, workspace } = setup('editor', 'fixture');
  const { accountRef } = open.permit.binding;
  const boot: VendorBoot = { open, registration: { ...device, engineLaunchId: 'engine' }, cwd: root, sockets: root,
    challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' }, checkpoint: join(root, 'driver.json'),
    workspaceIdentity: { workspace, volumeId: 'device', fileId: 'test' }, config: { executable: '/fixture', configDir: root,
      systemPrompt: '', model: 'fixture', settingsVersion: '1', driverVersion: 'fixture', account: { version: 1, accountRef,
        registration: { execution: device, authMode: 'subscription', driverId: 'agy', configRef: 'fixture' } } } };
  const calls: string[] = [];
  const negotiated = { ...open, kind: 'driver.openRoundV2', parameterDigest: openRoundDigest(open) };
  let session: Awaited<ReturnType<typeof vendorSession>> | undefined;
  try {
    session = await vendorSession(boot, new HostedSessions('agy', 'fixture', 'host'), async <T>(method: string, params?: unknown) => {
      calls.push(method);
      if (method === 'launch') throw Error('Executable unavailable');
      if (method === 'credentials') return {} as T;
      if ((params as { kind?: string })?.kind === 'driver.checkpoint')
        return { handshake: { kind: 'driver.handshakeAck', reportVersions: { 'driver.commandCapabilities': 1 } } } as T;
      return { open: negotiated, issued: { ...negotiated, originalRequestId: open.header.requestId } } as T;
    }, reason => { throw reason; });
    await expect(session.open(boot)).rejects.toThrow('Executable unavailable');
    expect(calls).toContain('launch');
    expect(calls).not.toContain('consume');
    const checkpoint = JSON.parse(await readFile(boot.checkpoint, 'utf8'));
    expect(checkpoint.admission).toBeUndefined();
    expect(checkpoint.protocolRound).toBeUndefined();
  } finally { await session?.close(); await rm(root, { recursive: true, force: true }); }
});

it('delivers complete Codex lines in continued output and tolerates a diagnostic or broken tail', async () => {
  const { tree } = setup('editor', 'fixture');
  const thread = Promise.withResolvers<string>();
  const outgoing: Record<string, unknown>[] = [];
  const adapter = vendorAdapter('codex', { session: { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' },
    cwd: '/fixture', accountRef: 'fixture', systemPrompt: '', url: 'http://localhost/fixture',
    milestone: async () => {}, live() { throw Error('No live turn'); }, report() {},
    async write(frame) { outgoing.push(frame); if (frame.method === 'thread/start') thread.resolve(String(frame.id)); } });
  function output(sequence: number, text: string, continued: boolean) {
    const evidence = { header: header(String(sequence)), sourceRef: String(sequence), sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued,
      bytesBase64: Buffer.from(text).toString('base64') }, evidence);
  }
  const ready = adapter.initialize();
  output(1, JSON.stringify({ id: outgoing[0]!.id, result: {} }) + '\ndiagnostic\n{"id":', true);
  const id = await thread.promise;
  output(2, JSON.stringify(id) + ',"result":{"thread":{"id":"ready"}}}\n{unparsed', false);
  expect(await ready).toMatchObject({ sessionId: 'ready' });
});
