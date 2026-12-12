import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished, vi } from 'vitest';
import type { WorldAddress, Receipt } from '@rawdesk/contracts/base';
import type { OwnerChallenge } from '@rawdesk/contracts/owner';
import type { OwnerClient } from '../../src/main/owner-control.js';
import type { LimitChange, OwnerChange, OwnerResult } from '../../src/preload/owner.js';

// main.ts runs on import: it gets this shell, these transports and a native owner proof module from the cache.
const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  root: '',
  client: undefined as unknown,
}));
vi.mock('electron', () => ({ app: { once: () => undefined, getVersion: () => '0.0.0-test' } }));
vi.mock('../../src/main/diagnostics.js', async original => ({
  ...await original<typeof import('../../src/main/diagnostics.js')>(),
  startDesktopDiagnostics: () => undefined,
}));
vi.mock('@rawdesk/device-transport/local', () => ({
  connectLocal: async () => fixture.client,
  connectSupervisor: () => new Promise(() => undefined),
}));
vi.mock('../../src/main/shell.js', async original => ({
  ...await original<typeof import('../../src/main/shell.js')>(),
  startShell: () => ({
    instance: { instanceId: 'prod', instanceRoot: fixture.root, userData: fixture.root },
    handle: (channel: string, run: (...args: unknown[]) => unknown) => fixture.handlers.set(channel, run),
    client: async () => fixture.client,
  }),
}));

// Node keys its module cache by the real path.
fixture.root = realpathSync(mkdtempSync(join(tmpdir(), 'rawdesk-dwire-')));
afterAll(() => rmSync(fixture.root, { recursive: true, force: true }));

const { createOwnerControl, nativeFailure } = await import('../../src/main/owner-control.js');
const { errorMessage } = await import('../../src/renderer/errors.js');
const { ownerChannels } = await import('../../src/preload/owner.js');

const company: WorldAddress = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const limitChange: LimitChange = {
  commandId: 'limit-1', operation: 'budget.setLimit', company, expectedVersion: 3,
  params: { limit: { scope: { kind: 'node', scopeId: 'business', currency: 'USD' }, limit: 80_000_000 } },
};

// What the native owner proof rejects with when the key agent speaks another protocol version.
const versionMismatch = () => Object.assign(new Error('PROTOCOL_UNSUPPORTED'), { code: 'PROTOCOL_UNSUPPORTED', version: 1, requiredVersion: 2 });

// A trusted control client that issues the challenge it was asked for. `submit` answers the signed command.
function client(submit?: (commandId: string) => Promise<Receipt>): OwnerClient {
  return {
    instance: { deviceId: 'mac-1', instanceId: 'prod' },
    async command(request: { method: string; commandId: string; target: WorldAddress; params: Record<string, unknown> }) {
      if (request.method === 'owner.challenge') {
        const challenge: OwnerChallenge = {
          challengeId: 'challenge-1', controlId: 'desk-1', world: request.target,
          request: request.params as OwnerChallenge['request'], expiresAtMs: Date.UTC(2026, 11, 3, 5),
        };
        return { commandId: request.commandId, status: 'applied', commitSequence: 1, result: challenge };
      }
      return submit!(request.commandId);
    },
    query: async () => { throw new Error('not used'); },
  } as unknown as OwnerClient;
}

function digestOf(control: ReturnType<typeof createOwnerControl>, change: OwnerChange) {
  const shown = control.prepare(change);
  if (!shown.ok) throw new Error('prepare failed');
  return shown.value.digest;
}

it('keeps the native version mismatch, its reason and both versions when confirming', async () => {
  const control = createOwnerControl({ instanceId: 'prod', instanceRoot: fixture.root }, async () => client(), {
    confirmAndSign: async () => { throw versionMismatch(); },
  });
  const result = await control.confirm(limitChange, digestOf(control, limitChange));
  expect(result).toMatchObject({
    status: 'failed',
    error: { code: 'PROTOCOL_UNSUPPORTED', reason: 'PROTOCOL_UNSUPPORTED', version: 1, requiredVersion: 2, retry: 'none' },
  });
  const { error } = result as Extract<OwnerResult, { error: unknown }>;
  expect(errorMessage(error, 'zh')).toBe('桌面和后台的版本对不上（当前版本 1，需要版本 2）');
  expect(errorMessage(error, 'en')).toBe('The desktop and the service use incompatible versions. (version 1 found, version 2 required)');
});

it('keeps a native reason outside the contract codes under ACCESS_DENIED', () => {
  const error = nativeFailure(Object.assign(new Error('OWNER_KEY_UNAVAILABLE'), { code: 'OWNER_KEY_UNAVAILABLE' }), 'here');
  expect(error).toMatchObject({ code: 'ACCESS_DENIED', reason: 'OWNER_KEY_UNAVAILABLE', retry: 'sameCommand', location: 'here' });
  expect(error).not.toHaveProperty('version');
});

it('main.ts passes the native version mismatch from registering the owner control to the interface', async () => {
  // The native module is loaded from <resources>/native/owner-proof.node. This one only answers enrollControl.
  const resources = join(fixture.root, 'resources');
  const file = join(resources, 'native', 'owner-proof.node');
  mkdirSync(join(resources, 'native'), { recursive: true });
  writeFileSync(file, '');
  const require = createRequire(import.meta.url);
  require.cache[file] = { id: file, filename: file, loaded: true, exports: { enrollControl: async () => { throw versionMismatch(); } } } as never;
  onTestFinished(() => { delete require.cache[file]; });
  Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
  fixture.client = client();

  await import('../../src/main.js');
  const prepare = fixture.handlers.get(ownerChannels.prepare)!;
  const confirm = fixture.handlers.get(ownerChannels.confirm)!;
  const shown = await prepare(undefined, limitChange) as { ok: true; value: { digest: string } };
  const result = await confirm(undefined, limitChange, shown.value.digest);
  expect(result).toMatchObject({
    status: 'failed',
    error: { code: 'PROTOCOL_UNSUPPORTED', reason: 'PROTOCOL_UNSUPPORTED', version: 1, requiredVersion: 2, location: 'desktop.owner-enroll' },
  });
  expect((result as { error: { code: string } }).error.code).not.toBe('ACCESS_DENIED');
});

it('shows an unavailable external service differently from an unreachable service', async () => {
  // The engine answers the signed decision: GitHub could not be checked.
  const external = createOwnerControl({ instanceId: 'prod', instanceRoot: fixture.root }, async () => client(async commandId => ({
    commandId, status: 'failed',
    error: { code: 'EXTERNAL_UNAVAILABLE', retry: 'sameCommand', location: '暂时无法核对 GitHub，请检查 GitHub 连接和 gh 登录状态。', correlationId: commandId },
  })), { confirmAndSign: async challenge => ({ challenge, signature: 'c2lnbmVk' }) });
  const fromGitHub = await external.confirm(limitChange, digestOf(external, limitChange));
  expect(fromGitHub).toMatchObject({ status: 'failed', error: { code: 'EXTERNAL_UNAVAILABLE' } });

  // The desktop cannot reach the service at all.
  const offline = createOwnerControl({ instanceId: 'prod', instanceRoot: fixture.root }, async () => { throw new Error('ECONNREFUSED'); }, {
    confirmAndSign: async () => { throw new Error('not reached'); },
  });
  const unreachable = await offline.confirm(limitChange, digestOf(offline, limitChange));
  expect(unreachable).toMatchObject({ status: 'failed', error: { code: 'HOST_OFFLINE' } });

  const gitHubText = errorMessage((fromGitHub as Extract<OwnerResult, { error: unknown }>).error, 'zh');
  const offlineText = errorMessage((unreachable as Extract<OwnerResult, { error: unknown }>).error, 'zh');
  expect(gitHubText).toBe('外部服务（如 GitHub）连不上或未登录，这次操作没有执行。可以原样重发');
  expect(offlineText).toBe('连不上后台，这次操作没有执行。可以原样重发');
  expect(errorMessage({ code: 'EXTERNAL_UNAVAILABLE', retry: 'none' }, 'en'))
    .toBe('An external service such as GitHub is unreachable or not signed in. Nothing was done.');
});
