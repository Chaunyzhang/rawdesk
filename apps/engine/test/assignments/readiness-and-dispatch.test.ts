import { accountStorage, configureAccounts } from '../../src/execution/account-settings.js';
import { switchAfterQuota } from '../../src/execution/automatic-account-switch.js';
import { nativeLogin } from '../../src/execution/agy-login.js';
import { loginLock } from '@rawdesk/process-platform/login-lock';
import { markUnconfirmed } from '../../src/execution/dispatch.js';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import type { AccountSettingsChange } from '@rawdesk/contracts/harness';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { workViews, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { ExecutionScope, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { accountBindingChange, readAccountBinding, readRegisteredAccount, registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { BUILTIN_RAW_DEFAULT_RESPONSIBILITY, BUILTIN_RAW_DISPLAY_NAME, BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';
import { grantRef } from '@rawdesk/privacy/grant';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { observeDiscoveredLogin, recordDriverAccountState, recordTerminalAccountState } from '../../src/execution/account-recovery.js';
import { consumeOpenPermit, confirmTree, takeOpen } from '../../src/execution/dispatch.js';
import { worldAgentProfiles } from '../../src/execution/agent-commands.js';
import { scanSchedules, scheduledWakeWork } from '../../src/execution/triggers.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { worldPeerMail } from '../../src/execution/peer-receive.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { checkRoleReadiness } from '../../src/execution/role-readiness.js';
import { assignmentSettings } from '../../src/execution/round-config.js';
import { deliveryRef, prepareMailWake, put, refreshWake, type WakeRequest } from '../../src/execution/wake.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { mailCommands, mailHandlers } from '../../src/runtime/mail-routes.js';
import { groups, worldSessions } from '../../src/runtime/readers.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';

const host = { deviceId: 'mac', instanceId: 'dsp1-test' };
const world = { ...host, worldId: 'studio' };
const ceo: RoleAddress = { ...world, roleId: 'ceo' };
const editor: RoleAddress = { ...world, roleId: 'editor' };
const reviewer: RoleAddress = { ...world, roleId: 'reviewer' };
const owner: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const globalScope: ExecutionScope = { scope: 'world', worldId: world.worldId };
const scopeA: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: 'a' };
const scopeB: ExecutionScope = { scope: 'node', worldId: world.worldId, scopeId: 'b' };
const office: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
const studio: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'studio', relativePath: '.' };
const repo: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'repo', relativePath: '.' };
const shop: WorkspaceRef = { ownerDeviceId: host.deviceId, rootId: 'shop', relativePath: '.' };
const link = { local: host, peer: host, engineLaunchId: 'engine', connectionGeneration: 1 };

const header = (requestId: string): D.FrameHeader => ({
  protocolMajor: 1,
  sender: host,
  receiver: host,
  engineLaunchId: link.engineLaunchId,
  connectionGeneration: link.connectionGeneration,
  requestId,
});

const roleSettings = {
  soul: '岗位人设',
  prompt: '岗位提示',
  skills: [],
  configurations: [{ name: 'daily', harness: 'claude', reasoningEffort: 'high', roleDescription: '岗位说明' }],
  selectedConfiguration: 'daily',
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) cleanup.pop()!();
});

function setupHarness(options?: { withPeerMailStub?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-dsp1-'));
  const db = borrowMemoryWorldDb(world, false).db;
  cleanup.push(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const writer = worldTransactions(db, world, checkSessionWrite);
  const budget = createBudgetPort();
  const commit = worldCommit(writer, world, owner);
  const engineOptions = {
    instance: host,
    endpoint: { instanceRoot: root, instanceId: host.instanceId },
    launch: 'engine',
    buildId: 'build-dsp1',
    build: { buildId: 'build-dsp1', artifactDigest: 'a'.repeat(64) },
    previous: [],
  } as Start;

  const ceoConfigDir = join(root, '.claude-ceo');
  const editorCodexDir = join(root, '.codex-editor');
  const editorAgyDir = join(root, '.agy-editor');
  mkdirSync(ceoConfigDir, { recursive: true });
  mkdirSync(editorCodexDir, { recursive: true });
  mkdirSync(editorAgyDir, { recursive: true });

  const ceoProfile = {
    driverId: 'claude',
    executable: join(root, 'claude-bin'),
    configDir: ceoConfigDir,
    model: 'claude-ceo-model',
    driverVersion: '0.1.0',
    currency: 'USD',
    estimatedMicros: 100,
    estimateSource: 'preset',
    windows: [{ windowId: 'w', reservedBps: 1 }],
  };
  const editorCodexProfile = {
    driverId: 'codex',
    executable: join(root, 'codex-bin'),
    configDir: editorCodexDir,
    model: 'codex-editor-model',
    driverVersion: '0.1.0',
    currency: 'USD',
    estimatedMicros: 100,
    estimateSource: 'preset',
    windows: [{ windowId: 'w', reservedBps: 1 }],
  };
  const editorAgyProfile = {
    driverId: 'agy',
    executable: join(root, 'agy-bin'),
    configDir: editorAgyDir,
    model: 'agy-editor-model',
    driverVersion: '0.1.0',
    currency: 'USD',
    estimatedMicros: 100,
    estimateSource: 'preset',
    windows: [{ windowId: 'w', reservedBps: 1 }],
  };

  let executionJson: {
    accounts: Record<string, typeof ceoProfile>;
    loginCompletedAt?: Record<string, number>;
    localAgents: LocalAgent[];
    alternateAgents?: LocalAgent[];
    agentSubjects?: Record<string, { subjectId: string; sourceRef: string }>;
  } = {
    accounts: {
      'ceo-claude': ceoProfile,
      'editor-codex': editorCodexProfile,
    },
    localAgents: [
      {
        name: 'Claude CEO',
        executable: ceoProfile.executable,
        configDir: ceoConfigDir,
        state: 'available',
        authenticated: true,
        registration: { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'ceo-claude' },
        observation: { accountRef: 'ceo-claude', state: 'available', sourceRef: 'scan/init-ceo', observedAtMs: 50 },
      },
      {
        name: 'Codex Editor',
        executable: editorCodexProfile.executable,
        configDir: editorCodexDir,
        state: 'available',
        authenticated: true,
        registration: { execution: host, driverId: 'codex', authMode: 'subscription', configRef: 'editor-codex' },
        observation: { accountRef: 'editor-codex', state: 'available', sourceRef: 'scan/init-editor', observedAtMs: 50 },
      },
    ],
    agentSubjects: {
      'ceo-claude': { subjectId: 'sub-ceo', sourceRef: 'verified/ceo' },
      'editor-codex': { subjectId: 'sub-editor', sourceRef: 'verified/editor' },
    },
  };

  function writeExecutionJson(next: typeof executionJson) {
    executionJson = next;
    writeFileSync(join(root, 'execution.json'), JSON.stringify(next));
    refreshExecutionConfig(root);
  }
  writeExecutionJson(executionJson);

  const ceoReg = { execution: host, driverId: 'claude', authMode: 'subscription' as const, configRef: 'ceo-claude' };
  const ceoToken = issueSessionToken({
    role: ceo,
    execution: host,
    sessionId: 'sess-ceo',
    occupancyGeneration: 1,
    scope: 'world',
    worldId: world.worldId,
    tree: { treeId: 'tree-ceo', launchId: 'launch-ceo', treeGeneration: 1 },
  });

  commit('fixture.init', tx => {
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
      workspace: studio,
      roots: rootsA,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true, settingsVersion: 1, settings: { rules: '规则A' }, values: { executionScope: scopeA, roots: rootsA } },
    });
    const rootsB = { preferredRoot: shop, roots: [{ kind: 'folder', workspace: shop }] };
    put(tx, { domain: 'organization.node', id: 'b' }, {
      workspace: shop,
      roots: rootsB,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true, settingsVersion: 1, settings: { rules: '规则B' }, values: { executionScope: scopeB, roots: rootsB } },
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
    for (const [role, scope] of [[editor, scopeA], [reviewer, scopeB]] as const) {
      put(tx, { domain: 'organization.role', id: role.roleId }, {
        address: role,
        ...scope,
        organization: {
          archived: false,
          settingsVersion: 1,
          settings: { ...roleSettings, prompt: role.roleId },
          values: { executionScope: scope, displayName: role.roleId, relations: [] },
        },
      });
    }
    for (const scopeId of ['a', 'b']) {
      put(tx, grantRef({ scope: 'node', worldId: world.worldId, scopeId, execution: host, credentialRef: 'ref' }), {
        scope: 'node',
        worldId: world.worldId,
        scopeId,
        execution: host,
        credentialRef: 'ref',
        granted: true,
        decisionId: 'grant/' + scopeId,
      });
    }
    const regCeo = registerAccount(tx, { ...ceoReg, identityEvidenceRef: 'verified/ceo' }, {
      registration: ceoReg,
      subjectId: 'sub-ceo',
      sourceRef: 'verified/ceo',
    });
    tx.apply(regCeo.changes);
    tx.apply(accountBindingChange({
      role: ceo,
      scope: globalScope,
      occupancyGeneration: 0,
      version: 1,
      selection: { accountRef: regCeo.result.accountRef, driverId: 'claude' },
    }));
    tx.apply(assignOccupant(tx, ceo, {
      ...globalScope,
      accountRef: regCeo.result.accountRef,
      accountConfigVersion: '1',
      accountWindowIds: ['w'],
      driverVersion: '0.1.0',
      model: ceoProfile.model,
      grantVersion: 0,
      ruleVersion: 0,
      relationVersion: 1,
      settingsVersion: '1',
      sessionId: 'sess-ceo',
      execution: host,
    }, 0));
    tx.apply(ceoToken.changes);
  });

  const peerDispatchCalls: RoleAddress[] = [];
  const peerMail = worldPeerMail(db, world, writer, commit);
  const peerMailStub: PeerMailServices | undefined = options?.withPeerMailStub
    ? {
        route: (_tx, targetWorld) => {
          peerDispatchCalls.push({ ...targetWorld, roleId: 'worker' });
          return { source: world, sourceGeneration: 1, target: targetWorld };
        },
        index: peerMail.index,
      }
    : undefined;

  const mail = mailHandlers(world);
  const { assignments, handlers: mailCmdHandlers } = mailCommands(
    {
      settingsFor: assignmentSettings(engineOptions, world, db),
      sessions: { revoke: () => ({ rows: [] }) },
      roleReadiness: (tx, targetRole, scope) =>
        checkRoleReadiness(tx, targetRole, scope, { instance: host, instanceRoot: root }),
      ...(peerMailStub && { peerMail: peerMailStub }),
    },
    () => worldMutations(db, mail, caller => caller.principal === 'owner'),
  );

  let scheduleCalls = 0;
  const placement = worldPlacement({
    profilesChanged() {},
    options: engineOptions,
    db,
    writer,
    commit,
    closeWorker: assignments['occupancy.close'],
    liveControls: new Map(),
    idle: new Map(),
    committed: { postMessage() {} },
    schedule() {
      scheduleCalls += 1;
    },
    toolDescriptions: () => '',
  });

  const rows = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = rows.get(ref.domain, ref.id);
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
    },
  };

  type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
  const commands = { ...mailCmdHandlers, ...assignments };
  const mcpHandlers = new Map<string, Handler>(
    Object.entries(commands).map(([method, handler]) => [method, async (wire, caller) => execute(writer, wire, caller, handler as CommandHandler)]),
  );
  for (const [method, handler] of placement.handlers) {
    mcpHandlers.set(method, handler);
  }
  for (const method of ['conversation.read', 'conversation.deliveryStatus', 'revisions.read']) {
    mcpHandlers.set(method, async (request, caller) =>
      readWorldView(db, reader, { request, caller, trustedOwner: false }, undefined, root),
    );
  }

  mcpHandlers.set('assignments.read', async request => {
    const id = String((request.params as { assignmentId?: string }).assignmentId);
    const snapshotRows = db.prepare('SELECT domain, id, version, value_json FROM current_rows ORDER BY commit_sequence, id').all()
      .map(row => ({
        ref: { domain: String(row.domain), id: String(row.id) },
        row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
      }));
    return workViews({ watermark: watermark(db), rows: snapshotRows }, () => undefined)['assignments.read']({
      ...request,
      params: { assignmentId: id },
    } as Parameters<ReturnType<typeof workViews>['assignments.read']>[0]);
  });

  const tools = createSessionTools(groups, mcpHandlers);
  const sessions = worldSessions(db);
  let seq = 0;

  async function rpc(method: string, params: unknown) {
    const id = ++seq;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const http = 'POST /' + ceoToken.secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const response = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'http-' + id }, path =>
      sessions.authenticate(sessionDigest(path), host),
    );
    const [status, json] = Buffer.from(response, 'base64').toString().split('\r\n\r\n');
    expect(status).toMatch(/^HTTP\/1.1 200/);
    const reply = JSON.parse(json!);
    expect(reply).toMatchObject({ id, jsonrpc: '2.0', result: expect.any(Object) });
    return reply.result;
  }

  async function callMcp<T>(name: string, args: object, expectError = false): Promise<T> {
    const result = await rpc('tools/call', { name, arguments: args });
    const payload = JSON.parse(result.content[0].text);
    expect(result.isError, JSON.stringify(payload)).toBe(expectError);
    return payload as T;
  }

  async function selectAgent(target: RoleAddress, scope: ExecutionScope, driverId: string, model?: string) {
    const existing = commit('read.binding', tx => readAccountBinding(tx, target, scope));
    const currentSeat = reader.readRow({ domain: 'occupancy.current', id: target.roleId })?.value as
      | { occupancyGeneration?: number }
      | undefined;
    const occupancyGeneration = currentSeat?.occupancyGeneration ?? 0;
    const expectedVersion = existing?.version ?? 0;
    const receipt = await callMcp<{ status: string }>('occupancy_select_agent', {
      commandId: 'select-' + randomUUID(),
      target,
      expectedVersion,
      params: {
        scope,
        occupancyGeneration,
        agent: { execution: host, driverId },
        ...(model !== undefined && { model }),
        ...(occupancyGeneration > 0 && { carryContext: true }),
      },
    });
    expect(receipt).toMatchObject({ status: 'applied' });
    return receipt;
  }

  function runAndCompleteRound(
    targetRole: RoleAddress,
    opened:
      | NonNullable<ReturnType<typeof prepareRound>>
      | {
          round: WakeRequest['round'];
          tree: WakeRequest['tree'];
          workspace: WorkspaceRef;
          config: { model: string; driverVersion: string; accountConfigVersion: string; accountRef: string };
        },
    extra?: { nowMs?: number },
  ) {
    const nowMs = extra?.nowMs ?? Date.now();
    const intent = 'intent' in opened ? opened.intent : opened;
    const { round, tree, workspace } = intent;
    const challengeHeader = header(round.attemptId);
    const frame = commit('test.openRound', tx => {
      const f = takeOpen(tx, round.attemptId, link, { kind: 'tree.challenge', challenge: 'nonce', tree, header: challengeHeader }, 'build-dsp1')!;
      consumeOpenPermit(tx, budget, f.permit);
      confirmTree(tx, round.attemptId, link, {
        kind: 'tree.identity',
        tree,
        header: { ...challengeHeader, sender: challengeHeader.receiver, receiver: challengeHeader.sender },
        challenge: 'nonce',
        bootId: 'boot',
        executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024,
        unconfirmedBytes: 0,
        positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 },
      });
      return f;
    });
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const session = { tree, driverLaunchId: 'host/' + targetRole.roleId, vendorInstanceId: 'vendor/' + targetRole.roleId };
    commit('test.roundLifecycle', tx => {
      ingestInterventionReport(db, tx, budget, link, tree, {
        kind: 'driver.roundOpenedV2',
        header: header('open/' + round.attemptId),
        openRequestId: frame.header.requestId,
        sourceRef: 'open/' + round.attemptId,
        workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath },
        session,
        target,
        runtime: {
          execution: host,
          driverId: 'intent' in opened ? opened.config.account!.registration.driverId : 'codex',
          platform: process.platform,
          authMode: 'subscription',
          accountRef: opened.config.accountRef,
          accountConfigVersion: opened.config.accountConfigVersion,
          actualDriverVersion: opened.config.driverVersion,
          configurationDigest: 'cfg',
        },
        actualModel: opened.config.model,
      }, nowMs);
      const messageIds = frame.inputs.flatMap(i => ('messageId' in i ? [i.messageId] : []));
      if (messageIds.length > 0) {
        ingestInterventionReport(db, tx, budget, link, tree, {
          kind: 'driver.consumed',
          header: header('echo/' + round.attemptId),
          target,
          messageIds: messageIds as [string, ...string[]],
          vendorRequestId: 'input/' + round.attemptId,
          evidenceRef: 'echo/' + round.attemptId,
        }, nowMs);
      }
      return target;
    });
    return {
      frame,
      round,
      tree,
      target,
      session,
      complete(atMs = nowMs + 1) {
        commit('test.complete', tx => {
          tx.apply(settleRound(tx, budget, frame.permit.consumptionId, {
            header: header('done/' + round.attemptId),
            kind: 'driver.terminal',
            target,
            state: 'completed',
            sourceRef: 'done/' + round.attemptId,
          }));
          refreshWake(db, tx, targetRole);
        });
      },
      failTerminal(code: D.TerminalFailure['code'], atMs = nowMs + 1, src = 'fail/' + round.attemptId, retryAtMs?: number,
        evidence?: Partial<D.TerminalFailure>) {
        const data: D.RoundTerminal = {
          kind: 'driver.terminal',
          header: header('term/' + round.attemptId + '/' + src),
          target,
          state: 'failed',
          sourceRef: src,
          error: { code, evidenceLevel: 'direct', vendorReason: code === 'VENDOR_ERROR' ? 'HTTP 429' : 'mock ' + code, ...(retryAtMs && { retryAtMs }), ...evidence },
        };
        commit('test.failTerminal', tx => {
          ingestInterventionReport(db, tx, budget, link, tree, data, atMs);
          recordTerminalAccountState(tx, data, root);
        });
      },
      driverState(obs: Omit<D.AccountState, 'accountRef'>) {
        commit('test.driverState', tx => recordDriverAccountState(tx, link, tree, {
          kind: 'driver.accountState',
          header: header(obs.sourceRef!),
          account: { ...obs, accountRef: opened.config.accountRef },
          session,
          target,
        }));
      },
    };
  }

  return {
    root,
    db,
    reader,
    commit,
    budget,
    engineOptions, writer,
    ceoProfile,
    editorCodexProfile,
    editorAgyProfile,
    executionJson,
    writeExecutionJson,
    rpc,
    callMcp,
    selectAgent,
    scheduleCalls: () => scheduleCalls,
    runAndCompleteRound,
    peerDispatchCalls,
    prepare(role: RoleAddress) {
      return prepareRound({ options: engineOptions, world, db, commit, idle: new Map(), prepareWake: prepareMailWake }, role);
    },
    row(domain: string, id: string) {
      return reader.readRow({ domain, id });
    },
    async dispatchLocal(params: Record<string, unknown>) {
      return callMcp<{ commandId: string; status: string; result: AssignmentView }>('assignments_dispatch', { target: ceo, params });
    },
    async deliveryStatus(conversationId: string, targetRole: RoleAddress = editor) {
      return callMcp<DeliveryStatus>('conversation_delivery_status', { target: targetRole, params: { conversationId } });
    },
  };
}

describe('role readiness at dispatch and deliveryStatus', () => {
  it('publishes readiness notes on assignments_dispatch and conversation_delivery_status without breaking existing schema markers', async () => {
    const h = setupHarness();
    const { tools: listed } = await h.rpc('tools/list', {});
    const { tools: described } = await h.callMcp<{ tools: Array<{ name: string; description: string }> }>(
      'tools_describe',
      { names: ['assignments_dispatch', 'conversation_delivery_status', 'conversation_send'] },
    );
    const dispatchTool = described.find(t => t.name === 'assignments_dispatch')!;
    const statusTool = described.find(t => t.name === 'conversation_delivery_status')!;
    expect(listed).not.toContainEqual(expect.objectContaining({ name: 'conversation_send' }));
    const sendTool = described.find(t => t.name === 'conversation_send')!;

    expect(dispatchTool.description).toMatch(/params 示例 \{.+?\}。/);
    expect(dispatchTool.description).toContain('省略 conversationId');
    expect(dispatchTool.description).toContain('reasonCode');
    expect(dispatchTool.description).toContain('reason');
    expect(dispatchTool.description).toContain('retryAtMs');
    expect(statusTool.description).toContain('reasonCode');
    expect(statusTool.description).toContain('reason');
    expect(statusTool.description).toContain('retryAtMs');
    expect(sendTool.description).not.toContain('reasonCode');
  });

  it('notConnected: accepts local directed dispatch with exact reason, preserves owner reminder, does not auto-switch, and starts once after occupancy_selectAgent', async () => {
    const h = setupHarness();
    const msgId = 'msg-not-connected';

    const receipt = await h.dispatchLocal({
      ...scopeA,
      messageId: msgId,
      offeredTo: editor,
      body: '整理研究笔记',
      workspace: repo,
    });
    const conversationId = receipt.result.assignment.origin.conversationId;
    expect(receipt.status).toBe('applied');
    expect(receipt.result.assignment.offeredTo).toEqual(editor);
    expect(receipt.result.reasonCode).toBe('notConnected');
    expect(receipt.result.reason).toBe('这个岗位没连 Agent，连上后自动开工。');
    expect('retryAtMs' in receipt.result).toBe(false);

    const statusBefore = await h.deliveryStatus(conversationId);
    expect(statusBefore.messages).toMatchObject([
      {
        message: { messageId: msgId },
        state: 'queued',
        reasonCode: 'notConnected',
        reason: '这个岗位没连 Agent，连上后自动开工。',
      },
    ]);
    expect('retryAtMs' in statusBefore.messages[0]!).toBe(false);

    // Even with an available Codex agent in execution.json, prepareRound does NOT auto-switch and keeps owner reminder open.
    expect(h.prepare(editor)).toBeUndefined();
    const missingItem = h.row('owner-inbox.item', JSON.stringify(['execution.accountMissing', 'a', editor.roleId]));
    expect(missingItem?.value).toMatchObject({ status: 'open', body: `${editor.roleId}还没选 Agent。选好后就能开工。` });
    expect(h.row(deliveryRef(msgId, editor.roleId).domain, deliveryRef(msgId, editor.roleId).id)?.value.status).toBe('pending');
    expect(h.row('assignments.assignment', receipt.result.assignment.assignmentId)).toMatchObject({
      version: 1,
      value: { assignmentId: receipt.result.assignment.assignmentId, origin: { messageId: msgId }, offeredTo: editor },
    });

    // Selecting Codex via real MCP occupancy_select_agent connects the role -> triggers scheduler, queued status becomes clean, and the SAME assignment starts once without re-dispatch.
    expect(h.scheduleCalls()).toBe(0);
    await h.selectAgent(editor, scopeA, 'codex');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(h.scheduleCalls()).toBe(1);
    const statusConnected = await h.deliveryStatus(conversationId);
    expect(statusConnected.messages[0]).toMatchObject({ message: { messageId: msgId }, state: 'queued' });
    expect('reasonCode' in statusConnected.messages[0]!).toBe(false);
    expect('reason' in statusConnected.messages[0]!).toBe(false);

    const opened = h.prepare(editor);
    expect(opened).toBeDefined();
    expect(opened!.intent.messageIds).toEqual([msgId]);
    expect(h.row('owner-inbox.item', JSON.stringify(['execution.accountMissing', 'a', editor.roleId]))?.value.status).toBe('resolved');

    const round = h.runAndCompleteRound(editor, opened!);
    expect(h.row(deliveryRef(msgId, editor.roleId).domain, deliveryRef(msgId, editor.roleId).id)?.value.status).toBe('consumed');
    expect(h.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='assignments.assignment'").get()).toEqual({ n: 1 });
    expect(h.row('assignments.assignment', receipt.result.assignment.assignmentId)).toMatchObject({
      version: 1,
      value: { assignmentId: receipt.result.assignment.assignmentId, origin: { messageId: msgId }, offeredTo: editor },
    });
    expect(h.prepare(editor)).toBeUndefined();
    round.complete();

    // New dispatch to ready role has no reasonCode/reason/retryAtMs anywhere.
    const readyReceipt = await h.dispatchLocal({
      ...scopeA,
      conversationId,
      messageId: 'msg-ready-after',
      offeredTo: editor,
      body: '继续执行第二步',
      workspace: repo,
    });
    expect('reasonCode' in readyReceipt.result).toBe(false);
    expect('reason' in readyReceipt.result).toBe(false);
    expect('retryAtMs' in readyReceipt.result).toBe(false);
    const statusReady = await h.deliveryStatus(conversationId);
    const second = statusReady.messages.find(m => m.message.messageId === 'msg-ready-after')!;
    expect(second.state).toBe('queued');
    expect('reasonCode' in second).toBe(false);
    expect('reason' in second).toBe(false);
    expect('retryAtMs' in second).toBe(false);
  });

  it.each([
    ['ACCOUNT_LOGIN_REQUIRED', 'loginRequired', '这个岗位的 Agent 还没登录，老板登录后自动开工。', false, true],
    ['ACCOUNT_LOGIN_REQUIRED', 'loginRequired', '这个岗位的 Agent 还没登录，老板登录后自动开工。', false, false],
    ['ACCOUNT_QUOTA_EXHAUSTED', 'quotaExhausted', '这个岗位的 Agent 额度用完了，恢复后自动开工。', false],
    ['ACCOUNT_QUOTA_EXHAUSTED', 'quotaExhausted', '这个岗位的 Agent 额度用完了，预计 13点5分恢复，恢复后自动开工。', true],
    ['VENDOR_ERROR', 'rateLimited', '这个岗位的 Agent 暂时被限流，稍后自动重试。', true],
    ['VENDOR_ERROR', 'rateLimited', '这个岗位的 Agent 暂时被限流，稍后自动重试。', false],
  ] as const)('queues only the failed dispatch after %s (%s: %s, deadline=%s, app login=%s) and resumes it once', async (code, reasonCode, reason, timed, appLogin = false) => {
    const harness = setupHarness();
    await harness.selectAgent(editor, scopeA, 'codex');
    const failureTime = new Date(2026, 11, 12, 13, 0).getTime();
    const deadline = timed ? failureTime + 300000 : undefined;
    const receipt = await harness.dispatchLocal({ ...scopeA, messageId: 'retry', offeredTo: editor, body: '整理笔记', workspace: repo });
    const status = async () => (await harness.deliveryStatus(receipt.result.assignment.origin.conversationId)).messages[0];
    const scan = (now: number) => harness.commit('test.scan', tx => scanSchedules(harness.db, tx, now, now, 'retry'));
    expect(receipt.result).not.toHaveProperty('reasonCode');
    const opened = harness.prepare(editor)!;
    expect(harness.row('occupancy.accountStatus', opened.config.accountRef)?.value.state).toBe('available');
    const attempt = harness.runAndCompleteRound(editor, opened, { nowMs: failureTime - 1 });
    attempt.failTerminal(code, failureTime, 'vendor-failed', deadline);
    const issue = { reasonCode, reason, ...(timed && reasonCode === 'quotaExhausted' && { retryAtMs: deadline }) };
    expect(await status()).toMatchObject({ state: 'queued', ...issue });
    const view = await harness.callMcp<AssignmentView>('assignments_read', {
      target: ceo, params: { assignmentId: receipt.result.assignment.assignmentId },
    });
    expect(view).toMatchObject(issue);
    expect(harness.prepare(editor)).toBeUndefined();
    const retryAt = deadline ?? (reasonCode === 'rateLimited' ? failureTime + 60000 : undefined);
    if (retryAt) {
      expect(scheduledWakeWork(harness.db, failureTime).nextSchedule).toBe(retryAt);
      scan(retryAt - 1);
      expect(harness.prepare(editor)).toBeUndefined();
      scan(retryAt);
    } else if (appLogin) {
      const profiles = worldAgentProfiles(harness.engineOptions, harness.db, harness.commit, () => true, () => {});
      try {
        harness.writeExecutionJson({ ...harness.executionJson, loginCompletedAt: { 'editor-codex': failureTime + 1000 } });
        profiles.rescanned();
      } finally { profiles.close(); }
    } else {
      scan(failureTime + 1000);
      expect(harness.prepare(editor)).toBeUndefined();
      const profile = harness.executionJson.localAgents.find(agent => agent.registration.configRef === 'editor-codex')!;
      harness.writeExecutionJson({ ...harness.executionJson, localAgents: [{ ...profile, authenticated: true,
        observation: { ...profile.observation!, state: 'available', observedAtMs: failureTime + 2000, sourceRef: 'fresh-login' } }] });
      harness.commit('test.refresh', tx => observeDiscoveredLogin(tx, harness.root, opened.config.account!, editor, scopeA));
      scan(failureTime + 2000);
    }
    expect(await status()).not.toHaveProperty('reasonCode');
    expect(harness.prepare(editor)?.intent.messageIds).toEqual(['retry']);
    expect(harness.prepare(editor)).toBeUndefined();
  });

  it('backs off repeated 429s for only the failed assignment and caps the delay at fifteen minutes', async () => {
    const harness = setupHarness();
    await harness.selectAgent(editor, scopeA, 'codex');
    const dispatch = (messageId: string) => harness.dispatchLocal({ ...scopeA, messageId, offeredTo: editor, body: messageId, workspace: repo });
    await dispatch('limited');
    let now = Date.now();
    for (const minutes of [1, 2, 4, 8, 15, 15]) {
      const opened = harness.prepare(editor)!;
      expect(opened.intent.messageIds).toEqual(['limited']);
      harness.runAndCompleteRound(editor, opened, { nowMs: now }).failTerminal('VENDOR_ERROR', now + 1);
      if (minutes === 1) {
        await dispatch('independent');
        const other = harness.prepare(editor)!;
        expect(other.intent.messageIds).toEqual(['independent']);
        harness.runAndCompleteRound(editor, other, { nowMs: now + 2 }).complete();
      }
      now += minutes * 60000 + 1;
      expect(scheduledWakeWork(harness.db, now - 1).nextSchedule).toBe(now);
      harness.commit('test.scan', tx => scanSchedules(harness.db, tx, now, now, 'scan/' + now));
    }
    expect(harness.prepare(editor)?.intent.messageIds).toEqual(['limited']);
  });

  it('agentUnavailable: reports missing/unavailable installation and accepts an updated login', async () => {
    const h = setupHarness();
    await h.selectAgent(editor, scopeA, 'codex');

    // Case A: Make editor-codex missing from accounts -> agentUnavailable.
    h.writeExecutionJson({
      ...h.executionJson,
      accounts: { 'ceo-claude': h.ceoProfile },
      localAgents: h.executionJson.localAgents.map(a =>
        a.registration.configRef === 'editor-codex' ? { ...a, state: 'unavailable' } : a,
      ),
    });

    const msg1 = 'msg-unavail-1';
    const receipt1 = await h.dispatchLocal({
      ...scopeA,
      messageId: msg1,
      offeredTo: editor,
      body: '卸载后派单',
      workspace: repo,
    });
    const chatUnavail = receipt1.result.assignment.origin.conversationId;
    expect(receipt1.result.reasonCode).toBe('agentUnavailable');
    expect(receipt1.result.reason).toBe('这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。');
    expect('retryAtMs' in receipt1.result).toBe(false);
    expect((await h.deliveryStatus(chatUnavail)).messages.find(m => m.message.messageId === msg1)).toMatchObject({
      message: { messageId: msg1 },
      state: 'queued',
      reasonCode: 'agentUnavailable',
      reason: '这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。',
    });
    expect(h.prepare(editor)).toBeUndefined();

    // Switch to newly available agy -> same assignment runs once.
    h.writeExecutionJson({
      ...h.executionJson,
      accounts: { 'ceo-claude': h.ceoProfile, 'editor-codex': h.editorCodexProfile, 'editor-agy': h.editorAgyProfile },
      localAgents: [
        ...h.executionJson.localAgents.map(a =>
          a.registration.configRef === 'editor-codex'
            ? { ...a, state: 'available' as const, observation: { accountRef: 'editor-codex', state: 'available' as const, sourceRef: 'scan/reinstalled', observedAtMs: 80 } }
            : a,
        ),
        {
          name: 'Agy Editor',
          executable: h.editorAgyProfile.executable,
          configDir: h.editorAgyProfile.configDir,
          state: 'available',
          authenticated: true,
          registration: { execution: host, driverId: 'agy', authMode: 'subscription', configRef: 'editor-agy' },
          observation: { accountRef: 'editor-agy', state: 'available', sourceRef: 'scan/agy-init', observedAtMs: 50 },
        },
      ],
      agentSubjects: {
        ...h.executionJson.agentSubjects,
        'editor-agy': { subjectId: 'sub-agy-editor', sourceRef: 'verified/agy-editor' },
      },
    });
    await h.selectAgent(editor, scopeA, 'agy');
    expect((await h.deliveryStatus(chatUnavail)).messages.find(m => m.message.messageId === msg1)).not.toHaveProperty('reasonCode');

    const wake1 = h.prepare(editor)!;
    expect(wake1.intent.messageIds).toEqual([msg1]);
    const r1 = h.runAndCompleteRound(editor, wake1);
    r1.complete();
    expect(h.prepare(editor)).toBeUndefined();

    await h.selectAgent(reviewer, scopeB, 'codex');
    await h.dispatchLocal({ ...scopeB, messageId: 'seed-rev', offeredTo: reviewer, body: '种子审稿', workspace: shop });
    const revWake = h.prepare(reviewer)!;
    h.runAndCompleteRound(reviewer, revWake).complete();

    const revBound = h.commit('read.revBinding', tx => readAccountBinding(tx, reviewer, scopeB)!);
    const codexAccount = h.commit('read.revAcct', tx => readRegisteredAccount(tx, revBound.selection.accountRef)!.account);
    h.writeExecutionJson({
      ...h.executionJson,
      localAgents: h.executionJson.localAgents.map(a =>
        a.registration.configRef === 'editor-codex'
          ? { ...a, observation: { accountRef: 'editor-codex', state: 'available', sourceRef: 'scan/changed', observedAtMs: 120 } }
          : a,
      ),
      agentSubjects: {
        ...h.executionJson.agentSubjects,
        'editor-codex': { subjectId: 'sub-changed-identity', sourceRef: 'verified/changed-codex' },
      },
    });
    h.commit('test.suspected', tx => {
      expect(observeDiscoveredLogin(tx, h.root, codexAccount, reviewer, scopeB)).toBe('available');
    });
    const receipt2 = await h.dispatchLocal({
      ...scopeB,
      messageId: 'msg-unavail-2',
      offeredTo: reviewer,
      body: '身份突变后派单',
      workspace: shop,
    });
    expect(receipt2.result).not.toHaveProperty('reasonCode');
    expect((await h.deliveryStatus(receipt2.result.assignment.origin.conversationId, reviewer)).messages
      .find(message => message.message.messageId === 'msg-unavail-2')).not.toHaveProperty('reasonCode');
    expect(h.prepare(reviewer)).toBeDefined();
  });

  it('respects boundaries: leaves open offers & cross-world dispatches untouched, and evaluates multi-scope messages independently', async () => {
    const h = setupHarness({ withPeerMailStub: true });

    // Open offer (no offeredTo) -> no readiness fields even when editor is unbound.
    const openOffer = await h.dispatchLocal({
      ...scopeA,
      conversationId: 'offers',
      messageId: 'open-offer-1',
      body: '公开抢单任务',
      workspace: repo,
    });
    expect(openOffer.result.assignment.offeredTo).toBeUndefined();
    expect('reasonCode' in openOffer.result).toBe(false);
    expect('reason' in openOffer.result).toBe(false);

    // Cross-world dispatch ('dispatch' in params) -> no readiness fields.
    const remoteRole: RoleAddress = { deviceId: 'remote', instanceId: 'remote', worldId: 'remote-w', roleId: 'worker' };
    const crossWorld = await h.dispatchLocal({
      dispatch: {
        conversationId: 'offers',
        messageId: 'cross-world-1',
        body: '跨世界派单',
        offeredTo: remoteRole,
        workspace: office,
      },
    });
    expect(h.peerDispatchCalls).toEqual([remoteRole]);
    expect(crossWorld.result.assignment.offeredTo).toEqual(remoteRole);
    expect('reasonCode' in crossWorld.result).toBe(false);
    expect('reason' in crossWorld.result).toBe(false);

    // Dispatching to editor with scopeA OR scopeB evaluates editor's own seat scopeA (codex, ready),
    await h.selectAgent(editor, scopeA, 'codex');
    h.writeExecutionJson({
      ...h.executionJson,
      accounts: { ...h.executionJson.accounts, 'reviewer-b-agy': h.editorAgyProfile },
      localAgents: [
        ...h.executionJson.localAgents,
        {
          name: 'Agy B',
          executable: h.editorAgyProfile.executable,
          configDir: h.editorAgyProfile.configDir,
          state: 'loginRequired',
          authenticated: false,
          registration: { execution: host, driverId: 'agy', authMode: 'subscription', configRef: 'reviewer-b-agy' },
          observation: { accountRef: 'reviewer-b-agy', state: 'loginRequired', sourceRef: 'scan/b', observedAtMs: 10 },
        },
      ],
    });

    const readyScopeA = await h.dispatchLocal({
      ...scopeA,
      messageId: 'm-scope-a',
      offeredTo: editor,
      body: '业务A任务',
      workspace: repo,
    });
    const readyCrossScopeB = await h.dispatchLocal({
      ...scopeB,
      messageId: 'm-scope-b-cross',
      offeredTo: editor,
      body: '跨层给业务A编辑的任务',
      workspace: shop,
    });
    expect('reasonCode' in readyScopeA.result).toBe(false);
    expect('reasonCode' in readyCrossScopeB.result).toBe(false);

    const unboundReviewer = await h.dispatchLocal({
      ...scopeB,
      messageId: 'm-reviewer-unbound',
      offeredTo: reviewer,
      body: '未绑定的审稿B任务',
      workspace: shop,
    });
    expect(unboundReviewer.result.reasonCode).toBe('notConnected');
    expect(unboundReviewer.result.reason).toBe('这个岗位没连 Agent，连上后自动开工。');

    const bAccount = h.commit('test.bindB', tx => {
      const regB = registerAccount(tx, { execution: host, driverId: 'agy', authMode: 'subscription', configRef: 'reviewer-b-agy' });
      tx.apply(regB.changes);
      tx.apply(accountBindingChange({
        role: reviewer,
        scope: scopeB,
        occupancyGeneration: 0,
        version: 1,
        selection: { accountRef: regB.result.accountRef, driverId: 'agy' },
      }));
      return regB.result;
    });
    expect(bAccount.accountRef).toBeDefined();

    const unreadyReviewer = await h.dispatchLocal({
      ...scopeB,
      messageId: 'm-reviewer-b',
      offeredTo: reviewer,
      body: '审稿B任务',
      workspace: shop,
    });
    expect(unreadyReviewer.result).not.toHaveProperty('reasonCode');

    const status = await h.deliveryStatus(readyScopeA.result.assignment.origin.conversationId);
    const revStatus = await h.deliveryStatus(unreadyReviewer.result.assignment.origin.conversationId, reviewer);
    const msgA = status.messages.find(m => m.message.messageId === 'm-scope-a')!;
    const msgCross = status.messages.find(m => m.message.messageId === 'm-scope-b-cross')!;
    const msgRev = revStatus.messages.find(m => m.message.messageId === 'm-reviewer-b')!;
    expect(msgA.state).toBe('queued');
    expect('reasonCode' in msgA).toBe(false);
    expect(msgCross.state).toBe('queued');
    expect('reasonCode' in msgCross).toBe(false);
    expect(msgRev.state).toBe('queued');
    expect(msgRev).not.toHaveProperty('reasonCode');
  });
});

function switching(driver: 'codex' | 'claude' | 'agy') {
  const h = setupHarness();
  const { root, engineOptions, commit, writer, db } = h;
  let raw: string | undefined;
  const native = nativeLogin(root, {}, 'darwin', {
    async read() { return raw; }, async write(value) { raw = value; },
  });
  const store = accountStorage(engineOptions, native, root);
  const refresh = store.refresh = vi.fn(async () => undefined);
  store.probe = async () => ({ authenticated: true, state: { state: 'available', accountRef: 'agy', sourceRef: randomUUID(), observedAtMs: Date.now() } });
  const change = configureAccounts(engineOptions, writer, commit, () => {}, store);
  const configure = async (params: AccountSettingsChange) => {
    const receipt = await change({ commandId: randomUUID(), protocolMajor: 1, target: world, method: 'agents.configureAccounts', params }, owner);
    if ('error' in receipt) throw receipt.error;
    return receipt.result;
  };
  const profile = driver === 'codex' ? h.editorCodexProfile : driver === 'claude' ? h.ceoProfile : h.editorAgyProfile;
  const primary: LocalAgent = { name: driver, configDir: profile.configDir, executable: profile.executable, authenticated: true,
    registration: { execution: host, driverId: driver, configRef: 'first', authMode: 'subscription' }, state: 'available' };
  const accounts = { ...h.executionJson.accounts, first: profile } as typeof h.executionJson.accounts;
  const alternateAgents = (driver === 'agy' ? [] : ['second', 'paused', 'logout', 'spent', 'last']).map((id): LocalAgent => {
    const configDir = join(root, id);
    accounts[id] = { ...profile, configDir };
    return { ...primary, registration: { ...primary.registration, configRef: id }, configDir,
      authenticated: id !== 'logout', state: id === 'logout' ? 'loginRequired' : id === 'spent' ? 'exhausted' : 'available' };
  });
  h.writeExecutionJson({ accounts, localAgents: [primary], alternateAgents });
  async function start() {
    await h.selectAgent(editor, scopeA, driver);
    const mail = await h.dispatchLocal({ ...scopeA, messageId: 'retry', offeredTo: editor, body: '整理笔记', workspace: repo });
    const opened = h.prepare(editor)!;
    const round = h.runAndCompleteRound(editor, opened);
    const status = async () => (await h.deliveryStatus(mail.result.assignment.origin.conversationId)).messages[0];
    return { opened, round, status };
  }
  const messages = () => commit('test.system', tx => (readWorldView(db, tx, {
    request: { protocolMajor: 1, commandId: 'sys', target: world, method: 'system.messages', params: {} },
    caller: owner, trustedOwner: true,
  }) as SystemMessagePage).messages.filter(m => m.kind === 'execution.accountSwitched'));
  return { ...h, configure, start, messages, native, refresh, save: (name: string) => {
    raw = JSON.stringify({ access_token: name });
    return configure({ action: 'saveAgy' });
  }, drain: () => switchAfterQuota(engineOptions, db, commit, () => true, Date.now(), store) };
}

it.each(['codex', 'claude'] as const)('retries the original assignment on the next eligible %s login and reports the switch once', async driver => {
  const h = switching(driver);
  const { accounts } = await h.configure({ action: 'automatic', enabled: true });
  const ids = accounts.map(a => a.id);
  await h.configure({ action: 'order', driverId: driver, ids: [ids[1]!, ids[0]!, ...ids.slice(2)] });
  await h.configure({ action: 'pause', driverId: driver, id: ids[2]!, paused: true });
  const { opened, round, status } = await h.start();
  round.driverState({ state: 'exhausted', observedAtMs: Date.now(), sourceRef: 'estimate',
    windows: [{ accountRef: opened.config.accountRef, windowId: 'w', usedBps: 10000, basis: { kind: 'estimated', observedAtMs: Date.now(), sourceRef: 'estimate',
      reason: 'estimate', confidence: 'low' } }] });
  await h.drain();
  expect(h.messages()).toEqual([]);
  round.failTerminal('ACCOUNT_QUOTA_EXHAUSTED', undefined, undefined, undefined, { quotaConfirmed: true });
  await h.drain();
  await h.drain();
  expect(h.messages()).toMatchObject([{ sourceRole: editor, category: 'notification',
    details: { from: ids[0], to: ids[5], driverId: driver, reason: 'quotaExhausted' } }]);
  expect(await status()).not.toHaveProperty('reasonCode');
  const retry = h.prepare(editor)!;
  expect(retry.config.configDir).toBe(join(h.root, 'last'));
  expect(retry.intent.resume?.vendorSessionId).toBe(opened.intent.round.sessionId);
  expect(retry.intent.messageIds).toEqual(['retry']);
  const { round: { attemptId }, tree } = retry.intent;
  h.commit('test.resume', tx => {
    takeOpen(tx, attemptId, link, { kind: 'tree.challenge', tree, challenge: 'nonce', header: header(attemptId) }, 'build');
    markUnconfirmed(tx, { attemptId, reason: 'missingSession', resumeRefused: {
      location: 'execution.resume.sessionMissing', code: 'NOT_FOUND', retry: 'none', correlationId: attemptId } });
  });
  const fresh = h.prepare(editor)!;
  expect(fresh.intent.resume).toBeUndefined();
  expect(fresh.intent.round.sessionId).not.toBe(opened.intent.round.sessionId);
  expect(h.messages()).toMatchObject([{ details: { newSession: true } }]);
});

it.each(['off', 'throttled', '429', 'billing', 'none'] as const)('keeps the dispatch receipt without switching when %s', async reason => {
  const driver = reason === 'billing' ? 'claude' : 'codex';
  const h = switching(driver);
  if (reason !== 'off') {
    const { accounts } = await h.configure({ action: 'automatic', enabled: true });
    if (reason === 'none') for (const { id } of accounts.slice(1)) await h.configure({ action: 'pause', driverId: 'codex', id, paused: true });
  }
  const { round, status } = await h.start();
  round.failTerminal(reason === 'throttled' ? 'VENDOR_ERROR' : 'ACCOUNT_QUOTA_EXHAUSTED', undefined, undefined, undefined,
    reason === '429' ? { vendorReason: 'HTTP 429 quota exceeded' } : reason === 'billing' ? { quotaConfirmed: false } : {});
  await h.drain();
  expect(await status()).toMatchObject({ state: 'queued', reasonCode: reason === 'throttled' ? 'rateLimited' : 'quotaExhausted' });
  expect(h.messages()).toEqual([]);
  expect(h.prepare(editor)).toBeUndefined();
});

it('waits for every agy turn before moving the shared login and retrying', async () => {
  const h = switching('agy');
  await h.save('B');
  await h.save('A');
  const { accounts } = await h.configure({ action: 'automatic', enabled: true });
  const { round, status } = await h.start();
  const a = loginLock('round', h.root)!, b = loginLock('round', h.root)!;
  h.refresh.mockClear();
  round.failTerminal('ACCOUNT_QUOTA_EXHAUSTED');
  try { expect(await h.drain()).toBe(true); } finally { a(); }
  try {
    expect(await h.drain()).toBe(true);
    expect((await h.native.snapshot()).contents).toContain('"A"');
    expect(await status()).toMatchObject({ reasonCode: 'quotaExhausted' });
  } finally { b(); }
  expect(h.refresh).not.toHaveBeenCalled();
  expect(await h.drain()).toBe(false);
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect((await h.native.snapshot()).contents).toContain('"B"');
  expect(h.messages()).toMatchObject([{ details: { from: accounts[1]!.id, to: accounts[0]!.id } }]);
  expect(h.prepare(editor)?.intent.messageIds).toEqual(['retry']);
});

it('keeps a new manual agy selection when an old process reports exhaustion', async () => {
  const h = switching('agy');
  await h.save('B');
  await h.save('A');
  const { accounts } = await h.configure({ action: 'automatic', enabled: true });
  const { round } = await h.start();
  await h.configure({ action: 'selectAgy', id: accounts[0]!.id });
  round.failTerminal('ACCOUNT_QUOTA_EXHAUSTED', Date.now() + 1);
  await h.drain();
  expect((await h.native.snapshot()).contents).toContain('"B"');
  expect(h.messages()).toEqual([]);
});

it('restarts both failed agy roles on the same replacement without rotating twice', async () => {
  const h = switching('agy');
  await h.save('A');
  await h.save('B');
  await h.save('C');
  const { accounts } = await h.configure({ action: 'automatic', enabled: true });
  const { round } = await h.start();
  await h.selectAgent(reviewer, scopeB, 'agy');
  await h.dispatchLocal({ ...scopeB, messageId: 'review', offeredTo: reviewer, body: '审稿', workspace: shop });
  const other = h.runAndCompleteRound(reviewer, h.prepare(reviewer)!);
  round.failTerminal('ACCOUNT_QUOTA_EXHAUSTED');
  other.failTerminal('ACCOUNT_QUOTA_EXHAUSTED');
  await h.drain();
  expect((await h.native.snapshot()).contents).toContain('"A"');
  expect(h.messages().map(item => item.details)).toMatchObject([editor, reviewer].map(() => ({
    from: accounts[2]!.id, to: accounts[0]!.id,
  })));
  expect(h.prepare(editor)?.intent.messageIds).toEqual(['retry']);
  expect(h.prepare(reviewer)?.intent.messageIds).toEqual(['review']);
});
