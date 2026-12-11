import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { checkSessionWrite, issueSessionToken, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson, type ConversationSnapshot, type ExecutionScope, type MessageAuthor, type RoleAddress, type WorkspaceRef, type WorldAddress } from '@rawdesk/contracts/base';
import type { AgentBindings } from '@rawdesk/contracts/harness';
import type { LedgerScope } from '@rawdesk/contracts/round';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { agentReaders } from '../../src/execution/agent-commands.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { confirmTree, consumeOpenPermit, prepareDispatch } from '../../src/execution/dispatch.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport, interventionMailHandler, takeInterventionMail } from '../../src/execution/intervene.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { budgetCommands } from '../../src/execution/round-config.js';
import { prepareMailWake, refreshWake } from '../../src/execution/wake.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { worldReaders } from '../../src/runtime/readers.js';
import { mailHandlers } from '../../src/server.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { borrowDiskWorldDb, drainDbPools } from '../support/db-pool.js';

afterAll(() => {
  drainDbPools();
});

const host = { deviceId: 'mac', instanceId: 'instance' };
const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const office: WorkspaceRef = { ownerDeviceId: 'mac', rootId: 'office', relativePath: '.' };
const studioA: WorkspaceRef = { ownerDeviceId: 'mac', rootId: 'studio-a', relativePath: '.' };
const studioB: WorkspaceRef = { ownerDeviceId: 'mac', rootId: 'studio-b', relativePath: '.' };
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: host, controlId: 'ctrl-seat-scope', publicKey };

function createScopeFixture() {
  const create = {
    protocolMajor: 1 as const,
    commandId: 'create-world',
    method: 'organization.create' as const,
    target: host,
    params: { workspace: office },
  };
  const worldAddr: WorldAddress = worldAddressFor(create, owner);
  const { root: dir, db, release } = borrowDiskWorldDb('seat-scope:' + worldAddr.worldId, worldAddr, 'world.sqlite', [], false);
  for (const sub of ['office', 'studio-a', 'studio-b', 'cfg-claude']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  const options = { instance: host, launch: 'launch-seat-scope', buildId: 'build-1', endpoint: { instanceId: host.instanceId, instanceRoot: dir } } as Start;
  onTestFinished(() => release());

  const claudeModels = [
    { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'medium', 'high'], isDefault: true },
    { model: 'claude-opus-x', aliases: ['opus'], efforts: ['low', 'medium', 'high'] },
  ];
  const executionConfig = {
    accounts: {
      primary: {
        driverId: 'claude',
        authMode: 'subscription' as const,
        executable: 'claude',
        configDir: join(dir, 'cfg-claude'),
        driverVersion: '0.3.316',
        model: 'claude-sonnet-x',
        currency: 'USD',
        estimatedMicros: 30,
        estimateSource: 'test',
        windows: [{ windowId: 'w', reservedBps: 100 }],
      },
    },
  };
  writeFileSync(join(dir, 'workspace-roots.json'), JSON.stringify([
    { ...office, localPath: join(dir, 'office') },
    { ...studioA, localPath: join(dir, 'studio-a') },
    { ...studioB, localPath: join(dir, 'studio-b') },
  ]));
  writeFileSync(join(dir, 'execution.json'), JSON.stringify(executionConfig));
  writeFileSync(join(dir, 'agent-models.json'), JSON.stringify({
    entries: {
      primary: { driverId: 'claude', table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels } },
    },
  }));
  refreshExecutionConfig(dir);

  const writer = worldTransactions(db, worldAddr, checkSessionWrite);
  const orgHandlers = organizationHandlers();
  expect(execute(writer, create, owner, orgHandlers['organization.create']).status).toBe('applied');
  const send = interventionMailHandler(mailHandlers(worldAddr, dir)('conversation.send'));
  const groups = groupHandlers({ readBlindReply: () => undefined, trustedOwner: caller => caller.principal === 'owner' });
  const idle = new Map<string, IdleRound>();

  const commit = <T>(method: string, fn: (tx: Parameters<Parameters<typeof writer.commit>[2]>[0]) => T): T => {
    let out!: T;
    writer.commit({ method, protocolMajor: 1, commandId: randomUUID(), target: worldAddr, params: {} }, owner, tx => {
      out = fn(tx);
      return { commandId: randomUUID(), status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return out;
  };

  const registration = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'primary' };
  const services: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin' | 'modelFacts' | 'resolvedModel'> = {
    agentLogin: (_tx, _agent, _prev, loginRef) => ({
      registration,
      ...(loginRef && { accountRef: loginRef }),
    }),
    modelFacts: () => ({
      table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels },
      omitted: 'claude-sonnet-x',
    }),
    resolvedModel: () => 'claude-sonnet-x',
    hasResumeRefusal: () => false,
    identityEvidence: () => undefined,
    closeWorker: orgHandlers['organization.archive']!,
    canReadArtifact: () => true,
    resolveTarget: (_tx, target) => ({
      accountRef: target.selection.accountRef,
      accountConfigVersion: String(target.account?.version ?? 1),
      driverId: 'claude',
      driverVersion: '0.3.316',
      model: typeof target.selection.model === 'string' ? target.selection.model : 'claude-sonnet-x',
      execution: host,
      accountWindowIds: ['w'],
      carry: { configurationDigest: 'target-config', contextTokens: 6000, outputReserveTokens: 100, estimateMarginTokens: 50, toolDescriptions: '' },
    }),
  };
  const placement = placementExecution(db, writer, commit, services, async () => {});

  let primaryRef = '';
  async function registerPrimaryAccount() {
    const receipt = await placement.handlers.get('occupancy.registerAccount')!({
      protocolMajor: 1,
      commandId: 'reg-primary',
      method: 'occupancy.registerAccount',
      target: worldAddr,
      params: registration,
    }, owner);
    expect(receipt).toMatchObject({ status: 'applied' });
    primaryRef = (receipt as unknown as { result: { accountRef: string } }).result.accountRef;
    return primaryRef;
  }

  const worldScope: ExecutionScope = { scope: 'world', worldId: worldAddr.worldId };
  const applyRes = execute(writer, {
    protocolMajor: 1,
    commandId: 'org-init',
    method: 'organization.apply',
    target: worldAddr,
    params: {
      requestId: 'org-seat-scope',
      steps: [
        { op: 'org', key: 'org', displayName: '测试组织' },
        { op: 'node', key: 'na', org: { key: 'org' }, displayName: 'Node A', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'na' } },
        { op: 'node', key: 'nb', org: { key: 'org' }, displayName: 'Node B', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'nb' } },
        { op: 'role', key: 'lead', org: { key: 'org' }, displayName: '负责人', executionScope: { key: 'na' }, responsibility: '统筹节点工作', prompt: '你是 Node A 负责人。' },
        { op: 'role', key: 'member', org: { key: 'org' }, displayName: '成员', executionScope: { key: 'na' }, responsibility: '协助节点工作', prompt: '你是 Node A 成员。' },
      ],
    },
  }, owner, orgHandlers['organization.apply']);
  expect(applyRes, JSON.stringify(applyRes)).toMatchObject({ status: 'applied' });

  const keys = (applyRes as unknown as { result: { keys: Record<string, string> } }).result.keys;
  const nodeAId = keys.na!;
  const nodeBId = keys.nb!;
  const nodeAScope: ExecutionScope = { scope: 'node', worldId: worldAddr.worldId, scopeId: nodeAId };
  const nodeBScope: ExecutionScope = { scope: 'node', worldId: worldAddr.worldId, scopeId: nodeBId };

  for (const [nodeId, root] of [[nodeAId, studioA], [nodeBId, studioB]] as const) {
    expect(execute(writer, {
      protocolMajor: 1,
      commandId: 'roots-' + nodeId,
      method: 'organization.update',
      target: worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'node', id: nodeId }, changes: { roots: { preferredRoot: root, roots: [{ kind: 'folder', workspace: root }] } } },
    }, owner, orgHandlers['organization.update']).status).toBe('applied');
  }

  const raw: RoleAddress = { ...worldAddr, roleId: BUILTIN_RAW_ROLE_ID };
  const lead: RoleAddress = { ...worldAddr, roleId: keys.lead! };
  const member: RoleAddress = { ...worldAddr, roleId: keys.member! };

  const budgetCmds = budgetCommands(dir, writer, () => {}, db, () => {});
  function setPublicBudgetLimit(scope: LedgerScope, limitValue: number) {
    const limit = { scope, limit: limitValue };
    const targetId = scope.scopeId ? `budget.limit:${scope.kind}:${scope.scopeId}` : `budget.limit:${scope.kind}`;
    const challengeReceipt = issueOwnerChallenge(writer, {
      protocolMajor: 1,
      commandId: 'ch-' + scope.scopeId,
      method: 'owner.challenge',
      target: worldAddr,
      params: {
        operation: 'budget.setLimit',
        targetId,
        targetVersion: 0,
        operationDigest: createHash('sha256')
          .update(canonicalJson({ method: 'budget.setLimit', target: worldAddr, expectedVersion: 0, params: { limit } }))
          .digest('hex'),
      },
    }, owner, control, Date.now);
    expect(challengeReceipt).toMatchObject({ status: 'applied' });
    const challenge = (challengeReceipt as unknown as { result: unknown }).result;
    const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalJson(challenge as Parameters<typeof canonicalJson>[0])), privateKey).toString('base64') };
    const receipt = budgetCmds['budget.setLimit']!({
      protocolMajor: 1,
      commandId: 'lim-' + scope.scopeId,
      method: 'budget.setLimit',
      target: worldAddr,
      expectedVersion: 0,
      params: { limit, proof: proof as never },
    }, owner, control);
    expect(receipt).toMatchObject({ status: 'applied' });
  }

  async function bindRole(role: RoleAddress, scope: ExecutionScope) {
    if (!primaryRef) await registerPrimaryAccount();
    const res = await placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1,
      commandId: 'bind-' + role.roleId,
      method: 'occupancy.selectAgent',
      target: role,
      expectedVersion: 0,
      params: { agent: { execution: host, driverId: 'claude' }, loginRef: primaryRef, scope, occupancyGeneration: 0 },
    }, owner);
    expect(res).toMatchObject({ status: 'applied' });
  }

  function startRound(role: RoleAddress, vendorSessionId: string, gen: number) {
    const wake = prepareRound({ options, world: worldAddr, db, commit, idle, prepareWake: prepareMailWake }, role);
    if (!wake) return undefined;
    const link = { local: host, peer: host, engineLaunchId: options.launch, connectionGeneration: gen };
    const dispatch = commit('test.dispatch', tx => prepareDispatch(tx, wake.intent, link, options.buildId))!;
    const { frame: dispatchedFrame } = dispatch;
    if (dispatchedFrame.kind !== 'driver.openRoundV2') throw new Error('Expected openRoundV2 frame');
    const frame = dispatchedFrame;
    const { round } = frame.permit.binding;
    const bindingScope = wake.scope.scope === 'node'
      ? { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: wake.scope.scopeId }
      : worldScope;
    const issued = issueSessionToken({
      ...bindingScope,
      role,
      sessionId: round.sessionId,
      occupancyGeneration: round.occupancyGeneration,
      execution: host,
      tree: frame.tree,
    });
    const sessionRow = issued.changes.rows!.find(r => r.ref.domain === 'session.token')!.next.value;
    commit('test.open', tx => {
      tx.apply(issued.changes);
      confirmTree(tx, round.attemptId, link, {
        kind: 'tree.identity',
        tree: frame.tree,
        header: { ...dispatch.challenge.header, sender: dispatch.challenge.header.receiver, receiver: dispatch.challenge.header.sender },
        challenge: dispatch.challenge.challenge,
        bootId: 'boot',
        executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024,
        unconfirmedBytes: 0,
        positions: [],
        agent: { pid: 300 + gen, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
        proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 },
      });
      consumeOpenPermit(tx, wake.budget, frame.permit);
      ingestInterventionReport(db, tx, wake.budget, link, frame.tree, {
        kind: 'driver.roundOpenedV2',
        target: { round, vendorSessionId, vendorConnectionGeneration: gen },
        openRequestId: frame.header.requestId,
        sourceRef: 'open/' + round.attemptId,
        header: { ...frame.header, requestId: 'open-v2/' + round.attemptId },
        workspaceIdentity: { workspace: frame.workspace, volumeId: 'v', fileId: 'f' },
        session: { tree: frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' },
        runtime: {
          driverId: 'claude',
          platform: process.platform,
          authMode: 'subscription',
          execution: host,
          actualDriverVersion: frame.permit.binding.driverVersion,
          configurationDigest: wake.configuration,
          accountRef: frame.permit.binding.accountRef,
          accountConfigVersion: frame.permit.binding.accountConfigVersion,
        },
      });
      const messageIds = frame.inputs.flatMap(input => 'messageId' in input ? [input.messageId] : []);
      if (messageIds.length) {
        ingestInterventionReport(db, tx, wake.budget, link, frame.tree, {
          kind: 'driver.consumed',
          target: { round, vendorSessionId, vendorConnectionGeneration: gen },
          header: { ...frame.header, requestId: 'consumed/' + round.attemptId },
          messageIds: messageIds as [string, ...string[]],
          vendorRequestId: 'req/' + round.attemptId,
          evidenceRef: 'echo/' + round.attemptId,
        });
      }
    });

    const caller = () => sessionCaller(sessionRow as Parameters<typeof sessionCaller>[0]);

    const finish = () => commit('test.finish', tx => {
      tx.apply(settleRound(tx, wake.budget, frame.permit.consumptionId, {
        kind: 'driver.terminal',
        header: { ...frame.header, requestId: 'term/' + round.attemptId },
        target: { round, vendorSessionId, vendorConnectionGeneration: gen },
        state: 'completed',
        sourceRef: 'term/' + round.attemptId,
      }));
      refreshWake(db, tx, role);
    });

    return { wake, dispatch, frame, round, finish, caller };
  }

  const readers = worldReaders(options, { localOwner: () => true } as never, {
    finalReader: () => ({
      async request(q: Parameters<typeof readWorldView>[2]) {
        return commit('read.view', tx => readWorldView(db, tx, q));
      },
      async close() {},
    }),
  } as never);
  const aReaders = agentReaders(options);
  const snap = snapshotReader(db);

  async function publicBudgetRead(scope: ExecutionScope) {
    const signal = new AbortController().signal;
    const req = {
      protocolMajor: 1 as const,
      commandId: randomUUID(),
      method: 'budget.read' as const,
      target: worldAddr,
      params: { ...scope },
    };
    const it = readers['budget.read']!(req, { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => snap(q) }) });
    return (await it[Symbol.asyncIterator]().next()).value as { world: { used: number }; node?: { used: number } };
  }

  async function publicConversationRead(role: RoleAddress, conversationId: string) {
    const signal = new AbortController().signal;
    const req = {
      protocolMajor: 1 as const,
      commandId: randomUUID(),
      method: 'conversation.read' as const,
      target: role,
      params: { conversationId },
    };
    const it = readers['conversation.read']!(req, { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => snap(q) }) });
    return (await it[Symbol.asyncIterator]().next()).value as ConversationSnapshot;
  }

  async function publicRoleBinding(role: RoleAddress) {
    const signal = new AbortController().signal;
    const req = {
      protocolMajor: 1 as const,
      commandId: randomUUID(),
      method: 'agents.bindings' as const,
      target: worldAddr,
      params: {},
    };
    const it = aReaders['agents.bindings']!(req, { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => snap(q) }) });
    const bindings = (await it[Symbol.asyncIterator]().next()).value as AgentBindings;
    return bindings.roles.find(r => r.role.roleId === role.roleId)!;
  }

  return {
    db, worldAddr, worldScope, nodeAScope, nodeBScope, raw, lead, member, writer, send, groups, orgHandlers,
    placement, commit, registerPrimaryAccount, setPublicBudgetLimit, bindRole, startRound,
    publicBudgetRead, publicConversationRead, publicRoleBinding, getPrimaryRef: () => primaryRef,
  };
}

describe('seat execution scope invariants', () => {
  it('opens node A role on node A scope, node A folder, and node A + world budgets when RAW sends world mail', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.raw, f.worldScope);
    await f.bindRole(f.lead, f.nodeAScope);

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'raw-seed',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.worldScope, conversationId: 'owner/' + f.raw.roleId, recipients: [f.raw], messageId: 'raw-seed', body: 'start' },
    }, owner, f.send).status).toBe('received');
    const rRaw = f.startRound(f.raw, 'vs-raw-1', 1)!;

    // RAW sends from its world session to node A's Lead.
    const sent = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'raw-to-lead',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { recipients: [f.lead], messageId: 'raw-to-lead', body: '请核查本节点状态', workspace: office },
    }, rRaw.caller(), f.send);
    expect(sent.status).toBe('received');
    rRaw.finish();

    const rLead = f.startRound(f.lead, 'vs-lead-1', 1)!;
    expect(rLead).toBeDefined();
    expect(rLead.wake.scope).toEqual(f.nodeAScope);
    expect(rLead.frame.permit.binding).toMatchObject(f.nodeAScope);
    expect(rLead.frame.workspace).toEqual(studioA);
    rLead.finish();

    const nodeBudget = await f.publicBudgetRead(f.nodeAScope);
    expect(nodeBudget.node?.used).toBe(30);
    expect(nodeBudget.world.used).toBe(60);
    expect((await f.publicBudgetRead(f.nodeBScope)).node?.used ?? 0).toBe(0);
  });

  it('blocks new rounds on a budget-full node even when RAW writes while keeping running rounds alive and RAW unconstrained by node caps', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.raw, f.worldScope);
    await f.bindRole(f.lead, f.nodeAScope);
    await f.bindRole(f.member, f.nodeAScope);

    f.setPublicBudgetLimit({ kind: 'world', scopeId: f.worldAddr.worldId, currency: 'USD' }, 500);
    f.setPublicBudgetLimit({ kind: 'node', scopeId: f.nodeAScope.scopeId, currency: 'USD' }, 30);

    // Lead opens round 1 (fills 30/30 of node A) and stays running.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'fill-a',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.worldScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'fill-a', body: 'fill node A' },
    }, owner, f.send).status).toBe('received');
    const runningLead = f.startRound(f.lead, 'vs-lead-1', 1)!;
    expect(runningLead).toBeDefined();

    // RAW sends a world-scoped message to node A's member -> must NOT open a new round because node A is full (30/30).
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'raw-to-member',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { recipients: [f.member], messageId: 'raw-to-member', body: 'blocked check' },
    }, { source: host, principal: 'role', subjectId: f.raw.roleId, sourceGeneration: 1 }, f.send).status).toBe('received');
    expect(f.startRound(f.member, 'vs-member-1', 1)).toBeUndefined();

    // Existing running round on Lead completes normally without being killed.
    runningLead.finish();
    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);

    // RAW itself receiving nodeA-scoped mail still runs normally because RAW only charges world budget.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'nodeA-to-raw',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.raw.roleId, recipients: [f.raw], messageId: 'nodeA-to-raw', body: 'for raw', workspace: studioA },
    }, owner, f.send).status).toBe('received');
    const rRaw = f.startRound(f.raw, 'vs-raw-1', 1)!;
    expect(rRaw).toBeDefined();
    expect(rRaw.wake.scope).toEqual(f.worldScope);
    expect(rRaw.frame.permit.binding).toMatchObject(f.worldScope);
    expect(rRaw.frame.permit.binding).not.toHaveProperty('scopeId');
    expect(rRaw.frame.workspace).toEqual(office);
    rRaw.finish();
    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);
    expect((await f.publicBudgetRead(f.worldScope)).world.used).toBe(60);
  });

  it('produces identical world message scope and per-role seat execution scopes on owner group posts regardless of recipient order', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.raw, f.worldScope);
    await f.bindRole(f.lead, f.nodeAScope);

    const asAuthor = (role: RoleAddress): MessageAuthor => ({ ...f.worldAddr, kind: 'role', subjectId: role.roleId });

    for (const [tag, members, mentions] of [
      ['raw-first', [asAuthor(f.raw), asAuthor(f.lead)], [f.raw, f.lead]],
      ['lead-first', [asAuthor(f.lead), asAuthor(f.raw)], [f.lead, f.raw]],
    ] as const) {
      const conversationId = 'grp-' + tag;
      expect(execute(f.writer, {
        protocolMajor: 1,
        commandId: 'open-' + tag,
        method: 'conversation.open',
        target: f.worldAddr,
        params: { conversationId, members: [...members] },
      }, owner, f.groups['conversation.open']).status).toBe('applied');

      expect(execute(f.writer, {
        protocolMajor: 1,
        commandId: 'send-' + tag,
        method: 'conversation.send',
        target: f.worldAddr,
        params: { kind: 'post', conversationId, messageId: 'msg-' + tag, body: '群通知 ' + tag, mentions: [...mentions] },
      }, owner, f.groups['conversation.send']).status).toBe('received');

      const snapView = await f.publicConversationRead(f.raw, conversationId);
      const entry = snapView.entries.find(e => e.kind === 'message');
      expect(entry?.value).toMatchObject({ scope: 'world', worldId: f.worldAddr.worldId, workspace: office });
      expect(entry?.value).not.toHaveProperty('scopeId');
    }

    // Both rounds run on each role's own seat scope in both message cases (no cross-role leakage).
    const rRaw = f.startRound(f.raw, 'vs-raw-grp', 1)!;
    expect(rRaw.wake.scope).toEqual(f.worldScope);
    expect(rRaw.frame.workspace).toEqual(office);
    expect(rRaw.frame.inputs.map(i => 'messageId' in i ? i.messageId : i.occurrenceId)).toEqual(['msg-raw-first', 'msg-lead-first']);
    rRaw.finish();

    const rLead = f.startRound(f.lead, 'vs-lead-grp', 1)!;
    expect(rLead.wake.scope).toEqual(f.nodeAScope);
    expect(rLead.frame.workspace).toEqual(studioA);
    expect(rLead.frame.inputs.map(i => 'messageId' in i ? i.messageId : i.occurrenceId)).toEqual(['msg-raw-first', 'msg-lead-first']);
    rLead.finish();

    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);
    expect((await f.publicBudgetRead(f.worldScope)).world.used).toBe(60);
  });

  it('batches world-scoped and cross-node mail into one round and routes in-round interventions identically without splitting by message scope', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.lead, f.nodeAScope);

    for (const [id, scope, workspace] of [
      ['m-world', f.worldScope, office],
      ['m-node-b', f.nodeBScope, studioB],
      ['m-node-a', f.nodeAScope, studioA],
    ] as const) {
      expect(execute(f.writer, {
        protocolMajor: 1,
        commandId: 'cmd-' + id,
        method: 'conversation.send',
        target: f.worldAddr,
        params: { ...scope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: id, body: id, workspace },
      }, owner, f.send).status).toBe('received');
    }

    const rLead = f.startRound(f.lead, 'vs-lead-batch', 1)!;
    expect(rLead.wake.scope).toEqual(f.nodeAScope);
    expect(rLead.frame.workspace).toEqual(studioA);
    expect(rLead.frame.inputs.map(i => 'messageId' in i ? i.messageId : i.occurrenceId)).toEqual(['m-world', 'm-node-b', 'm-node-a']);

    // While running on node A / studioA, incoming world + node B mails enter the active round together.
    for (const [id, scope, workspace] of [
      ['iv-world', f.worldScope, office],
      ['iv-node-b', f.nodeBScope, studioB],
    ] as const) {
      expect(execute(f.writer, {
        protocolMajor: 1,
        commandId: 'cmd-' + id,
        method: 'conversation.send',
        target: f.worldAddr,
        params: { ...scope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: id, body: id, workspace },
      }, owner, f.send).status).toBe('received');
    }
    const taken = f.commit('in-round', tx => takeInterventionMail(f.db, tx, rLead.round, 'inRound'));
    expect(taken?.messageIds).toEqual(['iv-world', 'iv-node-b']);
    rLead.finish();
  });

  it('moves a role across nodes for the next round, migrates its Agent binding, and keeps session continuity across cross-node and config updates', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.lead, f.nodeAScope);

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'pre-move',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.worldScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'pre-move', body: 'before move' },
    }, owner, f.send).status).toBe('received');
    const r1 = f.startRound(f.lead, 'vs-lead-keep', 1)!;
    const session1 = r1.round.sessionId;
    expect(r1.wake.scope).toEqual(f.nodeAScope);
    expect(r1.frame.workspace).toEqual(studioA);
    r1.finish();
    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);

    // Move lead from node A -> node B via organization.update.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-lead-to-b',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.lead.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');
    expect(await f.publicRoleBinding(f.lead)).toMatchObject({ scope: f.nodeBScope, source: 'explicit' });

    // Even a message stamped with node A / studioA opens Lead's next round on node B / studioB with session1 intact.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'post-move',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'post-move', body: 'after move', workspace: studioA },
    }, owner, f.send).status).toBe('received');
    const r2 = f.startRound(f.lead, 'vs-lead-keep', 2)!;
    expect(r2.round.sessionId).toBe(session1);
    expect(r2.wake.request.resume).toMatchObject({ vendorSessionId: 'vs-lead-keep', generation: 2 });
    expect(r2.wake.scope).toEqual(f.nodeBScope);
    expect(r2.frame.permit.binding).toMatchObject(f.nodeBScope);
    expect(r2.frame.workspace).toEqual(studioB);
    r2.finish();
    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);
    expect((await f.publicBudgetRead(f.nodeBScope)).node?.used).toBe(30);

    // Editing model/settings on node B without carryContext preserves the same session.
    const movedBinding = await f.publicRoleBinding(f.lead);
    const edit = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1,
      commandId: 'edit-model-on-b',
      method: 'occupancy.selectAgent',
      target: f.lead,
      expectedVersion: movedBinding.bindingVersion,
      params: {
        agent: { execution: host, driverId: 'claude' },
        loginRef: f.getPrimaryRef(),
        scope: f.nodeBScope,
        occupancyGeneration: 1,
        model: 'claude-opus-x',
      },
    }, owner);
    expect(edit).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: session1, occupancyGeneration: 1 } });

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'post-edit',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.worldScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'post-edit', body: 'after edit' },
    }, owner, f.send).status).toBe('received');
    const r3 = f.startRound(f.lead, 'vs-lead-keep', 3)!;
    expect(r3.round.sessionId).toBe(session1);
    expect(r3.wake.request.resume).toMatchObject({ vendorSessionId: 'vs-lead-keep', generation: 3 });
    expect(r3.wake.config.model).toBe('claude-opus-x');
    expect(r3.wake.scope).toEqual(f.nodeBScope);
    r3.finish();
  });
});
