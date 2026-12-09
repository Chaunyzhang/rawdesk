import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { ExecutionScope, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { AssignmentView, SessionToken } from '@rawdesk/contracts/work';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { accountStatusRef } from '@rawdesk/occupancy/account-status';
import { BUILTIN_RAW_DEFAULT_RESPONSIBILITY, BUILTIN_RAW_DISPLAY_NAME, BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { grantRef } from '@rawdesk/privacy/grant';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { explicitProfile, refreshExecutionConfig } from '../../../src/execution/account-config.js';
import { checkRoleReadiness } from '../../../src/execution/role-readiness.js';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { deliveryRef, put } from '../../../src/execution/wake.js';
import { mailCommands, mailHandlers } from '../../../src/runtime/mail-routes.js';
import { createFinalReaders } from '../../../src/runtime/final-reader.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { worldFile, type Start } from '../../../src/runtime/writer-config.js';
import { readWorldView } from '../../../src/runtime/world-views.js';

const host = { deviceId: 'mac', instanceId: 'dsp1-reader' };
const remote = { deviceId: 'linux-remote', instanceId: 'exec-1' };
const world = { ...host, worldId: 'studio-reader' };
const ceo: RoleAddress = { ...world, roleId: 'ceo' };
const editor: RoleAddress = { ...world, roleId: 'editor' };
const worker: RoleAddress = { ...world, roleId: 'worker' };
const owner: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const globalScope: ExecutionScope = { scope: 'world', worldId: world.worldId };
const scopeA: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: 'a' };
const office: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
const studio: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'studio', relativePath: '.' };
const repo: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'repo', relativePath: '.' };
const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const workerEntry = new URL('../../../target/src/main.js', import.meta.url);

const roleSettings = {
  soul: '岗位人设',
  prompt: '岗位提示',
  skills: [],
  configurations: [{ name: 'daily', harness: 'claude', reasoningEffort: 'high', roleDescription: '岗位说明' }],
  selectedConfiguration: 'daily',
};

const asyncCleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (asyncCleanups.length) await asyncCleanups.pop()!();
});

function createDiskWorld() {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-dsp1-reader-'));
  const engineOptions = {
    instance: host,
    endpoint: { instanceRoot: root, instanceId: host.instanceId },
    launch: 'engine-reader',
    buildId: 'build-dsp1',
    presets,
    build: { buildId: 'build-dsp1', artifactDigest: 'a'.repeat(64) },
    previous: [],
  } as Start;

  const dbPath = worldFile(engineOptions, world.worldId);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  const writer = worldTransactions(db, world);
  const finalReaders = createFinalReaders(workerEntry);

  asyncCleanups.push(async () => {
    try { await finalReaders.closeFinalReaders(); } finally {
      try { db.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  const editorConfigDir = join(root, '.codex-editor');
  mkdirSync(editorConfigDir, { recursive: true });
  const initialProfile = {
    driverId: 'codex',
    executable: join(root, 'codex-bin'),
    configDir: editorConfigDir,
    model: 'writer-cached-model',
    driverVersion: '0.1.0',
    currency: 'USD',
    estimatedMicros: 100,
    estimateSource: 'preset',
    windows: [{ windowId: 'w', reservedBps: 1 }],
  };
  const editorReg = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef: 'editor-codex' };
  const initialConfig = {
    accounts: { 'editor-codex': initialProfile },
    localAgents: [
      {
        name: 'Codex Editor',
        executable: initialProfile.executable,
        configDir: editorConfigDir,
        state: 'loginRequired',
        authenticated: false,
        registration: editorReg,
        observation: { accountRef: 'editor-codex', state: 'loginRequired', sourceRef: 'scan/init', observedAtMs: 100 },
      } satisfies LocalAgent,
    ],
    agentSubjects: { 'editor-codex': { subjectId: 'sub-editor', sourceRef: 'verified/editor' } },
  };
  writeFileSync(join(root, 'execution.json'), JSON.stringify(initialConfig));
  refreshExecutionConfig(root);

  const ceoToken = issueSessionToken({
    role: ceo,
    execution: host,
    sessionId: 'sess-ceo',
    occupancyGeneration: 1,
    scope: 'world',
    worldId: world.worldId,
    tree: { treeId: 'tree-ceo', launchId: 'launch-ceo', treeGeneration: 1 },
  });

  let editorAccount!: ReturnType<typeof registerAccount>['result'];
  let remoteAccount!: ReturnType<typeof registerAccount>['result'];

  const seed = writer.commit({ protocolMajor: 1, commandId: 'init', method: 'fixture.init', target: world, params: {} }, owner, tx => {
    const defaultSeat = {
      key: BUILTIN_RAW_ROLE_ID,
      displayName: BUILTIN_RAW_DISPLAY_NAME,
      scope: 'world',
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
    };
    put(tx, { domain: 'organization.world', id: world.worldId }, {
      office,
      organization: { archived: false, values: { executionScope: globalScope, office, relations: [] } },
    });
    const rootsA = { preferredRoot: studio, roots: [{ kind: 'folder', workspace: studio }, { kind: 'repository', workspace: repo }] };
    put(tx, { domain: 'organization.node', id: 'a' }, {
      kind: 'node',
      carriesBudget: true,
      carriesCredentials: true,
      workspace: studio,
      roots: rootsA,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true, settingsVersion: 1, settings: { rules: '规则A' }, values: { executionScope: scopeA, roots: rootsA } },
    });
    put(tx, { domain: 'organization.role', id: ceo.roleId }, {
      ...defaultSeat,
      address: ceo,
      ...globalScope,
      organization: {
        archived: false,
        settingsVersion: 1,
        settings: { ...roleSettings, prompt: '总办' },
        values: { executionScope: globalScope, displayName: 'ceo', relations: [] },
      },
    });
    for (const role of [editor, worker]) {
      put(tx, { domain: 'organization.role', id: role.roleId }, {
        address: role,
        ...scopeA,
        organization: {
          archived: false,
          settingsVersion: 1,
          settings: { ...roleSettings, prompt: role.roleId },
          values: { executionScope: scopeA, displayName: role.roleId, relations: [] },
        },
      });
    }
    put(tx, grantRef({ scope: 'node', worldId: world.worldId, scopeId: 'a', execution: host, credentialRef: 'ref' }), {
      scope: 'node',
      worldId: world.worldId,
      scopeId: 'a',
      execution: host,
      credentialRef: 'ref',
      granted: true,
      decisionId: 'grant/a',
    });

    const regEd = registerAccount(tx, { ...editorReg, identityEvidenceRef: 'verified/editor' }, {
      registration: editorReg,
      subjectId: 'sub-editor',
      sourceRef: 'verified/editor',
    });
    tx.apply(regEd.changes);
    editorAccount = regEd.result;
    tx.apply(accountBindingChange({
      role: editor,
      scope: scopeA,
      occupancyGeneration: 0,
      version: 1,
      selection: { accountRef: editorAccount.accountRef, driverId: 'codex' },
    }));

    const remoteReg = { execution: remote, driverId: 'claude', authMode: 'apiKey' as const, configRef: 'remote-claude' };
    const regRem = registerAccount(tx, remoteReg);
    tx.apply(regRem.changes);
    remoteAccount = regRem.result;
    put(tx, trustRef(remote), {
      peer: { address: remote, fingerprint: 'b'.repeat(64), mode: 'executor', allowedWorlds: [world] },
      connectionGeneration: 1,
      paired: true,
      decisionId: 'pair-remote',
    });
    tx.apply(accountBindingChange({
      role: worker,
      scope: scopeA,
      occupancyGeneration: 0,
      version: 1,
      selection: { accountRef: remoteAccount.accountRef, driverId: 'claude' },
    }));
    tx.apply(assignOccupant(tx, worker, {
      ...scopeA,
      accountRef: remoteAccount.accountRef,
      accountConfigVersion: '1',
      accountWindowIds: [],
      driverVersion: 'remote-sdk',
      model: 'remote-model',
      grantVersion: 0,
      ruleVersion: 0,
      relationVersion: 1,
      settingsVersion: '1',
      sessionId: 'sess-worker',
      execution: remote,
    }, 0));

    tx.apply(ceoToken.changes);
    return { status: 'applied', commandId: 'init', commitSequence: tx.commitSequence, result: {} };
  });
  if ('error' in seed) throw seed.error;

  const ceoTokenRow = JSON.parse(String(
    db.prepare("SELECT value_json FROM current_rows WHERE domain='session.token' AND id=?").get(sessionDigest(ceoToken.secret))!.value_json,
  )) as SessionToken;
  const ceoCaller = sessionCaller(ceoTokenRow);

  const mail = mailHandlers(presets, world);
  const { assignments } = mailCommands(
    {
      settingsFor: assignmentSettings(engineOptions, world, db),
      sessions: { revoke: () => ({ rows: [] }) },
      roleReadiness: (tx, targetRole, scope) =>
        checkRoleReadiness(tx, targetRole, scope, { instance: host, instanceRoot: root }),
    },
    () => worldMutations(db, mail, caller => caller.principal === 'owner'),
  );

  const readRowStmt = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = readRowStmt.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    },
  };

  function dispatch(messageId: string, offeredTo: RoleAddress, conversationId = 'worker-chat') {
    const out = execute(writer, {
      protocolMajor: 1,
      commandId: 'disp-' + messageId,
      method: 'assignments.dispatch',
      target: ceo,
      params: { ...scopeA, conversationId, messageId, offeredTo, body: '任务 ' + messageId, workspace: repo },
    }, ceoCaller, assignments['assignments.dispatch'] as CommandHandler);
    if ('error' in out) throw out.error;
    return out.result as AssignmentView;
  }

  return {
    root,
    db,
    writer,
    reader,
    engineOptions,
    finalReaders,
    ceoCaller,
    editorAccount,
    remoteAccount,
    initialProfile,
    editorReg,
    editorConfigDir,
    dispatch,
  };
}

describe('Task-dsp1: finalReader worker wiring, freshConfig separation, and remote roles', () => {
  it('propagates instanceRoot to finalReader worker, reloads execution.json on freshConfig without disturbing writer cache, and preserves instanceRoot=undefined compatibility', async () => {
    const w = createDiskWorld();

    // Seed writer cache for editorAccount before modifying execution.json on disk.
    const cachedBefore = explicitProfile(w.root, w.editorAccount, { accountRef: w.editorAccount.accountRef, driverId: 'codex' });
    expect(cachedBefore?.model).toBe('writer-cached-model');

    // Dispatch two queued letters + one already-consumed letter to editor while loginRequired is on disk.
    const q1 = w.dispatch('q-1', editor);
    w.dispatch('q-2', editor);
    w.dispatch('delivered-1', editor);
    const chatId = q1.assignment.origin.conversationId;
    const deliveredRef = deliveryRef('delivered-1', editor.roleId);
    const consumeOut = w.writer.commit({ protocolMajor: 1, commandId: 'consume-1', method: 'test.consume', target: world, params: {} }, owner, tx => {
      const cur = tx.readRow(deliveredRef)!;
      put(tx, deliveredRef, { ...(cur.value as object), status: 'consumed', commitSequence: tx.commitSequence });
      put(tx, roundDeliveryRef('delivered-1', editor), {
        commandId: 'disp-delivered-1',
        message: { role: editor, conversationId: chatId, messageId: 'delivered-1' },
        state: 'consumed',
        evidenceRef: 'echo/delivered-1',
        round: { role: editor, sessionId: 's', occupancyGeneration: 1, attemptId: 'attempt-1', roundId: 'r-1' },
      });
      return { status: 'applied', commandId: 'consume-1', commitSequence: tx.commitSequence, result: {} };
    });
    if ('error' in consumeOut) throw consumeOut.error;

    const readerProxy = w.finalReaders.finalReader(w.engineOptions, world.worldId);
    const queryReq = {
      protocolMajor: 1 as const,
      commandId: 'status-worker-1',
      method: 'conversation.deliveryStatus' as const,
      target: editor,
      params: { conversationId: chatId },
    };

    const status1 = await readerProxy.request({
      kind: 'public',
      request: queryReq,
      caller: w.ceoCaller,
      trustedOwner: false,
    }) as DeliveryStatus;

    expect(status1.messages).toHaveLength(3);
    for (const id of ['q-1', 'q-2']) {
      expect(status1.messages.find(m => m.message.messageId === id)).toMatchObject({
        state: 'queued',
        reasonCode: 'loginRequired',
        reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
      });
    }
    const deliveredEntry = status1.messages.find(m => m.message.messageId === 'delivered-1')!;
    expect(deliveredEntry.state).toBe('consumed');
    expect('reasonCode' in deliveredEntry).toBe(false);
    expect('reason' in deliveredEntry).toBe(false);

    // Compatibility: instanceRoot === undefined leaves peerDeliveryStatus result unmodified.
    const rawView = readWorldView(w.db, w.reader, {
      request: queryReq as WireCommandEnvelope,
      caller: w.ceoCaller,
      trustedOwner: false,
    }) as DeliveryStatus;
    for (const msg of rawView.messages) {
      expect('reasonCode' in msg).toBe(false);
      expect('reason' in msg).toBe(false);
    }

    // Atomically rewrite execution.json on disk WITHOUT calling refreshExecutionConfig on writer/worker!
    const tmpFile = join(w.root, 'execution.json.tmp');
    writeFileSync(tmpFile, JSON.stringify({
      accounts: { 'editor-codex': { ...w.initialProfile, model: 'disk-reloaded-model' } },
      localAgents: [
        {
          name: 'Codex Editor',
          executable: w.initialProfile.executable,
          configDir: w.editorConfigDir,
          state: 'available',
          authenticated: true,
          registration: w.editorReg,
          observation: { accountRef: 'editor-codex', state: 'available', sourceRef: 'scan/ok', observedAtMs: 200 },
        } satisfies LocalAgent,
      ],
      agentSubjects: { 'editor-codex': { subjectId: 'sub-editor', sourceRef: 'verified/editor' } },
    }));
    renameSync(tmpFile, join(w.root, 'execution.json'));

    // Worker read with freshConfig: true sees the updated execution.json immediately.
    const status2 = await readerProxy.request({
      kind: 'public',
      request: { ...queryReq, commandId: 'status-worker-2' },
      caller: w.ceoCaller,
      trustedOwner: false,
    }) as DeliveryStatus;
    for (const id of ['q-1', 'q-2']) {
      const m = status2.messages.find(entry => entry.message.messageId === id)!;
      expect(m.state).toBe('queued');
      expect('reasonCode' in m).toBe(false);
      expect('reason' in m).toBe(false);
    }

    // Meanwhile writer-side explicitProfile without fresh=true keeps its cached profile untouched!
    expect(explicitProfile(w.root, w.editorAccount, { accountRef: w.editorAccount.accountRef, driverId: 'codex' })?.model)
      .toBe('writer-cached-model');
    expect(explicitProfile(w.root, w.editorAccount, { accountRef: w.editorAccount.accountRef, driverId: 'codex' }, true)?.model)
      .toBe('disk-reloaded-model');
  });

  it('evaluates remote paired executor roles without consulting local execution.json, catching trust and account status failures', async () => {
    const w = createDiskWorld();

    // Remove all local accounts from execution.json -> remote worker MUST stay ready (skips local explicitProfile).
    writeFileSync(join(w.root, 'execution.json'), JSON.stringify({ accounts: {}, localAgents: [] }));
    refreshExecutionConfig(w.root);

    const readyDispatch = w.dispatch('rem-1', worker);
    expect('reasonCode' in readyDispatch).toBe(false);
    const remoteChatId = readyDispatch.assignment.origin.conversationId;

    const readerProxy = w.finalReaders.finalReader(w.engineOptions, world.worldId);
    const readStatus = async () => readerProxy.request({
      kind: 'public',
      request: {
        protocolMajor: 1,
        commandId: 'rem-status-' + Math.random(),
        method: 'conversation.deliveryStatus',
        target: worker,
        params: { conversationId: remoteChatId },
      },
      caller: w.ceoCaller,
      trustedOwner: false,
    }) as Promise<DeliveryStatus>;

    expect((await readStatus()).messages[0]).not.toHaveProperty('reasonCode');

    // Break remote trust -> placementTrustError -> agentUnavailable.
    w.writer.commit({ protocolMajor: 1, commandId: 'unpair', method: 'test.unpair', target: world, params: {} }, owner, tx => {
      put(tx, trustRef(remote), {
        peer: { address: remote, fingerprint: 'b'.repeat(64), mode: 'executor', allowedWorlds: [world] },
        connectionGeneration: 2,
        paired: false,
        decisionId: 'unpair-remote',
      });
      return { status: 'applied', commandId: 'unpair', commitSequence: tx.commitSequence, result: {} };
    });

    const untrustedDispatch = w.dispatch('rem-2', worker, 'chat-remote');
    expect(untrustedDispatch.reasonCode).toBe('agentUnavailable');
    expect(untrustedDispatch.reason).toBe('这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。');
    expect((await readStatus()).messages.find(m => m.message.messageId === 'rem-1')).toMatchObject({
      reasonCode: 'agentUnavailable',
      reason: '这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。',
    });

    // Restore trust, inject remote accountStatus loginRequired -> loginRequired.
    w.writer.commit({ protocolMajor: 1, commandId: 'repair-login', method: 'test.remoteLogin', target: world, params: {} }, owner, tx => {
      put(tx, trustRef(remote), {
        peer: { address: remote, fingerprint: 'b'.repeat(64), mode: 'executor', allowedWorlds: [world] },
        connectionGeneration: 3,
        paired: true,
        decisionId: 'repair-remote',
      });
      put(tx, accountStatusRef(w.remoteAccount.accountRef), {
        accountRef: w.remoteAccount.accountRef,
        state: 'loginRequired',
        sourceRef: 'remote/login-stop',
        observedAtMs: 500,
      });
      return { status: 'applied', commandId: 'repair-login', commitSequence: tx.commitSequence, result: {} };
    });

    const remoteLoginDispatch = w.dispatch('rem-3', worker, 'chat-remote');
    expect(remoteLoginDispatch.reasonCode).toBe('loginRequired');
    expect(remoteLoginDispatch.reason).toBe('这个岗位的 Agent 还没登录，老板登录后自动开工。');
    expect((await readStatus()).messages.find(m => m.message.messageId === 'rem-3')).toMatchObject({
      reasonCode: 'loginRequired',
      reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
    });
  });
});
