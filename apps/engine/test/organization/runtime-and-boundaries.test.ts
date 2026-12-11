import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { executeSetGrant, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { executeAccountingLimit } from '@rawdesk/command-runtime/pricing-ports';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { canonicalJson, type CreateWorldRequest, type ExecutionScope, type Receipt, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import { operations as orgOperations } from '@rawdesk/contracts/organization/operations';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { organizationObject } from '@rawdesk/organization/relations';
import { nodeWorkspace } from '@rawdesk/organization/workers';
import {
  BUILTIN_COMMON_UPFRONT_TOOLS,
  BUILTIN_RAW_DEFAULT_PROMPT,
  BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
  BUILTIN_RAW_EMPTY_WORLD_PROMPT,
  BUILTIN_RAW_ROLE_ID,
  BUILTIN_RAW_UPFRONT_TOOLS,
  worldAddressFor,
} from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { settingsFor } from '../../src/execution/role-input.js';
import { assignmentSettings } from '../../src/execution/round-config.js';
import { checkRoleReadiness } from '../../src/execution/role-readiness.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { createSessionTools } from '../../src/mcp/server.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { groups } from '../../src/runtime/readers.js';
import { readRoster } from '../../src/runtime/world-runtime.js';
import { mailHandlers } from '../../src/server.js';

const instance = { deviceId: 'dev-h01', instanceId: 'inst-h01' };
const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: instance, controlId: 'ctrl-h01', publicKey };
const FIXED_NOW_MS = new Date(2026, 11, 9, 10, 0, 0).getTime();

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createWorldEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-h01-runtime-'));
  cleanupDirs.push(dir);
  const createCmd: CreateWorldRequest = {
    protocolMajor: 1,
    commandId: 'cmd-create-empty',
    method: 'organization.create',
    target: instance,
    params: { workspace: office },
  };
  const world = worldAddressFor(createCmd, owner);
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world);
  const mail = mailHandlers(world, dir);
  const mutations = worldMutations(db, mail, caller => caller.principal === 'owner');
  const readTx = () => ({
    world,
    findReceipt() {
      return undefined;
    },
    readRow(ref: { domain: string; id: string }) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as
        | { version: number; value_json: string }
        | undefined;
      return row && { version: Number(row.version), value: JSON.parse(row.value_json) };
    },
    commitSequence: Number((db.prepare('SELECT max(commit_sequence) AS s FROM events').get() as { s?: number }).s ?? 0),
  });
  const currentRoster = async () => {
    const read = snapshotReader(db);
    return (await readRoster(world, {
      async read(query = {}) {
        return read(query);
      },
    }))!;
  };

  expect(execute(writer, createCmd, owner, mutations['organization.create']).status).toBe('applied');
  return { dir, db, writer, world, mail, mutations, readTx, currentRoster };
}

function appliedResult(receipt: Receipt) {
  if (!('result' in receipt)) throw new Error(`Expected applied receipt, got ${JSON.stringify(receipt)}`);
  return receipt.result;
}

function signedProof(
  writer: ReturnType<typeof worldTransactions>,
  world: ReturnType<typeof worldAddressFor>,
  operation: 'budget.setLimit' | 'privacy.setGrant',
  targetId: string,
  expectedVersion: number,
  paramsWithoutProof: Record<string, unknown>,
) {
  const challengeReceipt = issueOwnerChallenge(
    writer,
    {
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'owner.challenge',
      target: world,
      params: {
        operation,
        targetId,
        targetVersion: expectedVersion,
        operationDigest: createHash('sha256')
          .update(canonicalJson({ method: operation, target: world, expectedVersion, params: paramsWithoutProof }))
          .digest('hex'),
      },
    },
    owner,
    control,
    Date.now,
  );
  if (!('result' in challengeReceipt)) throw new Error('Expected challenge result');
  const challenge = challengeReceipt.result;
  return {
    challenge,
    signature: sign('sha256', Buffer.from(canonicalJson(challenge)), privateKey).toString('base64'),
  };
}

describe('runtime prompts, delegate helpers, capability gates, and tool schema', () => {
  it('1. keeps empty-world hint verbatim in RAW settings after org apply without concatenating relation responsibilities, and injects node rules + rulesVersion', async () => {
    const { db, writer, world, mutations, readTx, currentRoster } = createWorldEnv();
    try {
      const raw: RoleAddress = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
      const worldScope: ExecutionScope = { scope: 'world', worldId: world.worldId };

      // Before apply: empty world roster has no orgs/presets, RAW gets BOTH default prompt and empty-world prompt
      const beforeRoster = await currentRoster();
      expect(beforeRoster.structure?.orgs).toEqual([]);
      expect('installedPresets' in beforeRoster).toBe(false);
      expect(beforeRoster.structure?.objects.map(obj => `${obj.subject.kind}:${obj.subject.id}`).sort()).toEqual([
        `role:${BUILTIN_RAW_ROLE_ID}`,
        `world:${world.worldId}`,
      ].sort());

      const baselineResponsibility =
        '承接老板交办，作为贴身管家主动跟进世界内各事项进展，及时提醒待办、阻塞与需要老板拍板的事。';
      const baselineDefaultPrompt = [
        '你是这个世界的贴身管家 RAW。保持贴身管家口吻，主动跟进事务进展，及时汇报结果并提醒待办、阻塞和需要拍板的事项。',
        '本轮正式回复只进入你与老板的对话（owner/raw）。能自己办的就在同一轮里一口气办完：老板说了「你来定」「你推荐」，或者明显只有一个合理做法时，直接定、直接做，连着把几步做完，最后一次汇报选了什么、做到哪、想改怎么改；不要每做一步就停下来等老板回「行」。只有这几种情况先问老板：不可逆或花钱的动作（删除、对外发送、付款），先在聊天里说清要做什么、为什么、有什么风险；没有合理默认、确实要看老板喜好的选择；只有老板手里才有的材料（开工前一次说清缺什么）。问的时候用 inbox_ask 给老板发提问卡，把选项写清并标出你推荐哪个；不用厂商自带的提问框（老板那边答不了）；老板答了会叫醒你。',
        '需要细节时再查历史原文，不编造未核实的事实。',
        '',
        '关注这个世界的整体目标和各项业务的进展摘要。要帮手时用 assignments_delegate 派 Worker：一次调用就派出去，老板看得见、能插话，做完会叫醒你；通常不推荐使用厂商原生子代理。派出的临时 Worker 交货后不再需要，就用 occupancy_close 收回。派活时对方还没连 Agent（派单回执会写明），可以用 occupancy_select_agent 给它连上，连上后单子会自动开工；连不连、连哪个，老板或规矩之前交代过就照做，没交代就自己判断。业务要工作目录时，可以在老板已登记的文件夹里自己建子文件夹，再用 organization_update 把业务的默认工作目录指过去；要用登记范围以外的地方，才请老板在界面里添加文件夹。给其他岗位（包括叫醒你的岗位）传结果，用 conversation_send 写明收件人；在群里发言用 conversation_send 的 kind=post。回老板的话：第一句先说结论，办到哪了、要老板做什么。用大白话，不写文件路径、行号、代码里的名字、内部状态名和编号，老板要看再给。多件事分点，每段不超过四句，长的加小标题。Worker 或子代理交回的技术笔记，先消化，再用自己的话转述，不原样转。',
      ].join('\n');
      const baselineEmptyWorldPrompt =
        '世界里还没有组织时，先告诉老板这个世界现在只有你；老板可以点「＋」选模板建组织，也可以直接告诉你想建什么，你用模板工具来建。';

      const beforeRawSettings = settingsFor(readTx(), raw, { scope: worldScope });
      expect(beforeRawSettings.prompt).toBe([baselineResponsibility, baselineDefaultPrompt, baselineEmptyWorldPrompt].join('\n\n'));
      expect(beforeRawSettings.rulesVersion).toBeUndefined();

      // Apply organization atomically with explicit node responsibility, node rules, and role soul
      const rules = '先核对文件再回答。\n禁编造事实。';
      const steps = companyLikeApplySteps({ rules, includeRawLink: true }).map(step => {
        if (step.op === 'node' && step.key === 'main') return { ...step, responsibility: '主单元总体职责' };
        if (step.op === 'role' && step.key === 'coordinator') return { ...step, soul: '保持直接清晰的协助风格。' };
        return step;
      });
      const applyReceipt = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-apply-company',
        method: 'organization.apply',
        target: world,
        params: { requestId: 'apply-company', steps },
      }, owner, mutations['organization.apply']);
      expect(applyReceipt.status).toBe('applied');

      const ids = companyLikeIds(world.worldId, 'apply-company');
      const coordinator: RoleAddress = { ...world, roleId: ids.coordinatorId };
      const nodeScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: ids.nodeId };

      // Empty-world prompt stays verbatim in RAW settings and org link responsibilities are not concatenated into RAW.
      const afterRawSettings = settingsFor(readTx(), raw, { scope: worldScope });
      expect(afterRawSettings.prompt).toBe(beforeRawSettings.prompt);
      expect(afterRawSettings.promptDigest).toBe(beforeRawSettings.promptDigest);

      // Coordinator receives soul, node rules & rulesVersion; carrying node defaults roots to office
      const nodeState = organizationObject(readTx(), { kind: 'node', id: ids.nodeId })!;
      expect(nodeState.values.responsibility).toBe('主单元总体职责');
      expect(nodeState.values.roots).toEqual({ preferredRoot: office, roots: [{ kind: 'folder', workspace: office }] });
      expect(nodeWorkspace(readTx(), ids.nodeId)).toEqual(office);
      const coordSettings = settingsFor(readTx(), coordinator, { scope: nodeScope });
      expect(coordSettings.prompt).toContain('保持直接清晰的协助风格。');
      expect(coordSettings.prompt).toContain(rules);
      expect(coordSettings.rulesVersion).toBe(1);
      expect((await currentRoster()).structure?.orgs).toEqual([
        expect.objectContaining({ id: ids.orgId, displayName: '测试组织' }),
      ]);

      // Revise role prompt and restore previous revision without legacy append-only preset error
      const roleRowBefore = readTx().readRow({ domain: 'organization.role', id: ids.coordinatorId })!;
      const rev1 = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-revise-prompt',
        method: 'organization.reviseSettings',
        target: world,
        expectedVersion: roleRowBefore.version,
        params: {
          subject: { kind: 'role', id: ids.coordinatorId },
          scope: nodeScope,
          patch: { prompt: '更新后的提示词' },
        },
      }, owner, mutations['organization.reviseSettings']);
      expect(rev1.status).toBe('applied');

      const restored = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-restore-prompt',
        method: 'organization.reviseSettings',
        target: world,
        expectedVersion: roleRowBefore.version + 1,
        params: {
          subject: { kind: 'role', id: ids.coordinatorId },
          scope: nodeScope,
          restoreVersion: roleRowBefore.version,
        },
      }, owner, mutations['organization.reviseSettings']);
      expect(restored.status).toBe('applied');
      expect(settingsFor(readTx(), coordinator, { scope: nodeScope }).prompt).not.toContain('更新后的提示词');

      // Archiving an org stores `archived` only inside `organization` and blocks attaching new relations with that orgId.
      const archiveOrg = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-archive-org',
        method: 'organization.archive',
        target: world,
        expectedVersion: 1,
        params: { subject: { kind: 'org', id: ids.orgId } },
      }, owner, mutations['organization.archive']);
      expect(archiveOrg.status).toBe('applied');
      const archivedOrgRow = readTx().readRow({ domain: 'organization.org', id: ids.orgId })!;
      expect('archived' in archivedOrgRow.value).toBe(false);
      expect(organizationObject(readTx(), { kind: 'org', id: ids.orgId })?.archived).toBe(true);
      const relationWithArchivedOrg = {
        relationId: 'rel-archived-org',
        orgId: ids.orgId,
        kind: 'link' as const,
        from: { kind: 'role' as const, id: BUILTIN_RAW_ROLE_ID },
        to: { kind: 'role' as const, id: ids.coordinatorId },
        responsibility: '已归档组织拦截测试',
      };
      const worldRowBeforeFail = readTx().readRow({ domain: 'organization.world', id: world.worldId })!;
      const attachToArchivedOrg = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-link-archived-org',
        method: 'organization.update',
        target: world,
        expectedVersion: worldRowBeforeFail.version,
        params: {
          subject: { kind: 'world', id: world.worldId },
          changes: { relations: [relationWithArchivedOrg] },
        },
      }, owner, mutations['organization.update']);
      expect(attachToArchivedOrg).toMatchObject({
        status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.changes.relations.orgId' },
      });
    } finally {
      db.close();
    }
  });

  it('2. uses initiator defaultHelperRoleId on delegate without baseRoleId, requires it if missing, and requires baseRoleId on spawnWorker', () => {
    const { dir, db, writer, world, mutations, readTx } = createWorldEnv();
    try {
      const applyReceipt = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-apply-del',
        method: 'organization.apply',
        target: world,
        params: { requestId: 'apply-del', steps: companyLikeApplySteps({ includeRawLink: true }) },
      }, owner, mutations['organization.apply']);
      expect(applyReceipt.status).toBe('applied');
      const ids = companyLikeIds(world.worldId, 'apply-del');
      const coordinator: RoleAddress = { ...world, roleId: ids.coordinatorId };
      const executor: RoleAddress = { ...world, roleId: ids.executorId };
      const nodeScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: ids.nodeId };

      writeFileSync(join(dir, 'execution.json'), JSON.stringify({
        accounts: {
          profile: {
            driverId: 'claude',
            executable: 'fixture',
            configDir: dir,
            currency: 'USD',
            estimatedMicros: 1,
            estimateSource: 'fixture',
            windows: [],
            driverVersion: 'v1',
            model: 'chosen',
          },
        },
      }));

      let accountRef = '';
      writer.commit({ protocolMajor: 1, commandId: 'bind-coord', method: 'fixture.bind', target: world, params: {} }, owner, tx => {
        const reg = registerAccount(tx, { driverId: 'claude', configRef: 'profile', authMode: 'subscription', execution: instance });
        accountRef = reg.result.accountRef;
        tx.apply(reg.changes);
        tx.apply(accountBindingChange({
          role: coordinator,
          scope: nodeScope,
          version: 1,
          occupancyGeneration: 1,
          selection: { accountRef, driverId: 'claude', model: 'chosen' },
        }));
        tx.apply(accountBindingChange({
          role: executor,
          scope: nodeScope,
          version: 1,
          occupancyGeneration: 1,
          selection: { accountRef, driverId: 'claude', model: 'chosen' },
        }));
        return { commandId: 'bind-coord', commitSequence: tx.commitSequence, status: 'applied', result: {} };
      });

      const assignHandlers = assignmentHandlers({
        settingsFor: assignmentSettings({ instance, endpoint: { instanceRoot: dir } } as never, world),
        sessions: { revoke: () => ({ rows: [] }) } as never,
        artifacts: { registered: () => [] } as never,
        roleReadiness: (tx, targetRole, scope) =>
          checkRoleReadiness(tx, targetRole, scope, { instance, instanceRoot: dir, nowMs: FIXED_NOW_MS }),
      });

      // Coordinator omits baseRoleId -> uses defaultHelperRoleId (ids.executorId)
      const okDelegate = execute(writer, {
        protocolMajor: 1,
        commandId: 'del-ok',
        method: 'assignments.delegate',
        target: coordinator,
        params: { task: '整理数据', prompt: '请输出检查摘要' },
      }, { source: instance, principal: 'role', subjectId: coordinator.roleId, sourceGeneration: 1 }, assignHandlers['assignments.delegate']);
      expect(okDelegate.status).toBe('applied');
      const spawnedByDelegate = appliedResult(okDelegate).worker as RoleAddress;
      expect(readTx().readRow({ domain: 'organization.worker', id: spawnedByDelegate.roleId })?.value).toMatchObject({
        baseRoleId: ids.executorId,
      });

      // Executor has NO defaultHelperRoleId and omits baseRoleId -> INVALID_ARGUMENT at params.baseRoleId (no 'worker' fallback)
      const missingHelperDelegate = execute(writer, {
        protocolMajor: 1,
        commandId: 'del-missing',
        method: 'assignments.delegate',
        target: executor,
        params: { task: '再转派', prompt: '试探默认岗位' },
      }, { source: instance, principal: 'role', subjectId: executor.roleId, sourceGeneration: 1 }, assignHandlers['assignments.delegate']);
      expect(missingHelperDelegate).toMatchObject({
        status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.baseRoleId' },
      });

      // spawnWorker requires baseRoleId and rejects presetRoleKey
      const validateSpawn = workValidator('#/definitions/SpawnWorkerParams');
      expect(validateSpawn({ displayName: 'W', baseRoleId: ids.executorId })).toBe(true);
      expect(validateSpawn({ displayName: 'W', presetRoleKey: 'executor' })).toBe(false);

      const spawnOk = execute(writer, {
        protocolMajor: 1,
        commandId: 'spawn-direct',
        method: 'organization.spawnWorker',
        target: coordinator,
        params: { displayName: '临时帮手', baseRoleId: ids.executorId },
      }, owner, assignHandlers['organization.spawnWorker']);
      expect(spawnOk.status).toBe('applied');
      const workerAddr = appliedResult(spawnOk).role as RoleAddress;
      expect(readTx().readRow({ domain: 'organization.worker', id: workerAddr.roleId })?.value).toMatchObject({
        baseRoleId: ids.executorId,
      });

      const closed = execute(writer, {
        protocolMajor: 1,
        commandId: 'close-direct',
        method: 'occupancy.close',
        target: workerAddr,
        expectedVersion: 1,
        params: { occupancyGeneration: 1 },
      }, owner, assignHandlers['occupancy.close']);
      expect(closed.status).toBe('applied');
    } finally {
      db.close();
    }
  });

  it('3. enforces node carriesBudget / carriesCredentials flags and world root budget-only boundaries in runtime commands', () => {
    const { db, writer, world, mutations } = createWorldEnv();
    try {
      const apply = execute(writer, {
        protocolMajor: 1,
        commandId: 'cmd-apply-caps',
        method: 'organization.apply',
        target: world,
        params: {
          requestId: 'apply-caps',
          steps: [
            { op: 'org', key: 'cap', displayName: '能力验证组织' },
            { op: 'node', key: 'only-budget', org: { key: 'cap' }, displayName: '纯预算', kind: 'unit', carriesBudget: true, carriesCredentials: false, executionScope: { key: 'only-budget' } },
            { op: 'node', key: 'only-cred', org: { key: 'cap' }, displayName: '纯凭证', kind: 'unit', carriesBudget: false, carriesCredentials: true, executionScope: { key: 'only-cred' } },
          ],
        },
      }, owner, mutations['organization.apply']);
      expect(apply.status).toBe('applied');
      const keys = appliedResult(apply).keys as Record<string, string>;
      const budgetOnlyId = keys['only-budget']!;
      const credOnlyId = keys['only-cred']!;
      const budget = createBudgetPort();
      const units = () => ({ worldCurrency: 'USD', creditsCurrency: 'CREDIT' });
      const countDomain = (domain: string) =>
        Number((db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain) as { n: number }).n);

      // 1) World limit allowed; world grant rejected
      const worldLimit = { scope: { kind: 'world' as const, scopeId: world.worldId, currency: 'USD' }, limit: 5_000_000 };
      const worldLimitRes = executeAccountingLimit(writer, {
        protocolMajor: 1,
        commandId: 'lim-world',
        method: 'budget.setLimit',
        target: world,
        expectedVersion: 0,
        params: { limit: worldLimit, proof: signedProof(writer, world, 'budget.setLimit', `budget.limit:world:${world.worldId}`, 0, { limit: worldLimit }) },
      }, owner, control, budget, units);
      expect(worldLimitRes.status).toBe('applied');

      const worldGrant = { scope: 'world' as const, worldId: world.worldId, execution: instance, credentialRef: 'api/w', granted: true };
      const worldGrantRes = executeSetGrant(writer, {
        protocolMajor: 1,
        commandId: 'grant-world',
        method: 'privacy.setGrant',
        target: world,
        expectedVersion: 0,
        params: { grant: worldGrant, proof: signedProof(writer, world, 'privacy.setGrant', `privacy.grant:world:${world.worldId}:${instance.deviceId}:${instance.instanceId}:api/w`, 0, { grant: worldGrant }) },
      }, owner, control, Date.now);
      expect(worldGrantRes).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'grant.scope' } });
      expect(countDomain('privacy.grant')).toBe(0);

      // 2) credOnly node rejects budget limit with 0 writes, allows privacy grant
      const credNodeLimit = { scope: { kind: 'node' as const, scopeId: credOnlyId, currency: 'USD' }, limit: 1_000 };
      const badBudgetRes = executeAccountingLimit(writer, {
        protocolMajor: 1,
        commandId: 'lim-cred-node',
        method: 'budget.setLimit',
        target: world,
        expectedVersion: 0,
        params: { limit: credNodeLimit, proof: signedProof(writer, world, 'budget.setLimit', `budget.limit:node:${credOnlyId}`, 0, { limit: credNodeLimit }) },
      }, owner, control, budget, units);
      expect(badBudgetRes).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'budget.limit.node' } });
      expect(countDomain('budget.limit')).toBe(1);

      const goodGrant = { scope: 'node' as const, worldId: world.worldId, scopeId: credOnlyId, execution: instance, credentialRef: 'api/c', granted: true };
      const goodGrantRes = executeSetGrant(writer, {
        protocolMajor: 1,
        commandId: 'grant-cred-node',
        method: 'privacy.setGrant',
        target: world,
        expectedVersion: 0,
        params: { grant: goodGrant, proof: signedProof(writer, world, 'privacy.setGrant', `privacy.grant:node:${world.worldId}:${credOnlyId}:${instance.deviceId}:${instance.instanceId}:api/c`, 0, { grant: goodGrant }) },
      }, owner, control, Date.now);
      expect(goodGrantRes.status).toBe('applied');

      // 3) budgetOnly node rejects privacy grant with 0 writes, allows budget limit
      const badGrant = { scope: 'node' as const, worldId: world.worldId, scopeId: budgetOnlyId, execution: instance, credentialRef: 'api/b', granted: true };
      const badGrantRes = executeSetGrant(writer, {
        protocolMajor: 1,
        commandId: 'grant-budget-node',
        method: 'privacy.setGrant',
        target: world,
        expectedVersion: 0,
        params: { grant: badGrant, proof: signedProof(writer, world, 'privacy.setGrant', `privacy.grant:node:${world.worldId}:${budgetOnlyId}:${instance.deviceId}:${instance.instanceId}:api/b`, 0, { grant: badGrant }) },
      }, owner, control, Date.now);
      expect(badGrantRes).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'grant.scopeId' } });
      expect(countDomain('privacy.grant')).toBe(1);

      const goodBudgetLimit = { scope: { kind: 'node' as const, scopeId: budgetOnlyId, currency: 'USD' }, limit: 2_000 };
      const goodBudgetRes = executeAccountingLimit(writer, {
        protocolMajor: 1,
        commandId: 'lim-budget-node',
        method: 'budget.setLimit',
        target: world,
        expectedVersion: 0,
        params: { limit: goodBudgetLimit, proof: signedProof(writer, world, 'budget.setLimit', `budget.limit:node:${budgetOnlyId}`, 0, { limit: goodBudgetLimit }) },
      }, owner, control, budget, units);
      expect(goodBudgetRes.status).toBe('applied');
      expect(organizationHandlers()).toHaveProperty('organization.apply');
    } finally {
      db.close();
    }
  });

  it('4. exposes organization.apply in contracts/operations/MCP tools and scrubs legacy preset hints from tool schemas', () => {
    expect('organization.apply' in orgOperations).toBe(true);
    const noop = async () => ({});
    const registry = createSessionTools(publicGroups, new Map([
      ['organization.apply', noop],
      ['assignments.delegate', noop],
      ['organization.spawnWorker', noop],
    ]));
    expect(registry.tools.map(tool => tool.name)).toContain('organization_apply');
    const applyTool = registry.tools.find(tool => tool.name === 'organization_apply')!;
    expect(applyTool.description).not.toMatch(/预设|模板包|presetId/i);

    const delegateTool = registry.tools.find(tool => tool.name === 'assignments_delegate')!;
    const spawnTool = registry.tools.find(tool => tool.name === 'organization_spawn_worker')!;
    expect(delegateTool.description).not.toMatch(/presetId|presetRoleKey|template-/i);
    expect(spawnTool.description).not.toMatch(/presetRoleKey|presetId|template-/i);
  });

  it('5. leaves all organization domains and applyReceipt unchanged in SQLite when step 3 fails during organization.apply', () => {
    const { db, writer, world, mutations } = createWorldEnv();
    try {
      const domainCounts = () =>
        Object.fromEntries(
          [
            'organization.org',
            'organization.node',
            'organization.role',
            'organization.relation',
            'organization.applyReceipt',
            'organization.revision',
            'organization.orgIndex',
          ].map(domain => [
            domain,
            Number((db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain) as { n: number }).n),
          ]),
        );
      const beforeCounts = domainCounts();
      const beforeSeq = (db.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence;

      const failed = execute(
        writer,
        {
          protocolMajor: 1,
          commandId: 'cmd-apply-step3-fail',
          method: 'organization.apply',
          target: world,
          params: {
            requestId: 'req-step3-fail',
            steps: [
              { op: 'org', key: 'o1', displayName: '回滚组织' },
              { op: 'node', key: 'n1', org: { key: 'o1' }, displayName: '节点', kind: 'unit', carriesBudget: true, carriesCredentials: false, executionScope: { key: 'n1' } },
              { op: 'role', key: 'r1', org: { key: 'o1' }, displayName: '岗一', executionScope: { key: 'n1' }, responsibility: '职责', prompt: '提示词', defaultHelperRole: { key: 'missing' } },
            ],
          },
        },
        owner,
        mutations['organization.apply'],
      );
      expect(failed).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
      expect(domainCounts()).toEqual(beforeCounts);
      expect((db.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence).toBe(beforeSeq);
    } finally {
      db.close();
    }
  });

  it('6. verifies every tool named in RAW prompts and template role definitions is callable by an Agent', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
    const generatedDir = join(repoRoot, 'packages/contracts/generated');
    const generatedRoleTools = new Set<string>();
    const operationNamespaces = new Set<string>();

    for (const entry of readdirSync(generatedDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'rust') continue;
      const opsPath = join(generatedDir, entry.name, 'operations.ts');
      const source = readFileSync(opsPath, 'utf8');
      const match = source.match(/export const operations = (\{[\s\S]*?\}) as const;/);
      if (!match) continue;
      const catalog = JSON.parse(match[1]!) as Record<string, {
        kind: string;
        callers: string[];
        cli: string[] | null;
        mcp: string | null;
      }>;
      for (const [method, op] of Object.entries(catalog)) {
        const prefix = method.split('.')[0];
        if (prefix) operationNamespaces.add(prefix);
        if (op.callers.includes('role') && op.cli && op.mcp && op.kind !== 'subscription' && method !== 'tools.list' && method !== 'runtime.status') {
          generatedRoleTools.add(op.mcp);
        }
      }
    }

    const noop = async () => ({});
    const skip = new Set(['conversation.subscribe', 'activity.subscribe', 'inbox.subscribe', 'system.subscribe', 'runtime.status', 'tools.list']);
    const handlers = new Map<string, typeof noop>();
    for (const group of groups) {
      for (const [method, op] of Object.entries(group.operations)) {
        if (!skip.has(method) && op.kind !== 'subscription') handlers.set(method, noop);
      }
    }
    const registry = createSessionTools(groups, handlers);
    const discoveryTools = new Set(registry.discoveryByName.keys());
    const engineCallableTools = new Set([
      ...registry.tools.map(t => t.name),
      ...discoveryTools,
    ]);
    for (const toolName of registry.tools.map(t => t.name)) {
      expect(generatedRoleTools.has(toolName), `Engine MCP tool ${toolName} must come from generated operations`).toBe(true);
    }

    const extractPromptTools = (text: string): string[] => {
      const underscoreNames = text.match(/(?<![a-zA-Z0-9_])[a-z][a-z0-9]*(?:_[a-zA-Z0-9]+)+(?![a-zA-Z0-9_])/g) ?? [];
      const dottedNames = [...text.matchAll(/(?<![a-zA-Z0-9_.])([a-z][a-z0-9]*)\.[a-zA-Z][a-zA-Z0-9_]*(?![a-zA-Z0-9_.])/g)]
        .filter(m => operationNamespaces.has(m[1]!))
        .map(m => m[0]);
      return [...underscoreNames, ...dottedNames];
    };

    const assertCallable = (name: string, sourceLabel: string) => {
      const inGenerated = generatedRoleTools.has(name) || discoveryTools.has(name);
      expect(inGenerated && engineCallableTools.has(name), `${sourceLabel} names unknown or non-callable tool "${name}"`).toBe(true);
    };

    const rawTexts = [
      BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
      BUILTIN_RAW_DEFAULT_PROMPT,
      BUILTIN_RAW_EMPTY_WORLD_PROMPT,
    ].join('\n');
    const rawNamedTools = [...new Set([...BUILTIN_COMMON_UPFRONT_TOOLS, ...BUILTIN_RAW_UPFRONT_TOOLS, ...extractPromptTools(rawTexts)])];
    expect(rawNamedTools.length).toBeGreaterThan(0);
    for (const name of rawNamedTools) {
      assertCallable(name, 'RAW prompt/upfrontTools');
    }

    const rolesDir = join(repoRoot, 'plugins/template-company/roles');
    const roleFiles = readdirSync(rolesDir).filter(file => file.endsWith('.md')).sort();
    expect(roleFiles.length).toBeGreaterThan(0);
    for (const file of roleFiles) {
      const rawMd = readFileSync(join(rolesDir, file), 'utf8').replaceAll('\r\n', '\n');
      const fmMatch = rawMd.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
      expect(fmMatch, `${file} must have YAML frontmatter`).not.toBeNull();
      const frontmatter = fmMatch![1]!;
      const body = fmMatch![2]!;
      const upfrontMatch = frontmatter.match(/^upfrontTools:\s*(\[[^\n]*\])/m);
      const upfrontTools = upfrontMatch ? (JSON.parse(upfrontMatch[1]!) as string[]) : [];
      const referenced = [...new Set([...upfrontTools, ...extractPromptTools(frontmatter + '\n' + body)])];
      expect(referenced.length, `${file} should reference at least one tool`).toBeGreaterThan(0);
      for (const name of referenced) {
        assertCallable(name, `plugins/template-company/roles/${file}`);
      }
    }
  });
});
