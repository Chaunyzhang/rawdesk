import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import { requestApprovalHandler, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import { execute } from '@rawdesk/command-runtime/execute';
import { registerSessionToken } from '@rawdesk/command-runtime/session-caller';
import type { Receipt, RoleAddress } from '@rawdesk/contracts/base';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import type { Occupant } from '@rawdesk/occupancy/attempt';
import { summaryTitle } from '@rawdesk/occupancy/handoff-input';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { listedModelTable, resolveProfileCapacity } from '../../src/execution/agent-models.js';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { handoffPrompt } from '../../src/execution/handoff-material.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { prepareMailWake } from '../../src/execution/wake.js';
import { createSessionTools } from '../../src/mcp/server.js';
import { controls, maxControlIdBytes } from '../../src/runtime/owner-control.js';
import { groups, readTools, sessionReadContext, worldReaders } from '../../src/runtime/readers.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { business, editor, fixture, host, owner, studio, world } from '../support/world.js';

vi.mock('../../src/execution/broker.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/execution/broker.js')>()),
  broker: async () => ({}),
  holder: async () => {},
}));

function productionToolsJson(f: ReturnType<typeof fixture>, root: string) {
  const read = snapshotReader(f.db);
  const context = sessionReadContext(world, async query => read(query));
  const options = { instance: host, launch: 'tools-probe', buildId: 'b',
    build: { buildId: 'b', version: '0.1.0', platform: process.platform, arch: process.arch }, previous: [],
    endpoint: { instanceId: host.instanceId, instanceRoot: root } } as unknown as Parameters<typeof worldReaders>[0];
  const control = controls(options, new SharedArrayBuffer(4 + maxControlIdBytes + 64));
  const readers = worldReaders(options, control, {
    finalReader: () => ({
      async request(q: Parameters<typeof readWorldView>[2]) {
        f.db.exec('BEGIN');
        try {
          return readWorldView(f.db, {
            world,
            readRow: ref => {
              const row = f.db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
              return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
            },
          }, q);
        } finally { f.db.exec('ROLLBACK'); }
      },
      async close() {},
    }),
    worldReader: () => { throw new Error('unused'); },
    async closeFinalReaders() { return []; },
  } as unknown as Parameters<typeof worldReaders>[2]);
  const writeMap = new Map<string, () => Promise<Record<string, never>>>();
  for (const group of groups) {
    for (const [method, def] of Object.entries(group.operations)) {
      if (def.kind === 'command') writeMap.set(method, async () => ({}));
    }
  }
  return JSON.stringify(createSessionTools(groups, new Map([...readTools(readers, context), ...writeMap])).tools);
}

async function setupPublished() {
  const root = mkdtempSync(join(tmpdir(), 'rd-profile-handoff-'));
  const f = fixture();
  const bc = new BroadcastChannel(root);
  onTestFinished(() => {
    bc.close();
    f.db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const claudeReg = { execution: host, driverId: 'claude', configRef: 'claude-local', authMode: 'subscription' as const };
  const codexReg = { execution: host, driverId: 'codex', configRef: 'codex-local', authMode: 'subscription' as const };
  const agyReg = { execution: host, driverId: 'agy', configRef: 'agy-local', authMode: 'subscription' as const };
  const claudeCapacities = {
    'claude-opus-5-5': { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    opus: { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    'claude-sonnet-5-5': { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    sonnet: { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    'claude-opus-4-6': { contextTokens: 200_000, outputReserveTokens: 64_000, estimateMarginTokens: 4_000 },
    'claude-sonnet-4-6': { contextTokens: 200_000, outputReserveTokens: 32_000, estimateMarginTokens: 4_000 },
  };
  const writePublished = (claudeModel = 'official-default') => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'agent-models.json'), JSON.stringify({
      entries: {
        'claude-local': {
          driverId: 'claude', executable: '/bin/claude', configDir: join(root, '.claude'), driverVersion: '0.3.316',
          table: {
            state: 'listed',
            observedAtMs: 100,
            sourceRef: 'claude/initialize/test',
            models: [
              { model: 'claude-opus-5-5', aliases: ['opus'], efforts: ['low', 'high'], isDefault: true },
              { model: 'claude-sonnet-5-5', aliases: ['sonnet'], efforts: ['low', 'high'] },
              { model: 'claude-opus-4-6', efforts: [] },
              { model: 'claude-sonnet-4-6', efforts: [] },
              { model: 'claude-unverified-future', efforts: [] },
            ],
          },
        },
        'codex-local': {
          driverId: 'codex', executable: '/bin/codex', configDir: join(root, '.codex'), driverVersion: '0.1.0',
          table: { state: 'unavailable', reason: 'loginRequired' },
        },
      },
    }));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({
      accounts: {
        'claude-local': {
          discovered: true, driverId: 'claude', authMode: 'subscription', configDir: join(root, '.claude'),
          executable: '/bin/claude', executableVersion: '2.1.316', driverVersion: '0.3.316',
          model: claudeModel, currency: 'USD', estimatedMicros: 5, estimateSource: 'test', windows: [],
          contextCapacity: { model: 'sonnet', ...claudeCapacities.sonnet },
          contextCapacities: claudeCapacities,
        },
        'codex-local': {
          discovered: true, driverId: 'codex', authMode: 'subscription', configDir: join(root, '.codex'),
          executable: '/bin/codex', executableVersion: '0.171.0', driverVersion: '0.1.0',
          model: 'official-default', currency: 'USD', estimatedMicros: 5, estimateSource: 'test', windows: [],
        },
        'agy-local': {
          discovered: true, driverId: 'agy', authMode: 'subscription', configDir: join(root, '.agy'), sharedRoot: join(root, '.agy'),
          executable: '/bin/agy', executableVersion: '1.5.27', driverVersion: '0.1.0',
          model: 'official-default', currency: 'USD', estimatedMicros: 5, estimateSource: 'test', windows: [],
        },
      },
      localAgents: [
        { name: 'Claude Code', executable: '/bin/claude', configDir: join(root, '.claude'), state: 'available',
          version: '2.1.316', driverVersion: '0.3.316', authenticated: true, registration: claudeReg },
        { name: 'Codex', executable: '/bin/codex', configDir: join(root, '.codex'), state: 'loginRequired',
          version: '0.171.0', driverVersion: '0.1.0', authenticated: false, registration: codexReg },
        { name: 'Antigravity', executable: '/bin/agy', configDir: join(root, '.agy'), state: 'unknown',
          version: '1.5.27', driverVersion: '0.1.0', registration: agyReg },
      ],
    }));
    refreshExecutionConfig(root);
  };
  writePublished('sonnet');

  const serializedTools = productionToolsJson(f, root);
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  const clock = { now: 1_000_000 };
  const options = { instance: host, launch: 'e', buildId: 'b', endpoint: { instanceRoot: root, instanceId: host.instanceId } };
  const placement = worldPlacement({
    db: f.db, writer, commit, options: options as never, committed: bc, schedule() {}, profilesChanged() {},
    closeWorker: f.assignments['occupancy.close'], liveControls: new Map(), idle: new Map(),
    toolDescriptions: () => serializedTools, now: () => clock.now,
  });
  const worker = placementExecution(f.db, writer, commit, {
    closeWorker: f.assignments['occupancy.close'],
    resolveTarget: () => undefined,
    canReadArtifact: () => true,
  }, async () => {});

  const { claudeAcc, codexAcc } = commit('register', tx => {
    const c = registerAccount(tx, claudeReg);
    tx.apply(c.changes);
    const x = registerAccount(tx, codexReg);
    tx.apply(x.changes);
    return { claudeAcc: c.result.accountRef, codexAcc: x.result.accountRef };
  });

  const run = (method: string, target: RoleAddress, params: Record<string, unknown>, commandId: string = randomUUID(), version?: number) =>
    placement.handlers.get(method)!({ method, commandId, protocolMajor: 1, target, params,
      ...(version !== undefined && { expectedVersion: version }) }, owner);
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  return { root, f, clock, placement, worker, commit, writer, serializedTools, claudeAcc, codexAcc, run, row, options };
}

function establishRound(s: Awaited<ReturnType<typeof setupPublished>>, body = 'remember 青柠', replyText = 'noted', finish = true) {
  s.f.post(business('a'), 'mail-' + randomUUID(), studio, editor);
  const opened = s.f.write(tx => {
    const seat = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
    const round = { role: editor, sessionId: seat.sessionId!, occupancyGeneration: seat.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    const tree = { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 };
    prepareMailWake(s.f.db, tx, s.f.budget, {
      round, tree, workspace: studio, credentialRefs: [],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 5, windows: [],
        basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } },
    })!;
    const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'e', connectionGeneration: 1 };
    const link = { local: host, peer: host, ...header };
    const frame = takeOpen(tx, round.attemptId, link, { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'b')!;
    consumeOpenPermit(tx, s.f.budget, frame.permit);
    confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce', bootId: 'boot',
      executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    const target = { round, vendorSessionId: 'vendor-' + round.sessionId, vendorConnectionGeneration: 1 };
    ingestInterventionReport(s.f.db, tx, s.f.budget, link, tree, { kind: 'driver.roundOpenedV2', openRequestId: frame.header.requestId,
      header: { ...frame.header, sender: host, receiver: host, requestId: randomUUID() },
      target, sourceRef: 'open/' + round.attemptId,
      session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
      workspaceIdentity: { workspace: studio, fileId: studio.relativePath, volumeId: 'volume' },
      runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
        actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg' },
      actualModel: frame.permit.binding.model } as Parameters<typeof ingestInterventionReport>[5]);
    if (finish) {
      ingestInterventionReport(s.f.db, tx, s.f.budget, link, tree, { kind: 'driver.terminal', target,
        header: { ...frame.header, sender: host, receiver: host, requestId: randomUUID() },
        sourceRef: 'end/' + round.attemptId, state: 'completed', finalText: replyText });
    }
    return { round, tree, link, frame, target, body };
  });
  return opened;
}

it('resolves officialDefaultModel capacity from agent-models without fabricating Codex/agy capacities', async () => {
  const s = await setupPublished();
  const table = listedModelTable(s.root, host, s.row('occupancy.account', s.claudeAcc) as unknown as Parameters<typeof listedModelTable>[2]);
  const baseProfile = {
    model: 'claude-sonnet-5-5',
    contextCapacity: { model: 'sonnet', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    contextCapacities: {
      'claude-opus-5-5': { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
      'claude-sonnet-5-5': { contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
    },
  };
  expect(resolveProfileCapacity({ ...baseProfile, model: 'official-default', officialDefaultModel: true }, table)).toEqual({
    targetModel: 'claude-opus-5-5',
    capacity: { model: 'claude-opus-5-5', contextTokens: 1_000_000, outputReserveTokens: 128_000, estimateMarginTokens: 10_000 },
  });
  expect(resolveProfileCapacity({ ...baseProfile, model: 'claude-unverified-future' }, table)).toEqual({
    targetModel: 'claude-unverified-future',
    capacity: undefined,
  });
  expect(resolveProfileCapacity({ model: 'official-default', officialDefaultModel: true }, undefined)).toEqual({
    targetModel: undefined,
    capacity: undefined,
  });
});

it('completes Claude model-switch carry and summary via real profile publication + 91 tools, revoking old tokens and approvals', async () => {
  const s = await setupPublished();
  expect(await s.run('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef: s.claudeAcc } })).toMatchObject({ status: 'applied' });
  establishRound(s, 'remember 青柠', 'noted', true);
  const liveRound = establishRound(s, 'pending-approval', '', false);

  // Seed a live session token and pending managed approval on generation 1.
  const gen1Token = { ...business('a'), role: editor, execution: host, occupancyGeneration: 1,
    sessionId: liveRound.round.sessionId, tree: liveRound.tree, tokenDigest: 'tok-' + randomUUID(), revoked: false };
  const actionId = randomUUID();
  const actionTarget = { kind: 'pullRequestMerge', pullRequest: { repository: 'repo', number: 4 },
    targetBranch: 'main', headSha: 'a'.repeat(40), strategy: 'squash' } as const;
  const sourceId = JSON.stringify([liveRound.round.attemptId, 'action', 'tool', 'tool-1']);
  const reportHeader = { ...liveRound.frame.header, requestId: 'tool-cmd' };
  const approvalAction: LiveManagedAction = {
    binding: { ...business('a'), actionId, operation: 'git.merge', target: actionTarget, execution: host,
      originalAction: { ...business('a'), sourceId, originalRef: 'tool', commandId: 'tool-cmd', causeId: 'start',
        holder: host, round: liveRound.round, settingsVersion: liveRound.frame.permit.binding.settingsVersion },
      mailbox: { role: editor, conversationId: 'owner/editor', messageId: 'approval-opening' },
      parameterDigest: 'b'.repeat(64),
      request: { kind: 'vendor', target: liveRound.target, toolCallId: 'tool-1', vendorRequestId: 'vreq-1' }, expiresAtMs: 2_000_000 },
    parameters: { strategy: 'squash' }, coverage: [],
  };
  const approvedCard = requestApprovalHandler((_tx, id) => id === actionId ? approvalAction : undefined, () => 1000);
  s.f.write(tx => {
    tx.apply(registerSessionToken(gen1Token, gen1Token.tokenDigest));
    ingestInterventionReport(s.f.db, tx, s.f.budget, { local: host, peer: host, ...reportHeader }, liveRound.tree, {
      kind: 'driver.approvalPending', header: reportHeader, target: liveRound.target, sourceRef: 'tool', toolCallId: 'tool-1',
      vendorRequestId: 'vreq-1', parameterDigest: 'b'.repeat(64),
    }, 700);
  });
  const req = execute(s.writer, { protocolMajor: 1, commandId: 'app-req', method: 'approvals.request', target: world,
    params: { actionId, target: actionTarget, operation: 'git.merge', parameters: approvalAction.parameters } }, owner, approvedCard);
  expect(req, JSON.stringify(req)).toMatchObject({ status: 'applied' });

  // Switch Claude sonnet -> opus with carry (no fake capacity injected anywhere).
  const carryRes = await s.run('occupancy.replace', editor, {
    occupancyGeneration: 1, mode: 'carry', selection: { accountRef: s.claudeAcc, model: 'opus' },
  }, 'carry-cmd');
  expect(carryRes).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  const carryId = (carryRes as { actionId: string }).actionId;
  const carryInput = s.row('occupancy.handoffInput', carryId)!.input as Parameters<typeof handoffPrompt>[0] & {
    measurement: { version: string };
  };
  expect(carryInput.mode).toBe('carry');
  expect(carryInput.measurement.version).toBe('claude-2.1.316-opus-5-5-v1');
  expect(handoffPrompt(carryInput)).toContain('noted');

  // Generation 1 token & managed approval must be revoked on replacement.
  expect(s.row('session.token', gen1Token.tokenDigest)).toMatchObject({ revoked: true });
  expect(s.row('approvals.approval', approvalIdFor(actionId))?.state).not.toBe('pending');

  // Switch Claude opus -> official-default (model: null) with summary via calibrated 91 tools.
  const sumReq = await s.run('occupancy.replace', editor, {
    occupancyGeneration: 2, mode: 'summary', selection: { accountRef: s.claudeAcc, model: null },
  }, 'sum-cmd') as Receipt & { actionId: string };
  expect(sumReq).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const summaryRow = s.row('occupancy.summary', editor.roleId) as { capacity: { unit: string }; prompt: string };
  expect(summaryRow.capacity.unit).toBe('claude-2.1.316-opus-5-5-v1');
  expect(summaryRow.prompt).toContain('不能超过 ');

  // Write the summary in generation 2's session and advance.
  s.f.write(tx => {
    const seat = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
    const round = { role: editor, sessionId: seat.sessionId!, occupancyGeneration: 2, attemptId: randomUUID(), roundId: randomUUID() };
    const tree = { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 };
    prepareMailWake(s.f.db, tx, s.f.budget, {
      round, tree, workspace: studio, credentialRefs: [],
      summary: { handoffId: sumReq.actionId, nowMs: s.clock.now },
      resume: { vendorSessionId: 'vendor-' + seat.sessionId, generation: 2 },
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 5, windows: [],
        basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } },
    });
    const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'e', connectionGeneration: 1 };
    const link = { local: host, peer: host, ...header };
    const frame = takeOpen(tx, round.attemptId, link, { header, kind: 'tree.challenge', challenge: 'n', tree }, 'b')!;
    consumeOpenPermit(tx, s.f.budget, frame.permit);
    confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'n', bootId: 'boot',
      executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    const target = { round, vendorSessionId: 'vendor-' + seat.sessionId, vendorConnectionGeneration: 2 };
    ingestInterventionReport(s.f.db, tx, s.f.budget, link, tree, { kind: 'driver.roundOpenedV2', openRequestId: frame.header.requestId,
      header: { ...frame.header, sender: host, receiver: host, requestId: randomUUID() },
      target, sourceRef: 'sum-open',
      session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
      workspaceIdentity: { workspace: studio, fileId: studio.relativePath, volumeId: 'volume' },
      runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
        actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg' },
      actualModel: frame.permit.binding.model } as Parameters<typeof ingestInterventionReport>[5]);
    ingestInterventionReport(s.f.db, tx, s.f.budget, link, tree, { kind: 'driver.terminal', target,
      header: { ...frame.header, sender: host, receiver: host, requestId: randomUUID() },
      sourceRef: 'sum-end', state: 'completed', finalText: '总结：已完成青柠核对' });
  });
  s.placement.recover(s.clock.now);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  expect(s.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 3 });
  const sumInput = s.row('occupancy.handoffInput', sumReq.actionId)!.input as Parameters<typeof handoffPrompt>[0];
  expect(handoffPrompt(sumInput)).toContain(summaryTitle + '总结：已完成青柠核对');

  // Calibrated 200k Claude Sonnet 4.6 still leaves room with 91 real tools for both carry and summary.
  const s200Carry = await s.run('occupancy.replace', editor, {
    occupancyGeneration: 3, mode: 'carry', selection: { accountRef: s.claudeAcc, model: 'claude-sonnet-4-6' },
  }, 'carry-200k');
  expect(s200Carry).toMatchObject({ status: 'applied', result: { occupancyGeneration: 4 } });
  const s200Sum = await s.run('occupancy.replace', editor, {
    occupancyGeneration: 4, mode: 'summary', selection: { accountRef: s.claudeAcc, model: 'claude-sonnet-4-6' },
  }, 'sum-200k');
  expect(s200Sum).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
});

it('rejects summary before acceptance without pausing dispatch when capacity is unknown or too tight, while clear succeeds and pause state holds', async () => {
  const s = await setupPublished();
  expect(await s.run('occupancy.start', editor, { occupancyGeneration: 0, selection: { accountRef: s.claudeAcc } })).toMatchObject({ status: 'applied' });

  // 1. Codex capacity unknown -> summary fails before acceptance; dispatch stays unpaused.
  const codexSummary = await s.run('occupancy.replace', editor, {
    occupancyGeneration: 1, mode: 'summary', selection: { accountRef: s.codexAcc },
  }, 'sum-codex');
  expect(codexSummary).toMatchObject({
    status: 'failed',
    error: { code: 'PROTOCOL_UNSUPPORTED', location: 'handoff.summary.capacityUnknown', retry: 'correctInput' },
  });
  expect(codexSummary).not.toHaveProperty('actionId');
  expect(s.row('occupancy.summary', editor.roleId)).toBeUndefined();
  expect((s.row('occupancy.dispatch', editor.roleId) as { paused?: boolean } | undefined)?.paused ?? false).toBe(false);

  // 2. Unverified future Claude model -> summary fails before acceptance via selectAgent too; dispatch stays unpaused.
  const unverifiedSummary = await s.run('occupancy.selectAgent', editor, {
    agent: { driverId: 'claude', execution: host }, scope: business('a'), occupancyGeneration: 1,
    mode: 'summary', model: 'claude-unverified-future',
  }, 'sum-future', 1);
  expect(unverifiedSummary).toMatchObject({
    status: 'failed',
    error: { code: 'PROTOCOL_UNSUPPORTED', location: 'handoff.summary.capacityUnknown', retry: 'correctInput' },
  });
  expect((s.row('occupancy.dispatch', editor.roleId) as { paused?: boolean } | undefined)?.paused ?? false).toBe(false);

  // 3. Claude Opus 4.6 (200k window, 64k output reserve) leaves no summary room with 91 tools -> inputTooLarge before acceptance!
  const opus46Summary = await s.run('occupancy.replace', editor, {
    occupancyGeneration: 1, mode: 'summary', selection: { accountRef: s.claudeAcc, model: 'claude-opus-4-6' },
  }, 'sum-opus46');
  expect(opus46Summary).toMatchObject({
    status: 'failed',
    error: { code: 'INVALID_ARGUMENT', location: 'handoff.summary.inputTooLarge', retry: 'correctInput' },
  });
  expect(opus46Summary).not.toHaveProperty('actionId');
  expect(s.row('occupancy.summary', editor.roleId)).toBeUndefined();
  expect((s.row('occupancy.dispatch', editor.roleId) as { paused?: boolean } | undefined)?.paused ?? false).toBe(false);

  // 4. Pause/resume dispatch remains intact, and clear handoff still works even to uncalibrated Codex.
  expect(execute(s.writer, { protocolMajor: 1, commandId: 'pause', method: 'occupancy.pause', target: editor, expectedVersion: 0, params: {} },
    owner, s.f.assignments['occupancy.pause']).status).toBe('applied');
  expect(s.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused: true, version: 1 });
  expect(await s.run('occupancy.replace', editor, {
    occupancyGeneration: 1, mode: 'clear', selection: { accountRef: s.codexAcc },
  }, 'clear-codex')).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  expect(s.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused: true, version: 1 });
  expect(execute(s.writer, { protocolMajor: 1, commandId: 'resume', method: 'occupancy.resume', target: editor, expectedVersion: 1, params: {} },
    owner, s.f.assignments['occupancy.resume']).status).toBe('applied');
  expect(s.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused: false, version: 2 });
});
