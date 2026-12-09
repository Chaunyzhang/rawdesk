import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assignmentHandlers, peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { createWorldConstraintPort, orgSnapshotFromState } from '@rawdesk/command-runtime/constraint-port';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import { type CreateWorldRequest, type ExecutionScope, type RoleAddress, type WireCommandEnvelope, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { OrganizationObject, OrganizationRelation, PluginSource } from '@rawdesk/contracts/organization';
import { createPluginHost } from '@rawdesk/extensions/host';
import type { ConstraintQuery } from '@rawdesk/extensions/plugin-api';
import { PluginRegistryError, scanPlugins } from '@rawdesk/extensions/registry';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { readOrg } from '@rawdesk/organization/org';
import { organizationObject } from '@rawdesk/organization/relations';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { checkRoleReadiness } from '../../../src/execution/role-readiness.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../../..');
const pluginsRoot = join(repoRoot, 'plugins');
const fixturesRoot = join(pluginsRoot, 'template-runner/test/fixtures');
const companySrc = join(pluginsRoot, 'template-company');
const runnerSrc = join(pluginsRoot, 'template-runner');

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function copyDir(src: string, dest: string) {
  const srcDir = join(src, 'src');
  const testDir = join(src, 'test');
  const nodeModulesDir = join(src, 'node_modules');
  cpSync(src, dest, {
    recursive: true,
    filter: entry => entry !== nodeModulesDir && entry !== srcDir && entry !== testDir,
  });
}

describe('Task-H03 Plugin Registry & Host', () => {
  it('merges preinstalled/user plugins, masks uninstalls cleanly, restores, and surfaces missingRequires', async () => {
    const tmp = makeTmp('rd-h03-reg-');
    const pre = join(tmp, 'preinstalled');
    const user = join(tmp, 'user');
    mkdirSync(pre, { recursive: true });
    mkdirSync(user, { recursive: true });
    copyDir(runnerSrc, join(pre, 'template-runner'));
    copyDir(companySrc, join(pre, 'template-company'));

    const host = createPluginHost({ preinstalledDir: pre, userDir: user });
    await host.ready;
    expect(host.list().map(p => `${p.id}:${p.source}:${p.available}`)).toEqual([
      'template-company:preinstalled:true',
      'template-runner:preinstalled:true',
    ]);

    // Installing user template with same id overrides preinstalled copy.
    const overrideSrc = join(tmp, 'override-company');
    copyDir(companySrc, overrideSrc);
    const overriddenManifest = JSON.parse(readFileSync(join(overrideSrc, 'plugin.json'), 'utf8'));
    overriddenManifest.version = '0.2.0';
    writeFileSync(join(overrideSrc, 'plugin.json'), JSON.stringify(overriddenManifest, null, 2));
    const installedOverride = await host.install(overrideSrc);
    expect(installedOverride).toMatchObject({ id: 'template-company', version: '0.2.0', source: 'user', available: true });

    // Uninstalling user override removes user copy AND masks preinstalled copy from normal listing.
    await host.uninstall('template-company');
    expect(existsSync(join(user, 'template-company'))).toBe(false);
    expect(host.list().map(p => p.id)).toEqual(['template-runner']);
    expect(host.list(true).find(p => p.id === 'template-company')).toMatchObject({
      id: 'template-company',
      source: 'preinstalled',
      available: false,
    });

    // Restoring removes mask and reactivates preinstalled plugin.
    const restored = await host.restore('template-company');
    expect(restored).toMatchObject({ id: 'template-company', version: '0.1.0', source: 'preinstalled', available: true });

    // Uninstalling provider marks dependent missingRequires instead of crashing.
    await host.uninstall('template-runner');
    expect(host.list().find(p => p.id === 'template-company')).toMatchObject({
      available: false,
      missingRequires: ['template-runner@1'],
    });
    await host.restore('template-runner');
    expect(host.list().find(p => p.id === 'template-company')?.available).toBe(true);
    expect(scanPlugins({ preinstalledDir: join(tmp, 'absent'), userDir: join(tmp, 'also-absent') }).merged.size).toBe(0);
  });

  it('forbids module install into user dir, rejects invalid fixtures, and enforces capability intersection + brake exclusions', async () => {
    const tmp = makeTmp('rd-h03-cap-');
    const pre = join(tmp, 'preinstalled');
    const user = join(tmp, 'user');
    mkdirSync(pre, { recursive: true });
    mkdirSync(user, { recursive: true });
    copyDir(runnerSrc, join(pre, 'template-runner'));
    copyDir(companySrc, join(pre, 'template-company'));

    // Also add a read-only module plugin in preinstalled dir to test intersection & brake ban.
    const modDir = join(pre, 'helper-mod');
    mkdirSync(modDir, { recursive: true });
    writeFileSync(join(modDir, 'plugin.json'), JSON.stringify({
      id: 'helper-mod',
      version: '1.0.0',
      name: 'Helper Mod',
      description: 'Read-only module',
      kind: 'module',
      entry: 'index.mjs',
      capabilities: ['organization.read'],
    }));
    writeFileSync(join(modDir, 'index.mjs'), `
      export default {
        setDependents() {},
        tools() { return [{ name: 'mod.tryApply', description: 'try', inputSchema: { type: 'object', additionalProperties: false } }]; },
        async callTool(name, input, host) {
          if (name === 'mod.tryApply') return await host.apply('template-company', 'req-1', []);
          return { ok: true };
        },
      };
    `);

    const host = createPluginHost({ preinstalledDir: pre, userDir: user });
    await host.ready;

    // 1. User install of kind='module' is refused.
    await expect(host.install(modDir)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', location: 'plugin.json.kind' });

    // 2. Brake capabilities in manifest are rejected.
    const brakeTpl = join(tmp, 'brake-tpl');
    copyDir(join(fixturesRoot, 'flat-peer'), brakeTpl);
    const m = JSON.parse(readFileSync(join(brakeTpl, 'plugin.json'), 'utf8'));
    m.id = 'brake-tpl';
    m.capabilities = ['budget.setLimit'];
    writeFileSync(join(brakeTpl, 'plugin.json'), JSON.stringify(m, null, 2));
    await expect(host.install(brakeTpl)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    // 3. Three invalid template fixtures fail cleanly with file:location details.
    for (const [dirName, locPart] of [
      ['invalid-key-mismatch', 'template.json:relations[0].to.key'],
      ['invalid-hierarchy-cycle', 'template.json:relations[1]'],
      ['invalid-constraint', 'template.json:constraints[0].direction'],
    ] as const) {
      await expect(host.install(join(fixturesRoot, dirName))).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        location: locPart,
      });
    }

    // 4. Capability intersection: helper-mod only declares 'organization.read', so calling host.apply is denied.
    await expect(host.callTool({ pluginId: 'helper-mod', name: 'mod.tryApply', input: {} }, {
      principal: 'owner',
      subjectId: 'owner',
      async applyOrganization() { throw new Error('must not reach host applyOrganization'); },
      async readOrganization() { throw new Error('unused'); },
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    // 5. Dependent template without 'organization.apply' in capabilities cannot invoke host.apply via runner either.
    const readOnlyTpl = join(tmp, 'ro-tpl');
    copyDir(join(fixturesRoot, 'flat-peer'), readOnlyTpl);
    const roManifest = JSON.parse(readFileSync(join(readOnlyTpl, 'plugin.json'), 'utf8'));
    roManifest.id = 'ro-tpl';
    roManifest.capabilities = ['organization.read'];
    writeFileSync(join(readOnlyTpl, 'plugin.json'), JSON.stringify(roManifest, null, 2));
    await host.install(readOnlyTpl);

    await expect(host.callTool({
      pluginId: 'template-runner',
      name: 'templates.createOrganization',
      input: { templateId: 'ro-tpl', name: '无写权组织' },
    }, {
      principal: 'owner',
      subjectId: 'owner',
      async applyOrganization() { throw new Error('must not reach host applyOrganization'); },
      async readOrganization() { throw new Error('unused'); },
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});

describe('Task-H03 ConstraintPort across all 6 command hooks, owner/non-org bypass, and fail-closed errors', () => {
  it('asks the exact mapped constraint op per mutation, preserves zero writes on reject/unavailable, and bypasses owner & non-org roles', async () => {
    const tmp = makeTmp('rd-h03-constraints-');
    const pre = join(tmp, 'preinstalled');
    const user = join(tmp, 'user');
    mkdirSync(pre, { recursive: true });
    mkdirSync(user, { recursive: true });
    copyDir(runnerSrc, join(pre, 'template-runner'));

    // Build a test template exercising every constraint op (down delegate, send, link, unlink, archive, createMember, spawnWorker).
    const tplDir = join(tmp, 'org-strict');
    copyDir(companySrc, tplDir);
    const tplManifest = JSON.parse(readFileSync(join(tplDir, 'plugin.json'), 'utf8'));
    tplManifest.id = 'strict-company';
    writeFileSync(join(tplDir, 'plugin.json'), JSON.stringify(tplManifest, null, 2));
    const tplJson = JSON.parse(readFileSync(join(tplDir, 'template.json'), 'utf8'));
    tplJson.constraints = [
      { ops: ['delegate'], direction: 'down', allowRaw: false, reason: '严格禁止平级或越级派活' },
      { ops: ['spawnWorker'], direction: 'none', allowRaw: false, reason: '禁止建临时岗测试开关' },
      { ops: ['send'], direction: 'up', allowRaw: true, reason: '只能向上级发消息' },
      { ops: ['link', 'unlink', 'archive', 'createMember'], direction: 'none', allowRaw: false, reason: '组织变更被模板约束锁定' },
    ];
    writeFileSync(join(tplDir, 'template.json'), JSON.stringify(tplJson, null, 2));
    copyDir(tplDir, join(pre, 'strict-company'));

    const host = createPluginHost({ preinstalledDir: pre, userDir: user });
    await host.ready;

    const instance = { deviceId: 'dev-c', instanceId: 'inst-c' };
    const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
    const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
    const createCmd: CreateWorldRequest = {
      protocolMajor: 1,
      commandId: 'c-world',
      method: 'organization.create',
      target: instance,
      params: { workspace: office },
    };
    const world = worldAddressFor(createCmd, owner);
    const db = openWorldDatabase({ path: ':memory:', world });

    try {
      const writer = worldTransactions(db, world);
      const seenQueries: ConstraintQuery[] = [];
      let overrideCheck: ((q: ConstraintQuery) => { allow: true } | { allow: false; code: 'CONSTRAINT_REJECTED'; pluginId: string; reason: string } | { allow: false; code: 'CONSTRAINT_UNAVAILABLE'; pluginId: string }) | undefined;

      function readSnapshot(tx: Pick<TransactionReader, 'readRow'>, orgId: string) {
        const org = readOrg({ world, readRow: tx.readRow }, orgId);
        if (!org) return undefined;
        const rows = db.prepare(
          "SELECT domain, id FROM current_rows WHERE domain IN ('organization.node', 'organization.role', 'organization.org', 'organization.relation')",
        ).all() as Array<{ domain: string; id: string }>;
        const objects: OrganizationObject[] = [];
        const relations: OrganizationRelation[] = [];
        for (const row of rows) {
          const cur = tx.readRow({ domain: row.domain, id: row.id });
          if (!cur) continue;
          if (row.domain === 'organization.relation') {
            relations.push(cur.value as OrganizationRelation);
            continue;
          }
          const kind = row.domain === 'organization.org' ? 'org' : row.domain === 'organization.node' ? 'node' : 'role';
          const obj = organizationObject({ world, readRow: tx.readRow }, { kind, id: row.id });
          if (obj) objects.push(obj);
        }
        return orgSnapshotFromState(org, objects, relations);
      }

      const baseCheck = host.constraintPort().check;
      const constraints = createWorldConstraintPort(readSnapshot, (orgPluginId, query, snapshot) => {
        seenQueries.push(query);
        if (overrideCheck) return overrideCheck(query);
        return baseCheck(orgPluginId, query, snapshot);
      });
      const pluginCallers = new WeakMap<AuthenticatedCaller, PluginSource>();

      const mail = mailHandlers(world, tmp, undefined, caller => pluginCallers.get(caller), constraints);
      const groups = groupHandlers({ trustedOwner: c => c.principal === 'owner', readBlindReply: () => undefined, constraints });
      const peerMailPort = {
        index: {
          queued: () => 0,
          pending: () => [],
          lookup: () => undefined,
          position: () => 0,
          nextSequence: () => 1,
          sent: () => {},
          acknowledged: () => {},
        },
        trust: (tx: TransactionReader, targetWorld: typeof world) => tx.readRow(trustRef(targetWorld)),
        resolve: () => ({ target: world, peer: { mode: 'world' as const, worldId: world.worldId, address: instance, fingerprint: 'a'.repeat(64) }, connectionGeneration: 1 }),
      };

      writeFileSync(join(tmp, 'execution.json'), JSON.stringify({
        accounts: {
          prof: { driverId: 'claude', executable: 'fixture', configDir: tmp, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: '1', model: 'm1' },
        },
      }));
      const assign = assignmentHandlers({
        settingsFor: assignmentSettings({ instance, endpoint: { instanceRoot: tmp } } as never, world, db),
        sessions: { revoke: () => ({ rows: [] }) } as never,
        artifacts: { registered: () => [] } as never,
        peerMail: peerMailPort as never,
        roleReadiness: (tx, role, scope) => checkRoleReadiness(tx, role, scope, { instance, instanceRoot: tmp }),
        constraints,
      });

      expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');

      // Apply strict-company via plugin tool (skips constraints because callerPlugin is set!).
      const orgResult = await host.callTool({
        pluginId: 'template-runner',
        name: 'templates.createOrganization',
        input: { templateId: 'strict-company', name: '强约束公司' },
      }, {
        principal: 'owner',
        subjectId: 'owner',
        async applyOrganization({ asPlugin, requestId, steps }) {
          const taggedCaller: AuthenticatedCaller = { ...owner };
          pluginCallers.set(taggedCaller, asPlugin);
          const rcpt = execute(writer, {
            protocolMajor: 1,
            commandId: requestId,
            method: 'organization.apply',
            target: world,
            params: { requestId, steps },
          }, taggedCaller, mail('organization.apply'));
          if ('error' in rcpt) throw rcpt;
          return rcpt.result as { keys: Record<string, string>; revision: number };
        },
        async readOrganization(orgId) {
          const snap = readSnapshot({ readRow: ref => {
            const r = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
            return r ? { version: r.version, value: JSON.parse(r.value_json) } : undefined;
          } }, orgId);
          if (!snap) throw new PluginRegistryError('NOT_FOUND', 'orgId', 'Missing org');
          return snap;
        },
      });
      const keys = orgResult.output.keys as Record<string, string>;
      const orgId = keys.org!;
      const leaderId = keys['role:leader']!;
      const pmId = keys['role:pm']!;
      const workerId = keys['role:worker']!;
      const bizNodeId = keys['node:business']!;
      const bizScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: bizNodeId };

      // Create two non-org roles + bind accounts + set up group membership & peer trust.
      for (const id of ['outsider-a', 'outsider-b']) {
        expect(execute(writer, {
          protocolMajor: 1, commandId: 'mk-' + id, method: 'organization.create', target: world, expectedVersion: 0,
          params: { kind: 'role', id, displayName: id, executionScope: { scope: 'world', worldId: world.worldId } },
        }, owner, mail('organization.create')).status).toBe('applied');
      }
      writer.commit({ protocolMajor: 1, commandId: 'bind-all', method: 'fixture.bind', target: world, params: {} }, owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'prof', authMode: 'subscription', execution: instance });
        tx.apply(reg.changes);
        for (const r of [leaderId, pmId, workerId, 'outsider-a', 'outsider-b']) {
          const scope = r.startsWith('outsider') ? ({ scope: 'world', worldId: world.worldId } as const) : bizScope;
          tx.apply(accountBindingChange({
            role: { ...world, roleId: r }, scope, version: 1, occupancyGeneration: 1,
            selection: { accountRef: reg.result.accountRef, driverId: 'claude', model: 'm1' },
          }));
        }
        return { commandId: 'bind-all', commitSequence: tx.commitSequence, status: 'applied', result: {} };
      });
      expect(execute(writer, {
        protocolMajor: 1, commandId: 'open-grp', method: 'conversation.open', target: world,
        params: {
          conversationId: 'strict-room',
          members: [leaderId, pmId, workerId].map(id => ({ ...world, kind: 'role', subjectId: id })),
        },
      }, owner, groups['conversation.open']).status).toBe('applied');

      const pmCaller = {
        source: instance,
        principal: 'role' as const,
        subjectId: pmId,
        sourceGeneration: 1,
        session: {
          role: { ...world, roleId: pmId },
          revoked: false,
          ...bizScope,
          sessionId: 's-pm',
          occupancyGeneration: 1,
          execution: instance,
          tree: { treeId: 't-pm', launchId: 'l-pm', treeGeneration: 1 },
          tokenDigest: 'd-pm',
        },
      };
      const leaderCaller: AuthenticatedCaller = { source: instance, principal: 'role', subjectId: leaderId, sourceGeneration: 1 };
      const outsiderCaller: AuthenticatedCaller = { source: instance, principal: 'role', subjectId: 'outsider-a', sourceGeneration: 1 };
      const rowCount = () => (db.prepare('SELECT count(*) AS n FROM current_rows').get() as { n: number }).n;

      // 1a. delegate WITH `to` -> asks `delegate` ONCE.
      seenQueries.length = 0;
      const beforeUpDelegate = rowCount();
      const upDelegate = execute(writer, {
        protocolMajor: 1, commandId: 'del-up', method: 'assignments.delegate',
        target: { ...world, roleId: pmId },
        params: { task: '逆向派活', prompt: '不该过', to: leaderId, workspace: office },
      }, pmCaller, assign['assignments.delegate']);
      expect(upDelegate).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company', retry: 'correctInput' } });
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: pmId, targetIds: [leaderId], orgId }]);
      expect(rowCount()).toBe(beforeUpDelegate);

      seenQueries.length = 0;
      const downDelegate = execute(writer, {
        protocolMajor: 1, commandId: 'del-down', method: 'assignments.delegate',
        target: { ...world, roleId: pmId },
        params: { task: '顺向派活', prompt: '正常交办', to: workerId, workspace: office },
      }, pmCaller, assign['assignments.delegate']);
      expect(downDelegate.status).toBe('applied');
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: pmId, targetIds: [workerId], orgId }]);

      // 1b. delegate WITHOUT `to` -> asks `spawnWorker` ONCE (never delegate)!
      seenQueries.length = 0;
      const beforeTempDel = rowCount();
      const blockedSpawnDel = execute(writer, {
        protocolMajor: 1, commandId: 'del-spawn-blocked', method: 'assignments.delegate',
        target: { ...world, roleId: pmId },
        params: { task: '建临时岗被拦', prompt: '测试', workspace: office },
      }, pmCaller, assign['assignments.delegate']);
      expect(blockedSpawnDel).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'spawnWorker', callerRoleId: pmId, targetIds: [workerId], orgId }]);
      expect(rowCount()).toBe(beforeTempDel);

      // 2. assignments.dispatch -> asks `delegate`.
      seenQueries.length = 0;
      const beforeDispatch = rowCount();
      const badDispatch = execute(writer, {
        protocolMajor: 1, commandId: 'disp-up', method: 'assignments.dispatch',
        target: { ...world, roleId: pmId },
        params: { ...bizScope, offeredTo: { ...world, roleId: leaderId }, messageId: 'm-disp-1', body: '越级派单', workspace: office },
      }, pmCaller, assign['assignments.dispatch']);
      expect(badDispatch).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: pmId, targetIds: [leaderId], orgId }]);
      expect(rowCount()).toBe(beforeDispatch);

      // 3. organization.spawnWorker -> asks `spawnWorker`.
      seenQueries.length = 0;
      const badSpawn = execute(writer, {
        protocolMajor: 1, commandId: 'spawn-blocked', method: 'organization.spawnWorker',
        target: { ...world, roleId: pmId },
        params: { displayName: 'W', baseRoleId: workerId },
      }, pmCaller, assign['organization.spawnWorker']);
      expect(badSpawn).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'spawnWorker', callerRoleId: pmId, targetIds: [workerId], orgId }]);

      // 4. conversation.send (DM down is rejected under 'up'-only rule; DM up is allowed; group post mention down is rejected!).
      seenQueries.length = 0;
      const badDm = execute(writer, {
        protocolMajor: 1, commandId: 'dm-down', method: 'conversation.send', target: world,
        params: { ...bizScope, recipients: [{ ...world, roleId: workerId }], messageId: 'm-dm-1', body: '往下传话', workspace: office },
      }, pmCaller, mail('conversation.send'));
      expect(badDm).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'send', callerRoleId: pmId, targetIds: [workerId], orgId }]);

      seenQueries.length = 0;
      const badPost = execute(writer, {
        protocolMajor: 1, commandId: 'post-down', method: 'conversation.send', target: world,
        params: { kind: 'post', conversationId: 'strict-room', messageId: 'm-post-1', body: '群里点名下级', mentions: [{ ...world, roleId: workerId }] },
      }, leaderCaller, groups['conversation.send']);
      expect(badPost).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'send', callerRoleId: leaderId, targetIds: [workerId], orgId }]);

      // 5 & 6. organization.create (member), organization.update (link & unlink), organization.archive, direct role apply.
      seenQueries.length = 0;
      const badCreate = execute(writer, {
        protocolMajor: 1, commandId: 'create-mem', method: 'organization.create', target: world, expectedVersion: 0,
        params: { kind: 'role', id: 'extra-in-org', orgId, displayName: 'Extra', executionScope: bizScope },
      }, pmCaller, mail('organization.create'));
      expect(badCreate).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'createMember', callerRoleId: pmId, targetIds: ['extra-in-org'], orgId }]);

      const orgRowBeforeUpdate = db.prepare("SELECT version, value_json FROM current_rows WHERE domain='organization.org' AND id=?").get(orgId) as { version: number; value_json: string };
      const orgObj = JSON.parse(orgRowBeforeUpdate.value_json).organization as { values: { displayName: string; relations?: OrganizationRelation[] } };
      seenQueries.length = 0;
      const badLink = execute(writer, {
        protocolMajor: 1, commandId: 'upd-link', method: 'organization.update', target: world, expectedVersion: orgRowBeforeUpdate.version,
        params: {
          subject: { kind: 'org', id: orgId },
          changes: {
            relations: [
              ...(orgObj.values.relations ?? []),
              { relationId: 'extra-rel', kind: 'link', orgId, from: { kind: 'role', id: leaderId }, to: { kind: 'role', id: workerId } },
            ],
          },
        },
      }, pmCaller, mail('organization.update'));
      expect(badLink).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'link', callerRoleId: pmId, targetIds: [leaderId, workerId], orgId }]);

      seenQueries.length = 0;
      const badUnlink = execute(writer, {
        protocolMajor: 1, commandId: 'upd-unlink', method: 'organization.update', target: world, expectedVersion: orgRowBeforeUpdate.version,
        params: { subject: { kind: 'org', id: orgId }, changes: { relations: [] } },
      }, pmCaller, mail('organization.update'));
      expect(badUnlink).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'unlink', callerRoleId: pmId, targetIds: [BUILTIN_RAW_ROLE_ID, leaderId, pmId, workerId], orgId }]);

      seenQueries.length = 0;
      const badArchive = execute(writer, {
        protocolMajor: 1, commandId: 'arch-member', method: 'organization.archive', target: world, expectedVersion: 1,
        params: { subject: { kind: 'role', id: workerId } },
      }, pmCaller, mail('organization.archive'));
      expect(badArchive).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries).toEqual([{ op: 'archive', callerRoleId: pmId, targetIds: [workerId], orgId }]);

      seenQueries.length = 0;
      const badDirectApply = execute(writer, {
        protocolMajor: 1, commandId: 'direct-apply', method: 'organization.apply', target: world,
        params: {
          requestId: 'direct-apply-req',
          steps: [{
            op: 'role', key: 'r-new', org: { id: orgId }, displayName: '直接插岗',
            executionScope: { id: bizNodeId }, responsibility: 'test', prompt: 'test',
          }],
        },
      }, pmCaller, mail('organization.apply'));
      expect(badDirectApply).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_REJECTED', location: 'strict-company' } });
      expect(seenQueries[0]?.op).toBe('createMember');

      // 7. Owner bypasses constraints completely (zero queries!).
      seenQueries.length = 0;
      const ownerDel = execute(writer, {
        protocolMajor: 1, commandId: 'owner-del', method: 'assignments.delegate',
        target: { ...world, roleId: pmId },
        params: { task: '老板越级派', prompt: '老板无视约束', to: leaderId, workspace: office },
      }, owner, assign['assignments.delegate']);
      expect(ownerDel.status).toBe('applied');
      expect(seenQueries).toEqual([]);

      // 8. Non-org world role communicating with another non-org role skips constraint check cleanly!
      seenQueries.length = 0;
      const nonOrgDel = execute(writer, {
        protocolMajor: 1, commandId: 'nonorg-del', method: 'assignments.delegate',
        target: { ...world, roleId: 'outsider-a' },
        params: { task: '外部协作', prompt: '无组织约束', to: 'outsider-b', workspace: office },
      }, outsiderCaller, assign['assignments.delegate']);
      expect(nonOrgDel.status).toBe('applied');
      expect(seenQueries).toEqual([]);

      // 9. Throwing or malformed constraint -> CONSTRAINT_UNAVAILABLE with zero writes!
      overrideCheck = () => { throw new Error('plugin check exploded'); };
      const rowsBeforeErr = rowCount();
      const crashed = execute(writer, {
        protocolMajor: 1, commandId: 'del-crash', method: 'assignments.delegate',
        target: { ...world, roleId: pmId },
        params: { task: '异常约束', prompt: '不该写入', to: workerId, workspace: office },
      }, pmCaller, assign['assignments.delegate']);
      expect(crashed).toMatchObject({ status: 'failed', error: { code: 'CONSTRAINT_UNAVAILABLE', location: 'strict-company', retry: 'sameCommand' } });
      expect(rowCount()).toBe(rowsBeforeErr);

      // 10. Once plugin is uninstalled, constraints are no longer asked (same op succeeds!).
      overrideCheck = undefined;
      await host.uninstall('strict-company');
      seenQueries.length = 0;
      const postUninstall = execute(writer, {
        protocolMajor: 1, commandId: 'del-after-uninstall', method: 'assignments.delegate',
        target: { ...world, roleId: pmId },
        params: { task: '卸载后可派', prompt: '放行', to: leaderId, workspace: office },
      }, pmCaller, assign['assignments.delegate']);
      expect(postUninstall.status).toBe('applied');
      expect(seenQueries).toEqual([{ op: 'delegate', callerRoleId: pmId, targetIds: [leaderId], orgId }]);

      void (createHash);
      void (peerSendHandler);
    } finally {
      db.close();
    }
  });
});
