import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ledgerId } from '@rawdesk/budget/limits';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import type { PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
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
import { accountStatusRef, readAccountStatus } from '@rawdesk/occupancy/account-status';
import { BUILTIN_RAW_DEFAULT_RESPONSIBILITY, BUILTIN_RAW_DISPLAY_NAME, BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';
import { grantRef } from '@rawdesk/privacy/grant';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { refreshExecutionConfig } from '../../../src/execution/account-config.js';
import { observeDiscoveredLogin, recheckAccountWake, recordDriverAccountState, recordTerminalAccountState } from '../../../src/execution/account-recovery.js';
import { consumeOpenPermit, confirmTree, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { worldPlacement } from '../../../src/execution/placement.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { checkRoleReadiness } from '../../../src/execution/role-readiness.js';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { deliveryRef, prepareMailWake, put, refreshWake, type WakeRequest } from '../../../src/execution/wake.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { mailCommands, mailHandlers } from '../../../src/runtime/mail-routes.js';
import { groups, worldSessions } from '../../../src/runtime/readers.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import type { Start } from '../../../src/runtime/writer-config.js';
import { readWorldView } from '../../../src/runtime/world-views.js';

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
const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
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
  const db = openWorldDatabase({ path: ':memory:', world });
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
    presets,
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
    localAgents: LocalAgent[];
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
      kind: 'node',
      carriesBudget: true,
      carriesCredentials: true,
      workspace: studio,
      roots: rootsA,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true, settingsVersion: 1, settings: { rules: '规则A' }, values: { executionScope: scopeA, roots: rootsA } },
    });
    const rootsB = { preferredRoot: shop, roots: [{ kind: 'folder', workspace: shop }] };
    put(tx, { domain: 'organization.node', id: 'b' }, {
      kind: 'node',
      carriesBudget: true,
      carriesCredentials: true,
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

  const mail = mailHandlers(presets, world);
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
        ...(existing && { mode: 'clear' }),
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
          driverId: 'codex',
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
      failTerminal(code: 'ACCOUNT_QUOTA_EXHAUSTED' | 'ACCOUNT_LOGIN_REQUIRED', atMs = nowMs + 1, src = 'fail/' + round.attemptId) {
        const data: D.RoundTerminal = {
          kind: 'driver.terminal',
          header: header('term/' + round.attemptId + '/' + src),
          target,
          state: 'failed',
          sourceRef: src,
          error: { code, evidenceLevel: 'direct', vendorReason: 'mock ' + code },
        };
        commit('test.failTerminal', tx => {
          ingestInterventionReport(db, tx, budget, link, tree, data, atMs);
          recordTerminalAccountState(tx, data);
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
    engineOptions,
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
    prepare(role: RoleAddress, recheck?: (request: WakeRequest) => void) {
      return prepareRound({ options: engineOptions, world, db, commit, idle: new Map(), prepareWake: prepareMailWake, ...(recheck && { recheck }) }, role);
    },
    recheck(req: WakeRequest, readOfficialStatus: Parameters<typeof recheckAccountWake>[2]['readOfficialStatus']) {
      return recheckAccountWake(db, req, {
        write: fn => commit('test.recheckWrite', fn),
        budget,
        readOfficialStatus,
      });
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

describe('Task-dsp1: role readiness at dispatch and deliveryStatus', () => {
  it('publishes readiness notes on assignments_dispatch and conversation_delivery_status without breaking existing schema markers', async () => {
    const h = setupHarness();
    const { tools: listed } = await h.rpc('tools/list', {});
    const dispatchTool = (listed as Array<{ name: string; description: string }>).find(t => t.name === 'assignments_dispatch')!;
    const statusTool = (listed as Array<{ name: string; description: string }>).find(t => t.name === 'conversation_delivery_status')!;
    const sendTool = (listed as Array<{ name: string; description: string }>).find(t => t.name === 'conversation_send')!;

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

  it('agentUnavailable: reports missing/unavailable installation and suspectedIdentityChange, and auto-starts once repaired', async () => {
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

    // Case B: Bind reviewer (scopeB) to Codex, anchor subject during first wake, then trigger suspectedIdentityChange -> agentUnavailable.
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
      expect(observeDiscoveredLogin(tx, h.root, codexAccount, reviewer, scopeB)).toBe('identityChanged');
    });
    const receipt2 = await h.dispatchLocal({
      ...scopeB,
      messageId: 'msg-unavail-2',
      offeredTo: reviewer,
      body: '身份突变后派单',
      workspace: shop,
    });
    expect(receipt2.result.reasonCode).toBe('agentUnavailable');
    expect(receipt2.result.reason).toBe('这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。');
    expect((await h.deliveryStatus(receipt2.result.assignment.origin.conversationId, reviewer)).messages.find(m => m.message.messageId === 'msg-unavail-2')).toMatchObject({
      reasonCode: 'agentUnavailable',
      reason: '这个岗位选的 Agent 现在用不了，换一个或装好后自动开工。',
    });
    expect(h.prepare(reviewer)).toBeUndefined();
  });

  it('loginRequired: catches both execution.json discovery (pure read-only) and live ACCOUNT_LOGIN_REQUIRED stop, and wakes once after login', async () => {
    const h = setupHarness();
    await h.selectAgent(editor, scopeA, 'codex');

    // Case A: execution.json reports loginRequired while occupancy.accountStatus row does not exist yet.
    h.writeExecutionJson({
      ...h.executionJson,
      localAgents: h.executionJson.localAgents.map(a =>
        a.registration.configRef === 'editor-codex'
          ? {
              ...a,
              state: 'loginRequired',
              authenticated: false,
              observation: { accountRef: 'editor-codex', state: 'loginRequired', sourceRef: 'scan/1', observedAtMs: 100 },
            }
          : a,
      ),
    });

    const bound = h.commit('read.binding', tx => readAccountBinding(tx, editor, scopeA)!);
    const msgDisc = 'msg-login-discovery';
    const discReceipt = await h.dispatchLocal({
      ...scopeA,
      messageId: msgDisc,
      offeredTo: editor,
      body: '未登录时派单',
      workspace: repo,
    });
    const chatLogin = discReceipt.result.assignment.origin.conversationId;
    expect(discReceipt.result.reasonCode).toBe('loginRequired');
    expect(discReceipt.result.reason).toBe('这个岗位的 Agent 还没登录，老板登录后自动开工。');
    expect('retryAtMs' in discReceipt.result).toBe(false);
    expect((await h.deliveryStatus(chatLogin)).messages[0]).toMatchObject({
      message: { messageId: msgDisc },
      state: 'queued',
      reasonCode: 'loginRequired',
      reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
    });
    // Pure read-only check must NOT mutate occupancy.accountStatus during dispatch/deliveryStatus.
    expect(h.row(accountStatusRef(bound.selection.accountRef).domain, accountStatusRef(bound.selection.accountRef).id)).toBeUndefined();
    expect(h.prepare(editor)).toBeUndefined();

    // User logs in via discovery -> status clears and round starts once.
    h.writeExecutionJson({
      ...h.executionJson,
      localAgents: h.executionJson.localAgents.map(a =>
        a.registration.configRef === 'editor-codex'
          ? {
              ...a,
              state: 'available',
              authenticated: true,
              observation: { accountRef: 'editor-codex', state: 'available', sourceRef: 'scan/2', observedAtMs: 200 },
            }
          : a,
      ),
    });
    expect((await h.deliveryStatus(chatLogin)).messages[0]).not.toHaveProperty('reasonCode');
    const wakeA = h.prepare(editor)!;
    expect(wakeA.intent.messageIds).toEqual([msgDisc]);
    const roundA = h.runAndCompleteRound(editor, wakeA);

    // Case B: Live round hits ACCOUNT_LOGIN_REQUIRED -> dispatch & deliveryStatus both show loginRequired, recheck verifies identity before opening.
    roundA.failTerminal('ACCOUNT_LOGIN_REQUIRED', 1000, 'login-stop');
    const msgLive = 'msg-login-live';
    const liveReceipt = await h.dispatchLocal({
      ...scopeA,
      messageId: msgLive,
      offeredTo: editor,
      body: '运行中掉登录后派单',
      workspace: repo,
    });
    expect(liveReceipt.result.reasonCode).toBe('loginRequired');
    expect(liveReceipt.result.reason).toBe('这个岗位的 Agent 还没登录，老板登录后自动开工。');
    expect((await h.deliveryStatus(chatLogin)).messages.find(m => m.message.messageId === msgLive)).toMatchObject({
      reasonCode: 'loginRequired',
      reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
    });

    let recheckReq: WakeRequest | undefined;
    expect(h.prepare(editor, req => { recheckReq = req; })).toBeUndefined();
    expect(recheckReq).toBeDefined();

    // Wrong subject stays blocked; matching original subjectId + resumable recovers loginRequired once.
    const registered = h.commit('read.acct', tx => readRegisteredAccount(tx, bound.selection.accountRef)!.account);
    const wrongSubject = await h.recheck(recheckReq!, async () => ({
      identity: { registration: registered.registration, subjectId: 'other-user', sourceRef: 'verified/wrong' },
      state: { state: 'available', accountRef: bound.selection.accountRef, observedAtMs: 1900, sourceRef: 'relogin/wrong' },
      session: { ...registered.registration, accountRef: bound.selection.accountRef, accountVersion: registered.version, tree: roundA.tree, vendorSessionId: roundA.round.sessionId },
      resumable: true,
    }));
    expect(wrongSubject).toBeUndefined();
    const matched = await h.recheck(recheckReq!, async () => ({
      identity: { registration: registered.registration, subjectId: 'sub-editor', sourceRef: 'verified/relogin' },
      state: { state: 'available', accountRef: bound.selection.accountRef, observedAtMs: 2000, sourceRef: 'relogin/2000' },
      session: { ...registered.registration, accountRef: bound.selection.accountRef, accountVersion: registered.version, tree: roundA.tree, vendorSessionId: roundA.round.sessionId },
      resumable: true,
    }));
    expect(matched?.messageIds).toEqual([msgLive]);
    expect(h.prepare(editor)).toBeUndefined();
  });

  it('quotaExhausted: formats instance local reset time from sameWindow ACCOUNT_QUOTA_EXHAUSTED cooldown, handles exhausted without reset time, and wakes on credits/recovery', async () => {
    const baseNow = new Date(2026, 11, 8, 9, 10, 0).getTime();
    vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const h = setupHarness();
    await h.selectAgent(editor, scopeA, 'codex');

    // Seed initial round to attach quota evidence against it.
    const seedDisp = await h.dispatchLocal({ ...scopeA, messageId: 'seed-q', offeredTo: editor, body: '开局', workspace: repo });
    const chatQuota = seedDisp.result.assignment.origin.conversationId;
    const seedWake = h.prepare(editor)!;
    const round = h.runAndCompleteRound(editor, seedWake, { nowMs: baseNow - 500 });

    // Case 5a: rate_limit_event cooldown with retryAtMs followed by terminal ACCOUNT_QUOTA_EXHAUSTED (sameWindow).
    const retryAtMs = new Date(2026, 11, 8, 15, 5, 0).getTime();
    const expectedMsg = '这个岗位的 Agent 额度用完了，预计 15点5分恢复，恢复后自动开工。';
    round.driverState({ state: 'cooldown', retryAtMs, observedAtMs: baseNow - 100, sourceRef: 'claude-limit-win' });
    round.failTerminal('ACCOUNT_QUOTA_EXHAUSTED', baseNow - 50, 'term-quota-1');

    const msgTimed = 'msg-quota-timed';
    const rTimed = await h.dispatchLocal({ ...scopeA, messageId: msgTimed, offeredTo: editor, body: '限额等待', workspace: repo });
    expect(rTimed.result).toMatchObject({ reasonCode: 'quotaExhausted', reason: expectedMsg, retryAtMs });
    expect((await h.deliveryStatus(chatQuota)).messages.find(m => m.message.messageId === msgTimed)).toMatchObject({
      state: 'queued',
      reasonCode: 'quotaExhausted',
      reason: expectedMsg,
      retryAtMs,
    });
    expect(h.prepare(editor)).toBeUndefined();

    // Advance past retryAtMs before official probe clears status: still quotaExhausted without future retryAtMs.
    vi.spyOn(Date, 'now').mockReturnValue(retryAtMs);
    const statusAfterExpiry = await h.deliveryStatus(chatQuota);
    const expiredEntry = statusAfterExpiry.messages.find(m => m.message.messageId === msgTimed)!;
    expect(expiredEntry.reasonCode).toBe('quotaExhausted');
    expect(expiredEntry.reason).toBe('这个岗位的 Agent 额度用完了，恢复后自动开工。');
    expect('retryAtMs' in expiredEntry).toBe(false);

    // Clear cooldown via official probe -> queued timed letter opens once.
    const accountRef = seedWake.config.accountRef;
    const registered = h.commit('read.acct', tx => readRegisteredAccount(tx, accountRef)!.account);
    let recheckReq: WakeRequest | undefined;
    expect(h.prepare(editor, req => { recheckReq = req; })).toBeUndefined();
    expect(recheckReq).toBeDefined();
    const probed = await h.recheck(recheckReq!, async () => ({
      identity: { registration: registered.registration, subjectId: 'sub-editor', sourceRef: 'verified/editor' },
      state: { state: 'available', accountRef, observedAtMs: retryAtMs, sourceRef: 'reset/ok' },
      session: { ...registered.registration, accountRef, accountVersion: registered.version, tree: round.tree, vendorSessionId: round.round.sessionId },
      resumable: true,
    }));
    expect(probed?.messageIds).toEqual([msgTimed]);
    const resumedRound = h.runAndCompleteRound(editor, { ...probed!, config: seedWake.config }, { nowMs: retryAtMs + 10 });
    resumedRound.complete();

    // Case 5b: exhausted without retryAtMs + ordinaryUsageAllowed: false -> no reset time, then enabling credits auto-wakes.
    const nextNow = retryAtMs + 100;
    vi.spyOn(Date, 'now').mockReturnValue(nextNow);
    h.commit('test.exhaustedNoTime', tx => {
      put(tx, accountStatusRef(accountRef), {
        accountRef,
        state: 'exhausted',
        ordinaryUsageAllowed: false,
        sourceRef: 'codex-no-reset-time',
        observedAtMs: nextNow,
      });
    });
    const msgNoTime = 'msg-quota-notime';
    const rNoTime = await h.dispatchLocal({ ...scopeA, messageId: msgNoTime, offeredTo: editor, body: '无恢复时间额度耗尽', workspace: repo });
    expect(rNoTime.result.reasonCode).toBe('quotaExhausted');
    expect(rNoTime.result.reason).toBe('这个岗位的 Agent 额度用完了，恢复后自动开工。');
    expect('retryAtMs' in rNoTime.result).toBe(false);
    expect((await h.deliveryStatus(chatQuota)).messages.find(m => m.message.messageId === msgNoTime)).toMatchObject({
      state: 'queued',
      reasonCode: 'quotaExhausted',
      reason: '这个岗位的 Agent 额度用完了，恢复后自动开工。',
    });
    expect(h.prepare(editor)).toBeUndefined();

    // Enabling accountCredits unlocks ordinaryUsageAllowed: false immediately without touching accountStatus.
    const creditScope = { kind: 'accountCredits', scopeId: accountRef } as const;
    h.commit('test.enableCredits', tx => {
      put(tx, { domain: 'budget.limit', id: ledgerId(creditScope) }, { scope: creditScope, limit: 1000, creditsEnabled: true });
    });
    expect((await h.deliveryStatus(chatQuota)).messages.find(m => m.message.messageId === msgNoTime)).not.toHaveProperty('reasonCode');
    const creditsWake = h.prepare(editor)!;
    expect(creditsWake.intent.messageIds).toEqual([msgNoTime]);
  });

  it('rateLimited: distinguishes plain 429 cooldown WITH retryAtMs from sameWindow quotaExhausted, keeps wait past expiry until probe clears', async () => {
    const baseNow = 1_765_200_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const h = setupHarness();
    await h.selectAgent(editor, scopeA, 'codex');

    // Run and finish a clean completed round first, then inject a plain 429 cooldown WITH retryAtMs.
    const seedDisp = await h.dispatchLocal({ ...scopeA, messageId: 'seed-r', offeredTo: editor, body: '开局', workspace: repo });
    const chatRate = seedDisp.result.assignment.origin.conversationId;
    const seedWake = h.prepare(editor)!;
    const r0 = h.runAndCompleteRound(editor, seedWake, { nowMs: baseNow - 200 });
    r0.complete();

    const retryAtMs = baseNow + 60_000;
    r0.driverState({ state: 'cooldown', retryAtMs, observedAtMs: baseNow - 10, sourceRef: 'http-429-with-retry' });
    // Sanity check: both accountStop and accountWindow exist with matching sourceRef, yet terminal is completed (not ACCOUNT_QUOTA_EXHAUSTED).
    const accountRef = seedWake.config.accountRef;
    expect(h.row('execution.accountStop', accountRef)?.value).toMatchObject({ sourceRef: 'http-429-with-retry', attemptId: r0.round.attemptId });
    expect(h.row('execution.accountWindow', r0.round.attemptId)?.value).toMatchObject({ sourceRef: 'http-429-with-retry', retryAtMs });

    const msgRateTimed = 'msg-rate-timed';
    const rRate = await h.dispatchLocal({ ...scopeA, messageId: msgRateTimed, offeredTo: editor, body: '限流测试', workspace: repo });
    expect(rRate.result.reasonCode).toBe('rateLimited');
    expect(rRate.result.reason).toBe('这个岗位的 Agent 暂时被限流，稍后自动重试。');
    expect('retryAtMs' in rRate.result).toBe(false);
    const sRate = await h.deliveryStatus(chatRate);
    expect(sRate.messages.find(m => m.message.messageId === msgRateTimed)).toMatchObject({
      state: 'queued',
      reasonCode: 'rateLimited',
      reason: '这个岗位的 Agent 暂时被限流，稍后自动重试。',
    });
    expect('retryAtMs' in sRate.messages.find(m => m.message.messageId === msgRateTimed)!).toBe(false);
    expect(h.prepare(editor)).toBeUndefined();

    // Advance past retryAtMs: checkRoleReadiness & admitLocalRound stay rateLimited until recheck clears cooldown.
    vi.spyOn(Date, 'now').mockReturnValue(retryAtMs + 1);
    expect((await h.deliveryStatus(chatRate)).messages.find(m => m.message.messageId === msgRateTimed)?.reasonCode).toBe('rateLimited');
    let recheckReq: WakeRequest | undefined;
    expect(h.prepare(editor, req => { recheckReq = req; })).toBeUndefined();
    expect(recheckReq).toBeDefined();

    // Also confirm cooldown WITHOUT retryAtMs returns exact same rateLimited receipt while recheck stays cleared when probed.
    const registered = h.commit('read.acct', tx => readRegisteredAccount(tx, accountRef)!.account);
    const woken = await h.recheck(recheckReq!, async () => ({
      identity: { registration: registered.registration, subjectId: 'sub-editor', sourceRef: 'verified/editor' },
      state: { state: 'available', accountRef, observedAtMs: retryAtMs + 1, sourceRef: 'probe/ok' },
      session: { ...registered.registration, accountRef, accountVersion: registered.version, tree: r0.tree, vendorSessionId: r0.round.sessionId },
      resumable: true,
    }));
    expect(woken?.messageIds).toEqual([msgRateTimed]);
    expect(h.prepare(editor)).toBeUndefined();

    h.commit('test.cooldownNoTime', tx => {
      put(tx, accountStatusRef(accountRef), { accountRef, state: 'cooldown', sourceRef: '429-no-time', observedAtMs: retryAtMs + 10 });
    });
    const rRateNoTime = await h.dispatchLocal({ ...scopeA, conversationId: 'chat-rate', messageId: 'msg-rate-notime', offeredTo: editor, body: '无时间限流', workspace: repo });
    expect(rRateNoTime.result.reasonCode).toBe('rateLimited');
    expect(rRateNoTime.result.reason).toBe('这个岗位的 Agent 暂时被限流，稍后自动重试。');
    expect('retryAtMs' in rRateNoTime.result).toBe(false);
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

    // Multi-scope parity on the same role / same conversation:
    // 1) editor bound in home scopeA (ready), unbound in scopeB -> home fallback makes scopeB ready too.
    await h.selectAgent(editor, scopeA, 'codex');
    const fallbackScopeB = await h.dispatchLocal({
      ...scopeB,
      messageId: 'm-scope-b-fallback',
      offeredTo: editor,
      body: '业务B借用主配置任务',
      workspace: shop,
    });
    expect('reasonCode' in fallbackScopeB.result).toBe(false);

    // 2) Explicitly bind editor in scopeB to an unlogged agy installation while scopeA stays Codex ready:
    // same role + same conversation reflects each message's own ExecutionScope!
    h.writeExecutionJson({
      ...h.executionJson,
      accounts: { ...h.executionJson.accounts, 'editor-b-agy': h.editorAgyProfile },
      localAgents: [
        ...h.executionJson.localAgents,
        {
          name: 'Agy B',
          executable: h.editorAgyProfile.executable,
          configDir: h.editorAgyProfile.configDir,
          state: 'loginRequired',
          authenticated: false,
          registration: { execution: host, driverId: 'agy', authMode: 'subscription', configRef: 'editor-b-agy' },
          observation: { accountRef: 'editor-b-agy', state: 'loginRequired', sourceRef: 'scan/b', observedAtMs: 10 },
        },
      ],
    });
    const bAccount = h.commit('test.bindB', tx => {
      const regB = registerAccount(tx, { execution: host, driverId: 'agy', authMode: 'subscription', configRef: 'editor-b-agy' });
      tx.apply(regB.changes);
      tx.apply(accountBindingChange({
        role: editor,
        scope: scopeB,
        occupancyGeneration: 0,
        version: 1,
        selection: { accountRef: regB.result.accountRef, driverId: 'agy' },
      }));
      return regB.result;
    });
    expect(bAccount.accountRef).toBeDefined();

    const readyScopeA = await h.dispatchLocal({
      ...scopeA,
      messageId: 'm-scope-a',
      offeredTo: editor,
      body: '业务A任务',
      workspace: repo,
    });
    const unreadyScopeB = await h.dispatchLocal({
      ...scopeB,
      messageId: 'm-scope-b',
      offeredTo: editor,
      body: '业务B任务',
      workspace: shop,
    });
    expect('reasonCode' in readyScopeA.result).toBe(false);
    expect(unreadyScopeB.result.reasonCode).toBe('loginRequired');
    expect(unreadyScopeB.result.reason).toBe('这个岗位的 Agent 还没登录，老板登录后自动开工。');

    const status = await h.deliveryStatus(readyScopeA.result.assignment.origin.conversationId);
    const msgA = status.messages.find(m => m.message.messageId === 'm-scope-a')!;
    const msgB = status.messages.find(m => m.message.messageId === 'm-scope-b')!;
    expect(msgA.state).toBe('queued');
    expect('reasonCode' in msgA).toBe(false);
    expect(msgB).toMatchObject({
      state: 'queued',
      reasonCode: 'loginRequired',
      reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
    });

    // Also verify reviewer (home = scopeB, unbound) gets notConnected on its own home scope while editor stays ready in scopeA.
    const unreadyReviewer = await h.dispatchLocal({
      ...scopeB,
      messageId: 'm-reviewer-b',
      offeredTo: reviewer,
      body: '审稿B任务',
      workspace: shop,
    });
    expect(unreadyReviewer.result.reasonCode).toBe('notConnected');
    expect(unreadyReviewer.result.reason).toBe('这个岗位没连 Agent，连上后自动开工。');
  });
});
