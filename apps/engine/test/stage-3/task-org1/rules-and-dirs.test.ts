import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, afterEach, describe, it } from 'vitest';
import { registered } from '@rawdesk/artifact-store/delivery';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { assignmentHandlers, workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import {
  organizationHandlers,
  organizationRevisionReaders,
} from '@rawdesk/command-runtime/organization-commands';
import { revisionRef } from '@rawdesk/command-runtime/organization-ports';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import {
  checkSessionWrite,
  issueSessionToken,
  sessionCaller,
  sessionDigest,
} from '@rawdesk/command-runtime/session-caller';
import type {
  CreateWorldRequest,
  ExecutionScope,
  Receipt,
  RoleAddress,
  WireCommandEnvelope,
  WorldAddress,
  WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { OrganizationRevision, RevisionList } from '@rawdesk/contracts/organization';
import type { SessionToken, Worker } from '@rawdesk/contracts/work';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { organizationObject, organizationRef } from '@rawdesk/organization/relations';
import {
  BUILTIN_RAW_ROLE_ID,
  worldAddressFor,
} from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { settingsFor } from '../../../src/execution/role-input.js';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { nextMailSelection, put } from '../../../src/execution/wake.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { groups, worldSessions } from '../../../src/runtime/readers.js';
import { readRoster } from '../../../src/runtime/world-runtime.js';
import { readWorldView } from '../../../src/runtime/world-views.js';

const instance = { deviceId: 'mac-org1', instanceId: 'inst-org1' };
const owner: AuthenticatedCaller = {
  source: instance,
  principal: 'owner',
  subjectId: 'boss',
  sourceGeneration: 1,
};

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) {
    try {
      cleanup.pop()!();
    } catch {
      // Best-effort DB cleanup.
    }
  }
});

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function makeWorkspace(rootId: string, relativePath = '.'): WorkspaceRef {
  return { ownerDeviceId: instance.deviceId, rootId, relativePath };
}

function createdSubjectId(receipt: Receipt): string {
  if (receipt.status !== 'applied') throw new Error(`Expected applied receipt, got ${JSON.stringify(receipt)}`);
  return (receipt.result as unknown as { id: string }).id;
}

function spawnedWorkerRole(receipt: Receipt): RoleAddress {
  if (receipt.status !== 'applied') throw new Error(`Expected applied receipt, got ${receipt.status}`);
  return (receipt.result as unknown as Worker).role;
}

function dbReader(db: ReturnType<typeof openWorldDatabase>, world: WorldAddress) {
  const stmt = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  return {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = stmt.get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
    },
  };
}

function setupWorld(worldTag: string) {
  const root = mkdtempSync(join(tmpdir(), `rd-org1-${worldTag}-`));
  const office = makeWorkspace('world-office-' + worldTag);
  const createReq: CreateWorldRequest = {
    protocolMajor: 1,
    commandId: 'create-' + worldTag,
    method: 'organization.create',
    target: instance,
    params: { workspace: office },
  };
  const world = worldAddressFor(createReq, owner);
  const db = openWorldDatabase({ path: ':memory:', world });
  cleanup.push(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const writer = worldTransactions(db, world, checkSessionWrite);
  const options = {
    instance,
    endpoint: { instanceRoot: root, instanceId: instance.instanceId },
    launch: 'launch-' + worldTag,
    buildId: 'build-org1',
    build: { buildId: 'build-org1', artifactDigest: 'a'.repeat(64) },
    previous: [],
  };
  const profile = {
    driverId: 'claude',
    executable: 'fixture',
    configDir: root,
    model: 'model-1',
    driverVersion: 'sdk',
    currency: 'USD',
    estimatedMicros: 0,
    estimateSource: 'fixture',
    windows: [],
  };
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { claude: profile } }));

  const mail = mailHandlers(
    world,
    root,
    () => ({ kind: 'account', accountRef: 'acct-default', model: 'model-1' }),
  );
  const sessions = worldSessions(db);
  const assignments = assignmentHandlers({
    settingsFor: assignmentSettings(options, world),
    sessions,
    artifacts: { registered },
  });
  const mutations = {
    ...worldMutations(db, mail, caller => caller.principal === 'owner'),
    ...assignments,
  };
  type MutationName = keyof typeof mutations;
  const exec = (wire: WireCommandEnvelope, caller: AuthenticatedCaller = owner) => {
    const handler = mutations[wire.method as MutationName];
    if (!handler) throw new Error(`Missing mutation handler for ${wire.method}`);
    return execute(writer, wire, caller, handler as never);
  };
  const created = exec(createReq, owner);
  expect(created.status).toBe('applied');
  const applyRequestId = 'org1-' + worldTag;
  const applied = exec({
    protocolMajor: 1,
    commandId: 'apply-' + worldTag,
    method: 'organization.apply',
    target: world,
    params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
  }, owner);
  expect(applied.status).toBe('applied');

  const ids = companyLikeIds(world.worldId, applyRequestId);
  const businessNodeId = ids.nodeId;
  const leaderId = ids.leadId;
  const pmId = ids.coordinatorId;
  const workerId = ids.executorId;
  const businessScope: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: businessNodeId };
  const worldScope: ExecutionScope = { scope: 'world', worldId: world.worldId };
  const roleAddr = (roleId: string): RoleAddress => ({ ...world, roleId });
  const reader = dbReader(db, world);

  let accountRef = '';
  writer.commit({ ...createReq, commandId: 'seed-acct' }, owner, tx => {
    const login = registerAccount(tx, { execution: instance, driverId: 'claude', authMode: 'subscription', configRef: 'claude' });
    accountRef = login.result.accountRef;
    tx.apply(login.changes);
    tx.apply(accountBindingChange({
      role: roleAddr(leaderId),
      scope: businessScope,
      version: 1,
      occupancyGeneration: 0,
      selection: { accountRef, driverId: 'claude', model: profile.model },
    }));
    return { commandId: 'seed-acct', status: 'applied', commitSequence: tx.commitSequence, result: {} };
  });

  const asRole = (role: RoleAddress, sessionScope: ExecutionScope, secretName: string): { secret: string; session: SessionToken } => {
    const sessionId = 'sess-' + role.roleId + '-' + secretName;
    const token = issueSessionToken({
      role,
      execution: instance,
      sessionId,
      occupancyGeneration: 1,
      scope: sessionScope.scope,
      worldId: sessionScope.worldId,
      ...(sessionScope.scope === 'node' ? { scopeId: sessionScope.scopeId } : {}),
      tree: { treeId: 'tree-' + role.roleId, launchId: 'launch-' + role.roleId, treeGeneration: 1 },
    });
    writer.commit({ ...createReq, commandId: 'token-' + secretName }, owner, tx => {
      tx.apply(token.changes);
      tx.apply(assignOccupant(tx, role, {
        execution: instance,
        scope: sessionScope.scope,
        worldId: sessionScope.worldId,
        ...(sessionScope.scope === 'node' ? { scopeId: sessionScope.scopeId } : {}),
        sessionId,
        accountRef,
        accountConfigVersion: '1',
        accountWindowIds: [],
        driverVersion: 'sdk',
        model: profile.model,
        relationVersion: 1,
        ruleVersion: 0,
        grantVersion: 0,
        settingsVersion: '1',
      }, 0));
      return { commandId: 'token-' + secretName, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    const session = sessions.authenticate(sessionDigest(token.secret), instance);
    if (!session) throw new Error('Failed to authenticate issued session');
    return { secret: token.secret, session };
  };

  return {
    db,
    writer,
    world,
    office,
    accountRef,
    model: profile.model,
    reader,
    sessions,
    mail,
    mutations,
    exec,
    businessNodeId,
    businessScope,
    worldScope,
    roleAddr,
    leader: roleAddr(leaderId),
    pm: roleAddr(pmId),
    worker: roleAddr(workerId),
    raw: roleAddr(BUILTIN_RAW_ROLE_ID),
    asRole,
    commitSeq() {
      return watermark(db);
    },
  };
}

describe('node rules and working directory resolution', () => {
  function setNodeRule(f: ReturnType<typeof setupWorld>, nodeRule: string, expectedVersion = 1) {
    const orgCmd = organizationHandlers();
    const res = execute(
      f.writer,
      {
        protocolMajor: 1,
        commandId: `node-rule-${expectedVersion}`,
        method: 'organization.reviseSettings',
        target: f.world,
        expectedVersion,
        params: {
          subject: { kind: 'node', id: f.businessNodeId },
          settings: { rules: nodeRule },
        },
      },
      owner,
      orgCmd['organization.reviseSettings'],
    );
    expect(res).toMatchObject({ status: 'applied', result: { version: expectedVersion + 1 } });
    return res;
  }

  function makeMcpCaller(f: ReturnType<typeof setupWorld>) {
    const mutations = { ...f.mutations, ...accountHandlers({}) };
    type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
    const handlers = new Map<string, Handler>(
      Object.entries(mutations).map(([method, h]) => [method, async (wire, c) => execute(f.writer, wire, c, h)]),
    );
    for (const method of ['revisions.list', 'revisions.read']) {
      handlers.set(method, async (request, c) => readWorldView(f.db, f.reader, { request, caller: c, trustedOwner: false }));
    }
    const tools = createSessionTools(groups, handlers);
    const rawToken = f.asRole(f.raw, f.worldScope, 'raw');
    let rpcSeq = 0;
    return async (name: string, args: object, expectError = false) => {
      const id = ++rpcSeq;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      const http = `POST /${rawToken.secret} HTTP/1.1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      const encoded = await sessionHttpReply(
        tools,
        { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'mcp-' + id },
        path => f.sessions.authenticate(sessionDigest(path), instance),
      );
      const [, json] = Buffer.from(encoded, 'base64').toString().split('\r\n\r\n');
      const result = JSON.parse(json!).result as { isError?: boolean; content: Array<{ text: string }> };
      const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
      expect(Boolean(result.isError), JSON.stringify(payload)).toBe(expectError);
      return payload;
    };
  }

  function resolveViaMailAndWorkDir(f: ReturnType<typeof setupWorld>, tag: string): WorkspaceRef {
    f.db.prepare("DELETE FROM current_rows WHERE domain LIKE 'conversations.%' OR domain LIKE 'wakeups.%'").run();
    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'send-' + tag,
          method: 'conversation.send',
          target: f.world,
          params: {
            ...f.businessScope,
            recipients: [f.leader],
            conversationId: `owner/${f.leader.roleId}`,
            messageId: 'm-' + tag,
            body: '请确认当前默认工作目录。',
          },
        },
        owner,
        f.mail('conversation.send'),
      ).status,
    ).toBe('received');
    let workDir!: WorkspaceRef;
    let mailDir!: WorkspaceRef;
    f.writer.commit({ protocolMajor: 1, commandId: 'probe-' + tag, method: 'organization.read', target: f.world, params: {} }, owner, wtx => {
      workDir = workDirectory(wtx, f.businessScope, f.leader).workspace;
      const mailSel = nextMailSelection(f.db, wtx, f.leader)!;
      mailDir = settingsFor(wtx, f.leader, mailSel).workspace;
      return { commandId: 'probe-' + tag, status: 'applied', commitSequence: wtx.commitSequence, result: {} };
    });
    expect(mailDir).toEqual(workDir);
    return workDir;
  }

  it('injects node rules once for node roles and temp workers while isolating world roles and ignoring stale role rules', () => {
    const f = setupWorld('rules-inject');
    const orgCmd = organizationHandlers();
    const nodeRule = '【业务规则-ORG1-唯一】外发数据必须附带原始单号与来源。';
    setNodeRule(f, nodeRule);

    const leaderToken = f.asRole(f.leader, f.businessScope, 'leader');
    const leaderCaller = sessionCaller(leaderToken.session);
    const spawnRes = f.exec(
      {
        protocolMajor: 1,
        commandId: 'spawn-temp-worker',
        method: 'organization.spawnWorker',
        target: f.leader,
        params: {
          displayName: '临时核查专员',
          baseRoleId: f.worker.roleId,
        },
      },
      leaderCaller,
    );
    expect(spawnRes, JSON.stringify(spawnRes)).toMatchObject({ status: 'applied' });
    const tempWorker = spawnedWorkerRole(spawnRes);

    const createWorldRole = execute(
      f.writer,
      {
        protocolMajor: 1,
        commandId: 'create-world-role',
        method: 'organization.create',
        target: f.world,
        params: {
          kind: 'role',
          id: 'world-observer',
          displayName: '世界观测员',
          executionScope: f.worldScope,
          responsibility: '查看公司全局状态',
        },
      },
      owner,
      orgCmd['organization.create'],
    );
    expect(createWorldRole.status).toBe('applied');
    const worldRole = f.roleAddr(createdSubjectId(createWorldRole));

    const checkPromptCount = (role: RoleAddress, scope: ExecutionScope, expectedCount: number, tag: string) => {
      let seenInput: ReturnType<typeof settingsFor> | undefined;
      f.writer.commit({ protocolMajor: 1, commandId: 'read-' + tag, method: 'organization.reviseSettings', target: f.world, params: {} }, owner, rtx => {
        seenInput = settingsFor(rtx, role, { scope });
        return { commandId: 'read-' + tag, status: 'applied', commitSequence: rtx.commitSequence, result: {} };
      });
      expect(countOccurrences(seenInput!.prompt, nodeRule)).toBe(expectedCount);
      if (expectedCount === 1) expect(seenInput!.rulesVersion).toBe(2);
      else expect(seenInput!.rulesVersion).toBeUndefined();

      if (expectedCount === 1) {
        const mailCmd: WireCommandEnvelope = {
          protocolMajor: 1,
          commandId: 'mail-' + tag,
          method: 'conversation.send',
          target: f.world,
          params: {
            scope: 'node',
            worldId: f.world.worldId,
            scopeId: f.businessNodeId,
            recipients: [role],
            conversationId: `owner/${role.roleId}`,
            messageId: 'msg-' + tag,
            body: '请确认规则并执行核查。',
          },
        };
        expect(execute(f.writer, mailCmd, owner, f.mail('conversation.send')).status).toBe('received');
        let mailPrompt = '';
        f.writer.commit({ ...mailCmd, commandId: 'prep-' + tag }, owner, wtx => {
          const sel = nextMailSelection(f.db, wtx, role);
          expect(sel).toBeDefined();
          mailPrompt = settingsFor(wtx, role, sel!).prompt;
          return { commandId: 'prep-' + tag, status: 'applied', commitSequence: wtx.commitSequence, result: {} };
        });
        expect(countOccurrences(mailPrompt, nodeRule)).toBe(1);
      }
    };

    checkPromptCount(f.leader, f.businessScope, 1, 'leader');
    checkPromptCount(f.pm, f.businessScope, 1, 'pm');
    checkPromptCount(f.worker, f.businessScope, 1, 'worker');
    checkPromptCount(tempWorker, f.businessScope, 1, 'temp-worker');
    checkPromptCount(worldRole, f.worldScope, 0, 'world-role');

    const leaderRoleRef = organizationRef({ kind: 'role', id: f.leader.roleId });
    const prevLeaderRow = f.reader.readRow(leaderRoleRef)!;
    const prevLeaderOrg = prevLeaderRow.value.organization as { settings?: Record<string, unknown>; [k: string]: unknown };
    f.writer.commit({ protocolMajor: 1, commandId: 'seed-stale-role-rule', method: 'organization.reviseSettings', target: f.world, params: {} }, owner, wtx => {
      put(wtx, leaderRoleRef, {
        ...prevLeaderRow.value,
        organization: {
          ...prevLeaderOrg,
          settings: { ...(prevLeaderOrg.settings ?? {}), rules: '禁止读取的旧岗位规则', businessRules: '禁止读取的旧岗位规则' },
        },
      });
      const promptAfter = settingsFor(wtx, f.leader, { scope: f.businessScope }).prompt;
      expect(countOccurrences(promptAfter, '禁止读取的旧岗位规则')).toBe(0);
      expect(countOccurrences(promptAfter, nodeRule)).toBe(1);
      put(wtx, leaderRoleRef, prevLeaderRow.value);
      return { commandId: 'seed-stale-role-rule', status: 'applied', commitSequence: wtx.commitSequence, result: {} };
    });
  });

  it('rejects role rules, disallowed node or world settings, and restores carrying rules in command handlers', () => {
    const f = setupWorld('rules-handlers');
    const orgCmd = organizationHandlers();
    setNodeRule(f, '【业务规则-ORG1-唯一】外发数据必须附带原始单号与来源。');
    const leaderVer = () => organizationObject(f.reader, { kind: 'role', id: f.leader.roleId })!.version;

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'direct-role-rule',
          method: 'organization.reviseSettings',
          target: f.world,
          expectedVersion: leaderVer(),
          params: { subject: { kind: 'role', id: f.leader.roleId }, settings: { rules: 'illegal' } },
        },
        owner,
        orgCmd['organization.reviseSettings'],
      ),
    ).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.settings.rules' },
    });
    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'direct-node-prompt',
          method: 'organization.reviseSettings',
          target: f.world,
          expectedVersion: 2,
          params: { subject: { kind: 'node', id: f.businessNodeId }, settings: { rules: 'ok', prompt: 'illegal' } },
        },
        owner,
        orgCmd['organization.reviseSettings'],
      ),
    ).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.settings.prompt' },
    });
    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'direct-world-settings',
          method: 'organization.reviseSettings',
          target: f.world,
          expectedVersion: 1,
          params: { subject: { kind: 'world', id: f.world.worldId }, settings: { prompt: 'illegal' } },
        },
        owner,
        orgCmd['organization.reviseSettings'],
      ),
    ).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.subject' },
    });

    f.writer.commit({ protocolMajor: 1, commandId: 'seed-bad-rev', method: 'organization.reviseSettings', target: f.world, params: {} }, owner, wtx => {
      put(wtx, revisionRef({ kind: 'role', id: f.leader.roleId }, 99), {
        state: {
          subject: { kind: 'role', id: f.leader.roleId },
          values: { displayName: '负责人' },
          archived: false,
          settingsVersion: 99,
          settings: { prompt: '正常', rules: '历史遗留坏规则' },
          version: 99,
        },
        summary: {
          subject: { kind: 'role', id: f.leader.roleId },
          version: 99,
          previousVersion: 1,
          author: { ...f.world, kind: 'owner', subjectId: 'boss' },
          itemId: 'rev-bad',
          changedFields: ['settings.rules'],
        },
      });
      return { commandId: 'seed-bad-rev', status: 'applied', commitSequence: wtx.commitSequence, result: {} };
    });
    const seqBeforeRestore = f.commitSeq();
    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'direct-restore-bad',
          method: 'organization.reviseSettings',
          target: f.world,
          expectedVersion: leaderVer(),
          params: { subject: { kind: 'role', id: f.leader.roleId }, restoreVersion: 99 },
        },
        owner,
        orgCmd['organization.reviseSettings'],
      ),
    ).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.restoreVersion.rules' },
    });
    expect(f.commitSeq()).toBe(seqBeforeRestore);
  });

  it('validates rules, wrong-layer hints, non-directory nulls, and root clearing through MCP tools', async () => {
    const f = setupWorld('rules-mcp');
    const nodeRule = '【业务规则-ORG1-唯一】外发数据必须附带原始单号与来源。';
    setNodeRule(f, nodeRule);
    const mcpCall = makeMcpCaller(f);
    const leaderVer = () => organizationObject(f.reader, { kind: 'role', id: f.leader.roleId })!.version;

    const mcpSeqBefore = f.commitSeq();
    for (const badField of ['rules', 'businessRules'] as const) {
      for (const badSettings of [{ [badField]: '禁止' }, { prompt: '正常', [badField]: '混合禁止' }]) {
        const mcpErr = await mcpCall(
          'organization_revise_settings',
          {
            target: f.world,
            expectedVersion: leaderVer(),
            params: { subject: { kind: 'role', id: f.leader.roleId }, settings: badSettings },
          },
          true,
        );
        expect(mcpErr).toMatchObject({
          error: { code: 'INVALID_ARGUMENT', location: `/params/settings/${badField}` },
        });
      }
    }
    expect(f.commitSeq()).toBe(mcpSeqBefore);

    const mcpNodeOk = await mcpCall('organization_revise_settings', {
      target: f.world,
      expectedVersion: 2,
      params: { subject: { kind: 'node', id: f.businessNodeId }, settings: { rules: nodeRule } },
    });
    expect(mcpNodeOk).toMatchObject({ status: 'applied', result: { version: 3 } });

    const mcpWrongLayer = await mcpCall(
      'organization_update',
      {
        target: f.world,
        expectedVersion: 3,
        params: { subject: { kind: 'node', id: f.businessNodeId }, changes: { office: f.office } },
      },
      true,
    );
    expect(mcpWrongLayer).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: 'params.changes.office' },
      hint: expect.stringContaining('changes.roots'),
    });

    const mcpUpdateSeqBefore = f.commitSeq();
    const mcpNonDirNull = await mcpCall(
      'organization_update',
      {
        target: f.world,
        expectedVersion: leaderVer(),
        params: { subject: { kind: 'role', id: f.leader.roleId }, changes: { displayName: null } },
      },
      true,
    );
    expect(mcpNonDirNull).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/params/changes/displayName' },
    });
    expect(f.commitSeq()).toBe(mcpUpdateSeqBefore);

    const mcpSetRoot = await mcpCall('organization_update', {
      target: f.world,
      expectedVersion: leaderVer(),
      params: { subject: { kind: 'role', id: f.leader.roleId }, changes: { defaultRoot: f.office } },
    });
    expect(mcpSetRoot).toMatchObject({ status: 'applied', result: { changedFields: ['defaultRoot'] } });

    const mcpClearRoot = await mcpCall('organization_update', {
      target: f.world,
      expectedVersion: leaderVer(),
      params: { subject: { kind: 'role', id: f.leader.roleId }, changes: { defaultRoot: null } },
    });
    expect(mcpClearRoot).toMatchObject({ status: 'applied', result: { changedFields: ['defaultRoot'] } });
    const roleRowAfterMcpClear = f.reader.readRow(organizationRef({ kind: 'role', id: f.leader.roleId }))!;
    expect('defaultRoot' in roleRowAfterMcpClear.value).toBe(false);
    expect('defaultRoot' in (roleRowAfterMcpClear.value.organization as { values: Record<string, unknown> }).values).toBe(false);
  });

  function configureNodeAndRoleRoots(f: ReturnType<typeof setupWorld>, nodeRoot: WorkspaceRef, roleRoot: WorkspaceRef) {
    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'set-node-root',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 1,
          params: {
            subject: { kind: 'node', id: f.businessNodeId },
            changes: { roots: { preferredRoot: nodeRoot, roots: [{ kind: 'folder', workspace: nodeRoot }] } },
          },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 2 } });

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'set-role-root',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 1,
          params: {
            subject: { kind: 'role', id: f.leader.roleId },
            changes: { defaultRoot: roleRoot },
          },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 2 } });
  }

  function clearDirectoryLayers(f: ReturnType<typeof setupWorld>) {
    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'clear-role-defaultRoot',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 2,
          params: { subject: { kind: 'role', id: f.leader.roleId }, changes: { defaultRoot: null } },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 3 } });

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'clear-node-roots',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 2,
          params: { subject: { kind: 'node', id: f.businessNodeId }, changes: { roots: null } },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 3 } });

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'clear-world-office',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 1,
          params: { subject: { kind: 'world', id: f.world.worldId }, changes: { office: null } },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 2 } });
  }

  it('falls back working directories from role defaultRoot to node roots to world office as layers are cleared', async () => {
    const f = setupWorld('dirs-fallback');
    const nodeRoot = makeWorkspace('node-root-1');
    const roleRoot = makeWorkspace('node-root-1', 'role-subdir');
    const secondNodeRoot = makeWorkspace('second-node-root');

    const addNode2 = f.exec({
      protocolMajor: 1,
      commandId: 'add-node-2',
      method: 'organization.create',
      target: f.world,
      params: {
        kind: 'node',
        id: 'biz-two',
        displayName: '独立业务二',
        nodeType: 'unit',
        carriesBudget: true,
        carriesCredentials: true,
        executionScope: { scope: 'node', worldId: f.world.worldId, scopeId: 'biz-two' },
        roots: { preferredRoot: secondNodeRoot, roots: [{ kind: 'folder', workspace: secondNodeRoot }] },
      },
    });
    expect(addNode2.status).toBe('applied');
    const node2Id = createdSubjectId(addNode2);
    const node2Lead = f.exec({
      protocolMajor: 1,
      commandId: 'add-node2-lead',
      method: 'organization.create',
      target: f.world,
      params: {
        kind: 'role',
        id: 'node2-leader',
        displayName: '二组长',
        executionScope: { scope: 'node', worldId: f.world.worldId, scopeId: node2Id },
        responsibility: '二组执行',
      },
    });
    expect(node2Lead.status).toBe('applied');
    const node2LeadAddr = f.roleAddr(createdSubjectId(node2Lead));
    f.writer.commit({ protocolMajor: 1, commandId: 'bind-n2-lead', method: 'organization.create', target: f.world, params: {} }, owner, tx => {
      tx.apply(accountBindingChange({
        role: node2LeadAddr,
        scope: { scope: 'node', worldId: f.world.worldId, scopeId: node2Id },
        version: 1,
        occupancyGeneration: 0,
        selection: { accountRef: f.accountRef, driverId: 'claude', model: f.model },
      }));
      return { commandId: 'bind-n2-lead', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    configureNodeAndRoleRoots(f, nodeRoot, roleRoot);
    const leaderSession = f.asRole(f.leader, f.businessScope, 'leader-dir');
    const leaderCaller = sessionCaller(leaderSession.session);

    expect(resolveViaMailAndWorkDir(f, '0-role')).toEqual(roleRoot);

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'clear-role-defaultRoot',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 2,
          params: { subject: { kind: 'role', id: f.leader.roleId }, changes: { defaultRoot: null } },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 3 } });
    const roleRowAfterClear = f.reader.readRow(organizationRef({ kind: 'role', id: f.leader.roleId }))!;
    expect('defaultRoot' in roleRowAfterClear.value).toBe(false);
    expect('defaultRoot' in (roleRowAfterClear.value.organization as { values: Record<string, unknown> }).values).toBe(false);
    expect(organizationObject(f.reader, { kind: 'role', id: f.leader.roleId })?.values.defaultRoot).toBeUndefined();
    expect(resolveViaMailAndWorkDir(f, '1-node')).toEqual(nodeRoot);
    expect(
      f.exec({
        protocolMajor: 1,
        commandId: 'dispatch-node-root-ok',
        method: 'assignments.dispatch',
        target: f.leader,
        params: { offeredTo: f.pm, workspace: nodeRoot, conversationId: 'peer/leader-pm', messageId: 'assign-1', body: '在业务目录下执行。' },
      }, leaderCaller).status,
    ).toBe('applied');

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'clear-node-roots',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 2,
          params: { subject: { kind: 'node', id: f.businessNodeId }, changes: { roots: null } },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 3 } });
    const nodeRowAfterClear = f.reader.readRow(organizationRef({ kind: 'node', id: f.businessNodeId }))!;
    expect('roots' in nodeRowAfterClear.value).toBe(false);
    expect('roots' in (nodeRowAfterClear.value.organization as { values: Record<string, unknown> }).values).toBe(false);
    expect(organizationObject(f.reader, { kind: 'node', id: f.businessNodeId })?.values.roots).toBeUndefined();
    expect(resolveViaMailAndWorkDir(f, '2-office')).toEqual(f.office);
    expect(
      f.exec({
        protocolMajor: 1,
        commandId: 'dispatch-old-noderoot-fail',
        method: 'assignments.dispatch',
        target: f.leader,
        params: { offeredTo: f.pm, workspace: nodeRoot, conversationId: 'peer/leader-pm', messageId: 'assign-2-fail', body: '尝试用已清除的业务目录派单。' },
      }, leaderCaller),
    ).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.workspace' } });
    expect(
      f.exec({
        protocolMajor: 1,
        commandId: 'dispatch-office-fallback-ok',
        method: 'assignments.dispatch',
        target: f.leader,
        params: { offeredTo: f.pm, workspace: f.office, conversationId: 'peer/leader-pm', messageId: 'assign-2-ok', body: '回退到世界办公室派单。' },
      }, leaderCaller).status,
    ).toBe('applied');

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'clear-world-office',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 1,
          params: { subject: { kind: 'world', id: f.world.worldId }, changes: { office: null } },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 2 } });
    const worldRowAfterClear = f.reader.readRow(organizationRef({ kind: 'world', id: f.world.worldId }))!;
    expect('office' in worldRowAfterClear.value).toBe(false);
    expect('office' in (worldRowAfterClear.value.organization as { values: Record<string, unknown> }).values).toBe(false);
    expect(organizationObject(f.reader, { kind: 'world', id: f.world.worldId })?.values.office).toBeUndefined();

    const snapReader = snapshotReader(f.db);
    const roster = await readRoster(f.world, { read: async query => snapReader(query ?? {}) });
    expect(roster).toBeDefined();
    expect(roster!.version).toBe(2);
    expect('workspace' in roster!).toBe(false);

    f.writer.commit({ protocolMajor: 1, commandId: 'probe-3-empty', method: 'organization.read', target: f.world, params: {} }, owner, wtx => {
      expect(() => workDirectory(wtx, f.businessScope, f.leader)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.workspace' }));
      expect(() => settingsFor(wtx, f.leader, { scope: f.businessScope })).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.workspace' }));
      expect(workDirectory(wtx, { scope: 'node', worldId: f.world.worldId, scopeId: node2Id }, node2LeadAddr).workspace).toEqual(secondNodeRoot);
      return { commandId: 'probe-3-empty', status: 'applied', commitSequence: wtx.commitSequence, result: {} };
    });

    expect(
      f.exec({
        protocolMajor: 1,
        commandId: 'dispatch-office-cleared-fail',
        method: 'assignments.dispatch',
        target: f.leader,
        params: { offeredTo: f.pm, workspace: f.office, conversationId: 'peer/leader-pm', messageId: 'assign-3-fail', body: '办公室已清除，应拒。' },
      }, leaderCaller),
    ).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.workspace' } });

    const node2Session = f.asRole(node2LeadAddr, { scope: 'node', worldId: f.world.worldId, scopeId: node2Id }, 'n2lead');
    const node2Caller = sessionCaller(node2Session.session);
    const spawnInNode2 = f.exec({
      protocolMajor: 1,
      commandId: 'spawn-n2-worker',
      method: 'organization.spawnWorker',
      target: node2LeadAddr,
      params: { displayName: '二组专员', baseRoleId: f.worker.roleId },
    }, node2Caller);
    expect(spawnInNode2, JSON.stringify(spawnInNode2)).toMatchObject({ status: 'applied' });
    const node2Worker = spawnedWorkerRole(spawnInNode2);
    expect(
      f.exec({
        protocolMajor: 1,
        commandId: 'dispatch-node2-ok',
        method: 'assignments.dispatch',
        target: node2LeadAddr,
        params: { offeredTo: node2Worker, workspace: secondNodeRoot, conversationId: 'peer/n2-lead-w', messageId: 'assign-n2-ok', body: '二组自有 roots 照常派单。' },
      }, node2Caller).status,
    ).toBe('applied');
  });

  it('rejects null on non-directory fields and wrong-layer directory updates without committing', () => {
    const f = setupWorld('dirs-reject');
    const nodeRoot = makeWorkspace('node-root-1');
    const roleRoot = makeWorkspace('node-root-1', 'role-subdir');
    configureNodeAndRoleRoots(f, nodeRoot, roleRoot);
    clearDirectoryLayers(f);

    const seqBeforeRejects = f.commitSeq();
    for (const key of ['displayName', 'responsibility', 'permissionTags', 'executionScope', 'relations']) {
      expect(
        execute(
          f.writer,
          {
            protocolMajor: 1,
            commandId: 'null-nondir-' + key,
            method: 'organization.update',
            target: f.world,
            expectedVersion: 3,
            params: { subject: { kind: 'role', id: f.leader.roleId }, changes: { [key]: null } },
          },
          owner,
          f.mail('organization.update'),
        ),
      ).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.changes.' + key } });
    }
    const wrongLayerCases: Array<[{ kind: 'world' | 'node' | 'role'; id: string }, number, string, unknown]> = [
      [{ kind: 'node', id: f.businessNodeId }, 3, 'office', null],
      [{ kind: 'node', id: f.businessNodeId }, 3, 'defaultRoot', null],
      [{ kind: 'role', id: f.leader.roleId }, 3, 'office', f.office],
      [{ kind: 'role', id: f.leader.roleId }, 3, 'roots', null],
      [{ kind: 'world', id: f.world.worldId }, 2, 'defaultRoot', roleRoot],
      [{ kind: 'world', id: f.world.worldId }, 2, 'roots', null],
    ];
    for (const [subject, expectedVersion, field, value] of wrongLayerCases) {
      expect(
        execute(
          f.writer,
          {
            protocolMajor: 1,
            commandId: `wrong-${subject.kind}-${field}-${value === null ? 'null' : 'val'}`,
            method: 'organization.update',
            target: f.world,
            expectedVersion,
            params: { subject, changes: { [field]: value } },
          },
          owner,
          f.mail('organization.update'),
        ),
      ).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.changes.' + field } });
    }
    expect(f.commitSeq()).toBe(seqBeforeRejects);
  });

  it('records cleared directory fields cleanly in revisions and restores directory dispatch layer by layer', async () => {
    const f = setupWorld('dirs-restore');
    const nodeRoot = makeWorkspace('node-root-1');
    const roleRoot = makeWorkspace('node-root-1', 'role-subdir');
    configureNodeAndRoleRoots(f, nodeRoot, roleRoot);
    clearDirectoryLayers(f);

    const listRevs = (subject: { kind: 'world' | 'node' | 'role'; id: string }): RevisionList =>
      organizationRevisionReaders['revisions.list'](
        f.reader,
        { protocolMajor: 1, commandId: 'rev-list', method: 'revisions.list', target: f.world, params: { subject } },
        owner,
        f.commitSeq(),
        1,
      );
    const readRev = (subject: { kind: 'world' | 'node' | 'role'; id: string }, version: number): OrganizationRevision =>
      organizationRevisionReaders['revisions.read'](
        f.reader,
        { protocolMajor: 1, commandId: 'rev-read', method: 'revisions.read', target: f.world, params: { subject, version } },
        owner,
      );

    expect(listRevs({ kind: 'role', id: f.leader.roleId }).revisions[0]).toMatchObject({
      version: 3, previousVersion: 2, changedFields: ['defaultRoot'], author: { kind: 'owner', subjectId: 'boss' },
    });
    expect(readRev({ kind: 'role', id: f.leader.roleId }, 2).state.values.defaultRoot).toEqual(roleRoot);
    expect('defaultRoot' in readRev({ kind: 'role', id: f.leader.roleId }, 3).state.values).toBe(false);

    expect(listRevs({ kind: 'node', id: f.businessNodeId }).revisions[0]).toMatchObject({
      version: 3, previousVersion: 2, changedFields: ['roots'], author: { kind: 'owner', subjectId: 'boss' },
    });
    expect('roots' in readRev({ kind: 'node', id: f.businessNodeId }, 3).state.values).toBe(false);

    expect(listRevs({ kind: 'world', id: f.world.worldId }).revisions[0]).toMatchObject({
      version: 2, previousVersion: 1, changedFields: ['office'], author: { kind: 'owner', subjectId: 'boss' },
    });
    expect(readRev({ kind: 'world', id: f.world.worldId }, 1).state.values.office).toEqual(f.office);
    expect('office' in readRev({ kind: 'world', id: f.world.worldId }, 2).state.values).toBe(false);

    const snapReader = snapshotReader(f.db);
    const leaderSession = f.asRole(f.leader, f.businessScope, 'leader-dir');
    const leaderCaller = sessionCaller(leaderSession.session);

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'restore-world-office',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 2,
          params: { subject: { kind: 'world', id: f.world.worldId }, restoreVersion: 1 },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 3, restoredFrom: 1 } });
    const restoredRoster = await readRoster(f.world, { read: async query => snapReader(query ?? {}) });
    expect(restoredRoster?.workspace).toEqual(f.office);
    expect(resolveViaMailAndWorkDir(f, '4-restored-office')).toEqual(f.office);

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'restore-node-roots',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 3,
          params: { subject: { kind: 'node', id: f.businessNodeId }, restoreVersion: 2 },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 4, restoredFrom: 2 } });
    expect(
      f.exec({
        protocolMajor: 1,
        commandId: 'dispatch-restored-noderoot-ok',
        method: 'assignments.dispatch',
        target: f.leader,
        params: { offeredTo: f.pm, workspace: nodeRoot, conversationId: 'peer/leader-pm', messageId: 'assign-4-restored-ok', body: '节点根目录恢复后派单恢复。' },
      }, leaderCaller).status,
    ).toBe('applied');

    expect(
      execute(
        f.writer,
        {
          protocolMajor: 1,
          commandId: 'restore-role-defaultRoot',
          method: 'organization.update',
          target: f.world,
          expectedVersion: 3,
          params: { subject: { kind: 'role', id: f.leader.roleId }, restoreVersion: 2 },
        },
        owner,
        f.mail('organization.update'),
      ),
    ).toMatchObject({ status: 'applied', result: { version: 4, restoredFrom: 2 } });
    expect(resolveViaMailAndWorkDir(f, '5-restored-role')).toEqual(roleRoot);
  });
});
