import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { operations as orgOperations } from '@rawdesk/contracts/organization/operations';
import { getValidator as orgValidator } from '@rawdesk/contracts/organization/validate';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../../..');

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

describe('Task-H03 pure unit checks: contracts, case-insensitive guard, engine-layer build independence, sessionTarget', () => {
  it('defines plugin & tool contracts with approved kinds, callers, targets, PluginInfo fields, and ErrorCodes', () => {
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
    expect(validateError({ code: 'CONSTRAINT_REJECTED', location: 'tpl', correlationId: 'c1', retry: 'correctInput' })).toBe(true);
    expect(validateError({ code: 'CONSTRAINT_UNAVAILABLE', location: 'tpl', correlationId: 'c2', retry: 'sameCommand' })).toBe(true);

    const validatePluginList = orgValidator('#/definitions/PluginListResult');
    expect(validatePluginList({
      plugins: [{
        id: 'broken-tpl',
        version: '0.1.0',
        name: 'Broken',
        description: '',
        kind: 'template',
        source: 'user',
        available: false,
        reason: 'missing req',
        location: 'plugin.json.requires',
      }],
      errors: [{ location: '.uninstalled.json', reason: 'corrupt' }],
    })).toBe(true);

    const validateOrg = orgValidator();
    const inst = { deviceId: 'mac', instanceId: 'i1' };
    const world = { ...inst, worldId: 'w1' };
    expect(validateOrg({ protocolMajor: 1, commandId: '1', method: 'tools.list', target: inst, params: {} })).toBe(true);
    expect(validateOrg({ protocolMajor: 1, commandId: '2', method: 'tools.list', target: world, params: {} })).toBe(false);
    expect(validateOrg({ protocolMajor: 1, commandId: '3', method: 'tools.call', target: inst, params: { name: 'mini.list' } })).toBe(true);
    expect(validateOrg({ protocolMajor: 1, commandId: '4', method: 'tools.call', target: world, params: { name: 'mini.create', input: { name: 'A', templateId: 't' } } })).toBe(true);
  });

  it('keeps engine layer sources and contracts free of template/preset/business/pm/leader coupling (case-insensitive guard)', () => {
    const guardRegex = /template-runner|template-company|plugins\/|leader|\bpm\b|business|业务|preset/i;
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
          // Allow the single verbatim RAW prompt baseline sentence in world.ts (coord 586).
          if (file.endsWith('packages/domains/organization/src/world.ts') && line.includes('关注这个世界的整体目标和各项业务的进展摘要')) {
            return;
          }
          violations.push(`${file}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it('verifies engine layer package.json dependencies and tsconfig references have zero links to plugins/', () => {
    const pkgDirs = [
      join(repoRoot, 'apps/engine'),
      join(repoRoot, 'packages/contracts'),
      join(repoRoot, 'packages/command-runtime'),
      join(repoRoot, 'packages/sqlite-store'),
      ...readdirSync(join(repoRoot, 'packages/domains'), { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => join(repoRoot, 'packages/domains', d.name)),
    ];

    for (const dir of pkgDirs) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
        const deps = pkg[section] ?? {};
        for (const [depName, depSpec] of Object.entries(deps)) {
          expect(depName).not.toMatch(/template-/i);
          expect(String(depSpec)).not.toMatch(/plugins\//i);
        }
      }
      const tsconfigPath = join(dir, 'tsconfig.json');
      if (existsSync(tsconfigPath)) {
        const rawTsconfig = readFileSync(tsconfigPath, 'utf8');
        expect(rawTsconfig).not.toMatch(/plugins\//i);
      }
    }
  });

  it('maps sessionTarget cleanly across InstanceAddress and WorldAddress for tools.list and tools.call', async () => {
    const { sessionTarget } = await import(pathToFileURL(join(repoRoot, 'apps/cli/target/src/tool.js')).href) as {
      sessionTarget(command: { protocolMajor: number; commandId: string; method: string; target: unknown; params: unknown }, rawRole?: string): unknown;
    };
    const inst = { deviceId: 'mac', instanceId: 'cli-i' };
    const roleEnv = JSON.stringify({ ...inst, worldId: 'w-cli', roleId: 'r-cli' });
    expect(sessionTarget({
      protocolMajor: 1, commandId: 'c1', method: 'tools.list', target: inst, params: {},
    }, roleEnv)).toEqual({ ...inst, worldId: 'w-cli' });
    expect(sessionTarget({
      protocolMajor: 1, commandId: 'c2', method: 'tools.call', target: inst, params: { name: 'mini.list' },
    }, roleEnv)).toEqual({ ...inst, worldId: 'w-cli' });
    expect(sessionTarget({
      protocolMajor: 1, commandId: 'c3', method: 'tools.call', target: { ...inst, worldId: 'w-cli' }, params: { name: 'mini.list' },
    }, roleEnv)).toEqual({ ...inst, worldId: 'w-cli' });
  });
});
