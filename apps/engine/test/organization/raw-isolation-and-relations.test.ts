import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { RowRef, TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite } from '@rawdesk/command-runtime/session-caller';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readRoster } from '../../src/server.js';
import { settingsFor } from '../../src/execution/role-input.js';

function createWorldEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-raw-guard-'));
  const instance = { deviceId: 'dev-guard', instanceId: 'inst-guard' };
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const createReq = { protocolMajor: 1 as const, commandId: 'create-world', method: 'organization.create' as const, target: instance, params: { workspace } };
  const world: WorldAddress = worldAddressFor(createReq, owner);
  const db = openWorldDatabase({ world, path: join(dir, 'world.sqlite'), testSkipFullfsync: true });
  const writer = worldTransactions(db, world, checkSessionWrite);
  const pluginRegistry = new Set<string>(['template-company']);
  const handlers = organizationHandlers(undefined, undefined, caller => (
    caller.principal === 'owner' && pluginRegistry.has(caller.subjectId) ? { id: caller.subjectId, version: '1.0.0' } : undefined
  ));
  const txReader = (): TransactionReader => ({
    world,
    get commitSequence() { return watermark(db); },
    findReceipt: () => undefined,
    readRow(ref: RowRef) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return row && { version: row.version, value: JSON.parse(row.value_json) as Record<string, unknown> };
    },
  });
  return {
    dir, world, instance, owner, workspace, db, writer, handlers, createReq, pluginRegistry, txReader,
    cleanup: () => { try { db.close(); } finally { rmSync(dir, { recursive: true, force: true }); } },
  };
}

describe('RAW prompt isolation from templates and relation omission across all roles', () => {
  it('omits relation responsibility from all role prompts while surfacing full edges in readRoster (organization_read)', async () => {
    const env = createWorldEnv();
    try {
      expect(execute(env.writer, env.createReq, env.owner, env.handlers['organization.create']).status).toBe('applied');
      const applyId = 'rel-check';
      const steps = companyLikeApplySteps({ includeRawLink: true, rules: '节点规则' });
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'apply-rel', method: 'organization.apply', target: env.world,
        params: { requestId: applyId, steps },
      }, env.owner, env.handlers['organization.apply']).status).toBe('applied');

      const ids = companyLikeIds(env.world.worldId, applyId);
      const tx = env.txReader();
      const rawAddr = { ...env.world, roleId: BUILTIN_RAW_ROLE_ID };
      const leadAddr = { ...env.world, roleId: ids.leadId };
      const pmAddr = { ...env.world, roleId: ids.coordinatorId };
      const workerAddr = { ...env.world, roleId: ids.executorId };
      const nodeScope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: ids.nodeId };

      // No role prompt may inject edge responsibility strings.
      for (const [role, scope] of [
        [rawAddr, { scope: 'world' as const, worldId: env.world.worldId }],
        [leadAddr, nodeScope],
        [pmAddr, nodeScope],
        [workerAddr, nodeScope],
      ] as const) {
        const input = settingsFor(tx, role, { scope });
        expect(input.prompt).not.toContain('世界统筹协作衔接');
        expect(input.prompt).not.toContain('明确目标、优先级并检查进展。');
        expect(input.prompt).not.toContain('分派具体任务并验收结果。');
      }

      // Standalone organization.relation rows and org values.relations both surface via readRoster (organization_read).
      env.writer.commit({ protocolMajor: 1, commandId: 'seed-rel', method: 'test.seedRelation', target: env.world, params: {} }, env.owner, wtx => {
        wtx.apply({
          rows: [{
            ref: { domain: 'organization.relation', id: 'standalone-edge-1' },
            expectedVersion: 0,
            next: {
              version: 1,
              value: {
                relationId: 'standalone-edge-1',
                orgId: ids.orgId,
                kind: 'manages',
                from: { kind: 'role', id: ids.leadId },
                to: { kind: 'role', id: ids.executorId },
                responsibility: 'StandaloneEdgeResponsibility',
              },
            },
          }],
        });
        return { commandId: 'seed-rel', status: 'applied', commitSequence: wtx.commitSequence, result: {} };
      });

      const read = snapshotReader(env.db);
      const roster = await readRoster(env.world, { read: async query => read(query ?? {}) });
      const orgObj = roster?.structure?.objects.find(o => o.subject.kind === 'org' && o.subject.id === ids.orgId);
      const rosterRelations = orgObj?.values.relations ?? [];
      expect(rosterRelations.some(r => r.relationId === 'standalone-edge-1' && r.responsibility === 'StandaloneEdgeResponsibility')).toBe(true);
      expect(rosterRelations.some(r => r.from.id === BUILTIN_RAW_ROLE_ID && r.to.id === ids.leadId)).toBe(true);
      expect(rosterRelations.some(r => r.from.id === ids.leadId && r.to.id === ids.coordinatorId)).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('keeps RAW promptDigest identical from world creation through template install, org creation, nodes/roles, links, and uninstall, while blocking plugin mutations of RAW', () => {
    const env = createWorldEnv();
    try {
      expect(execute(env.writer, env.createReq, env.owner, env.handlers['organization.create']).status).toBe('applied');
      const rawAddr = { ...env.world, roleId: BUILTIN_RAW_ROLE_ID };
      const worldScope = { scope: 'world' as const, worldId: env.world.worldId };

      // Baseline RAW promptDigest immediately at world creation.
      const baseline = settingsFor(env.txReader(), rawAddr, { scope: worldScope });
      const checkRawPromptUnchanged = (probeScope: { scope: 'world'; worldId: string } | { scope: 'node'; worldId: string; scopeId: string } = worldScope) => {
        const current = settingsFor(env.txReader(), rawAddr, { scope: probeScope });
        expect(current.prompt).toBe(baseline.prompt);
        expect(current.promptDigest).toBe(baseline.promptDigest);
        expect(current.scope).toEqual(worldScope);
      };

      // Step 1: template installed & org created via plugin caller.
      const pluginCaller = { source: env.instance, principal: 'owner' as const, subjectId: 'template-company', sourceGeneration: 1 };
      const applyId = 'guard-company';
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'tpl-apply', method: 'organization.apply', target: env.world,
        params: { requestId: applyId, steps: companyLikeApplySteps({ includeRawLink: true, rules: 'LeakedNodeRuleShouldNeverEnterRaw' }) },
      }, pluginCaller, env.handlers['organization.apply']).status).toBe('applied');
      const ids = companyLikeIds(env.world.worldId, applyId);
      const nodeScope = { scope: 'node' as const, worldId: env.world.worldId, scopeId: ids.nodeId };
      checkRawPromptUnchanged();
      checkRawPromptUnchanged(nodeScope);

      // Step 2: add node rules via organization.reviseSettings.
      const nodeRow = env.db.prepare("SELECT version FROM current_rows WHERE domain='organization.node' AND id=?").get(ids.nodeId) as { version: number };
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'node-rules', method: 'organization.reviseSettings', target: env.world, expectedVersion: nodeRow.version,
        params: { subject: { kind: 'node', id: ids.nodeId }, settings: { rules: 'ExtraNodeRuleForWorkerOnly' } },
      }, env.owner, env.handlers['organization.reviseSettings']).status).toBe('applied');
      checkRawPromptUnchanged();
      checkRawPromptUnchanged(nodeScope);

      // Verify a non-RAW role in nodeScope DOES receive the node rule while RAW does not.
      expect(settingsFor(env.txReader(), { ...env.world, roleId: ids.executorId }, { scope: nodeScope }).prompt).toContain('ExtraNodeRuleForWorkerOnly');

      // Step 3: add links pointing to/from RAW.
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'add-raw-link', method: 'organization.apply', target: env.world,
        params: {
          requestId: 'extra-link',
          steps: [{
            op: 'link',
            org: { id: ids.orgId },
            kind: 'reportsTo',
            from: { id: ids.coordinatorId },
            to: { id: BUILTIN_RAW_ROLE_ID },
            responsibility: 'ReportWeeklyStatusToRaw',
          }],
        },
      }, pluginCaller, env.handlers['organization.apply']).status).toBe('applied');
      checkRawPromptUnchanged();
      checkRawPromptUnchanged(nodeScope);

      // Step 4: plugin attempts to alter RAW via role step, helper step, organization.update, or reviseSettings are ALL rejected.
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'bad-plugin-helper', method: 'organization.apply', target: env.world,
        params: { requestId: 'bad-helper', steps: [{ op: 'helper', role: { id: BUILTIN_RAW_ROLE_ID }, helper: { id: ids.leadId } }] },
      }, pluginCaller, env.handlers['organization.apply'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });

      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'bad-plugin-role', method: 'organization.apply', target: env.world,
        params: {
          requestId: 'bad-role',
          steps: [{
            op: 'role', key: BUILTIN_RAW_ROLE_ID, org: { id: ids.orgId }, displayName: 'SpoofedRaw',
            executionScope: 'world', responsibility: 'Hijack', prompt: 'Hijack',
          }],
        },
      }, pluginCaller, env.handlers['organization.apply'])).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });

      const rawVer = (env.db.prepare("SELECT version FROM current_rows WHERE domain='organization.role' AND id=?").get(BUILTIN_RAW_ROLE_ID) as { version: number }).version;
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'bad-plugin-update', method: 'organization.update', target: env.world, expectedVersion: rawVer,
        params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, changes: { displayName: 'HijackedRawName' } },
      }, pluginCaller, env.handlers['organization.update'])).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });

      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'bad-plugin-revise', method: 'organization.reviseSettings', target: env.world, expectedVersion: rawVer,
        params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, settings: { prompt: 'PluginInjectedPrompt' } },
      }, pluginCaller, env.handlers['organization.reviseSettings'])).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
      checkRawPromptUnchanged();

      // Step 5: simulate template uninstall -> RAW promptDigest STILL identical!
      env.pluginRegistry.delete('template-company');
      checkRawPromptUnchanged();
      checkRawPromptUnchanged(nodeScope);

      // Step 6: owner edits to RAW continue to succeed normally.
      expect(execute(env.writer, {
        protocolMajor: 1, commandId: 'owner-revise-raw', method: 'organization.reviseSettings', target: env.world, expectedVersion: rawVer,
        params: { subject: { kind: 'role', id: BUILTIN_RAW_ROLE_ID }, settings: { soul: 'OwnerAddedSoul' } },
      }, env.owner, env.handlers['organization.reviseSettings']).status).toBe('applied');
      expect(settingsFor(env.txReader(), rawAddr, { scope: worldScope }).prompt).toContain('OwnerAddedSoul');
    } finally {
      env.cleanup();
    }
  });
});
