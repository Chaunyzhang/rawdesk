import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import { platformLayout, type CreatedOrganization, type WorkspaceRef } from '@rawdesk/contracts/base';
import { engineAt, localInstanceRoot, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');

const cleanups: Array<() => Promise<void> | void> = [];
function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort cleanup of temp roots and forked engine children.
    }
  }
});

async function bootEngine(
  home: string,
  root: string,
  instance: { deviceId: string; instanceId: string },
  endpoint: LocalEndpoint,
  launch: string,
) {
  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId], {
    cwd: root,
    execArgv: [],
    env: testEnvironment({
      HOME: home,
      XDG_DATA_HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: home,
      APPDATA: home,
      RAWDESK_INSTANCE_ROOT: root,
      RAWDESK_EXECUTION_LINK: 'init-price-' + launch,
    }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stopped = false;
  const closed = once(child, 'close').then(() => { stopped = true; });
  cleanups.push(async () => {
    if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  onTestFailed(() => { if (stderr) console.error(`Engine stderr (${launch}):\n${stderr}`); });
  const started = once(child, 'message');
  child.send({
    instance,
    endpoint,
    launch,
    buildId: basename(root),
    previous: [],
    build: { buildId: 'initial-pricing', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  return {
    client: engineAt(endpoint, launch),
    async stop() {
      if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

describe('Engine initial price tables on real organization.create', () => {
  it('persists claude, codex, and 2-interval agy tables into world SQLite immediately on world creation', async () => {
    const home = makeTmp('rd-init-price-');
    const instanceId = 'init-price-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'dev-init-price', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'init-price-key' }));

    const engine = await bootEngine(home, root, instance, endpoint, 'l1');
    const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const created = await engine.client.command({
      protocolMajor: 1,
      commandId: 'org-create-init-prices',
      method: 'organization.create',
      target: instance,
      params: { workspace },
    }) as { status: string; result: CreatedOrganization };
    expect(created.status).toBe('applied');
    const world = created.result.world;

    const worldDbPath = platformLayout().worldDatabase(root, world.worldId);
    const db = new DatabaseSync(worldDbPath, { readOnly: true });
    try {
      const catalogs = db
        .prepare("SELECT id, value_json FROM current_rows WHERE domain='budget.priceCatalog' ORDER BY id")
        .all()
        .map(row => ({ id: String(row.id), tableIds: (JSON.parse(String(row.value_json)) as { tableIds: string[] }).tableIds }));
      expect(catalogs.map(c => c.id)).toEqual(['["agy","USD"]', '["claude","USD"]', '["codex","USD"]']);
      expect(catalogs.find(c => c.id === '["agy","USD"]')?.tableIds).toHaveLength(2);

      const tables = db
        .prepare("SELECT value_json FROM current_rows WHERE domain='budget.priceTable'")
        .all()
        .map(row => JSON.parse(String(row.value_json)) as { vendor: string; version: string; models: Array<{ model: string }> });
      expect(tables.map(t => `${t.vendor}:${t.version}`).sort()).toEqual([
        'agy:builtin-agy-2026-12-10',
        'agy:builtin-agy-2027-01-01',
        'claude:builtin-claude-2026-12-10',
        'codex:builtin-codex-2026-12-10',
      ]);
      expect(tables.find(t => t.vendor === 'claude')?.models.map(m => m.model)).toContain('claude-opus-4-6');
      expect(tables.find(t => t.vendor === 'codex')?.models.map(m => m.model)).toContain('gpt-5.3-codex');
      expect(tables.find(t => t.version === 'builtin-agy-2027-01-01')?.models.map(m => m.model)).toContain('gemini-3.8-flash-high');

      const extraPublished = await engine.client.command({
        protocolMajor: 1,
        commandId: 'pub-extra-init-test',
        method: 'pricing.publish',
        target: world,
        params: {
          table: {
            version: 'custom-update-1',
            vendor: 'claude',
            currency: 'USD',
            sourceRef: 'https://platform.claude.com/docs/en/about-claude/pricing',
            tokensPerUnit: 1_000_000,
            effectiveFromMs: 0,
            models: [{ model: 'claude-future-live', rates: { input: 1_000_000, output: 5_000_000, cacheRead: 100_000, cacheCreation: 1_000_000 } }],
          },
        },
      });
      expect(extraPublished.status).toBe('applied');
      const catalogAfter = db
        .prepare("SELECT value_json FROM current_rows WHERE domain='budget.priceCatalog' AND id='[\"claude\",\"USD\"]'")
        .get() as { value_json: string };
      expect((JSON.parse(catalogAfter.value_json) as { tableIds: string[] }).tableIds).toHaveLength(2);
    } finally {
      db.close();
      await engine.stop();
    }
  }, 10_000);
});
