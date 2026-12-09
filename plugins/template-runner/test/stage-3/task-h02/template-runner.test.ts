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
  toApplySteps,
} from '../../../src/index.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const runnerDir = resolve(testDir, '../../..');
const pluginsRoot = resolve(runnerDir, '..');
const companyDir = join(pluginsRoot, 'template-company');
const fixturesDir = join(runnerDir, 'test/fixtures');
const legacyDefaultDir = join(fixturesDir, 'legacy-default');
const flatPeerDir = join(fixturesDir, 'flat-peer');

type LegacyRoleJson = {
  key: string;
  displayName: string;
  executionScope?: { kind: 'world' } | { kind: 'node'; nodeKey: string };
  terminal?: boolean;
  responsibility?: string;
  prompt?: string;
  contextHint?: string;
  escalationHint?: string;
};

type LegacyWorldJson = {
  nodes: Array<{
    key: string;
    nodeKind: string;
    displayName: string;
    responsibility?: string;
  }>;
  relations: Array<{
    kind: string;
    from: { kind: 'role' | 'node'; key: string };
    to: { kind: 'role' | 'node'; key: string };
    responsibility?: string;
  }>;
};

function expectedLegacyPrompt(role: LegacyRoleJson): string {
  return [role.prompt, role.contextHint, role.escalationHint]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n');
}

function createFakeHost(worldId: string, dependents: readonly InstalledPlugin[]): {
  host: PluginHost;
  orgs: Map<string, OrgSnapshot>;
} {
  const orgs = new Map<string, OrgSnapshot>();
  const pluginById = new Map(dependents.map(plugin => [plugin.manifest.id, plugin]));
  let orgSeq = 0;
  let revision = 0;

  const host: PluginHost = {
    async apply(asPlugin: string, requestId: string, steps: ApplyStep[]): Promise<ApplyReceipt> {
      const plugin = pluginById.get(asPlugin);
      if (!plugin) {
        throw new Error(`Unauthorized or unknown plugin: ${asPlugin}`);
      }
      if (!requestId.trim()) {
        throw new Error('requestId must be non-empty');
      }

      orgSeq += 1;
      revision += 1;
      const keys: Record<string, string> = {};
      const nodeIds = new Set<string>();
      const roleIds = new Set<string>(['raw']);

      let orgId = '';
      let orgDisplayName = '';
      const nodes: OrgNodeSnapshot[] = [];
      const roles: OrgRoleSnapshot[] = [];
      const relations: OrgRelationSnapshot[] = [];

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
        createHash('sha256').update(JSON.stringify([worldId, orgSeq, localKey])).digest('hex').slice(0, 16);

      for (const step of steps) {
        if (step.op === 'org') {
          if (orgId) throw new Error('Only one org step allowed');
          orgId = deriveId(step.key);
          orgDisplayName = step.displayName;
          keys[step.key] = orgId;
          continue;
        }

        const stepOrgId = resolveRef(step.org);
        if (stepOrgId !== orgId) {
          throw new Error(`Step org mismatch: expected ${orgId}, got ${stepOrgId}`);
        }

        if (step.op === 'node') {
          const id = deriveId(step.key);
          keys[step.key] = id;
          nodeIds.add(id);
          const scopeRef = step.executionScope;
          const executionScope = scopeRef === undefined || scopeRef === 'world'
            ? { scope: 'world' as const, worldId }
            : { scope: 'node' as const, worldId, scopeId: resolveRef(scopeRef) };
          nodes.push({
            id,
            displayName: step.displayName,
            orgId,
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
          roleIds.add(id);
          const executionScope = step.executionScope === 'world'
            ? { scope: 'world' as const, worldId }
            : { scope: 'node' as const, worldId, scopeId: resolveRef(step.executionScope) };
          const defaultHelperRoleId = step.defaultHelperRole
            ? resolveRef(step.defaultHelperRole)
            : undefined;
          roles.push({
            id,
            displayName: step.displayName,
            orgId,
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
          const subjectFor = (id: string) =>
            nodeIds.has(id)
              ? { kind: 'node' as const, id }
              : roleIds.has(id)
                ? { kind: 'role' as const, id }
                : (() => {
                    throw new Error(`Unknown link endpoint: ${id}`);
                  })();
          relations.push({
            relationId: deriveId(`link:${relations.length}:${fromId}->${toId}`),
            kind: step.kind,
            from: subjectFor(fromId),
            to: subjectFor(toId),
            ...(step.responsibility !== undefined && { responsibility: step.responsibility }),
            orgId,
          });
        }
      }

      orgs.set(orgId, {
        org: {
          id: orgId,
          displayName: orgDisplayName,
          plugin: { id: plugin.manifest.id, version: plugin.manifest.version },
          version: 1,
          archived: false,
        },
        nodes,
        roles,
        relations,
      });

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

describe('Task-H02 template-runner, template-company, and constraints', () => {
  it('loads plugins/template-company and produces verbatim legacy-default prompts, responsibilities, scopes, and links', () => {
    const company = loadTemplate(companyDir);
    expect(company.manifest).toEqual({
      id: 'template-company',
      version: '0.1.0',
      name: '公司模板',
      description: expect.any(String),
      kind: 'template',
      requires: ['template-runner@1'],
    });
    expect(company.template.nodeKinds).toEqual({
      business: { displayName: '业务', carriesBudget: true, carriesCredentials: true },
      department: { displayName: '部门', carriesBudget: false, carriesCredentials: false },
    });
    expect(company.template.defaultHelperRole).toBe('worker');
    expect(company.template.hierarchyLinkKinds).toEqual(['link']);
    expect(company.template.constraints).toEqual([]);

    const legacyWorld = JSON.parse(readFileSync(join(legacyDefaultDir, 'world.json'), 'utf8')) as LegacyWorldJson;
    const steps = toApplySteps(company, '跨境电商');

    expect(steps[0]).toEqual({ op: 'org', key: 'org', displayName: '跨境电商' });
    const nodeSteps = steps.filter((s): s is Extract<ApplyStep, { op: 'node' }> => s.op === 'node');
    expect(nodeSteps).toEqual([
      {
        op: 'node',
        key: 'node:business',
        org: { key: 'org' },
        displayName: legacyWorld.nodes[0]!.displayName,
        kind: 'business',
        carriesBudget: true,
        carriesCredentials: true,
        responsibility: legacyWorld.nodes[0]!.responsibility,
        executionScope: { key: 'node:business' },
      },
    ]);

    const roleSteps = steps.filter((s): s is Extract<ApplyStep, { op: 'role' }> => s.op === 'role');
    // worker is emitted before leader and pm so defaultHelperRole { key: 'role:worker' } is already defined.
    expect(roleSteps.map(s => s.key)).toEqual(['role:worker', 'role:leader', 'role:pm']);

    for (const roleKey of ['leader', 'pm', 'worker'] as const) {
      const legacyRole = JSON.parse(
        readFileSync(join(legacyDefaultDir, 'roles', `${roleKey}.json`), 'utf8'),
      ) as LegacyRoleJson;
      const step = roleSteps.find(s => s.key === `role:${roleKey}`)!;
      expect(step.displayName).toBe(legacyRole.displayName);
      expect(step.responsibility).toBe(legacyRole.responsibility);
      expect(step.executionScope).toEqual({ key: 'node:business' });
      expect(step.terminal).toBe(legacyRole.terminal);
      expect(step.prompt).toBe(expectedLegacyPrompt(legacyRole));
      if (roleKey === 'worker') {
        expect(step.defaultHelperRole).toBeUndefined();
      } else {
        expect(step.defaultHelperRole).toEqual({ key: 'role:worker' });
      }
    }

    const linkSteps = steps.filter((s): s is Extract<ApplyStep, { op: 'link' }> => s.op === 'link');
    expect(linkSteps).toEqual([
      {
        op: 'link',
        org: { key: 'org' },
        kind: legacyWorld.relations[0]!.kind,
        from: { id: 'raw' },
        to: { key: 'role:leader' },
        responsibility: legacyWorld.relations[0]!.responsibility,
      },
      {
        op: 'link',
        org: { key: 'org' },
        kind: legacyWorld.relations[1]!.kind,
        from: { key: 'role:leader' },
        to: { key: 'role:pm' },
        responsibility: legacyWorld.relations[1]!.responsibility,
      },
      {
        op: 'link',
        org: { key: 'org' },
        kind: legacyWorld.relations[2]!.kind,
        from: { key: 'role:pm' },
        to: { key: 'role:worker' },
        responsibility: legacyWorld.relations[2]!.responsibility,
      },
    ]);

    // Default org name when name parameter is omitted.
    expect(toApplySteps(company)[0]).toEqual({ op: 'org', key: 'org', displayName: '公司' });
  });

  it('produces zero-link steps for flat-peer template and enforces sameLevel + RAW exception constraints', () => {
    const flat = loadTemplate(flatPeerDir);
    const steps = toApplySteps(flat, '协作小组');
    expect(steps.filter(s => s.op === 'node')).toEqual([]);
    expect(steps.filter(s => s.op === 'link')).toEqual([]);
    expect(steps.filter(s => s.op === 'role').map(s => s.key)).toEqual(['role:peer-a', 'role:peer-b']);

    const snapshot: OrgSnapshot = {
      org: { id: 'org-flat', displayName: '协作小组', plugin: { id: 'test-flat-peer', version: '0.1.0' } },
      nodes: [],
      roles: [
        { id: 'r-peer-a', displayName: 'Peer A', orgId: 'org-flat' },
        { id: 'r-peer-b', displayName: 'Peer B', orgId: 'org-flat' },
      ],
      relations: [],
    };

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
    const tmp = mkdtempSync(join(tmpdir(), 'rd-h02-rules-'));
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
      const leaderStep = toApplySteps(loaded, '实验组织').find(
        (s): s is Extract<ApplyStep, { op: 'role' }> => s.op === 'role' && s.key === 'role:leader',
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

  it('rejects the three invalid template fixtures with exact file and location details', () => {
    const cases: Array<[string, string, string]> = [
      ['invalid-key-mismatch', 'template.json', 'relations[0].to.key'],
      ['invalid-hierarchy-cycle', 'template.json', 'relations[1]'],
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

    // Also verify role markdown frontmatter key mismatch reports exact role file and frontmatter.key.
    const tmp = mkdtempSync(join(tmpdir(), 'rd-h02-bad-role-'));
    try {
      cpSync(flatPeerDir, tmp, { recursive: true });
      writeFileSync(
        join(tmp, 'roles/peer-a.md'),
        '---\nkey: wrong-key\ndisplayName: Peer A\nresponsibility: test\n---\nhello\n',
      );
      let caught: unknown;
      try {
        loadTemplate(tmp);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TemplateValidationError);
      expect((caught as TemplateValidationError).file).toBe('roles/peer-a.md');
      expect((caught as TemplateValidationError).location).toBe('frontmatter.key');

      // Private permission tag & missing role file & unlisted role file & non-carrier scope.
      writeFileSync(
        join(tmp, 'roles/peer-a.md'),
        '---\ndisplayName: Peer A\nresponsibility: test\npermissionTags:\n  - owner.private\n---\nhello\n',
      );
      expect(() => loadTemplate(tmp)).toThrowError(/owner\.private|私料/);

      writeFileSync(
        join(tmp, 'roles/extra.md'),
        '---\ndisplayName: Extra\nresponsibility: test\n---\nhello\n',
      );
      expect(() => loadTemplate(tmp)).toThrowError(/roles\/extra\.md/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs all three PluginModule tools with a fake host, creates two isolated orgs, builds org charts, and handles uninstall/restore', async () => {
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
      'templates.orgChart',
    ]);
    instanceRunner.setDependents(dependents);

    const { host, orgs } = createFakeHost('world-test-1', dependents);

    // 1. templates.list
    const listed = await instanceRunner.callTool('templates.list', {}, host) as {
      templates: Array<{ id: string; valid: boolean; roles: Array<{ key: string }> }>;
    };
    expect(listed.templates.map(t => t.id)).toEqual(['template-company', 'test-flat-peer']);
    expect(listed.templates.every(t => t.valid)).toBe(true);

    // 2. templates.createOrganization twice from template-company
    const org1 = await instanceRunner.callTool(
      'templates.createOrganization',
      { templateId: 'template-company', name: '跨境电商' },
      host,
    ) as { orgId: string; displayName: string; templateId: string; keys: Record<string, string> };
    const org2 = await instanceRunner.callTool(
      'templates.createOrganization',
      { templateId: 'template-company', name: '内容' },
      host,
    ) as { orgId: string; displayName: string; templateId: string; keys: Record<string, string> };

    expect(org1.orgId).not.toBe(org2.orgId);
    expect(org1.keys['role:leader']).not.toBe(org2.keys['role:leader']);
    expect(orgs.get(org1.orgId)?.org.plugin).toEqual({ id: 'template-company', version: '0.1.0' });
    expect(orgs.get(org2.orgId)?.org.plugin).toEqual({ id: 'template-company', version: '0.1.0' });

    // 3. templates.orgChart produces two independent Leader -> PM -> Worker trees (with raw -> Leader in otherLinks)
    const chart1 = await instanceRunner.callTool('templates.orgChart', { orgId: org1.orgId }, host) as {
      templateInstalled: boolean;
      trees: Array<{ displayName: string; children: Array<{ displayName: string; children: Array<{ displayName: string }> }> }>;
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

    expect(chart2.templateInstalled).toBe(true);
    expect(chart2.trees[0]!.displayName).toBe('Leader');
    expect(chart2.trees[0]!.children[0]!.children[0]!.displayName).toBe('Worker');

    // Direct orgChart pure function check on flat template produces two top-level roots.
    const flatOrg = await instanceRunner.callTool(
      'templates.createOrganization',
      { templateId: 'test-flat-peer', name: '平级组' },
      host,
    ) as { orgId: string };
    const flatChart = orgChart(await host.readOrg(flatOrg.orgId), loadTemplate(flatPeerDir));
    expect(flatChart.trees.map(t => t.displayName)).toEqual(['Peer A', 'Peer B']);
    expect(flatChart.trees.every(t => t.children.length === 0)).toBe(true);

    // Uninstall template-company: list omits it, orgChart falls back to flat links, check() throws (unavailable), restore brings tree back.
    instanceRunner.setDependents([{ manifest: flatManifest, dir: flatPeerDir }]);
    const listedAfterUninstall = await instanceRunner.callTool('templates.list', {}, host) as {
      templates: Array<{ id: string }>;
    };
    expect(listedAfterUninstall.templates.map(t => t.id)).toEqual(['test-flat-peer']);
    const chartAfterUninstall = await instanceRunner.callTool('templates.orgChart', { orgId: org1.orgId }, host) as {
      templateInstalled: boolean;
      trees: unknown[];
      roles: OrgRoleSnapshot[];
      otherLinks: OrgRelationSnapshot[];
    };
    expect(chartAfterUninstall.templateInstalled).toBe(false);
    expect(chartAfterUninstall.trees).toEqual([]);
    expect(chartAfterUninstall.roles).toHaveLength(3);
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
  });
});
