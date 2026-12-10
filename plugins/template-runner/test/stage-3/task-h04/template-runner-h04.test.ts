import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ApplyReceipt,
  ApplyStep,
  InstalledPlugin,
  OrgNodeSnapshot,
  OrgRelationSnapshot,
  OrgRoleSnapshot,
  OrgSnapshot,
  PluginHost,
  Ref,
} from '@rawdesk/extensions/plugin-api';
import { createTemplateRunner, loadTemplate, TemplateValidationError } from '../../../src/index.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const runnerDir = resolve(testDir, '../../..');
const pluginsRoot = resolve(runnerDir, '..');
const companyDir = join(pluginsRoot, 'template-company');
const fixturesDir = join(runnerDir, 'test/fixtures');
const flatPeerDir = join(fixturesDir, 'flat-peer');

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createFakeHost(worldId: string, dependents: readonly InstalledPlugin[]) {
  const orgs = new Map<string, OrgSnapshot>();
  const pluginById = new Map(dependents.map(p => [p.manifest.id, p]));
  let applySeq = 0;

  const host: PluginHost = {
    async apply(asPlugin: string, steps: ApplyStep[]): Promise<ApplyReceipt> {
      const plugin = pluginById.get(asPlugin);
      if (!plugin) throw new Error(`Unknown plugin: ${asPlugin}`);
      applySeq += 1;
      const keys: Record<string, string> = {};
      const pendingNodes = new Set<string>();
      const pendingRoles = new Set<string>();
      const working = new Map<string, OrgSnapshot>();

      const resolveRef = (ref: Ref) => ('key' in ref ? keys[ref.key]! : ref.id);
      const deriveId = (localKey: string, useSeq: boolean) =>
        useSeq ? `${asPlugin}:${applySeq}:${localKey}` : `${asPlugin}:0:${localKey}`;

      const getSnap = (orgId: string) => {
        const hit = working.get(orgId) ?? orgs.get(orgId);
        if (!hit) throw new Error(`Missing org: ${orgId}`);
        const copy = structuredClone(hit);
        working.set(orgId, copy);
        return copy;
      };

      let isNewOrg = false;
      for (const step of steps) {
        if (step.op === 'org') {
          isNewOrg = true;
          const orgId = deriveId(step.key, true);
          keys[step.key] = orgId;
          working.set(orgId, {
            org: { id: orgId, displayName: step.displayName, plugin: { id: plugin.manifest.id, version: plugin.manifest.version }, version: 1, archived: false },
            nodes: [],
            roles: [],
            relations: [],
          });
          continue;
        }
        if (step.op === 'helper') {
          const roleId = resolveRef(step.role);
          const helperId = resolveRef(step.helper);
          const allRoles = [...working.values(), ...orgs.values()].flatMap(s => s.roles);
          const ownerRole = allRoles.find(r => r.id === roleId);
          if (!ownerRole) throw new Error(`Missing role ${roleId}`);
          const snap = working.get(ownerRole.orgId!) ?? getSnap(ownerRole.orgId!);
          snap.roles.find(r => r.id === roleId)!.defaultHelperRoleId = helperId;
          continue;
        }
        const orgId = resolveRef(step.org);
        const snap = working.get(orgId) ?? getSnap(orgId);
        if (step.op === 'node') {
          const id = deriveId(step.key, !isNewOrg);
          keys[step.key] = id;
          pendingNodes.add(id);
          const parentId = step.parent ? resolveRef(step.parent) : undefined;
          const executionScope = step.executionScope === undefined || step.executionScope === 'world'
            ? { scope: 'world' as const, worldId }
            : { scope: 'node' as const, worldId, scopeId: resolveRef(step.executionScope) };
          snap.nodes.push({
            id,
            displayName: step.displayName,
            orgId,
            ...(parentId !== undefined && { parentId }),
            kind: step.kind,
            carriesBudget: step.carriesBudget,
            carriesCredentials: step.carriesCredentials,
            executionScope,
            archived: false,
          } satisfies OrgNodeSnapshot);
        } else if (step.op === 'role') {
          const id = deriveId(step.key, !isNewOrg);
          keys[step.key] = id;
          pendingRoles.add(id);
          const nodeId = step.node ? resolveRef(step.node) : undefined;
          const executionScope = step.executionScope === 'world'
            ? { scope: 'world' as const, worldId }
            : { scope: 'node' as const, worldId, scopeId: resolveRef(step.executionScope) };
          const defaultHelperRoleId = step.defaultHelperRole ? resolveRef(step.defaultHelperRole) : undefined;
          snap.roles.push({
            id,
            displayName: step.displayName,
            orgId,
            ...(step.kind !== undefined && { kind: step.kind }),
            ...(nodeId !== undefined && { nodeId }),
            executionScope,
            responsibility: step.responsibility,
            ...(step.terminal !== undefined && { terminal: step.terminal }),
            ...(defaultHelperRoleId !== undefined && { defaultHelperRoleId }),
            archived: false,
          } satisfies OrgRoleSnapshot);
        } else if (step.op === 'link') {
          const fromId = resolveRef(step.from);
          const toId = resolveRef(step.to);
          const asSubject = (id: string) =>
            pendingNodes.has(id) || snap.nodes.some(n => n.id === id)
              ? { kind: 'node' as const, id }
              : { kind: 'role' as const, id };
          snap.relations.push({
            relationId: `rel:${applySeq}:${snap.relations.length}`,
            kind: step.kind,
            from: asSubject(fromId),
            to: asSubject(toId),
            ...(step.responsibility !== undefined && { responsibility: step.responsibility }),
            orgId,
          } satisfies OrgRelationSnapshot);
        }
      }
      for (const [id, snap] of working) orgs.set(id, snap);
      return { keys, revision: applySeq };
    },
    async readOrg(orgId: string) {
      const snap = orgs.get(orgId);
      if (!snap) throw new Error(`Missing org ${orgId}`);
      return structuredClone(snap);
    },
  };

  return { host, orgs };
}

describe('Task-H04 template-runner empty org, incremental addNode/addRole, and auto-wiring', () => {
  it('validates parents/placedIn/hierarchy/node-parent-cycle in loadTemplate', () => {
    const tmp = makeTmp('rd-h04-bad-');
    cpSync(companyDir, tmp, { recursive: true });
    // Unknown placedIn target in roles/pm.md
    writeFileSync(
      join(tmp, 'roles/pm.md'),
      readFileSync(join(tmp, 'roles/pm.md'), 'utf8').replace('placedIn: ["department"]', 'placedIn: ["ghost-layer"]'),
    );
    let caught: unknown;
    try {
      loadTemplate(tmp);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TemplateValidationError);
    expect((caught as TemplateValidationError).file).toBe('roles/pm.md');
    expect((caught as TemplateValidationError).location).toBe('frontmatter.placedIn[0]');

    // Self-parent node cycle
    const tmpCycle = makeTmp('rd-h04-selfcycle-');
    cpSync(companyDir, tmpCycle, { recursive: true });
    const tpl = JSON.parse(readFileSync(join(tmpCycle, 'template.json'), 'utf8'));
    tpl.nodeKinds.business.parents = ['business'];
    writeFileSync(join(tmpCycle, 'template.json'), JSON.stringify(tpl, null, 2));
    expect(() => loadTemplate(tmpCycle)).toThrowError(/nodeKinds\.business\.parents/);
  });

  it('handles reverse role insertion (worker -> pm -> leader), subtree isolation across businesses, generic roles, and misplaced rejections', async () => {
    const companyManifest = loadTemplate(companyDir).manifest;
    const flatManifest = loadTemplate(flatPeerDir).manifest;
    const runner = createTemplateRunner();
    runner.setDependents([
      { manifest: companyManifest, dir: companyDir },
      { manifest: flatManifest, dir: flatPeerDir },
    ]);
    const { host, orgs } = createFakeHost('w-h04', [
      { manifest: companyManifest, dir: companyDir },
      { manifest: flatManifest, dir: flatPeerDir },
    ]);

    const { orgId } = (await runner.callTool(
      'templates.createOrganization',
      { templateId: 'template-company', name: '跨分支测试公司' },
      host,
    )) as { orgId: string };

    // Add business 1 + department 1, business 2 + department 2.
    const { nodeId: biz1 } = (await runner.callTool('templates.addNode', { orgId, kind: 'business', name: '业务一' }, host)) as { nodeId: string };
    const { nodeId: dept1 } = (await runner.callTool('templates.addNode', { orgId, kind: 'department', name: '部门一', parentNodeId: biz1 }, host)) as { nodeId: string };
    const { nodeId: biz2 } = (await runner.callTool('templates.addNode', { orgId, kind: 'business', name: '业务二' }, host)) as { nodeId: string };
    const { nodeId: dept2 } = (await runner.callTool('templates.addNode', { orgId, kind: 'department', name: '部门二', parentNodeId: biz2 }, host)) as { nodeId: string };

    // Misplaced node/role rejected before apply
    await expect(
      runner.callTool('templates.addNode', { orgId, kind: 'department', name: '无归属部门' }, host),
    ).rejects.toThrow(/business/);
    await expect(
      runner.callTool('templates.addRole', { orgId, kind: 'pm', nodeId: biz1 }, host),
    ).rejects.toThrow(/department/);
    await expect(
      runner.callTool('templates.addRole', { orgId, kind: 'worker' }, host),
    ).rejects.toThrow(/nodeId/);

    // Insert a generic role without kind to ensure template-runner ignores it cleanly.
    orgs.get(orgId)!.roles.push({
      id: 'generic-role',
      displayName: '临时顾问',
      orgId,
      terminal: false,
      archived: false,
    });

    // Reverse order in branch 1: worker1 -> pm1 -> leader1
    const w1 = (await runner.callTool('templates.addRole', { orgId, kind: 'worker', nodeId: dept1, name: '执行员一' }, host)) as { roleId: string; displayName: string };
    expect(w1.displayName).toBe('执行员一');
    const pm1 = (await runner.callTool('templates.addRole', { orgId, kind: 'pm', nodeId: dept1 }, host)) as { roleId: string; displayName: string };
    expect(pm1.displayName).toBe('PM');
    const leader1 = (await runner.callTool('templates.addRole', { orgId, kind: 'leader', nodeId: biz1 }, host)) as { roleId: string };

    // Reverse order in branch 2: worker2 -> leader2 -> pm2 (should NOT cross-link with branch 1!)
    const w2 = (await runner.callTool('templates.addRole', { orgId, kind: 'worker', nodeId: dept2 }, host)) as { roleId: string };
    const leader2 = (await runner.callTool('templates.addRole', { orgId, kind: 'leader', nodeId: biz2 }, host)) as { roleId: string };
    const pm2 = (await runner.callTool('templates.addRole', { orgId, kind: 'pm', nodeId: dept2 }, host)) as { roleId: string };

    const snap = orgs.get(orgId)!;
    const byId = new Map(snap.roles.map(r => [r.id, r]));
    expect(byId.get(pm1.roleId)?.defaultHelperRoleId).toBe(w1.roleId);
    expect(byId.get(leader1.roleId)?.defaultHelperRoleId).toBe(w1.roleId);
    expect(byId.get(pm2.roleId)?.defaultHelperRoleId).toBe(w2.roleId);
    expect(byId.get(leader2.roleId)?.defaultHelperRoleId).toBe(w2.roleId);
    expect(byId.get('generic-role')?.defaultHelperRoleId).toBeUndefined();

    // Department scope resolves to its carrying business ancestor!
    const dept1Snap = snap.nodes.find(n => n.id === dept1)!;
    expect(dept1Snap.executionScope).toEqual({ scope: 'node', worldId: 'w-h04', scopeId: biz1 });
    expect(byId.get(pm1.roleId)?.executionScope).toEqual({ scope: 'node', worldId: 'w-h04', scopeId: biz1 });

    // Hierarchy links stayed strictly within each branch
    const relPairs = snap.relations.map(r => `${r.from.id}->${r.to.id}`);
    expect(relPairs).toContain(`raw->${leader1.roleId}`);
    expect(relPairs).toContain(`${leader1.roleId}->${pm1.roleId}`);
    expect(relPairs).toContain(`${pm1.roleId}->${w1.roleId}`);
    expect(relPairs).toContain(`raw->${leader2.roleId}`);
    expect(relPairs).toContain(`${leader2.roleId}->${pm2.roleId}`);
    expect(relPairs).toContain(`${pm2.roleId}->${w2.roleId}`);
    expect(relPairs).not.toContain(`${leader1.roleId}->${pm2.roleId}`);
    expect(relPairs).not.toContain(`${pm1.roleId}->${w2.roleId}`);

    // Placed-in "org" template allows omitting nodeId
    const { orgId: flatId } = (await runner.callTool(
      'templates.createOrganization',
      { templateId: 'test-flat-peer', name: '平级团队' },
      host,
    )) as { orgId: string };
    const peerA = (await runner.callTool('templates.addRole', { orgId: flatId, kind: 'peer-a' }, host)) as { roleId: string };
    expect(orgs.get(flatId)!.roles.find(r => r.id === peerA.roleId)).toMatchObject({
      kind: 'peer-a',
      executionScope: { scope: 'world', worldId: 'w-h04' },
    });
  });
});
