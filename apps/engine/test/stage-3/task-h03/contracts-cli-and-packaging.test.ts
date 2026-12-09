import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { operations as baseOperations } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { operations as orgOperations } from '@rawdesk/contracts/organization/operations';
import { getValidator as orgValidator } from '@rawdesk/contracts/organization/validate';
import { engineAt, listenLocal, localInstanceRoot } from '@rawdesk/device-transport/local';
import { engineOperationGroups } from '../../../src/runtime/operation-groups.js';
import { cliMethods, cliWire } from '../../../src/runtime/readers.js';
import { privateWriterGroup } from '../../../src/runtime/writer-config.js';
import { startEngine } from '../../../src/server.js';
import { testEnvironment } from '../../../../../packages/system-integrations/test/test-environment.mjs';

const execFileAsync = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../../..');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');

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
      // Best-effort cleanup.
    }
  }
});

function walkFiles(dir: string, exts: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'test') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some(ext => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function stripComments(source: string, isSql: boolean): string {
  if (isSql) {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '');
  }
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('Task-H03 contracts, engine guard, CLI routing, and packaging', () => {
  it('defines plugin & tool contracts with approved kinds, callers, targets, and ErrorCodes', () => {
    expect(orgOperations['plugins.list']).toMatchObject({
      kind: 'query',
      callers: ['owner'],
      target: 'base.json#/definitions/InstanceAddress',
      cli: null,
      mcp: null,
    });
    for (const method of ['plugins.install', 'plugins.uninstall', 'plugins.restore'] as const) {
      expect(orgOperations[method]).toMatchObject({
        kind: 'command',
        callers: ['owner'],
        target: 'base.json#/definitions/InstanceAddress',
        cli: null,
        mcp: null,
      });
    }
    expect(orgOperations['tools.list']).toMatchObject({
      kind: 'query',
      callers: ['owner', 'role'],
      target: 'base.json#/definitions/InstanceAddress',
      cli: ['tools', 'list'],
      mcp: 'tools_list',
    });
    expect(orgOperations['tools.call']).toMatchObject({
      kind: 'command',
      callers: ['owner', 'role'],
      target: '#/definitions/PluginToolTarget',
      cli: ['tools', 'call'],
      mcp: 'tools_call',
    });

    const validateError = baseValidator('#/definitions/CommandError');
    expect(validateError({ code: 'CONSTRAINT_REJECTED', location: 'template-company', correlationId: 'c1', retry: 'correctInput' })).toBe(true);
    expect(validateError({ code: 'CONSTRAINT_UNAVAILABLE', location: 'template-company', correlationId: 'c2', retry: 'sameCommand' })).toBe(true);

    const validateOrg = orgValidator();
    const inst = { deviceId: 'mac', instanceId: 'i1' };
    const world = { ...inst, worldId: 'w1' };
    expect(validateOrg({ protocolMajor: 1, commandId: '1', method: 'tools.list', target: inst, params: {} })).toBe(true);
    expect(validateOrg({ protocolMajor: 1, commandId: '2', method: 'tools.list', target: world, params: {} })).toBe(false);
    expect(validateOrg({ protocolMajor: 1, commandId: '3', method: 'tools.call', target: inst, params: { name: 'templates.list' } })).toBe(true);
    expect(validateOrg({ protocolMajor: 1, commandId: '4', method: 'tools.call', target: world, params: { name: 'templates.createOrganization', input: { name: 'A', templateId: 't' } } })).toBe(true);
  });

  it('keeps engine layer sources and contracts free of template/preset/business/pm/leader coupling (guard check)', () => {
    const guardRegex = /template-runner|template-company|plugins\/|leader|\bpm\b|business|业务|preset/;
    const dirs = [
      join(repoRoot, 'apps/engine/src'),
      join(repoRoot, 'packages/contracts/src'),
      join(repoRoot, 'packages/contracts/schema'),
      join(repoRoot, 'packages/contracts/generated'),
      join(repoRoot, 'packages/command-runtime/src'),
      join(repoRoot, 'packages/sqlite-store/src'),
      join(repoRoot, 'packages/sqlite-store/migrations'),
      ...readdirSync(join(repoRoot, 'packages/domains'), { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => join(repoRoot, 'packages/domains', d.name, 'src')),
    ];

    const violations: string[] = [];
    for (const dir of dirs) {
      for (const file of walkFiles(dir, ['.ts', '.sql', '.json'])) {
        if (file.includes('/generated/rust/')) continue;
        const raw = readFileSync(file, 'utf8');
        const cleaned = file.endsWith('.json') ? raw : stripComments(raw, file.endsWith('.sql'));
        const lines = cleaned.split('\n');
        lines.forEach((line, i) => {
          if (!guardRegex.test(line)) return;
          // Allow the single verbatim RAW prompt baseline sentence in world.ts.
          if (file.endsWith('packages/domains/organization/src/world.ts') && line.includes('关注这个世界的整体目标和各项业务的进展摘要')) {
            return;
          }
          violations.push(`${file}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it('boots engine in-process with missing plugins/ dir and returns empty plugins & tools', async () => {
    const home = makeTmp('rd-h03-no-plugins-');
    const instanceId = 'inst-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'dev-np', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));

    const launch = 'launch-np-' + randomUUID().slice(0, 6);
    const engine = await startEngine({
      endpoint,
      instance,
      launch,
      buildId: 'test',
      pluginsDir: join(home, 'deleted-plugins-dir'),
    }, {
      baseGroup: false,
      groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
    });
    try {
      const client = engineAt(endpoint, launch);
      const plugins = await client.query({
        protocolMajor: 1, commandId: 'q-plugins', method: 'plugins.list', target: instance, params: {},
      });
      expect(plugins).toEqual({ plugins: [] });

      const tools = await client.query({
        protocolMajor: 1, commandId: 'q-tools', method: 'tools.list', target: instance, params: {},
      });
      expect(tools).toEqual({ tools: [] });
    } finally {
      await engine.close();
    }
  });

  it('supports plugins and tools CLI commands and sessionTarget mapping across instance & world targets', async () => {
    const { sessionTarget } = await import(pathToFileURL(join(repoRoot, 'apps/cli/target/src/tool.js')).href) as {
      sessionTarget(command: { protocolMajor: number; commandId: string; method: string; target: unknown; params: unknown }, rawRole?: string): unknown;
    };
    const inst = { deviceId: 'mac', instanceId: 'cli-i' };
    const roleEnv = JSON.stringify({ ...inst, worldId: 'w-cli', roleId: 'pm' });
    expect(sessionTarget({
      protocolMajor: 1, commandId: 'c1', method: 'tools.list', target: inst, params: {},
    }, roleEnv)).toEqual({ ...inst, worldId: 'w-cli' });
    expect(sessionTarget({
      protocolMajor: 1, commandId: 'c2', method: 'tools.call', target: inst, params: { name: 'templates.list' },
    }, roleEnv)).toEqual({ ...inst, worldId: 'w-cli' });
    expect(sessionTarget({
      protocolMajor: 1, commandId: 'c3', method: 'tools.call', target: { ...inst, worldId: 'w-cli' }, params: { name: 'templates.list' },
    }, roleEnv)).toEqual({ ...inst, worldId: 'w-cli' });

    // Exercise actual compiled CLI binary against a live local listener (no real engine needed for arg parsing/routing test).
    const home = makeTmp('rd-h03-cli-');
    const instanceId = 'inst-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'dev-cli', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    writeFileSync(join(root, 'current-launch'), 'launch-cli\n');
    const seen: Array<{ kind: string; method: string; target: unknown; params: unknown }> = [];
    const listener = await listenLocal(endpoint, 'launch-cli', async function* ({ kind, request }) {
      seen.push({ kind, method: request.method, target: request.target, params: request.params });
      if (kind === 'query') yield { ok: true, method: request.method };
      else yield { commandId: request.commandId, status: 'applied', commitSequence: 1, result: { ok: true } };
    });
    cleanups.push(() => listener.close());
    const supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
      yield { ...instance, engineLaunchId: 'launch-cli' };
    });
    cleanups.push(() => supervisorListener.close());

    const runCli = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
        env: testEnvironment({
          HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
          RAWDESK_INSTANCE_ROOT: root, ...extraEnv,
        }),
      });
      return JSON.parse(stdout.trim());
    };

    expect(await runCli(['plugins', 'list', '--instance', instance.instanceId, '--include-uninstalled'])).toEqual({
      ok: true, method: 'plugins.list',
    });
    expect(await runCli(['plugins', 'install', '/tmp/some-plugin', '--instance', instance.instanceId])).toMatchObject({
      status: 'applied',
    });
    expect(await runCli(['plugins', 'uninstall', 'template-company', '--instance', instance.instanceId])).toMatchObject({
      status: 'applied',
    });
    expect(await runCli(['plugins', 'restore', 'template-company', '--instance', instance.instanceId])).toMatchObject({
      status: 'applied',
    });
    expect(await runCli(['tools', 'list', '--instance', instance.instanceId, '--plugin', 'template-runner'])).toEqual({
      ok: true, method: 'tools.list',
    });
    expect(await runCli([
      'tools', 'call', 'templates.createOrganization',
      '--instance', instance.instanceId,
      '--plugin', 'template-runner',
      '--world', 'w-1',
      '--input', '{"templateId":"template-company","name":"研发"}',
    ])).toMatchObject({ status: 'applied' });

    // Owner --target works even for cli: null plugins.* operations.
    await runCli([
      'plugins', 'install',
      '--instance', instance.instanceId,
      '--target', JSON.stringify(instance),
      '--params', '{"path":"/tmp/x"}',
    ]);

    expect(seen).toEqual([
      { kind: 'query', method: 'plugins.list', target: instance, params: { includeUninstalled: true } },
      { kind: 'command', method: 'plugins.install', target: instance, params: { path: '/tmp/some-plugin' } },
      { kind: 'command', method: 'plugins.uninstall', target: instance, params: { id: 'template-company' } },
      { kind: 'command', method: 'plugins.restore', target: instance, params: { id: 'template-company' } },
      { kind: 'query', method: 'tools.list', target: instance, params: { pluginId: 'template-runner' } },
      {
        kind: 'command',
        method: 'tools.call',
        target: { ...instance, worldId: 'w-1' },
        params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '研发' } },
      },
      { kind: 'command', method: 'plugins.install', target: instance, params: { path: '/tmp/x' } },
    ]);
  });

  it('materializes plugins/ links and preserves preinstalled plugins layout cleanly in packaging helpers', async () => {
    const pkgTarget = await import(pathToFileURL(join(repoRoot, 'scripts/package-target.mjs')).href) as {
      materializeLinks(directory: string): void;
    };
    const stageDir = makeTmp('rd-h03-pkg-');
    mkdirSync(join(stageDir, 'packages/demo'), { recursive: true });
    writeFileSync(join(stageDir, 'packages/demo/package.json'), '{"name":"@rawdesk/demo"}\n');
    mkdirSync(join(stageDir, 'plugins/template-runner/target/src'), { recursive: true });
    writeFileSync(join(stageDir, 'plugins/template-runner/package.json'), '{"name":"@rawdesk/template-runner","type":"module"}\n');
    writeFileSync(join(stageDir, 'plugins/template-runner/plugin.json'), readFileSync(join(repoRoot, 'plugins/template-runner/plugin.json')));
    cpSync(join(repoRoot, 'plugins/template-company'), join(stageDir, 'plugins/template-company'), { recursive: true });
    mkdirSync(join(stageDir, 'node_modules/@rawdesk'), { recursive: true });
    symlinkSync('../../packages/demo', join(stageDir, 'node_modules/@rawdesk/demo'));
    symlinkSync('../../plugins/template-runner', join(stageDir, 'node_modules/@rawdesk/template-runner'));

    // materializeLinks previously threw "Unexpected workspace location" when plugins/ existed; now accepts 'plugins'.
    expect(() => pkgTarget.materializeLinks(stageDir)).not.toThrow();
    expect(existsSync(join(stageDir, 'node_modules/@rawdesk/demo/package.json'))).toBe(true);
    expect(existsSync(join(stageDir, 'plugins/template-runner/plugin.json'))).toBe(true);
    expect(existsSync(join(stageDir, 'plugins/template-company/template.json'))).toBe(true);
    expect(lstatSync(stageDir).isDirectory()).toBe(true);
  });
});
