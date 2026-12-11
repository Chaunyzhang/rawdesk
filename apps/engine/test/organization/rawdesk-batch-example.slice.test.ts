import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { assignmentHandlers, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { executeApprovalOwnerChange, readApprovalCard, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, issueSessionToken, revokeSessionTokens, sessionDigest, type sessionCaller } from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout,
  type CreateWorldRequest,
  type InstanceAddress,
  type WireCommandEnvelope,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import { operations as baseOperations } from '@rawdesk/contracts/base/operations';
import { getValidator as getBaseValidator } from '@rawdesk/contracts/base/validate';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { listenLocal, localFailure, socketDirectory } from '@rawdesk/device-transport/local';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { installManagedTools } from '@rawdesk/system-integrations/git/managed-tools';
import { submitApprovalReport } from '../../src/execution/approval-request.js';
import { put } from '../../src/execution/wake.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { callCli, createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { cliMethods, cliWire, groups, worldSessions } from '../../src/runtime/readers.js';
import { publicGroups, validateEngineRequest } from '../../src/runtime/operation-groups.js';
import { readWorldView } from '../../src/runtime/world-views.js';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* cleanup */ }
  }
});

async function runShell(command: string, env: NodeJS.ProcessEnv, cwd = repoRoot) {
  try {
    const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', command], { cwd, env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

async function setupLiveEngineEnv() {
  if (!existsSync(cliEntry)) throw new Error(`Missing ${cliEntry}. Run pnpm build first.`);
  const tempRoot = mkdtempSync(join(tmpdir(), 'rd-batch-slice-'));
  cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }));

  const tempHome = join(tempRoot, 'home');
  const instance: InstanceAddress = { deviceId: 'mac-batch', instanceId: 'i-batch' };
  const launch = 'eng-batch';
  const endpoint = { instanceId: instance.instanceId, instanceRoot: platformLayout().instanceRoot(tempHome, instance.instanceId, tempHome) };
  mkdirSync(endpoint.instanceRoot, { recursive: true });
  writeFileSync(join(endpoint.instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const sockDir = socketDirectory(endpoint);
  cleanups.push(() => rmSync(sockDir, { recursive: true, force: true }));

  const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
  const office: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office-b', relativePath: '.' };
  const nodeRoot: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'node-b', relativePath: '.' };
  const roleRoot: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'node-b', relativePath: 'seat' };

  const createReq: CreateWorldRequest = {
    protocolMajor: 1,
    commandId: 'batch-create',
    method: 'organization.create',
    target: instance,
    params: { workspace: office },
  };
  const world = worldAddressFor(createReq, owner);
  const db = openWorldDatabase({ path: ':memory:', world });
  cleanups.push(() => db.close());
  const writer = worldTransactions(db, world, checkSessionWrite);
  const mail = mailHandlers(world, endpoint.instanceRoot);
  const mutations = { ...worldMutations(db, mail, c => c.principal === 'owner'), ...accountHandlers({}) };
  expect(execute(writer, createReq, owner, mail('organization.create')).status).toBe('applied');

  const applyId = 'batch-org';
  expect(execute(writer, {
    protocolMajor: 1,
    commandId: 'batch-apply',
    method: 'organization.apply',
    target: world,
    params: { requestId: applyId, steps: companyLikeApplySteps() },
  }, owner, mail('organization.apply')).status).toBe('applied');
  const ids = companyLikeIds(world.worldId, applyId);
  expect(execute(writer, {
    protocolMajor: 1, commandId: 'init-node', method: 'organization.update', target: world, expectedVersion: 1,
    params: { subject: { kind: 'node', id: ids.nodeId }, changes: { roots: { preferredRoot: nodeRoot, roots: [{ kind: 'folder', workspace: nodeRoot }] } } },
  }, owner, mail('organization.update')).status).toBe('applied');
  expect(execute(writer, {
    protocolMajor: 1, commandId: 'init-role', method: 'organization.update', target: world, expectedVersion: 1,
    params: { subject: { kind: 'role', id: ids.leadId }, changes: { defaultRoot: roleRoot } },
  }, owner, mail('organization.update')).status).toBe('applied');

  const leaderRole = { ...world, roleId: ids.leadId };
  const executorRole = { ...world, roleId: ids.executorId };
  const token = issueSessionToken({
    role: leaderRole,
    execution: instance,
    sessionId: 'sess-leader',
    occupancyGeneration: 1,
    scope: 'world',
    worldId: world.worldId,
    tree: { treeId: 'tree-lead', launchId: 'launch-lead', treeGeneration: 1 },
  });
  writer.commit({ ...createReq, commandId: 'seed-tok' }, owner, tx => {
    tx.apply(token.changes);
    put(tx, { domain: 'occupancy.current', id: executorRole.roleId }, {
      role: executorRole, occupancyGeneration: 1, sessionId: 'sess-executor',
    });
    return { commandId: 'seed-tok', status: 'applied', commitSequence: tx.commitSequence, result: {} };
  });

  // Dispatch 3 real assignments in the DB for the SKILL.md pipeline example.
  const workMut = assignmentHandlers({
    settingsFor: () => ({} as never),
    sessions: { revoke: () => ({ rows: [] }) },
    artifacts: { registered: () => undefined },
  });
  const assignmentIds: string[] = [];
  for (const idx of [1, 2, 3]) {
    const dispatched = execute(writer, {
      protocolMajor: 1,
      commandId: 'disp-' + idx,
      method: 'assignments.dispatch',
      target: leaderRole,
      params: {
        scope: 'world',
        worldId: world.worldId,
        offeredTo: executorRole,
        conversationId: 'owner/' + ids.leadId,
        messageId: 'disp-msg-' + idx,
        body: 'Task #' + idx,
        workspace: office,
      },
    }, owner, workMut['assignments.dispatch']);
    if ('error' in dispatched) throw new Error(JSON.stringify(dispatched));
    const assignmentId = (dispatched.result as AssignmentView).assignment.assignmentId;
    const claimed = execute(writer, {
      protocolMajor: 1,
      commandId: 'claim-' + idx,
      method: 'assignments.claim',
      target: executorRole,
      expectedVersion: 1,
      params: { assignmentId },
    }, owner, workMut['assignments.claim']);
    if ('error' in claimed) throw new Error(JSON.stringify(claimed));
    assignmentIds.push(assignmentId);
  }

  // Send a message into owner/lead conversation for rawdesk conversation read.
  expect(execute(writer, {
    protocolMajor: 1,
    commandId: 'msg-conv-1',
    method: 'conversation.send',
    target: leaderRole,
    params: { conversationId: 'owner/' + ids.leadId, messageId: 'msg-conv-1', recipients: [leaderRole], body: 'Hello from owner', workspace: office },
  }, owner, mutations['conversation.send']).status).toBe('received');

  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
    },
  };
  const snapshotRows = () => db.prepare('SELECT domain, id, version, value_json FROM current_rows ORDER BY commit_sequence, id').all().map(row => ({
    ref: { domain: String(row.domain), id: String(row.id) },
    row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
  }));

  type Handler = (wire: WireCommandEnvelope, caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
  const writeHandlers = new Map<string, Handler>(
    Object.entries(mutations).map(([method, h]) => [method, async (wire, c) => execute(writer, wire, c, h)]),
  );
  const liveActionRef: { current?: LiveManagedAction } = {};
  writeHandlers.set('approvals.request', async (wire, c) => submitApprovalReport(
    db,
    writer,
    wire as never,
    c,
    async () => (_tx, actionId) => liveActionRef.current?.binding.actionId === actionId ? liveActionRef.current : undefined,
  ));
  const queryHandlers = new Map<string, Handler>();
  for (const method of ['conversation.read', 'conversation.readRounds', 'revisions.list', 'revisions.read']) {
    queryHandlers.set(method, async (request, c) => readWorldView(db, reader, { request, caller: c, trustedOwner: false }));
  }
  queryHandlers.set('assignments.read', async request => workViews({ watermark: watermark(db), rows: snapshotRows() }, () => undefined)['assignments.read'](request as never));
  queryHandlers.set('approvals.read', async (request, c) => readApprovalCard(
    reader as never,
    (request.params ?? {}) as never,
    c,
    () => undefined,
  ));

  const sessions = worldSessions(db);
  const cliWriteTools = createSessionTools(groups, writeHandlers);
  const cliReadTools = createSessionTools(groups, queryHandlers);
  const mcpAllTools = createSessionTools(groups, new Map([...queryHandlers, ...writeHandlers]));

  const catalog = new Map<string, { kind: 'command' | 'query' | 'subscription'; validate: (req: unknown) => boolean }>();
  for (const group of [{ operations: baseOperations, validate: getBaseValidator() }, { operations: cliMethods, validate: cliWire },
    ...publicGroups.map(g => ({ operations: g.operations, validate: g.getValidator() }))]) {
    for (const [method, { kind }] of Object.entries(group.operations)) catalog.set(method, { kind, validate: group.validate });
  }

  const engineListener = await listenLocal(endpoint, launch, async function* ({ kind, request }, source) {
    const id = typeof request.commandId === 'string' && request.commandId.length > 0 ? request.commandId : randomUUID();
    validateEngineRequest(kind, request, catalog.get(request.method), id);
    if (request.method === 'session.command') {
      yield await callCli(cliWriteTools, sessions, String(request.params.secret), source, instance, request.params.command as WireCommandEnvelope);
      return;
    }
    if (request.method === 'session.query') {
      yield await callCli(cliReadTools, sessions, String(request.params.secret), source, instance, request.params.command as WireCommandEnvelope);
      return;
    }
    throw localFailure('ACCESS_DENIED', id);
  });
  cleanups.push(() => engineListener.close());
  const supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
    yield { ...instance, engineLaunchId: launch };
  });
  cleanups.push(() => supervisorListener.close());

  const binDir = join(endpoint.instanceRoot, 'trees/launch-lead/bin');
  const managedPath = await installManagedTools(
    binDir,
    [process.execPath, cliEntry, '--managed-tool', join(sockDir, 'git.sock')],
    process.env.PATH ?? '/usr/bin:/bin',
    process.platform,
    [process.execPath, cliEntry],
  );
  const managedCli = join(binDir, 'rawdesk');

  const agentEnv: NodeJS.ProcessEnv = {
    HOME: tempHome,
    XDG_DATA_HOME: tempHome,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    PATH: managedPath,
    RAWDESK_CLI: managedCli,
    RAWDESK_INSTANCE: instance.instanceId,
    RAWDESK_INSTANCE_ROOT: endpoint.instanceRoot,
    RAWDESK_ROLE: JSON.stringify(leaderRole),
    RAWDESK_SESSION_TOKEN: token.secret,
  };

  return { db, writer, owner, world, instance, leaderRole, assignmentIds, token, sessions, mcpAllTools, agentEnv, managedCli, liveActionRef, reader };
}

describe('Agent rawdesk end-to-end: SKILL batch pipeline, revocation, and irreversible approvals', () => {
  it('runs the SKILL.md assignments.read pipeline and rawdesk conversation read without --instance via managed PATH', async () => {
    const ctx = await setupLiveEngineEnv();
    const convArgs = `rawdesk conversation read --target "$RAWDESK_ROLE" --params '{"conversationId":"owner/${ctx.leaderRole.roleId}"}'`;
    const convRun = await runShell(convArgs, ctx.agentEnv);
    expect(convRun.code, convRun.stderr).toBe(0);
    expect(JSON.parse(convRun.stdout)).toMatchObject({ entries: [{ value: { body: 'Hello from owner' } }] });

    // Execute the literal assignments.read pipeline from skills/rawdesk-batch/SKILL.md on the 3 real assignments!
    const skillMd = readFileSync(join(repoRoot, 'skills/rawdesk-batch/SKILL.md'), 'utf8');
    const match = /```sh\n([\s\S]*?)\n```/.exec(skillMd);
    expect(match).not.toBeNull();
    const pipeline = match![1]!
      .replace('单号1 单号2 单号3', ctx.assignmentIds.join(' '))
      .replace('rawdesk assignments read --params', 'rawdesk assignments read --target "$RAWDESK_ROLE" --params');
    const pipeRun = await runShell(pipeline, ctx.agentEnv);
    expect(pipeRun.code, pipeRun.stderr).toBe(0);
    const printedLines = pipeRun.stdout.trim().split('\n').map(line => line.split(' '));
    expect(printedLines).toEqual(ctx.assignmentIds.map(id => [id, 'claimed']));
  });

  it('rejects revoked session tokens on both rawdesk CLI and MCP, and enforces owner approval on rawdesk approvals.request under irreversible rules', async () => {
    const ctx = await setupLiveEngineEnv();

    // Seed an irreversible rule on files.publish and a pending managed vendor action for this turn.
    const round = { role: ctx.leaderRole, sessionId: 'sess-leader', occupancyGeneration: 1, roundId: 'round-irr', attemptId: 'att-irr' };
    const vendorTarget: VendorRoundRef = { vendorConnectionGeneration: 1, vendorRoundId: 'turn-irr', vendorSessionId: 'th-irr', round };
    const actionId = JSON.stringify([round.attemptId, 'action', 'raw/irr', 'tool-irr']);
    const liveAction: LiveManagedAction = {
      binding: {
        scope: 'world', worldId: ctx.world.worldId, execution: ctx.instance, actionId, operation: 'files.publish',
        target: { kind: 'object', objectId: 'release.zip', version: 'v1' },
        request: { kind: 'vendor', target: vendorTarget, vendorRequestId: 'vr-irr', toolCallId: 'tool-irr' },
        parameterDigest: 'a'.repeat(64),
        originalAction: { sourceId: actionId, scope: 'world', worldId: ctx.world.worldId, originalRef: 'raw/irr', round, holder: ctx.instance, commandId: 'start', causeId: 'start', settingsVersion: 'v1' },
        expiresAtMs: Date.now() + 60_000,
        mailbox: { role: ctx.leaderRole, conversationId: 'owner/' + ctx.leaderRole.roleId, messageId: 'appr-mail-1' },
      },
      parameters: {},
      coverage: [],
    };
    ctx.liveActionRef.current = liveAction;
    ctx.writer.commit({ protocolMajor: 1, commandId: 'seed-rule', method: 'approvals.setRules', target: ctx.world, params: {} }, ctx.owner, tx => {
      put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1, rules: [{ ruleId: 'pub-rule', operation: 'files.publish' }] });
      put(tx, { domain: 'occupancy.current', id: ctx.leaderRole.roleId }, {
        role: ctx.leaderRole, occupancyGeneration: 1, sessionId: 'sess-leader', attemptId: round.attemptId,
      });
      put(tx, { domain: 'occupancy.attempt', id: round.attemptId }, {
        binding: {
          accountConfigVersion: 'acc-v1',
          accountRef: 'local/default',
          accountWindowIds: ['win-1'],
          driverVersion: 'codex-1',
          execution: ctx.instance,
          grantVersion: 0,
          model: 'gpt-5',
          relationVersion: 1,
          round,
          ruleVersion: 1,
          scope: 'world',
          worldId: ctx.world.worldId,
          settingsVersion: 'v1',
        },
        state: 'inRound',
        inputState: 'consumed',
      });
      return { commandId: 'seed-rule', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    // Agent invokes rawdesk approvals request without --instance for the owner-listed irreversible action -> waits for owner approval card!
    const approvalReq = await execFileAsync(ctx.managedCli, [
      'approvals', 'request',
      '--params', JSON.stringify({
        operation: 'files.publish',
        target: { kind: 'object', objectId: 'release.zip', version: 'v1' },
        parameters: {},
        actionId,
        report: '申请发布 release.zip（不可逆）',
      }),
    ], { env: ctx.agentEnv });
    const reqResult = JSON.parse(approvalReq.stdout) as { status: string; result: { approvalId: string; actionId: string; state: string } };
    expect(reqResult).toMatchObject({ status: 'applied', result: { actionId, state: 'pending' } });

    const card = readApprovalCard(ctx.reader as never, { approvalId: reqResult.result.approvalId }, ctx.owner,
      (_tx, id) => id === actionId ? liveAction : undefined, Date.now());
    expect(card.approval.state).toBe('pending');
    expect(card.action.binding.operation).toBe('files.publish');

    // Owner rejects -> card becomes rejected and cannot pass approval brake.
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const control = { address: ctx.world, controlId: 'owner-ctrl', publicKey };
    const rejectCmd = {
      protocolMajor: 1 as const, target: ctx.world, commandId: 'rej-1', method: 'approvals.reject' as const, expectedVersion: card.version,
      params: { approvalId: card.approval.approvalId, actionId, bindingDigest: card.action.bindingDigest, reason: '暂不发布' },
    };
    const ch = issueOwnerChallenge(ctx.writer, {
      protocolMajor: 1, target: ctx.world, commandId: 'ch-1', method: 'owner.challenge',
      params: challengeRequest(rejectCmd, card.approval.approvalId),
    }, ctx.owner, control, Date.now);
    if ('error' in ch) throw new Error(JSON.stringify(ch.error));
    const proof = { challenge: ch.result, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(ch.result)), privateKey).toString('base64') };
    const rej = executeApprovalOwnerChange(ctx.writer, { ...rejectCmd, params: { ...rejectCmd.params, proof } },
      ctx.owner, control, (_tx, id) => id === actionId ? liveAction : undefined, Date.now);
    expect('error' in rej).toBe(false);
    const afterRej = readApprovalCard(ctx.reader as never, { approvalId: card.approval.approvalId }, ctx.owner,
      (_tx, id) => id === actionId ? liveAction : undefined, Date.now());
    expect(afterRej.approval.state).toBe('rejected');

    // Revoke token -> rawdesk CLI and MCP sessionHttpReply both reject with ACCESS_DENIED / 403!
    ctx.writer.commit({ protocolMajor: 1, commandId: 'revoke-tok', method: 'occupancy.close', target: ctx.world, params: {} }, ctx.owner, tx => {
      tx.apply(revokeSessionTokens(tx, [sessionDigest(ctx.token.secret)], 'sess-leader'));
      return { commandId: 'revoke-tok', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });

    const revokedCli = await runShell(
      `rawdesk conversation read --target "$RAWDESK_ROLE" --command-id rev-cli-1 --params '{"conversationId":"owner/${ctx.leaderRole.roleId}"}'`,
      ctx.agentEnv,
    );
    expect(revokedCli.code).toBe(1);
    expect(JSON.parse(revokedCli.stderr.trim().split('\n').at(-1)!)).toMatchObject({
      error: { code: 'ACCESS_DENIED', correlationId: 'rev-cli-1' },
    });

    const mcpBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'conversation_read', arguments: { conversationId: 'owner/' + ctx.leaderRole.roleId } } });
    const mcpHttp = Buffer.from(`POST /${ctx.token.secret} HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(mcpBody)}\r\n\r\n${mcpBody}`).toString('base64');
    const mcpReply = await sessionHttpReply(
      ctx.mcpAllTools,
      { commandId: 'rev-mcp-1', bytesBase64: mcpHttp },
      secret => ctx.sessions.authenticate(sessionDigest(secret), ctx.instance) ?? undefined,
    );
    expect(Buffer.from(mcpReply, 'base64').toString('utf8')).toContain('403 Forbidden');
  });
});
