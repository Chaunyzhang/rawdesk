import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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
import runner, {
  checkConstraints,
  createTemplateRunner,
  loadTemplate,
  orgChart,
  TemplateValidationError,
  toAddRoleSteps,
  toCreateOrgSteps,
} from '../../src/index.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const runnerDir = resolve(testDir, '../..');
const pluginsRoot = resolve(runnerDir, '..');
const companyDir = join(pluginsRoot, 'template-company');
const fixturesDir = join(runnerDir, 'test/fixtures');
const flatPeerDir = join(fixturesDir, 'flat-peer');

function createFakeHost(worldId: string, dependents: readonly InstalledPlugin[]): {
  host: PluginHost;
  orgs: Map<string, OrgSnapshot>;
} {
  const orgs = new Map<string, OrgSnapshot>();
  const pluginById = new Map(dependents.map(plugin => [plugin.manifest.id, plugin]));
  let applySeq = 0;
  let revision = 0;

  const host: PluginHost = {
    async apply(asPlugin: string, steps: ApplyStep[]): Promise<ApplyReceipt> {
      const plugin = pluginById.get(asPlugin);
      if (!plugin) {
        throw new Error(`Unauthorized or unknown plugin: ${asPlugin}`);
      }

      applySeq += 1;
      revision += 1;
      const keys: Record<string, string> = {};
      const pendingNodeIds = new Set<string>();
      const pendingRoleIds = new Set<string>();
      const pendingOrgSnapshots = new Map<string, OrgSnapshot>();

      const resolveRef = (ref: Ref): string => {
        if ('key' in ref) {
          const resolved = keys[ref.key];
          if (!resolved) {
            throw new Error(`Missing prior local key in apply steps: ${ref.key}`);
          }
          return resolved;
        }
        return ref.id;
      };

      const deriveId = (localKey: string): string =>
        createHash('sha256').update(JSON.stringify([worldId, applySeq, localKey])).digest('hex').slice(0, 16);

      const getSnapshot = (orgId: string): OrgSnapshot => {
        const pending = pendingOrgSnapshots.get(orgId);
        if (pending) return pending;
        const existing = orgs.get(orgId);
        if (!existing) throw new Error(`Unknown org: ${orgId}`);
        const clone = structuredClone(existing);
        pendingOrgSnapshots.set(orgId, clone);
        return clone;
      };

      for (const step of steps) {
        if (step.op === 'org') {
          const orgId = deriveId(step.key);
          keys[step.key] = orgId;
          pendingOrgSnapshots.set(orgId, {
            org: {
              id: orgId,
              displayName: step.displayName,
              plugin: { id: plugin.manifest.id, version: plugin.manifest.version },
              version: 1,
              archived: false,
            },
            nodes: [],
            roles: [],
            relations: [],
          });
          continue;
        }

        if (step.op === 'helper') {
          const roleId = resolveRef(step.role);
          const helperId = resolveRef(step.helper);
          const targetRole = [...pendingOrgSnapshots.values(), ...orgs.values()]
            .flatMap(snap => snap.roles)
            .find(r => r.id === roleId);
          if (!targetRole) throw new Error(`Unknown role for helper update: ${roleId}`);
          const orgSnap = getSnapshot(targetRole.orgId!);
          const roleObj = orgSnap.roles.find(r => r.id === roleId)!;
          roleObj.defaultHelperRoleId = helperId;
          continue;
        }

        const stepOrgId = resolveRef(step.org);
        const orgSnap = getSnapshot(stepOrgId);

        if (step.op === 'node') {
          const id = deriveId(step.key);
          keys[step.key] = id;
          pendingNodeIds.add(id);
          const parentId = step.parent ? resolveRef(step.parent) : undefined;
          const scopeRef = step.executionScope;
          const executionScope = scopeRef === undefined || scopeRef === 'world'
            ? { scope: 'world' as const, worldId }
            : { scope: 'node' as const, worldId, scopeId: resolveRef(scopeRef) };
          orgSnap.nodes.push({
            id,
            displayName: step.displayName,
            orgId: stepOrgId,
            ...(parentId !== undefined && { parentId }),
            kind: step.kind,
            carriesBudget: step.carriesBudget,
            carriesCredentials: step.carriesCredentials,
            ...(step.responsibility !== undefined && { responsibility: step.responsibility }),
            ...(step.rules !== undefined && { rules: step.rules }),
            executionScope,
            archived: false,
          });
        } else if (step.op === 'role') {
          const id = deriveId(step.key);
          keys[step.key] = id;
          pendingRoleIds.add(id);
          const nodeId = step.node ? resolveRef(step.node) : undefined;
          const executionScope = step.executionScope === 'world'
            ? { scope: 'world' as const, worldId }
            : { scope: 'node' as const, worldId, scopeId: resolveRef(step.executionScope) };
          const defaultHelperRoleId = step.defaultHelperRole
            ? resolveRef(step.defaultHelperRole)
            : undefined;
          orgSnap.roles.push({
            id,
            displayName: step.displayName,
            orgId: stepOrgId,
            ...(step.kind !== undefined && { kind: step.kind }),
            ...(nodeId !== undefined && { nodeId }),
            executionScope,
            responsibility: step.responsibility,
            ...(step.permissionTags !== undefined && { permissionTags: step.permissionTags }),
            ...(step.terminal !== undefined && { terminal: step.terminal }),
            ...(defaultHelperRoleId !== undefined && { defaultHelperRoleId }),
            archived: false,
          });
        } else if (step.op === 'link') {
          const fromId = resolveRef(step.from);
          const toId = resolveRef(step.to);
          const knownNode = (id: string) => pendingNodeIds.has(id) || orgSnap.nodes.some(n => n.id === id);
          const knownRole = (id: string) => id === 'raw' || pendingRoleIds.has(id) || orgSnap.roles.some(r => r.id === id);
          const subjectFor = (id: string) =>
            knownNode(id)
              ? { kind: 'node' as const, id }
              : knownRole(id)
                ? { kind: 'role' as const, id }
                : (() => {
                    throw new Error(`Unknown link endpoint: ${id}`);
                  })();
          orgSnap.relations.push({
            relationId: deriveId(`link:${orgSnap.relations.length}:${fromId}->${toId}`),
            kind: step.kind,
            from: subjectFor(fromId),
            to: subjectFor(toId),
            ...(step.responsibility !== undefined && { responsibility: step.responsibility }),
            orgId: stepOrgId,
          });
        }
      }

      for (const [id, snap] of pendingOrgSnapshots) {
        orgs.set(id, snap);
      }

      return { keys, revision };
    },

    async readOrg(orgId: string): Promise<OrgSnapshot> {
      const snapshot = orgs.get(orgId);
      if (!snapshot) {
        throw new Error(`Org not found: ${orgId}`);
      }
      return structuredClone(snapshot);
    },
  };

  return { host, orgs };
}

describe('template-runner, template-company, and constraints', () => {
  it('creates an empty org for flat-peer template, adds peers directly under org, and enforces sameLevel + RAW exception constraints', () => {
    const flat = loadTemplate(flatPeerDir);
    const steps = toCreateOrgSteps(flat, '协作小组');
    expect(steps).toEqual([{ op: 'org', key: 'org', displayName: '协作小组' }]);

    const snapshot: OrgSnapshot = {
      org: { id: 'org-flat', displayName: '协作小组', plugin: { id: 'test-flat-peer', version: '0.1.0' } },
      nodes: [],
      roles: [
        { id: 'r-peer-a', displayName: 'Peer A', orgId: 'org-flat', kind: 'peer-a' },
        { id: 'r-peer-b', displayName: 'Peer B', orgId: 'org-flat', kind: 'peer-b' },
      ],
      relations: [],
    };
    const addPeerA = toAddRoleSteps(flat, snapshot, { orgId: 'org-flat', kind: 'peer-a' });
    expect(addPeerA.steps).toHaveLength(1);
    expect(addPeerA.steps[0]).toMatchObject({ op: 'role', key: 'role', kind: 'peer-a', executionScope: 'world' });

    // Same-level peer delegate succeeds.
    expect(
      checkConstraints(flat, { op: 'delegate', callerRoleId: 'r-peer-a', targetIds: ['r-peer-b'], orgId: 'org-flat' }, snapshot),
    ).toEqual({ allow: true });

    // Cross-org target (not in same org / level) is rejected with reason.
    const crossOrg = checkConstraints(
      flat,
      { op: 'delegate', callerRoleId: 'r-peer-a', targetIds: ['foreign-role'], orgId: 'org-flat' },
      snapshot,
    );
    expect(crossOrg).toEqual({ allow: false, reason: '【待产品定】仅允许向同一组织里同层的岗位派活。' });

    // Adding a child role under peer-b puts it at depth 1 (cross-level), so peer-a -> child is rejected.
    const nestedSnapshot: OrgSnapshot = {
      ...snapshot,
      roles: [...snapshot.roles, { id: 'r-sub', displayName: 'Sub', orgId: 'org-flat' }],
      relations: [
        { relationId: 'rel-1', kind: 'sub', from: { kind: 'role', id: 'r-peer-b' }, to: { kind: 'role', id: 'r-sub' } },
      ],
    };
    const flatWithHierarchy = {
      ...flat,
      template: { ...flat.template, hierarchyLinkKinds: ['sub'] },
    };
    expect(
      checkConstraints(
        flatWithHierarchy,
        { op: 'delegate', callerRoleId: 'r-peer-a', targetIds: ['r-sub'], orgId: 'org-flat' },
        nestedSnapshot,
      ),
    ).toEqual({ allow: false, reason: '【待产品定】仅允许向同一组织里同层的岗位派活。' });

    // RAW exception allows RAW to delegate even when cross-level or external.
    expect(
      checkConstraints(
        flatWithHierarchy,
        { op: 'delegate', callerRoleId: 'raw', targetIds: ['r-sub'], orgId: 'org-flat' },
        nestedSnapshot,
      ),
    ).toEqual({ allow: true });

    // Unconstrained operation (send) passes.
    expect(
      checkConstraints(flat, { op: 'send', callerRoleId: 'r-peer-a', targetIds: ['foreign-role'], orgId: 'org-flat' }, snapshot),
    ).toEqual({ allow: true });
  });

  it('supports down, up, adjacent, any, and none constraint directions plus optional soul in role steps', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'rd-tpl-rules-'));
    try {
      cpSync(companyDir, tmp, { recursive: true });
      const tpl = JSON.parse(readFileSync(join(tmp, 'template.json'), 'utf8'));
      tpl.constraints = [
        { ops: ['delegate'], direction: 'down', allowRaw: true, reason: '只能往下派活' },
        { ops: ['send'], direction: 'up', allowRaw: false, reason: '只能往上汇报' },
        { ops: ['link'], direction: 'adjacent', allowRaw: false, reason: '只能连相邻一级' },
        { ops: ['archive'], direction: 'none', allowRaw: true, reason: '禁止归档' },
        { ops: ['spawnWorker'], direction: 'any', allowRaw: false },
      ];
      writeFileSync(join(tmp, 'template.json'), JSON.stringify(tpl, null, 2));
      const leaderMd = readFileSync(join(tmp, 'roles/leader.md'), 'utf8')
        .replace('terminal: false\n', 'terminal: false\nsoul: 沉稳果断\n');
      writeFileSync(join(tmp, 'roles/leader.md'), leaderMd);

      const loaded = loadTemplate(tmp);
      const bizSnap: OrgSnapshot = {
        org: { id: 'org-1', displayName: '实验组织', plugin: { id: 'template-company', version: '0.1.0' } },
        nodes: [{
          id: 'n-biz',
          displayName: '主业务',
          orgId: 'org-1',
          kind: 'business',
          carriesBudget: true,
          carriesCredentials: true,
          archived: false,
        }],
        roles: [],
        relations: [],
      };
      const leaderBuilt = toAddRoleSteps(loaded, bizSnap, { orgId: 'org-1', kind: 'leader', nodeId: 'n-biz' });
      const leaderStep = leaderBuilt.steps.find(
        (s): s is Extract<ApplyStep, { op: 'role' }> => s.op === 'role',
      );
      expect(leaderStep?.soul).toBe('沉稳果断');

      const snapshot: OrgSnapshot = {
        org: { id: 'org-1', displayName: '实验组织', plugin: { id: 'template-company', version: '0.1.0' } },
        nodes: [],
        roles: [
          { id: 'r-leader', displayName: 'Leader', orgId: 'org-1' },
          { id: 'r-pm', displayName: 'PM', orgId: 'org-1' },
          { id: 'r-worker', displayName: 'Worker', orgId: 'org-1' },
        ],
        relations: [
          { relationId: 'e0', kind: 'link', from: { kind: 'role', id: 'raw' }, to: { kind: 'role', id: 'r-leader' } },
          { relationId: 'e1', kind: 'link', from: { kind: 'role', id: 'r-leader' }, to: { kind: 'role', id: 'r-pm' } },
          { relationId: 'e2', kind: 'link', from: { kind: 'role', id: 'r-pm' }, to: { kind: 'role', id: 'r-worker' } },
        ],
      };

      expect(checkConstraints(loaded, { op: 'delegate', callerRoleId: 'r-leader', targetIds: ['r-worker'], orgId: 'org-1' }, snapshot)).toEqual({ allow: true });
      expect(checkConstraints(loaded, { op: 'delegate', callerRoleId: 'r-pm', targetIds: ['r-leader'], orgId: 'org-1' }, snapshot)).toEqual({ allow: false, reason: '只能往下派活' });
      expect(checkConstraints(loaded, { op: 'send', callerRoleId: 'r-worker', targetIds: ['r-leader'], orgId: 'org-1' }, snapshot)).toEqual({ allow: true });
      expect(checkConstraints(loaded, { op: 'send', callerRoleId: 'raw', targetIds: ['r-leader'], orgId: 'org-1' }, snapshot)).toEqual({ allow: false, reason: '只能往上汇报' });
      expect(checkConstraints(loaded, { op: 'link', callerRoleId: 'r-leader', targetIds: ['r-pm'], orgId: 'org-1' }, snapshot)).toEqual({ allow: true });
      expect(checkConstraints(loaded, { op: 'link', callerRoleId: 'r-leader', targetIds: ['r-worker'], orgId: 'org-1' }, snapshot)).toEqual({ allow: false, reason: '只能连相邻一级' });
      expect(checkConstraints(loaded, { op: 'archive', callerRoleId: 'r-leader', targetIds: ['r-pm'], orgId: 'org-1' }, snapshot)).toEqual({ allow: false, reason: '禁止归档' });
      expect(checkConstraints(loaded, { op: 'archive', callerRoleId: 'raw', targetIds: ['r-pm'], orgId: 'org-1' }, snapshot)).toEqual({ allow: true });
      expect(checkConstraints(loaded, { op: 'spawnWorker', callerRoleId: 'r-worker', targetIds: [], orgId: 'org-1' }, snapshot)).toEqual({ allow: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects all four invalid template fixtures with exact file and location details', () => {
    const cases: Array<[string, string, string]> = [
      ['invalid-key-mismatch', 'template.json', 'hierarchy[0].to'],
      ['invalid-hierarchy-cycle', 'template.json', 'hierarchy[1]'],
      ['invalid-node-cycle', 'template.json', 'nodeKinds.layer-b.parents'],
      ['invalid-constraint', 'template.json', 'constraints[0].direction'],
    ];

    for (const [fixtureName, expectedFile, expectedLocation] of cases) {
      let caught: unknown;
      try {
        loadTemplate(join(fixturesDir, fixtureName));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TemplateValidationError);
      const err = caught as TemplateValidationError;
      expect(err.file).toBe(expectedFile);
      expect(err.location).toBe(expectedLocation);
      expect(err.message).toContain(expectedFile);
      expect(err.message).toContain(expectedLocation);
    }

    // Also reject unlisted role markdown files with exact file and location.
    const tmp = mkdtempSync(join(tmpdir(), 'rd-tpl-bad-role-'));
    try {
      cpSync(flatPeerDir, tmp, { recursive: true });
      writeFileSync(
        join(tmp, 'roles/extra.md'),
        '---\ndisplayName: Extra\nresponsibility: test\nplacedIn: ["org"]\n---\nhello\n',
      );
      let caught: unknown;
      try {
        loadTemplate(tmp);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TemplateValidationError);
      expect((caught as TemplateValidationError).file).toBe('roles/extra.md');
      expect((caught as TemplateValidationError).location).toBe('roleKinds');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs all five PluginModule tools with a fake host, creates two empty isolated orgs, populates by kind, builds org charts, and handles uninstall/restore', async () => {
    const companyManifest = loadTemplate(companyDir).manifest;
    const flatManifest = loadTemplate(flatPeerDir).manifest;
    const dependents: InstalledPlugin[] = [
      { manifest: companyManifest, dir: companyDir },
      { manifest: flatManifest, dir: flatPeerDir },
    ];

    const instanceRunner = createTemplateRunner();
    expect(runner.tools().map(t => t.name)).toEqual([
      'templates.list',
      'templates.createOrganization',
      'templates.addNode',
      'templates.addRole',
      'templates.orgChart',
    ]);
    instanceRunner.setDependents(dependents);

    const { host, orgs } = createFakeHost('world-test-1', dependents);

    // 1. templates.list
    const listed = await instanceRunner.callTool('templates.list', {}, host) as {
      templates: Array<{
        id: string;
        defaultName: string;
        nodeKinds: Array<{ kind: string; parents: string[] }>;
        roleKinds: Array<{ kind: string; placedIn: string[] }>;
        hierarchy: Array<{ from: string; to: string }>;
      }>;
    };
    expect(listed.templates.map(t => t.id)).toEqual(['template-company', 'test-flat-peer']);
    expect(listed.templates[0]!.defaultName).toBe('公司');
    expect(listed.templates[0]!.roleKinds.map(r => r.kind)).toEqual(['leader', 'pm', 'worker']);
    expect(listed.templates[0]!.nodeKinds.map(n => `${n.kind}:${n.parents.join(',')}`)).toEqual([
      'business:org',
      'department:business',
    ]);

    // 2. templates.createOrganization twice from template-company -> empty orgs!
    const org1 = await instanceRunner.callTool(
      'templates.createOrganization',
      { templateId: 'template-company', name: '跨境电商' },
      host,
    ) as { orgId: string; displayName: string; templateId: string };
    const org2 = await instanceRunner.callTool(
      'templates.createOrganization',
      { templateId: 'template-company', name: '内容' },
      host,
    ) as { orgId: string; displayName: string; templateId: string };

    expect(org1.orgId).not.toBe(org2.orgId);
    expect(orgs.get(org1.orgId)?.nodes).toEqual([]);
    expect(orgs.get(org1.orgId)?.roles).toEqual([]);
    expect(orgs.get(org2.orgId)?.nodes).toEqual([]);
    expect(orgs.get(org2.orgId)?.roles).toEqual([]);

    // Populate org1 & org2 with addNode + addRole.
    const populate = async (orgId: string, bizName: string) => {
      const biz = await instanceRunner.callTool('templates.addNode', { orgId, kind: 'business', name: bizName }, host) as { nodeId: string };
      const dept = await instanceRunner.callTool('templates.addNode', { orgId, kind: 'department', name: '产研部', parentNodeId: biz.nodeId }, host) as { nodeId: string };
      const leader = await instanceRunner.callTool('templates.addRole', { orgId, kind: 'leader', nodeId: biz.nodeId }, host) as { roleId: string };
      const pm = await instanceRunner.callTool('templates.addRole', { orgId, kind: 'pm', nodeId: dept.nodeId }, host) as { roleId: string };
      const worker = await instanceRunner.callTool('templates.addRole', { orgId, kind: 'worker', nodeId: dept.nodeId }, host) as { roleId: string };
      return { biz: biz.nodeId, dept: dept.nodeId, leader: leader.roleId, pm: pm.roleId, worker: worker.roleId };
    };
    const p1 = await populate(org1.orgId, '美区业务');
    const p2 = await populate(org2.orgId, '内容业务');
    expect(p1.leader).not.toBe(p2.leader);

    // 3. templates.orgChart produces two independent Leader -> PM -> Worker trees (with raw -> Leader in otherLinks)
    const chart1 = await instanceRunner.callTool('templates.orgChart', { orgId: org1.orgId }, host) as {
      templateInstalled: boolean;
      trees: Array<{ displayName: string; children: Array<{ displayName: string; children: Array<{ displayName: string }> }> }>;
      relations: OrgRelationSnapshot[];
      otherLinks: OrgRelationSnapshot[];
    };
    const chart2 = await instanceRunner.callTool('templates.orgChart', { orgId: org2.orgId }, host) as typeof chart1;
    expect(chart1.templateInstalled).toBe(true);
    expect(chart1.trees).toHaveLength(1);
    expect(chart1.trees[0]!.displayName).toBe('Leader');
    expect(chart1.trees[0]!.children[0]!.displayName).toBe('PM');
    expect(chart1.trees[0]!.children[0]!.children[0]!.displayName).toBe('Worker');
    expect(chart1.otherLinks).toHaveLength(1);
    expect(chart1.otherLinks[0]!.from).toEqual({ kind: 'role', id: 'raw' });
    expect(chart1.relations).toHaveLength(3);
    expect(chart1.relations.some(r => r.kind === 'link' && r.from.id === p1.leader && r.to.id === p1.pm && r.responsibility === '分解业务需求并组织交付')).toBe(true);
    expect(chart1.relations.some(r => r.kind === 'link' && r.from.id === p1.pm && r.to.id === p1.worker && r.responsibility === '执行具体任务并提交成果')).toBe(true);

    expect(chart2.templateInstalled).toBe(true);
    expect(chart2.trees[0]!.displayName).toBe('Leader');
    expect(chart2.trees[0]!.children[0]!.children[0]!.displayName).toBe('Worker');

    // Direct orgChart pure function check on flat template produces two top-level roots.
    const flatOrg = await instanceRunner.callTool(
      'templates.createOrganization',
      { templateId: 'test-flat-peer', name: '平级组' },
      host,
    ) as { orgId: string };
    await instanceRunner.callTool('templates.addRole', { orgId: flatOrg.orgId, kind: 'peer-a' }, host);
    await instanceRunner.callTool('templates.addRole', { orgId: flatOrg.orgId, kind: 'peer-b' }, host);
    const flatChart = orgChart(await host.readOrg(flatOrg.orgId), loadTemplate(flatPeerDir));
    expect(flatChart.trees.map(t => t.displayName)).toEqual(['Peer A', 'Peer B']);
    expect(flatChart.trees.every(t => t.children.length === 0)).toBe(true);

    // Uninstall template-company: list omits it, addRole/addNode fail, orgChart falls back to flat links, check() throws, restore brings tree back.
    instanceRunner.setDependents([{ manifest: flatManifest, dir: flatPeerDir }]);
    const listedAfterUninstall = await instanceRunner.callTool('templates.list', {}, host) as {
      templates: Array<{ id: string }>;
    };
    expect(listedAfterUninstall.templates.map(t => t.id)).toEqual(['test-flat-peer']);
    await expect(
      instanceRunner.callTool('templates.addNode', { orgId: org1.orgId, kind: 'business', name: '额外业务' }, host),
    ).rejects.toThrow();

    const chartAfterUninstall = await instanceRunner.callTool('templates.orgChart', { orgId: org1.orgId }, host) as {
      templateInstalled: boolean;
      trees: unknown[];
      roles: OrgRoleSnapshot[];
      relations: OrgRelationSnapshot[];
      otherLinks: OrgRelationSnapshot[];
    };
    expect(chartAfterUninstall.templateInstalled).toBe(false);
    expect(chartAfterUninstall.trees).toEqual([]);
    expect(chartAfterUninstall.roles).toHaveLength(3);
    expect(chartAfterUninstall.relations).toHaveLength(3);
    expect(chartAfterUninstall.otherLinks).toHaveLength(3);
    expect(() =>
      instanceRunner.check?.('template-company', { op: 'delegate', callerRoleId: 'r1', targetIds: ['r2'], orgId: org1.orgId }, orgs.get(org1.orgId)!),
    ).toThrow();

    instanceRunner.setDependents(dependents);
    const chartRestored = await instanceRunner.callTool('templates.orgChart', { orgId: org1.orgId }, host) as typeof chart1;
    expect(chartRestored.templateInstalled).toBe(true);
    expect(chartRestored.trees).toHaveLength(1);

    await expect(
      instanceRunner.callTool('templates.createOrganization', { templateId: 'missing', name: 'x' }, host),
    ).rejects.toThrow();
    await expect(
      instanceRunner.callTool('templates.createOrganization', { templateId: 'template-company', name: ' ' }, host),
    ).rejects.toThrow();

    // Templated roles omit permissionMode / selection so newly created roles default to Full Access across drivers.
    const tpl = loadTemplate(companyDir);
    for (const step of toCreateOrgSteps(tpl, 'T')) {
      expect(step).not.toHaveProperty('permissionMode');
      if ('selection' in step) expect((step as { selection?: Record<string, unknown> }).selection).not.toHaveProperty('permissionMode');
    }
    const org1Snap = await host.readOrg(org1.orgId);
    expect(org1Snap.roles.length).toBeGreaterThanOrEqual(3);
    for (const role of org1Snap.roles) {
      expect(role).not.toHaveProperty('permissionMode');
      expect(role).not.toHaveProperty('selection');
    }
  });
});
