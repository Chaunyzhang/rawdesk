import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import { canonicalOwnerJSON, challengeRequest } from '../../../../packages/command-runtime/target/src/owner-authorize.js';
import { until } from '../s6ctl/disposable.mjs';

export function registerTestControl(root) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const bytes = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId: 'view-test', publicKey: bytes.toString('base64') }));
  return privateKey;
}

export async function proveRound({ client, command, wire, mcp, prompt, finish, terminal, sendMail, rows,
  company, leader, office, head, configDir, workspace, privateKey }) {
  const query = (method, target, params = {}) => client.query(wire(method, target, params)).catch(error => {
    throw new Error(method + ' ' + JSON.stringify(error), { cause: error });
  });
  const signed = signOwner(command, wire, company, privateKey);
  await signed('approvals.setRules', { rules: [{ ruleId: 'read-test-file', operation: 'Read', parameters: { file_path: 'verified.txt' } }] },
    0, 'approvals.rules:' + company.companyId);
  const worker = (await command('organization.spawnWorker', leader, { presetRoleKey: 'worker', displayName: 'Round view worker' })).result.role;
  writeFileSync(join(configDir, 'view-' + worker.roleId), '');
  const plain = { ...office, relativePath: 'plain-dispatch' };
  mkdirSync(join(workspace, plain.relativePath));
  assert.ok(!rows('workspaces.worktree').some(w => w.worker.roleId === worker.roleId));
  const conversationId = 'owner/leader';
  const dispatch = await mcp(leader, 'assignments_dispatch', leader, { conversationId, workspace: plain, messageId: randomUUID(),
    body: 'Verify two lines, then request review.', offeredTo: worker });
  assert.ok(!dispatch.error, JSON.stringify(dispatch));
  const first = await prompt(worker);
  assert.equal(first.cwd, realpathSync(join(workspace, plain.relativePath)));
  const mid = await until(async () => {
    const result = await query('conversation.readRounds', worker);
    return result.rounds[0]?.items.some(i => i.activity.kind === 'toolResult') && result;
  }, 'command output in the active round');
  assert.ok(originalValidator('#/definitions/RoundActivitySnapshot')(mid));
  const active = mid.rounds[0], { round } = active;
  assert.ok(!active.terminalSourceId);
  assert.ok(active.items.some(i => i.activity.kind === 'speech' && i.body === 'I will verify the two lines.'));
  assert.ok(active.items.some(i => i.activity.kind === 'command' && JSON.parse(i.body).command === "printf 'first line\\nsecond line\\n'"));
  const commandResult = active.items.find(i => i.activity.toolCallId === 'bash-view' && i.activity.kind === 'toolResult');
  assert.equal(commandResult.body, 'first line\nsecond line\n');
  assert.equal(JSON.parse(commandResult.activity.vendorResult).stdout, commandResult.body);
  assert.ok(active.unavailable.every(g => g.toolCallId));
  assert.ok(active.unavailable.some(g => g.field === 'fileChange' && g.toolCallId === 'bash-view' && g.reason === '厂商未提供'));
  assert.ok(!active.latestProgress?.some(p => p.toolCallId === 'bash-view'));
  const progress = (await query('conversation.readRounds', worker, { attemptId: round.attemptId,
    sourceId: JSON.stringify([round.attemptId, 'tool', 'bash-view']) })).rounds[0].latestProgress[0];
  assert.equal(progress.toolCallId, 'bash-view');
  assert.equal(JSON.parse(progress.body).elapsed_time_seconds, 2);
  const up = await mcp(worker, 'conversation_read_rounds', leader, {});
  assert.ok(up.rounds.some(r => r.round.role.roleId === leader.roleId && r.items.length), JSON.stringify(up));
  const ceoRounds = await query('conversation.readRounds', { ...company, roleId: 'ceo' });
  const ceoTerminal = ceoRounds.rounds[0].items.find(i => i.activity.kind === 'terminal');
  const ceoGraph = await mcp(worker, 'memory_graph', company, { recordId: ceoTerminal.recordId });
  assert.ok(ceoGraph.items.some(i => i.sourceId === ceoTerminal.sourceId && i.body === ceoTerminal.body));
  assert.ok((await mcp(leader, 'conversation_read_rounds', worker, { attemptId: round.attemptId })).rounds[0].items.length >= active.items.length);
  const checkout = { ...office, relativePath: 'created-inside-round' };
  const created = await mcp(worker, 'workspaces_create_worktree', worker, { repository: office, checkout, baseRevision: head });
  assert.ok(!created.error, JSON.stringify(created));
  writeFileSync(join(configDir, 'continue-view'), '');
  const pending = await until(() => rows('approvals.approval').find(a =>
    rows('approvals.action').some(s => s.binding.actionId === a.actionId && s.binding.originalAction.round.attemptId === round.attemptId)), 'live SDK approval callback');
  const card = await query('approvals.read', company, { approvalId: pending.approvalId });
  assert.equal(card.report, '');
  assert.deepEqual(card.options, []);
  assert.equal(card.latestSpeech, 'The file is ready for review.');
  assert.deepEqual(card.round, round);
  const { binding } = card.action;
  const report = 'Wrote verified.txt. Both lines matched. Please review before reading it.';
  const options = ['Run the test again', 'Explain the change'];
  const requested = await mcp(worker, 'approvals_request', company, { actionId: binding.actionId, operation: binding.operation,
    target: binding.target, parameters: { file_path: 'verified.txt' }, report, options });
  assert.ok(!requested.error, JSON.stringify(requested));
  const authored = await query('approvals.read', company, { itemId: pending.itemId });
  assert.ok(approvalValidator('#/definitions/ApprovalCard')(authored));
  assert.equal(authored.report, report);
  assert.deepEqual(authored.options, options);
  assert.deepEqual(authored.round, round);
  assert.ok(rows('conversations.message').some(m => m.causeId === binding.actionId && m.sender.subjectId === worker.roleId && m.body === report));
  async function correct(sourceId, body) {
    const { result, commandId } = await sendMail(worker, conversationId, { body, mentions: [worker], causeId: sourceId, causeKind: 'correction' });
    const history = await query('conversation.deliveryStatus', worker, { commandId });
    assert.ok(history.corrections.some(c => c.message.messageId === result.messageId && c.originalAction.sourceId === sourceId), sourceId);
    return result.messageId;
  }
  const optionId = await correct(binding.originalAction.sourceId, options[0]);
  await correct(binding.originalAction.sourceId, 'Please explain in your own words.');
  const afterMail = await query('approvals.read', company, { approvalId: pending.approvalId });
  assert.equal(afterMail.approval.state, 'pending');
  assert.equal(afterMail.version, authored.version);
  assert.ok(!afterMail.consumption && !afterMail.decision);
  await signed('approvals.reject', { approvalId: pending.approvalId, actionId: binding.actionId,
    bindingDigest: card.action.bindingDigest, reason: 'Reviewed by the test owner' }, afterMail.version, pending.approvalId);
  await until(async () => (await query('conversation.readRounds', worker, { attemptId: round.attemptId })).rounds[0].items.some(i =>
    i.activity.kind === 'intervention' && i.body.includes(options[0])), 'in-round receipt containing the option');
  finish(first);
  await terminal(worker);
  await sendMail(worker, conversationId, { mentions: [worker], workspace: checkout });
  const second = await prompt(worker, 1);
  assert.equal(second.pid, first.pid);
  assert.equal(second.cwd, first.cwd);
  writeFileSync(join(configDir, 'finish-background'), '');
  const end = await until(async () => {
    const result = await query('conversation.readRounds', worker, { attemptId: round.attemptId, afterSequence: mid.position.watermark });
    return result.rounds[0]?.items.some(i => i.activity.taskId === 'bg-view' && JSON.parse(i.body).status === 'completed') && result;
  }, 'late background completion in its original round');
  assert.ok(originalValidator('#/definitions/RoundActivitySnapshot')(end));
  const complete = end.rounds[0];
  assert.ok(complete.terminalSourceId);
  assert.ok(complete.unavailable.every(g => g.toolCallId));
  assert.equal(rows('execution.toolProgress').filter(p => p.round.attemptId === round.attemptId).length, 1);
  assert.ok(complete.items.every(i => !i.body.includes('"type":"tool_progress"') && !i.body.includes('"subtype":"status"')));
  assert.ok(end.position.watermark > mid.position.watermark);
  assert.ok(active.items.every(i => complete.items.some(j => j.recordId === i.recordId)));
  assert.deepEqual((await query('conversation.readRounds', worker, { attemptId: round.attemptId, afterSequence: end.position.watermark })).rounds, []);
  assert.equal(readFileSync(join(first.cwd, 'verified.txt'), 'utf8'), 'written by the worker\n');
  assert.equal(readFileSync(join(first.cwd, 'background.done'), 'utf8'), 'done');
  assert.ok(complete.items.some(i => i.activity.files?.includes('verified.txt') && i.activity.toolCallId === 'write-view'));
  assert.ok(complete.items.some(i => i.activity.kind === 'subagent' && i.activity.toolCallId === 'agent-view'));
  assert.ok(complete.items.some(i => i.activity.parentToolCallId === 'agent-view' && i.body === 'The file is present.'));
  assert.ok(complete.items.some(i => i.activity.kind === 'approval'));
  assert.ok(complete.items.some(i => i.activity.kind === 'terminal'));
  assert.equal(new Set(complete.items.map(i => i.recordId)).size, complete.items.length);
  for (const item of complete.items) {
    assert.deepEqual(item.round, round);
    const graph = await query('memory.graph', company, { recordId: item.recordId });
    assert.ok(graph.items.some(v => v.sourceId === item.sourceId && v.body === item.body), item.recordId);
    await correct(item.sourceId, 'Please recheck this occurrence.');
  }
  await until(async () => (await query('memory.graph', company, { recordId: optionId })).edges.some(e => e.kind === 'corrects'), 'option/original graph edge');
  const again = await query('conversation.readRounds', worker);
  assert.ok(!again.rounds.find(r => r.round.attemptId === round.attemptId).items.some(i => i.body.includes('Please recheck this occurrence.')));
  const nextRound = again.rounds.find(r => r.round.attemptId !== round.attemptId).round;
  await command('occupancy.interrupt', worker, { round: nextRound });
  const interrupts = await until(async () => {
    const view = (await query('conversation.readRounds', worker, { attemptId: nextRound.attemptId })).rounds[0];
    const item = view.items.find(i => i.activity.kind === 'interrupt' && JSON.parse(i.body).cancelState === 'vendorAcknowledged');
    return item;
  }, 'vendor acknowledgement of the owner interrupt');
  assert.ok((await query('memory.graph', company, { recordId: interrupts.recordId })).items.some(i => i.sourceId === interrupts.sourceId));
  finish(second);
  await terminal(worker, 2);
  console.log(JSON.stringify({ role: worker.roleId, midItems: active.items.length, completedItems: complete.items.length,
    graphAndCorrectionChecks: complete.items.length, midWatermark: mid.position.watermark, endWatermark: end.position.watermark,
    cwd: plain.relativePath, workerPid: first.pid, nextPid: second.pid, latestProgressSeconds: JSON.parse(progress.body).elapsed_time_seconds, workerReadLeaderAndCeo: true, lateTask: 'bg-view', interrupt: JSON.parse(interrupts.body).cancelState, options: authored.options, approvalAfterReply: afterMail.approval.state }));
}

function signOwner(command, wire, company, privateKey) {
  return async function signed(method, params, version, targetId) {
    const request = wire(method, company, params, { expectedVersion: version });
    const { result: challenge } = await command('owner.challenge', company, challengeRequest(request, targetId));
    const signature = sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64');
    return command(method, company, { ...params, proof: { challenge, signature } }, { commandId: request.commandId, expectedVersion: version });
  };
}

export async function proveMergeReport({ client, command, wire, mcp, prompt, finish, terminal, sendMail, rows,
  company, leader, configDir, privateKey }) {
  const query = (method, target, params) => client.query(wire(method, target, params));
  const signed = signOwner(command, wire, company, privateKey);
  const mergeRole = (await command('organization.spawnWorker', leader, { presetRoleKey: 'worker', displayName: 'Merge proof' })).result.role;
  await signed('approvals.setRules', { rules: [{ ruleId: 'merge-test', operation: 'git.merge', repository: 'studio/app' }] },
    0, 'approvals.rules:' + company.companyId);
  writeFileSync(join(configDir, 'merge-' + mergeRole.roleId), '');
  await sendMail(mergeRole);
  const mergePrompt = await prompt(mergeRole);
  const merge = await until(() => rows('approvals.action').find(a => a.binding.mailbox.role.roleId === mergeRole.roleId), 'PreToolUse merge card');
  const actionId = merge.binding.actionId;
  const firstCard = await query('approvals.read', company, { actionId });
  assert.equal(firstCard.action.binding.target.baseSha, undefined);
  assert.equal(firstCard.approval.state, 'pending');
  const supplement = await mcp(mergeRole, 'approvals_request', company, { operation: 'git.merge', target: {
    kind: 'pullRequestMerge', pullRequest: { repository: 'GitHub.com/Studio/App', number: 22 }, targetBranch: 'main',
    baseSha: 'b'.repeat(40) }, report: '请核对两端版本再合并。' });
  assert.equal(supplement.result?.approvalId, firstCard.approval.approvalId, JSON.stringify(supplement));
  const held = await query('approvals.read', company, { actionId });
  assert.equal(held.action.binding.target.baseSha, 'b'.repeat(40));
  await signed('approvals.approve', { approvalId: held.approval.approvalId, actionId, bindingDigest: held.action.bindingDigest },
    held.version, held.approval.approvalId);
  const denied = await until(() => existsSync(join(configDir, 'merge-reply')) && JSON.parse(readFileSync(join(configDir, 'merge-reply'))), 'original SDK callback reply');
  assert.equal(denied.response?.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(denied));
  assert.match(denied.response.hookSpecificOutput.permissionDecisionReason, /原子/);
  const finalCard = await query('approvals.read', company, { actionId });
  assert.equal(finalCard.result?.state, 'notApplied');
  assert.equal(finalCard.consumption, undefined);
  const ghCalls = readFileSync(join(configDir, 'gh-calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(ghCalls.length > 0 && ghCalls.every(args => !args.includes('PUT')));
  console.log(JSON.stringify({ actionId, approvalId: held.approval.approvalId, callback: 'PreToolUse',
    permission: denied.response.hookSpecificOutput.permissionDecision, result: finalCard.result.state,
    consumptions: rows('approvals.consumption').filter(c => c.actionId === actionId).length,
    mergePuts: ghCalls.filter(args => args.includes('PUT')).length }));
  finish(mergePrompt);
  await terminal(mergeRole);
}
