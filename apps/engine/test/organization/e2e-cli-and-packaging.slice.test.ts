import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { engineAt, listenLocal, localInstanceRoot } from '@rawdesk/device-transport/local';
import { engineOperationGroups } from '../../src/runtime/operation-groups.js';
import { cliMethods, cliWire } from '../../src/runtime/readers.js';
import { privateWriterGroup } from '../../src/runtime/writer-config.js';
import { startEngine } from '../../src/server.js';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const execFileAsync = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');
const fixturesRoot = join(repoRoot, 'plugins/template-runner/test/fixtures');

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

describe('CLI subcommands, relative install paths, corrupted uninstall records, and plugin packaging', () => {
  it('boots engine in-process with missing plugins/ dir and reports corrupted .uninstalled.json over plugins.list', async () => {
    const home = makeTmp('rd-3h03-inproc-');
    const instanceId = 'inst-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'dev-np', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));

    // 1. Missing preinstalled plugins/ dir -> empty plugins & tools.
    const launch1 = 'launch-np-' + randomUUID().slice(0, 6);
    const engine1 = await startEngine({
      endpoint, instance, launch: launch1, buildId: 'test',
      pluginsDir: join(home, 'deleted-plugins-dir'),
    }, {
      baseGroup: false,
      groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
    });
    try {
      const client = engineAt(endpoint, launch1);
      expect(await client.query({ protocolMajor: 1, commandId: 'q-p', method: 'plugins.list', target: instance, params: {} })).toEqual({ plugins: [] });
      expect(await client.query({ protocolMajor: 1, commandId: 'q-t', method: 'tools.list', target: instance, params: {} })).toEqual({ tools: [] });
    } finally {
      await engine1.close();
    }

    // 2. Real pluginsDir + corrupted .uninstalled.json -> plugins.list reports .uninstalled.json error & marks preinstalled unavailable!
    mkdirSync(join(root, 'plugins'), { recursive: true });
    writeFileSync(join(root, 'plugins/.uninstalled.json'), '{not-json');
    const launch2 = 'launch-badu-' + randomUUID().slice(0, 6);
    const engine2 = await startEngine({
      endpoint, instance, launch: launch2, buildId: 'test',
    }, {
      baseGroup: false,
      groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
    });
    try {
      const client2 = engineAt(endpoint, launch2);
      const res = await client2.query({ protocolMajor: 1, commandId: 'q-badu', method: 'plugins.list', target: instance, params: {} }) as {
        plugins: Array<{ id: string; available: boolean; location?: string; reason?: string }>;
        errors?: Array<{ location: string; reason: string }>;
      };
      expect(res.errors).toEqual([{ location: '.uninstalled.json', reason: expect.stringContaining('.uninstalled.json') }]);
      expect(res.plugins.find(p => p.id === 'template-company')).toMatchObject({
        available: false,
        location: '.uninstalled.json',
      });
    } finally {
      await engine2.close();
    }
  });

  it('serves plugins and tools CLI commands, converts relative install path to absolute, and rejects cli: null under --target', async () => {
    const home = makeTmp('rd-3h03-cli-');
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

    const runCli = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = repoRoot) => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
        cwd,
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
    // Convert relative path arguments to absolute before sending to engine.
    const relFrom = fixturesRoot;
    expect(await runCli(['plugins', 'install', './flat-peer', '--instance', instance.instanceId], {}, relFrom)).toMatchObject({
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

    // Passing --target directly to plugins install must reject unknown parameters cleanly with INVALID_ARGUMENT.
    let targetRejected: { stderr?: string } | undefined;
    try {
      await runCli([
        'plugins', 'install',
        '--instance', instance.instanceId,
        '--target', JSON.stringify(instance),
        '--params', '{"path":"/tmp/x"}',
      ]);
    } catch (error) {
      targetRejected = error as { stderr?: string };
    }
    expect(targetRejected?.stderr).toContain("code: 'INVALID_ARGUMENT'");
    expect(targetRejected?.stderr).toContain("location: 'local'");
    expect(targetRejected?.stderr).not.toContain('ERR_PARSE_ARGS');

    expect(seen).toEqual([
      { kind: 'query', method: 'plugins.list', target: instance, params: { includeUninstalled: true } },
      { kind: 'command', method: 'plugins.install', target: instance, params: { path: join(fixturesRoot, 'flat-peer') } },
      { kind: 'command', method: 'plugins.uninstall', target: instance, params: { id: 'template-company' } },
      { kind: 'command', method: 'plugins.restore', target: instance, params: { id: 'template-company' } },
      { kind: 'query', method: 'tools.list', target: instance, params: { pluginId: 'template-runner' } },
      {
        kind: 'command',
        method: 'tools.call',
        target: { ...instance, worldId: 'w-1' },
        params: { pluginId: 'template-runner', name: 'templates.createOrganization', input: { templateId: 'template-company', name: '研发' } },
      },
    ]);
  });

  it('stages preinstalled plugins in stageRuntime and accepts plugins/ workspace links in materializeLinks', async () => {
    const pkgTarget = await import(pathToFileURL(join(repoRoot, 'scripts/package-target.mjs')).href) as {
      materializeLinks(directory: string): void;
    };
    const pkgMac = await import(pathToFileURL(join(repoRoot, 'scripts/package-macos.mjs')).href) as {
      stageRuntime(target: unknown, version?: string): void;
    };

    // 1. materializeLinks accepts symlinked plugins/ alongside apps/ and packages/ without throwing.
    const linkDir = makeTmp('rd-3h03-mat-');
    mkdirSync(join(linkDir, 'packages/demo'), { recursive: true });
    writeFileSync(join(linkDir, 'packages/demo/package.json'), '{"name":"@rawdesk/demo"}\n');
    mkdirSync(join(linkDir, 'plugins/template-runner/target/src'), { recursive: true });
    writeFileSync(join(linkDir, 'plugins/template-runner/package.json'), '{"name":"@rawdesk/template-runner"}\n');
    mkdirSync(join(linkDir, 'node_modules/@rawdesk'), { recursive: true });
    symlinkSync('../../packages/demo', join(linkDir, 'node_modules/@rawdesk/demo'));
    symlinkSync('../../plugins/template-runner', join(linkDir, 'node_modules/@rawdesk/template-runner'));
    pkgTarget.materializeLinks(linkDir);
    const demoStat = lstatSync(join(linkDir, 'node_modules/@rawdesk/demo'));
    expect(demoStat.isSymbolicLink()).toBe(false);
    expect(demoStat.isDirectory()).toBe(true);
    expect(readFileSync(join(linkDir, 'node_modules/@rawdesk/demo/package.json'), 'utf8')).toBe('{"name":"@rawdesk/demo"}\n');
    expect(existsSync(join(linkDir, 'packages/demo'))).toBe(false);
    expect(existsSync(join(linkDir, 'node_modules/@rawdesk/template-runner'))).toBe(false);
    expect(existsSync(join(linkDir, 'plugins/template-runner/target/src'))).toBe(true);

    // 2. Real stageRuntime stages compiled plugin entry + metadata and excludes src/ & test/.
    const stageOut = makeTmp('rd-3h03-stage-');
    mkdirSync(join(stageOut, 'bin'), { recursive: true });
    mkdirSync(join(stageOut, 'runtime'), { recursive: true });
    pkgMac.stageRuntime(undefined, stageOut);
    expect(existsSync(join(stageOut, 'plugins/template-runner/target/src/index.js'))).toBe(true);
    expect(existsSync(join(stageOut, 'plugins/template-runner/plugin.json'))).toBe(true);
    expect(existsSync(join(stageOut, 'plugins/template-company/template.json'))).toBe(true);
    expect(existsSync(join(stageOut, 'plugins/template-runner/src'))).toBe(false);
    expect(existsSync(join(stageOut, 'plugins/template-runner/test'))).toBe(false);
    expect(existsSync(join(stageOut, 'plugins/template-company/test'))).toBe(false);
  }, 25_000);
});
