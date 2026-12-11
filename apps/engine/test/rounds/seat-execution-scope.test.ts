import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers, workReadDomains, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { executeSetGrant, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { scopeGrantKeys } from '@rawdesk/contracts/owner';
import { trustRef } from '@rawdesk/privacy/device-trust';
import type { HostOpen } from '@rawdesk/contracts/harness';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { checkSessionWrite, issueSessionToken, revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson, type ConversationSnapshot, type ExecutionScope, type MessageAuthor, type RoleAddress, type WorkspaceRef, type WorldAddress } from '@rawdesk/contracts/base';
import type { AgentBindings, LocalAgent, LocalAgentList } from '@rawdesk/contracts/harness';
import type { LedgerScope } from '@rawdesk/contracts/round';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { registered as registeredArtifacts } from '@rawdesk/artifact-store/delivery';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { agentReaders } from '../../src/execution/agent-commands.js';
import { prepareRound, drivePeerRound } from '../../src/execution/prepare-round.js';
import { confirmTree, consumeOpenPermit, prepareDispatch } from '../../src/execution/dispatch.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport, interventionMailHandler, takeInterventionMail } from '../../src/execution/intervene.js';
import type { PeerExecutionPort, PeerLink } from '../../src/execution/peer-placement.js';
import type { OccurrenceRequest } from '../../src/execution/round-admission.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { assignmentSettings, budgetCommands } from '../../src/execution/round-config.js';
import { recoverWakeWork, triggerHandlers } from '../../src/execution/triggers.js';
import { prepareAdoption } from '../../src/execution/vendor-turn.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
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
  for (const sub of ['office', 'studio-a', 'studio-b', 'cfg-claude', 'cfg-codex']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  const localAgents: LocalAgent[] = [
    { name: 'Claude Code', executable: 'claude', configDir: join(dir, 'cfg-claude'), state: 'available', version: '0.3.316',
      registration: { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'primary' } },
    { name: 'Codex', executable: 'codex', configDir: join(dir, 'cfg-codex'), state: 'available', version: '0.4.1',
      registration: { execution: host, driverId: 'codex', authMode: 'subscription', configRef: 'secondary' } },
  ];
  const options = {
    instance: host, launch: 'launch-seat-scope', buildId: 'build-1',
    endpoint: { instanceId: host.instanceId, instanceRoot: dir },
    testBroker: async () => ({ scannedAtMs: 1, agents: localAgents }),
  } as unknown as Start;
  onTestFinished(() => release());

  const claudeModels = [
    { model: 'claude-sonnet-x', aliases: ['sonnet'], efforts: ['low', 'medium', 'high'], isDefault: true },
    { model: 'claude-opus-x', aliases: ['opus'], efforts: ['low', 'medium', 'high'] },
  ];
  const codexModels = [
    { model: 'codex-mini', aliases: ['mini'], efforts: ['low', 'medium', 'high'], isDefault: true },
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
      secondary: {
        driverId: 'codex',
        authMode: 'subscription' as const,
        executable: 'codex',
        configDir: join(dir, 'cfg-codex'),
        driverVersion: '0.4.1',
        model: 'codex-mini',
        currency: 'USD',
        estimatedMicros: 30,
        estimateSource: 'test',
        windows: [{ windowId: 'w2', reservedBps: 100 }],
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
      secondary: { driverId: 'codex', table: { state: 'listed', observedAtMs: 1, sourceRef: 'codex/1', models: codexModels } },
    },
  }));
  refreshExecutionConfig(dir);

  const writer = worldTransactions(db, worldAddr, checkSessionWrite);
  const orgHandlers = organizationHandlers();
  expect(execute(writer, create, owner, orgHandlers['organization.create']).status).toBe('applied');
  const send = interventionMailHandler(mailHandlers(worldAddr, dir)('conversation.send'));
  const groups = groupHandlers({ readBlindReply: () => undefined, trustedOwner: caller => caller.principal === 'owner' });
  const idle = new Map<string, IdleRound>();
  const clock = { now: 1_000_000 };
  const assignments = assignmentHandlers({
    settingsFor: assignmentSettings(options, worldAddr, db),
    sessions: {
      revoke: (tx, role, generation) => revokeSessionTokens(
        tx,
        db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.occupancyGeneration'=?`)
          .all(role.roleId, generation).map(row => String(row.id)),
      ),
    },
    artifacts: { registered: registeredArtifacts },
  });
  const triggers = triggerHandlers(() => clock.now);

  const commit = <T>(method: string, fn: (tx: Parameters<Parameters<typeof writer.commit>[2]>[0]) => T): T => {
    let out!: T;
    writer.commit({ method, protocolMajor: 1, commandId: randomUUID(), target: worldAddr, params: {} }, owner, tx => {
      out = fn(tx);
      return { commandId: randomUUID(), status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return out;
  };

  const registration = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'primary' };
  const secondaryRegistration = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef: 'secondary' };
  const services: Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin' | 'modelFacts' | 'resolvedModel'> = {
    now: () => clock.now,
    agentLogin: (_tx, agent, _prev, loginRef) => ({
      registration: agent.driverId === 'codex' ? secondaryRegistration : registration,
      ...(loginRef && { accountRef: loginRef }),
    }),
    modelFacts: (_tx, account) => account.registration.driverId === 'codex'
      ? { table: { state: 'listed', observedAtMs: 1, sourceRef: 'codex/1', models: codexModels }, omitted: 'codex-mini' }
      : { table: { state: 'listed', observedAtMs: 1, sourceRef: 'claude/1', models: claudeModels }, omitted: 'claude-sonnet-x' },
    resolvedModel: (_tx, account) => account.registration.driverId === 'codex' ? 'codex-mini' : 'claude-sonnet-x',
    hasResumeRefusal: () => false,
    identityEvidence: () => undefined,
    closeWorker: orgHandlers['organization.archive']!,
    canReadArtifact: () => true,
    resolveTarget: (_tx, target) => {
      const driverId = target.account?.registration.driverId ?? 'claude';
      const isCodex = driverId === 'codex';
      return {
        accountRef: target.selection.accountRef,
        accountConfigVersion: String(target.account?.version ?? 1),
        driverId,
        driverVersion: isCodex ? '0.4.1' : '0.3.316',
        model: typeof target.selection.model === 'string' ? target.selection.model : (isCodex ? 'codex-mini' : 'claude-sonnet-x'),
        execution: host,
        accountWindowIds: [isCodex ? 'w2' : 'w'],
        carry: { configurationDigest: 'target-config', contextTokens: 6000, outputReserveTokens: 100, estimateMarginTokens: 50, toolDescriptions: '' },
      };
    },
  };
  const placement = placementExecution(db, writer, commit, services, async () => {});

  let primaryRef = '';
  let secondaryRef = '';
  async function registerAccountKind(which: 'primary' | 'secondary') {
    const reg = which === 'primary' ? registration : secondaryRegistration;
    const receipt = await placement.handlers.get('occupancy.registerAccount')!({
      protocolMajor: 1,
      commandId: 'reg-' + which,
      method: 'occupancy.registerAccount',
      target: worldAddr,
      params: reg,
    }, owner);
    expect(receipt).toMatchObject({ status: 'applied' });
    const ref = (receipt as unknown as { result: { accountRef: string } }).result.accountRef;
    if (which === 'primary') primaryRef = ref;
    else secondaryRef = ref;
    return ref;
  }
  const registerPrimaryAccount = () => registerAccountKind('primary');
  const registerSecondaryAccount = () => registerAccountKind('secondary');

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

  async function bindRole(role: RoleAddress, scope: ExecutionScope, which: 'primary' | 'secondary' = 'primary',
    opts?: { expectedVersion?: number; occupancyGeneration?: number; carryContext?: boolean }) {
    const loginRef = which === 'primary'
      ? (primaryRef || await registerPrimaryAccount())
      : (secondaryRef || await registerSecondaryAccount());
    const driverId = which === 'primary' ? 'claude' : 'codex';
    const res = await placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1,
      commandId: randomUUID(),
      method: 'occupancy.selectAgent',
      target: role,
      expectedVersion: opts?.expectedVersion ?? 0,
      params: {
        agent: { execution: host, driverId },
        loginRef,
        scope,
        occupancyGeneration: opts?.occupancyGeneration ?? 0,
        ...(opts?.carryContext !== undefined && { carryContext: opts.carryContext }),
      },
    }, owner);
    expect(res).toMatchObject({ status: 'applied' });
    return res;
  }

  function setPrimaryCredentials(credentials: Record<string, Record<string, string>>) {
    writeFileSync(join(dir, 'execution.json'), JSON.stringify({
      ...executionConfig,
      accounts: {
        ...executionConfig.accounts,
        primary: { ...executionConfig.accounts.primary, credentials },
      },
    }));
    refreshExecutionConfig(dir);
  }

  function setCredentialGrant(
    scope: ExecutionScope,
    credentialRef: string,
    granted: boolean,
    execution = host,
    version = 0,
  ) {
    const grant = { ...scope, execution, credentialRef, granted };
    const { targetId } = scopeGrantKeys(grant);
    const challengeReceipt = issueOwnerChallenge(writer, {
      protocolMajor: 1,
      commandId: 'ch-grant-' + randomUUID(),
      method: 'owner.challenge',
      target: worldAddr,
      params: {
        operation: 'privacy.setGrant',
        targetId,
        targetVersion: version,
        operationDigest: createHash('sha256')
          .update(canonicalJson({ method: 'privacy.setGrant', target: worldAddr, expectedVersion: version, params: { grant } }))
          .digest('hex'),
      },
    }, owner, control, () => clock.now);
    expect(challengeReceipt).toMatchObject({ status: 'applied' });
    const challenge = (challengeReceipt as unknown as { result: unknown }).result;
    const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalJson(challenge as Parameters<typeof canonicalJson>[0])), privateKey).toString('base64') };
    const receipt = executeSetGrant(writer, {
      protocolMajor: 1,
      commandId: 'grant-' + randomUUID(),
      method: 'privacy.setGrant',
      target: worldAddr,
      expectedVersion: version,
      params: { grant, proof: proof as never },
    }, owner, control, () => clock.now);
    expect(receipt).toMatchObject({ status: 'applied' });
    return receipt;
  }

  function openPreparedRound(
    wake: Omit<NonNullable<ReturnType<typeof prepareRound>>, 'skills' | 'systemPrompt' | 'toolServers'> & {
      skills?: readonly { name: string; packageId: string; installedPath: string }[] | undefined;
      toolServers?: unknown;
      systemPrompt?: string | undefined;
    },
    vendorSessionId: string,
    gen: number,
  ) {
    const role = wake.intent.round.role;
    const link = { local: host, peer: host, engineLaunchId: options.launch, connectionGeneration: gen };
    const dispatch = commit('test.dispatch', tx => prepareDispatch(tx, wake.intent, link, options.buildId))!;
    const { frame } = dispatch;
    if (frame.kind !== 'driver.openRoundV2' && frame.kind !== 'driver.adoptVendorTurn') {
      throw new Error('Expected openRoundV2 or adoptVendorTurn frame');
    }
    const { round } = frame.permit.binding;
    const bindingScope = wake.scope.scope === 'node'
      ? { scope: 'node' as const, worldId: worldAddr.worldId, scopeId: wake.scope.scopeId }
      : worldScope;
    const issued = wake.reuse?.cliSecret ? undefined : issueSessionToken({
      ...bindingScope,
      role,
      sessionId: round.sessionId,
      occupancyGeneration: round.occupancyGeneration,
      execution: host,
      tree: frame.tree,
    });
    const sessionRow = issued?.changes.rows!.find(r => r.ref.domain === 'session.token')!.next.value;
    commit('test.open', tx => {
      if (issued) tx.apply(issued.changes);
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
          driverId: frame.permit.binding.accountRef === secondaryRef ? 'codex' : 'claude',
          platform: process.platform,
          authMode: 'subscription',
          execution: host,
          actualDriverVersion: frame.permit.binding.driverVersion,
          configurationDigest: wake.configuration,
          accountRef: frame.permit.binding.accountRef,
          accountConfigVersion: frame.permit.binding.accountConfigVersion,
        },
      }, clock.now);
      if (frame.kind === 'driver.openRoundV2') {
        const messageIds = frame.inputs.flatMap(input => 'messageId' in input ? [input.messageId] : []);
        if (messageIds.length) {
          ingestInterventionReport(db, tx, wake.budget, link, frame.tree, {
            kind: 'driver.consumed',
            target: { round, vendorSessionId, vendorConnectionGeneration: gen },
            header: { ...frame.header, requestId: 'consumed/' + round.attemptId },
            messageIds: messageIds as [string, ...string[]],
            vendorRequestId: 'req/' + round.attemptId,
            evidenceRef: 'echo/' + round.attemptId,
          }, clock.now);
        }
      }
    });

    const cliSecret = wake.reuse?.cliSecret ?? issued!.secret;
    const markIdle = () => idle.set(role.roleId, {
      tree: wake.intent.tree,
      generation: gen,
      proxyHeader: dispatch.challenge.header,
      configuration: wake.configuration,
      ...(wake.systemPrompt !== undefined && { systemPrompt: wake.systemPrompt }),
      ...(wake.skills?.length && { skills: wake.skills }),
      through: 0,
      cliSecret,
      occupancyGeneration: round.occupancyGeneration,
    });
    const caller = () => {
      if (!sessionRow) throw new Error('Reused idle session did not issue a new sessionRow');
      return sessionCaller(sessionRow as Parameters<typeof sessionCaller>[0]);
    };

    const finish = (finalText = 'done') => commit('test.finish', tx => {
      ingestInterventionReport(db, tx, wake.budget, link, frame.tree, {
        kind: 'driver.terminal',
        header: { ...frame.header, requestId: 'term/' + round.attemptId },
        target: { round, vendorSessionId, vendorConnectionGeneration: gen },
        state: 'completed',
        finalText,
        sourceRef: 'term/' + round.attemptId,
      }, clock.now);
    });

    return { wake, dispatch, frame, round, finish, caller, markIdle };
  }

  function startRound(role: RoleAddress, vendorSessionId: string, gen: number, occurrence?: OccurrenceRequest) {
    const wake = prepareRound({ options, world: worldAddr, db, commit, idle, prepareWake: prepareMailWake, now: () => clock.now },
      role, undefined, occurrence);
    if (!wake) return undefined;
    const opened = openPreparedRound(wake, vendorSessionId, gen);
    if (opened.frame.kind !== 'driver.openRoundV2') throw new Error('Expected openRoundV2 frame');
    return { ...opened, frame: opened.frame as Extract<HostOpen, { kind: 'driver.openRoundV2' }> };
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

  async function publicAgentsList() {
    const signal = new AbortController().signal;
    const req = {
      protocolMajor: 1 as const,
      commandId: randomUUID(),
      method: 'agents.list' as const,
      target: worldAddr,
      params: { view: 'agents' as const },
    };
    const it = aReaders['agents.list']!(req, { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => snap(q) }) });
    return (await it[Symbol.asyncIterator]().next()).value as LocalAgentList;
  }

  function publicAssignmentRead(assignmentId: string) {
    const req = {
      protocolMajor: 1 as const,
      commandId: randomUUID(),
      method: 'assignments.read' as const,
      target: worldAddr,
      params: { assignmentId },
    };
    return workViews(snap({ domains: workReadDomains['assignments.read'] }), () => undefined)['assignments.read'](req);
  }

  return {
    db, options, clock, idle, worldAddr, worldScope, nodeAScope, nodeBScope, raw, lead, member, writer, send, groups, orgHandlers,
    assignments, triggers, placement, commit, registerPrimaryAccount, registerSecondaryAccount, setPublicBudgetLimit,
    setPrimaryCredentials, setCredentialGrant, bindRole, startRound, openPreparedRound,
    publicBudgetRead, publicConversationRead, publicRoleBinding, publicAgentsList, publicAssignmentRead,
    getPrimaryRef: () => primaryRef, getSecondaryRef: () => secondaryRef,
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

  it('allows department roles in a node to claim and transfer cross-scope dispatches and delegations from RAW using seat relations', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.raw, f.worldScope);

    const deptInit = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'apply-dept-org',
      method: 'organization.apply',
      target: f.worldAddr,
      params: {
        requestId: 'dept-org-req',
        steps: [
          { op: 'org', key: 'biz', displayName: '部门测试组织' },
          { op: 'node', key: 'unitA', org: { key: 'biz' }, displayName: 'Unit A', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'unitA' } },
          { op: 'node', key: 'deptA', org: { key: 'biz' }, displayName: 'Dept A', kind: 'department', carriesBudget: false, carriesCredentials: false, executionScope: { key: 'unitA' } },
          { op: 'role', key: 'deptLead', org: { key: 'biz' }, node: { key: 'deptA' }, displayName: '部门主管', executionScope: { key: 'unitA' }, responsibility: '统筹部门', prompt: '你是部门主管。' },
          { op: 'role', key: 'deptMate', org: { key: 'biz' }, node: { key: 'deptA' }, displayName: '部门同事', executionScope: { key: 'unitA' }, responsibility: '协同执行', prompt: '你是部门同事。' },
          { op: 'link', org: { key: 'biz' }, kind: 'member', from: { key: 'deptA' }, to: { key: 'deptLead' }, responsibility: '主管部门工作' },
          { op: 'link', org: { key: 'biz' }, kind: 'member', from: { key: 'deptA' }, to: { key: 'deptMate' }, responsibility: '协助部门工作' },
        ],
      },
    }, owner, f.orgHandlers['organization.apply']);
    expect(deptInit, JSON.stringify(deptInit)).toMatchObject({ status: 'applied' });
    const dKeys = (deptInit as unknown as { result: { keys: Record<string, string> } }).result.keys;
    const unitAScope: ExecutionScope = { scope: 'node', worldId: f.worldAddr.worldId, scopeId: dKeys.unitA! };
    const deptLead: RoleAddress = { ...f.worldAddr, roleId: dKeys.deptLead! };
    const deptMate: RoleAddress = { ...f.worldAddr, roleId: dKeys.deptMate! };
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'roots-unitA',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'node', id: dKeys.unitA! }, changes: { roots: { preferredRoot: studioA, roots: [{ kind: 'folder', workspace: studioA }] } } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');
    await f.bindRole(deptLead, unitAScope);
    await f.bindRole(deptMate, unitAScope);

    // RAW opens a world session and dispatches to deptLead (no groupId passed; auto-selected in node unitA).
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'raw-open-dept',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.worldScope, conversationId: 'owner/' + f.raw.roleId, recipients: [f.raw], messageId: 'raw-open-dept', body: 'open' },
    }, owner, f.send).status).toBe('received');
    const rRaw = f.startRound(f.raw, 'vs-raw-dept', 1)!;

    const dispatched = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'raw-dispatch-dept',
      method: 'assignments.dispatch',
      target: f.raw,
      params: { offeredTo: deptLead, messageId: 'm-raw-dept', body: '部门任务', workspace: office },
    }, rRaw.caller(), f.assignments['assignments.dispatch']);
    expect(dispatched, JSON.stringify(dispatched)).toMatchObject({ status: 'applied' });
    const assignment = (dispatched as unknown as { result: AssignmentView }).result.assignment;
    expect(assignment).toMatchObject({ ...f.worldScope, groupId: dKeys.deptA! });
    rRaw.finish();

    // deptLead opens its round, claims the RAW assignment, and transfers it to deptMate in the same department.
    const rLead = f.startRound(deptLead, 'vs-dlead-1', 1)!;
    expect(rLead.wake.scope).toEqual(unitAScope);
    const claimed = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'dept-claim',
      method: 'assignments.claim',
      target: deptLead,
      expectedVersion: 1,
      params: { assignmentId: assignment.assignmentId },
    }, rLead.caller(), f.assignments['assignments.claim']);
    expect(claimed, JSON.stringify(claimed)).toMatchObject({ status: 'applied' });

    const transferred = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'dept-transfer',
      method: 'assignments.transfer',
      target: deptLead,
      params: { assignmentId: assignment.assignmentId, actionId: 'xfer-1', stateVersion: 2, toRole: deptMate, reason: '转交同部门同事' },
    }, rLead.caller(), f.assignments['assignments.transfer']);
    expect(transferred, JSON.stringify(transferred)).toMatchObject({ status: 'applied' });
    expect(f.publicAssignmentRead(assignment.assignmentId).state).toMatchObject({ assignee: deptMate });
    rLead.finish();

    // Also verify assignments.delegate with explicit to: deptMate follows the same seat relation claim/transfer chain.
    const delegated = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'raw-delegate-dept',
      method: 'assignments.delegate',
      target: f.raw,
      params: { to: deptMate.roleId, task: '委托部门同事', prompt: '处理部门事项' },
    }, { source: host, principal: 'role', subjectId: f.raw.roleId, sourceGeneration: 1 }, f.assignments['assignments.delegate']);
    expect(delegated, JSON.stringify(delegated)).toMatchObject({ status: 'applied' });
    const delId = (delegated as unknown as { result: { assignmentId: string } }).result.assignmentId;
    const rMate = f.startRound(deptMate, 'vs-dmate-1', 1)!;
    expect(rMate.wake.scope).toEqual(unitAScope);
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'mate-claim',
      method: 'assignments.claim',
      target: deptMate,
      expectedVersion: 1,
      params: { assignmentId: delId },
    }, rMate.caller(), f.assignments['assignments.claim'])).toMatchObject({ status: 'applied' });
    rMate.finish();
  });

  it('ignores stale caller.session scope in assignments.delegate (without workspace) and inherits the role new-node Agent binding after moving', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.lead, f.nodeAScope, 'primary');
    await f.registerSecondaryAccount();

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'lead-open-before-move',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'lead-open-before-move', body: 'open' },
    }, owner, f.send).status).toBe('received');
    const rLead = f.startRound(f.lead, 'vs-lead-del', 1)!;
    expect(rLead.wake.scope).toEqual(f.nodeAScope);

    // Move lead from node A -> node B while rLead's nodeA session token is still held by caller.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-lead-for-del',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.lead.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');

    // Call assignments.delegate with omitted workspace using rLead.caller() (whose session still carries nodeA).
    const delegated1 = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'del-after-move-no-ws',
      method: 'assignments.delegate',
      target: f.lead,
      params: { baseRoleId: f.member.roleId, task: '迁移后不传目录委托', prompt: '直接在节点 B 运行' },
    }, rLead.caller(), f.assignments['assignments.delegate']);
    expect(delegated1, JSON.stringify(delegated1)).toMatchObject({ status: 'applied' });
    const delView1 = f.publicAssignmentRead((delegated1 as unknown as { result: { assignmentId: string } }).result.assignmentId);
    expect(delView1.assignment).toMatchObject({ ...f.nodeBScope, workspace: studioB });
    const worker1 = (delegated1 as unknown as { result: { worker: RoleAddress } }).result.worker;
    expect(await f.publicRoleBinding(worker1)).toMatchObject({
      scope: f.nodeBScope,
      source: 'explicit',
      selection: { accountRef: f.getPrimaryRef() },
    });
    const rW1 = f.startRound(worker1, 'vs-w1-1', 1)!;
    expect(rW1.wake.scope).toEqual(f.nodeBScope);
    expect(rW1.frame.workspace).toEqual(studioB);
    expect(rW1.frame.permit.binding).toMatchObject({ ...f.nodeBScope, accountRef: f.getPrimaryRef() });
    rW1.finish();
    rLead.finish();

    // Rebind lead on node B to secondary (Codex) with carryContext and verify subsequent delegate inherits Codex on node B.
    const movedBinding = await f.publicRoleBinding(f.lead);
    await f.bindRole(f.lead, f.nodeBScope, 'secondary', {
      expectedVersion: movedBinding.bindingVersion,
      occupancyGeneration: 1,
      carryContext: true,
    });
    await f.placement.advance(f.clock.now);
    const delegated2 = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'del-after-rebind-b',
      method: 'assignments.delegate',
      target: f.lead,
      params: { baseRoleId: f.member.roleId, task: '换绑 Codex 后委托', prompt: '继承 B 层 Codex' },
    }, owner, f.assignments['assignments.delegate']);
    expect(delegated2, JSON.stringify(delegated2)).toMatchObject({ status: 'applied' });
    const worker2 = (delegated2 as unknown as { result: { worker: RoleAddress } }).result.worker;
    expect(await f.publicRoleBinding(worker2)).toMatchObject({
      scope: f.nodeBScope,
      source: 'explicit',
      selection: { accountRef: f.getSecondaryRef() },
    });
    const rW2 = f.startRound(worker2, 'vs-w2-1', 1)!;
    expect(rW2.wake.scope).toEqual(f.nodeBScope);
    expect(rW2.frame.workspace).toEqual(studioB);
    expect(rW2.frame.permit.binding).toMatchObject({ ...f.nodeBScope, accountRef: f.getSecondaryRef() });
    rW2.finish();
  });

  it('deletes previous-scope bindings on role move, preserves same-login session continuity, and lists only the current node placement in agents.list after rebinding', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.lead, f.nodeAScope, 'primary');
    await f.registerSecondaryAccount();

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'seed-clean-move',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'seed-clean-move', body: 'hi' },
    }, owner, f.send).status).toBe('received');
    const r1 = f.startRound(f.lead, 'vs-clean-1', 1)!;
    const session1 = r1.round.sessionId;
    r1.finish();

    // Move lead A -> B. Same login stays on the same session when model is edited in B.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-a-to-b-clean',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.lead.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');

    const movedBinding = await f.publicRoleBinding(f.lead);
    const modelEdit = await f.placement.handlers.get('occupancy.selectAgent')!({
      protocolMajor: 1,
      commandId: 'keep-session-after-delete',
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
    expect(modelEdit).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: session1, occupancyGeneration: 1 } });

    // Switch Agent on node B from Claude -> Codex. agents.list({ view: 'agents' }) must show zero ghost nodeA placement on Claude and only nodeB on Codex.
    const editedBinding = await f.publicRoleBinding(f.lead);
    await f.bindRole(f.lead, f.nodeBScope, 'secondary', {
      expectedVersion: editedBinding.bindingVersion,
      occupancyGeneration: 1,
      carryContext: true,
    });
    await f.placement.advance(f.clock.now);

    const listView = await f.publicAgentsList();
    const claudeEntry = listView.catalog!.find(entry => entry.agent.driverId === 'claude')!;
    const codexEntry = listView.catalog!.find(entry => entry.agent.driverId === 'codex')!;
    const claudeLeadPlacements = claudeEntry.logins.flatMap(l => l.placements ?? []).filter(p => p.role.roleId === f.lead.roleId);
    const codexLeadPlacements = codexEntry.logins.flatMap(l => l.placements ?? []).filter(p => p.role.roleId === f.lead.roleId);
    expect(claudeLeadPlacements).toEqual([]);
    expect(codexLeadPlacements).toEqual([{ role: f.lead, scope: f.nodeBScope }]);
    expect(await f.publicRoleBinding(f.lead)).toMatchObject({ scope: f.nodeBScope, selection: { accountRef: f.getSecondaryRef() } });
  });

  it('keeps active wakeups.setLoop running across a role move and opens the next loop occurrence on the new node with updated occurrence scope', async () => {
    const f = createScopeFixture();
    await f.bindRole(f.lead, f.nodeAScope, 'primary');

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'seed-loop-1',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'seed-loop-1', body: 'loop' },
    }, owner, f.send).status).toBe('received');
    const r1 = f.startRound(f.lead, 'vs-loop-1', 1)!;
    expect(r1.wake.scope).toEqual(f.nodeAScope);

    // Enable self-loop while Lead sits on node A.
    const setLoop = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'enable-loop',
      method: 'wakeups.setLoop',
      target: f.lead,
      expectedVersion: 0,
      params: { loopId: 'loop-lead', active: true, scope: f.nodeAScope, prompt: '继续节点巡检' },
    }, r1.caller(), f.triggers['wakeups.setLoop']);
    expect(setLoop, JSON.stringify(setLoop)).toMatchObject({ status: 'applied' });

    // Move Lead to node B while r1 finishes; loop terminal trigger must emit occurrence and open next round on node B.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-before-loop-end',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.lead.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');

    r1.finish('第一轮巡检完成');
    const pending = recoverWakeWork(f.db, f.clock.now);
    const loopOcc = pending.occurrences.find(o => o.kind === 'loop' && o.role.roleId === f.lead.roleId);
    expect(loopOcc).toBeDefined();

    const r2 = f.startRound(f.lead, 'vs-loop-1', 2, { id: loopOcc!.occurrenceId, nowMs: f.clock.now })!;
    expect(r2).toBeDefined();
    expect(r2.wake.scope).toEqual(f.nodeBScope);
    expect(r2.frame.permit.binding).toMatchObject(f.nodeBScope);
    expect(r2.frame.workspace).toEqual(studioB);
    expect(r2.frame.inputs[0]).toMatchObject({ kind: 'occurrence', occurrenceId: loopOcc!.occurrenceId, scope: f.nodeBScope });
    r2.finish('新节点巡检完成');

    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);
    expect((await f.publicBudgetRead(f.nodeBScope)).node?.used).toBe(30);
  });

  it('runs both a summary handoff writing round and a prepareAdoption vendorTurn in the role current moved node scope, credentials, and budgets', async () => {
    const f = createScopeFixture();
    f.setPrimaryCredentials({
      [f.nodeAScope.scopeId!]: { 'cred-a': 'ENV_A' },
      [f.nodeBScope.scopeId!]: { 'cred-b': 'ENV_B' },
    });
    f.setCredentialGrant(f.nodeAScope, 'cred-a', true);
    f.setCredentialGrant(f.nodeBScope, 'cred-b', true);
    await f.bindRole(f.lead, f.nodeAScope, 'primary');
    await f.bindRole(f.member, f.nodeAScope, 'primary');
    await f.registerSecondaryAccount();

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'seed-sum-1',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.lead.roleId, recipients: [f.lead], messageId: 'seed-sum-1', body: 'work' },
    }, owner, f.send).status).toBe('received');
    const r1 = f.startRound(f.lead, 'vs-sum-1', 1)!;
    const session1 = r1.round.sessionId;
    expect(r1.wake.scope).toEqual(f.nodeAScope);
    expect(r1.wake.intent.credentials).toEqual([['cred-a', 1]]);
    expect(r1.frame.permit.binding.grantVersion).toBe(1);

    // Initiate summary handoff (carryContext: false) while Lead is on node A -> summary.session.scope = nodeA.
    const replaceReceipt = await f.placement.handlers.get('occupancy.replace')!({
      protocolMajor: 1,
      commandId: 'replace-with-summary',
      method: 'occupancy.replace',
      target: f.lead,
      params: { occupancyGeneration: 1, selection: { accountRef: f.getSecondaryRef() }, carryContext: false },
    }, owner);
    expect(replaceReceipt, JSON.stringify(replaceReceipt)).toMatchObject({ status: 'received' });

    r1.finish('round 1 work finished');
    await f.placement.advance(f.clock.now);

    // Move Lead from node A -> node B BEFORE the summary writing round opens.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-before-summary-write',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.lead.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');

    const rSum = f.startRound(f.lead, 'vs-sum-1', 2)!;
    expect(rSum).toBeDefined();
    expect(rSum.round.sessionId).toBe(session1);
    expect(rSum.wake.scope).toEqual(f.nodeBScope);
    expect(rSum.wake.intent.scope).toEqual(f.nodeBScope);
    expect(rSum.wake.intent.credentials).toEqual([['cred-b', 1]]);
    expect(rSum.frame.permit.binding).toMatchObject({ ...f.nodeBScope, grantVersion: 1 });
    rSum.finish('总结：已完成节点 A 前期核对，可继续在节点 B 接手。');
    await f.placement.advance(f.clock.now);

    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(30);
    expect((await f.publicBudgetRead(f.nodeBScope)).node?.used).toBe(30);
    expect((await f.publicBudgetRead(f.worldScope)).world.used).toBe(60);

    // An already-running vendorTurn adopted through prepareAdoption after moving node A -> node B also opens in node B and freezes node B's credentials.
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'seed-adopt-parent',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.member.roleId, recipients: [f.member], messageId: 'seed-adopt-parent', body: 'parent' },
    }, owner, f.send).status).toBe('received');
    const rParent = f.startRound(f.member, 'vs-adopt-1', 1)!;
    expect(rParent.wake.intent.credentials).toEqual([['cred-a', 1]]);
    rParent.finish('parent turn ended');
    rParent.markIdle();

    const parentLink = { local: host, peer: host, engineLaunchId: f.options.launch, connectionGeneration: 1 };
    f.commit('test.vendorTurn', tx => ingestInterventionReport(f.db, tx, rParent.wake.budget, parentLink, rParent.frame.tree, {
      kind: 'driver.vendorTurn',
      header: { ...rParent.frame.header, requestId: 'vt-started-1' },
      session: { tree: rParent.frame.tree, driverLaunchId: 'dl-1', vendorInstanceId: 'vi-1' },
      target: { round: rParent.round, vendorSessionId: 'vs-adopt-1', vendorConnectionGeneration: 1 },
      vendorTurnId: 'vt-moved',
      event: 'started',
      cause: { taskIds: ['task-adopt'], runIds: ['task-adopt'] },
      sourceRef: 'vt-moved',
    }, f.clock.now));

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-member-during-adopt',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.member.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');

    const adopted = f.commit('test.adopt-wake', tx => prepareAdoption(
      { db: f.db, idle: f.idle, prepareWake: prepareMailWake, now: () => f.clock.now },
      tx,
      f.member,
    ));
    if (!adopted || typeof adopted !== 'object') {
      throw new Error('Expected prepareAdoption to return a Wake plan, got ' + String(adopted));
    }
    expect(adopted.scope).toEqual(f.nodeBScope);
    expect(adopted.intent.scope).toEqual(f.nodeBScope);
    expect(adopted.intent.credentials).toEqual([['cred-b', 1]]);
    expect(adopted.intent.vendorTurn).toEqual({ id: 'vt-moved', parentRound: rParent.round });

    const rAdopted = f.openPreparedRound(adopted, 'vs-adopt-1', 2);
    expect(rAdopted.frame.kind).toBe('driver.adoptVendorTurn');
    expect(rAdopted.frame.permit.binding).toMatchObject({ ...f.nodeBScope, grantVersion: 1 });
    rAdopted.finish('vendor turn finished on moved node B');

    expect((await f.publicBudgetRead(f.nodeAScope)).node?.used).toBe(60);
    expect((await f.publicBudgetRead(f.nodeBScope)).node?.used).toBe(60);
    expect((await f.publicBudgetRead(f.worldScope)).world.used).toBe(120);
  });

  it('freezes moved node credentials on remote summary handoff via drivePeerRound', async () => {
    const f = createScopeFixture();
    const peerHost = { deviceId: 'linux', instanceId: 'remote-summary' };
    const remoteOffice: WorkspaceRef = { ownerDeviceId: 'linux', rootId: 'remote-office', relativePath: '.' };
    const peerSubject = {
      peer: { address: peerHost, fingerprint: 'b'.repeat(64), mode: 'executor' as const, allowedWorlds: [f.worldAddr] },
      connectionGeneration: 1,
    };
    const remoteRef = f.commit('seed-peer', tx => {
      put(tx, trustRef(peerHost), { ...peerSubject, paired: true, decisionId: 'pair-remote-summary' });
      const reg = registerAccount(tx, { execution: peerHost, driverId: 'codex', authMode: 'subscription', configRef: 'codex-remote' });
      tx.apply(reg.changes);
      return reg.result.accountRef;
    });
    f.setCredentialGrant(f.nodeAScope, 'cred-a', true, peerHost);
    f.setCredentialGrant(f.nodeBScope, 'cred-b', true, peerHost);
    await f.registerSecondaryAccount();

    const remotePlacement = placementExecution(f.db, f.writer, f.commit, {
      now: () => f.clock.now,
      agentLogin: (_tx, agent, _prev, loginRef) => agent.execution.instanceId === peerHost.instanceId
        ? { registration: { execution: peerHost, driverId: 'codex', authMode: 'subscription', configRef: 'codex-remote' }, accountRef: remoteRef }
        : { registration: { execution: host, driverId: 'codex', authMode: 'subscription', configRef: 'secondary' }, ...(loginRef && { accountRef: loginRef }) },
      modelFacts: () => ({
        table: { state: 'listed', observedAtMs: 1, sourceRef: 'codex/1', models: [{ model: 'codex-mini', aliases: ['mini'], efforts: ['low', 'medium', 'high'], isDefault: true }] },
        omitted: 'codex-mini',
      }),
      resolvedModel: () => 'codex-mini',
      hasResumeRefusal: () => false,
      identityEvidence: () => undefined,
      closeWorker: f.orgHandlers['organization.archive']!,
      canReadArtifact: () => true,
      resolveTarget: (_tx, target) => ({
        accountRef: target.selection.accountRef,
        accountConfigVersion: String(target.account?.version ?? 1),
        driverId: 'codex',
        driverVersion: '0.4.1',
        model: 'codex-mini',
        execution: target.selection.accountRef === remoteRef ? peerHost : host,
        ...(target.selection.accountRef === remoteRef && { workspace: remoteOffice }),
        accountWindowIds: ['w2'],
        carry: { configurationDigest: 'target-config', contextTokens: 6000, outputReserveTokens: 100, estimateMarginTokens: 50, toolDescriptions: '' },
      }),
    } as Parameters<typeof placementExecution>[3] & Pick<AccountCommandPorts, 'agentLogin' | 'modelFacts' | 'resolvedModel'>, async () => {});

    expect(await remotePlacement.handlers.get('occupancy.start')!({
      protocolMajor: 1,
      commandId: 'start-remote-member',
      method: 'occupancy.start',
      target: f.member,
      params: { ...peerHost, workspace: remoteOffice, occupancyGeneration: 0, selection: { accountRef: remoteRef } },
    }, owner)).toMatchObject({ status: 'applied' });

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'seed-remote-1',
      method: 'conversation.send',
      target: f.worldAddr,
      params: { ...f.nodeAScope, conversationId: 'owner/' + f.member.roleId, recipients: [f.member], messageId: 'seed-remote-1', body: 'remote work' },
    }, owner, f.send).status).toBe('received');

    const openedFrames: RemoteOpenRound[] = [];
    const peerLink: PeerLink = {
      accountRef: remoteRef,
      world: f.worldAddr,
      execution: peerHost,
      subject: peerSubject,
      trustVersion: 1,
      engineLaunchId: f.options.launch,
      connectionGeneration: 1,
      commandVersions: { 'execution.openRound': 1 },
      driverVersion: '0.4.1',
      estimate: { estimatedMicros: 25, windows: [{ windowId: 'w2', reservedBps: 100 }] },
      credentialRefs: { [f.nodeAScope.scopeId!]: ['cred-a'], [f.nodeBScope.scopeId!]: ['cred-b'] },
      credentialNames: { [f.nodeAScope.scopeId!]: { 'cred-a': 'ENV_A' }, [f.nodeBScope.scopeId!]: { 'cred-b': 'ENV_B' } },
    };
    const peerPort: PeerExecutionPort = {
      async connect() { return peerLink; },
      async open(channel, frame) {
        expect(checkRemoteOpenRound(channel, frame.launch, frame)).toBeUndefined();
        openedFrames.push(frame);
        return { state: 'accepted', launch: frame.launch };
      },
      async lookup(channel, launch) { return { state: 'accepted', launch }; },
      async release() { throw new Error('Unused'); },
    };

    const peerDeps = {
      world: f.worldAddr, db: f.db, commit: f.commit, peer: peerPort,
      options: { buildId: f.options.buildId }, state: { active: true, closing: false, relinquished: false },
      prepareWake: prepareMailWake, now: () => f.clock.now,
    };
    await drivePeerRound(peerDeps, f.member);
    expect(openedFrames).toHaveLength(1);
    const r1Launch = openedFrames[0]!.launch;
    const r1Round = r1Launch.permit.binding.round;
    const peerWireLink = { local: host, peer: peerHost, engineLaunchId: f.options.launch, connectionGeneration: 1 };
    f.commit('remote-r1-finish', tx => {
      const ch = tx.readRow({ domain: 'execution.send', id: r1Round.attemptId })!.value.challenge as {
        header: typeof r1Launch.header;
        challenge: string;
      };
      confirmTree(tx, r1Round.attemptId, peerWireLink, {
        kind: 'tree.identity', tree: r1Launch.tree,
        header: { ...ch.header, sender: ch.header.receiver, receiver: ch.header.sender },
        challenge: ch.challenge,
        bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 401, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
        proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 },
      });
      const remoteBudget = createBudgetPort();
      consumeOpenPermit(tx, remoteBudget, r1Launch.permit);
      ingestInterventionReport(f.db, tx, remoteBudget, peerWireLink, r1Launch.tree, {
        kind: 'driver.roundOpenedV2',
        target: { round: r1Round, vendorSessionId: 'vs-remote-1', vendorConnectionGeneration: 1 },
        openRequestId: r1Launch.header.requestId,
        sourceRef: 'open/' + r1Round.attemptId,
        header: { ...r1Launch.header, sender: peerHost, receiver: host, requestId: 'open-remote/' + r1Round.attemptId },
        workspaceIdentity: { workspace: remoteOffice, volumeId: 'v', fileId: 'f' },
        session: { tree: r1Launch.tree, driverLaunchId: 'dl-r', vendorInstanceId: 'vi-r' },
        runtime: {
          driverId: 'codex', platform: 'linux', authMode: 'subscription', execution: peerHost,
          actualDriverVersion: '0.4.1', configurationDigest: 'cfg',
          accountRef: remoteRef, accountConfigVersion: r1Launch.permit.binding.accountConfigVersion,
        },
      }, f.clock.now);
      ingestInterventionReport(f.db, tx, remoteBudget, peerWireLink, r1Launch.tree, {
        kind: 'driver.terminal',
        header: { ...r1Launch.header, sender: peerHost, receiver: host, requestId: 'term-remote/' + r1Round.attemptId },
        target: { round: r1Round, vendorSessionId: 'vs-remote-1', vendorConnectionGeneration: 1 },
        state: 'completed',
        finalText: 'remote r1 done',
        sourceRef: 'term-remote/' + r1Round.attemptId,
      }, f.clock.now);
    });

    expect(await remotePlacement.handlers.get('occupancy.replace')!({
      protocolMajor: 1,
      commandId: 'remote-replace-summary',
      method: 'occupancy.replace',
      target: f.member,
      params: { occupancyGeneration: 1, selection: { accountRef: f.getSecondaryRef() }, carryContext: false },
    }, owner)).toMatchObject({ status: 'received' });

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'move-remote-before-summary',
      method: 'organization.update',
      target: f.worldAddr,
      expectedVersion: 1,
      params: { subject: { kind: 'role', id: f.member.roleId }, changes: { executionScope: f.nodeBScope } },
    }, owner, f.orgHandlers['organization.update']).status).toBe('applied');

    await drivePeerRound(peerDeps, f.member);
    expect(openedFrames).toHaveLength(2);
    const sumLaunch = openedFrames[1]!.launch;
    const sumAttemptId = sumLaunch.permit.binding.round.attemptId;
    const sumIntent = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(sumAttemptId) as { value_json: string }).value_json));
    const sumGrants = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerGrantSelection' AND id=?").get(sumAttemptId) as { value_json: string }).value_json));
    const sumCtx = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerOpenContext' AND id=?").get(sumAttemptId) as { value_json: string }).value_json));
    expect(sumLaunch.permit.binding).toMatchObject({ ...f.nodeBScope, grantVersion: 1 });
    expect(sumIntent.scope).toEqual(f.nodeBScope);
    expect(sumIntent.credentials).toEqual([['cred-b', 1]]);
    expect(sumGrants.resources).toEqual([{ credentialRef: 'cred-b', resourceKind: 'credential', version: 1 }]);
    expect(sumCtx.credentialNames).toEqual({ 'cred-b': 'ENV_B' });
  });

  it('keeps a non-RAW world role on the world office folder even when owner sends studioA workspace on multi-recipient mail', async () => {
    const f = createScopeFixture();
    const worldCeo: RoleAddress = { ...f.worldAddr, roleId: 'world-ceo' };
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'create-world-ceo',
      method: 'organization.create',
      target: f.worldAddr,
      expectedVersion: 0,
      params: { kind: 'role', id: worldCeo.roleId, displayName: 'World CEO', executionScope: f.worldScope },
    }, owner, f.orgHandlers['organization.create']).status).toBe('applied');
    await f.bindRole(worldCeo, f.worldScope, 'primary');
    await f.bindRole(f.lead, f.nodeAScope, 'primary');

    // Owner sends a group mail with studioA workspace to [worldCeo (world), f.lead (node A)].
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'open-mixed-grp',
      method: 'conversation.open',
      target: f.worldAddr,
      params: {
        conversationId: 'mixed-world-node',
        members: [
          { ...f.worldAddr, kind: 'role', subjectId: worldCeo.roleId },
          { ...f.worldAddr, kind: 'role', subjectId: f.lead.roleId },
        ],
      },
    }, owner, f.groups['conversation.open']).status).toBe('applied');

    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'send-mixed-grp',
      method: 'conversation.send',
      target: f.worldAddr,
      params: {
        kind: 'post',
        conversationId: 'mixed-world-node',
        messageId: 'm-mixed-ws',
        body: '带节点目录发多人',
        workspace: studioA,
        mentions: [worldCeo, f.lead],
      },
    }, owner, f.groups['conversation.send']).status).toBe('received');

    // Non-RAW world role MUST ignore studioA and run in world / office.
    const rCeo = f.startRound(worldCeo, 'vs-ceo-1', 1)!;
    expect(rCeo.wake.scope).toEqual(f.worldScope);
    expect(rCeo.frame.workspace).toEqual(office);
    rCeo.finish();

    // Node A role uses studioA in node A.
    const rLead = f.startRound(f.lead, 'vs-lead-1', 1)!;
    expect(rLead.wake.scope).toEqual(f.nodeAScope);
    expect(rLead.frame.workspace).toEqual(studioA);
    rLead.finish();

    // Also test owner direct/channel send (via mail-routes extraRoots) to [worldCeo, f.lead] with studioA workspace.
    const dmReceipt = execute(f.writer, {
      protocolMajor: 1,
      commandId: 'send-mixed-dm',
      method: 'conversation.send',
      target: f.worldAddr,
      params: {
        conversationId: 'owner-multi-dm',
        recipients: [worldCeo, f.lead],
        mentions: [worldCeo, f.lead],
        messageId: 'm-mixed-dm',
        body: '带节点目录发多人',
        workspace: studioA,
      },
    }, owner, f.send);
    expect(dmReceipt, JSON.stringify(dmReceipt)).toMatchObject({ status: 'received' });

    const rCeoDm = f.startRound(worldCeo, 'vs-ceo-1', 2)!;
    expect(rCeoDm.wake.scope).toEqual(f.worldScope);
    expect(rCeoDm.frame.workspace).toEqual(office);
    rCeoDm.finish();

    const rLeadDm = f.startRound(f.lead, 'vs-lead-1', 2)!;
    expect(rLeadDm.wake.scope).toEqual(f.nodeAScope);
    expect(rLeadDm.frame.workspace).toEqual(studioA);
    rLeadDm.finish();

    // Foreign-world recipient matching a local roleId must not borrow local node roots during send validation (#8).
    expect(execute(f.writer, {
      protocolMajor: 1,
      commandId: 'send-foreign-ws',
      method: 'conversation.send',
      target: f.worldAddr,
      params: {
        conversationId: 'owner/' + f.lead.roleId,
        recipients: [{ ...f.lead, worldId: 'foreign-world' }],
        messageId: 'm-foreign-ws',
        body: '外世界同名岗位不得借本地节点目录',
        workspace: studioA,
      },
    }, owner, f.send)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.workspace' } });
  });
});
