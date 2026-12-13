import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { execute } from '@rawdesk/command-runtime/execute';
import { executeApprovalOwnerChange, readApprovalCard, requestApprovalHandler, type LiveManagedAction, type LookupManagedAction } from '@rawdesk/command-runtime/managed-action';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import type { ApprovalDecision } from '@rawdesk/contracts/approval';
import { canonicalJson, type MessageAuthor, type Receipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { ActivityDetail, RoundInput } from '@rawdesk/contracts/driver';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { ArtifactVersion, AssignmentView, Delivery, Worktree } from '@rawdesk/contracts/work';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { appendOriginal, originalId, originalRecord } from '@rawdesk/memory/originals';
import { explicitRelation } from '@rawdesk/memory/relations';
import { carryHandoffInput, type HandoffSource } from '@rawdesk/occupancy/handoff-input';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { prepareHandoffMaterial } from '../../src/execution/handoff-material.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { put } from '../../src/execution/wake.js';
import { committedMail } from '../../src/memory/consume-final.js';
import { roundReplyEntry } from '../../src/execution/message-source.js';
import { business, ceo, world, editor, fixture, global, host, office, owner, shop, studio } from '../support/world.js';

const author = (role = ceo): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const source = (sourceId: string) => ({ kind: 'original', sourceId, holder: host } as const);
const target = { configurationDigest: 'target-config-42', contextTokens: 8_000, outputReserveTokens: 512,
  estimateMarginTokens: 256, toolDescriptions: 'memory.graph: retrieve original records by source' };

it('freezes a measured carry for the target role and keeps clear free of old input', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const { assignmentId } = offered(f, 'assignment-offer');
  f.finish(consume(f).frame);
  expect(f.post(business('a'), 'new-assignment', studio, editor)).toMatchObject({ status: 'received' });
  const { frame, round } = f.open(editor, business('a'), studio);
  f.accept(frame);
  const reportTarget = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
  function activity(sourceRef: string, body: string, detail: ActivityDetail): HandoffSource {
    const header = { ...frame.header, requestId: sourceRef };
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...header }, frame.tree, {
      kind: 'driver.activity', header, target: reportTarget, sourceRef, body, activity: detail,
    }, 123));
    return { kind: 'round', sourceId: JSON.stringify([round.attemptId, 'action', sourceRef, null]),
      attemptId: round.attemptId, role: editor, holder: host };
  }
  const partial = activity('partial', '半截可见回复：正在验证', { kind: 'speech' });
  const reasoning = activity('reasoning', '{"kind":"driver.toolRequest","body":"PRIVATE_REASONING"}', { kind: 'vendorEvent' });
  function originalTool(sourceRef: string, kind: 'driver.approvalPending' | 'driver.toolResult'): HandoffSource {
    const header = { ...frame.header, requestId: sourceRef };
    const base = { header, target: reportTarget, sourceRef, toolCallId: 'tool' };
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...header }, frame.tree,
      kind === 'driver.approvalPending' ? { ...base, kind, parameterDigest: 'a'.repeat(64), toolName: 'Bash',
        vendorRequestId: 'OLD_APPROVAL_TOKEN' } : { ...base, kind, body: '已记录的工具结果' }, 124));
    return { kind: 'round', sourceId: JSON.stringify([round.attemptId, kind === 'driver.approvalPending' ? 'action' : 'result', sourceRef, 'tool']),
      attemptId: round.attemptId, role: editor, holder: host };
  }
  const approval = originalTool('approval', 'driver.approvalPending');
  const tool = originalTool('tool', 'driver.toolResult');

  function original(sourceId: string, body: string, kind: 'correction' | 'message' = 'message') {
    const record = originalRecord({ holder: host, sourceId, role: editor, author: author(), ...business('a'), body, kind,
      ...(kind === 'correction' && { causeId: 'corrected-action' }), commandId: sourceId, occurredAtMs: 42 });
    f.write(tx => put(tx, { domain: 'memory.original', id: record.recordId }, record));
    return source(sourceId);
  }
  const old = original('old-correction', '旧做法已撤回', 'correction');
  const latest = original('latest-correction', '最新纠偏：用已签的文件', 'correction');
  const constraint = original('constraint', '必要约束：保留原派单');
  const large = original('large-optional', 'LARGE_OPTIONAL'.repeat(800));
  const progress = original('progress', '已证进展：校验完成');
  const blindSource = original('blind-source', 'HIDDEN_SOURCE');
  f.write(tx => {
    put(tx, { domain: 'conversations.membership', id: 'panel' },
      { kind: 'blind', collector: author(), members: [author(), author(editor)] });
    const decision = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'panel', replyId: 'sealed',
      body: 'HIDDEN_BLIND_REPLY', sourceRefs: [blindSource] }, author(), 'blind-receipt');
    if (!('changes' in decision)) throw new Error('Failed to file blind reply');
    tx.apply(decision.changes!);
  });

  const file = { kind: 'artifact', ref: { holder: host, artifactId: 'file', version: 1, digest: 'a'.repeat(64) } } as const;
  const artifactKey = JSON.stringify([host.deviceId, host.instanceId, 'file', 1]);
  const workspace = { workspace: studio, fileId: 'checkout', volumeId: 'volume' };
  f.write(tx => {
    put(tx, { domain: 'workspaces.worktree', id: 'tree' }, { holder: host, checkout: workspace, repository: workspace,
      worker: editor, worktreeId: 'tree', version: 1, state: 'active', baseCommit: 'base', assignmentId } satisfies Worktree);
    put(tx, { domain: 'artifacts.version', id: artifactKey }, { ref: file.ref, assignmentId, tests: [],
      worktreeId: 'tree', contentRef: 'PRIVATE_CONTENT_PATH', byteLength: 50_000, commit: 'file-commit' } satisfies ArtifactVersion);
  });
  const sourceWatermark = watermark(f.db);
  const late = activity('late', 'LATE_TOOL_BODY', { kind: 'toolResult', toolCallId: 'tool' });
  const blocks = [
    { kind: 'approval', sources: [approval] },
    { kind: 'correction', sources: [old] },
    { kind: 'objective', sources: [source(assignmentId)] },
    { kind: 'correction', sources: [latest] },
    { kind: 'constraint', sources: [constraint] },
    { kind: 'progress', sources: [progress] },
    { kind: 'interaction', sources: [progress] },
    { kind: 'interaction', sources: [large, progress] },
    { kind: 'interrupted', sources: [partial] },
    { kind: 'interrupted', sources: [reasoning] },
    { kind: 'approval', sources: [reasoning] },
    { kind: 'interaction', sources: [{ kind: 'blindReply', conversationId: 'panel', replyId: 'sealed' }] },
    { kind: 'interaction', sources: [blindSource] },
    { kind: 'tool', sources: [late] },
    { kind: 'tool', sources: [tool] },
    { kind: 'file', sources: [file] },
  ] as const;
  const common = { role: editor, selection: { scope: business('a'), workspace: studio } };
  const request = { ...common, mode: 'carry', handoffId: 'handoff', sourceWatermark, target, blocks,
    canReadArtifact: (assignment: { assignmentId: string }) => assignment.assignmentId === assignmentId } as const;
  const carry = f.write(tx => prepareHandoffMaterial(f.db, tx, request));
  if (!('ok' in carry) || !carry.ok) throw new Error('Expected carry material');
  const clear = f.write(tx => prepareHandoffMaterial(f.db, tx, { ...common, mode: 'clear' }));
  expect(clear).toEqual({ mode: 'clear', settings: carry.input.settings, settingsVersion: carry.input.settingsVersion,
    mailbox: editor, memoryTools: ['memory.graph'] });
  expect(carry.input.settings).toContain('制作规则');
  expect(carry).toMatchObject({ sourceWatermark, configurationDigest: target.configurationDigest,
    measurement: { kind: 'estimate', version: 'utf8-bytes-v1', risk: 'targetTokenizerUnknown' },
    budget: { outputReserveTokens: 512, estimateMarginTokens: 256 } });

  // Put the prepared text into the existing driver input body. The clear
  // request has only the current mail and the common configuration.
  const first = frame.inputs[0];
  if (!('messageId' in first)) throw Error('Expected mail input');
  const currentMail: RoundInput = { ...first, body: '本轮新信' };
  const requestBytes = (body: string | undefined) => {
    const inputs: RoundInput[] = body ? [{ ...currentMail, body, messageId: 'handoff',
      sender: { ...world, kind: 'system', subjectId: 'handoff' } }, currentMail] : [currentMail];
    return Buffer.from(canonicalJson({ settings: clear.settings, tools: clear.memoryTools, inputs }), 'utf8');
  };
  const bytes = requestBytes(carry.input.body).toString('utf8');
  expect(bytes).toContain('半截可见回复：正在验证');
  expect(bytes).toContain('最新纠偏：用已签的文件');
  expect(bytes).toContain('必要约束：保留原派单');
  expect(bytes).toContain('已证进展：校验完成');
  expect(bytes).toContain('assignment-offer');
  expect(bytes).toContain('historicalApproval');
  expect(bytes).not.toContain('已记录的工具结果');
  expect(bytes).toContain('file-commit');
  expect(bytes).toContain('50000');
  for (const excluded of ['旧做法已撤回', 'PRIVATE_REASONING', 'LATE_TOOL_BODY', 'OLD_APPROVAL_TOKEN', 'LARGE_OPTIONAL',
    'HIDDEN_SOURCE', 'HIDDEN_BLIND_REPLY', 'PRIVATE_CONTENT_PATH', 'blind-source', 'sealed']) expect(bytes).not.toContain(excluded);
  expect(requestBytes(undefined).toString('utf8')).not.toMatch(/半截|最新纠偏|必要约束|已证进展|file-commit|historicalApproval/);
  expect(carry.budget.materialTokens).toBe(Buffer.byteLength(carry.input.body));
  expect(carry.blocks.map(block => block.kind)).toEqual([
    'correction', 'constraint', 'objective', 'progress', 'interrupted', 'file', 'approval',
  ]);
  expect(carry.omissions).toEqual(expect.arrayContaining([
    { kind: 'correction', sources: [old], reason: 'superseded' },
    { kind: 'interaction', sources: [progress], reason: 'duplicate' },
    { kind: 'interaction', sources: [large, progress], reason: 'capacity' },
    { kind: 'interrupted', sources: [reasoning], reason: 'notTransferable' },
    { kind: 'approval', sources: [reasoning], reason: 'notTransferable' },
    { kind: 'tool', sources: [late], reason: 'unavailable' },
    { kind: 'tool', sources: [tool], reason: 'notTransferable' },
    { kind: 'interaction', sources: [blindSource], reason: 'unavailable' },
    { kind: 'interaction', sources: [{ kind: 'blindReply', conversationId: 'panel', replyId: 'sealed' }], reason: 'unavailable' },
  ].map(omission => expect.objectContaining(omission))));
  expect(carry.blocks.find(block => block.kind === 'file')?.items).toEqual([
    { source: file, byteLength: 50_000, commit: 'file-commit', workspace },
  ]);
  expect(f.write(tx => prepareHandoffMaterial(f.db, tx, { ...request, blocks: [...blocks].reverse() }))).toEqual(carry);

  const before = watermark(f.db);
  const tooSmall = f.write(tx => prepareHandoffMaterial(f.db, tx, { ...request,
    target: { ...target, contextTokens: carry.budget.settingsTokens + carry.budget.toolsTokens + 512 + 256 },
  }));
  expect(tooSmall).toMatchObject({ ok: false, code: 'HANDOFF_INPUT_TOO_LARGE', sources: [latest] });
  expect(watermark(f.db)).toBe(before);
  expect(f.write(tx => tx.readRow({ domain: 'memory.original', id: originalId(latest) }))?.value.body).toBe('最新纠偏：用已签的文件');
  expect(f.write(tx => prepareHandoffMaterial(f.db, tx, request))).toEqual(carry);

  const encoded = f.write(tx => prepareHandoffMaterial(f.db, tx, { ...request, canReadArtifact: () => false,
    encoder: { version: 'target-code-point-counter', count: text => [...text].length },
  }));
  expect(encoded).toMatchObject({ ok: true, measurement: { kind: 'encoder', version: 'target-code-point-counter' },
    budget: { estimateMarginTokens: 0 }, omissions: expect.arrayContaining([expect.objectContaining({
      kind: 'file', sources: [file], reason: 'unavailable', entries: [{ source: file, method: 'artifacts.read' }],
    })]) });
});

type Fixture = ReturnType<typeof fixture>;
const common = { role: editor, selection: { scope: business('a'), workspace: studio } };
const header = { target: world, protocolMajor: 1 };
function applied<T extends Record<string, unknown>>(receipt: Receipt<T>): T {
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function prepare(f: Fixture, blocks?: Parameters<typeof prepareHandoffMaterial>[2]['blocks'], cut = watermark(f.db)) {
  return f.write(tx => prepareHandoffMaterial(f.db, tx, { ...common, mode: 'carry', handoffId: 'review-handoff',
    sourceWatermark: cut, target, canReadArtifact: () => true, ...(blocks && { blocks }) }));
}

function offered(f: Fixture, message: string) {
  return (applied(f.offer(business('a'), message, studio)) as AssignmentView).assignment;
}

function consume(f: Fixture, role = editor) {
  const scope = role.roleId === ceo.roleId ? global : business('a');
  const opened = f.open(role, scope, studio);
  f.accept(opened.frame);
  return opened;
}

function delivered(f: Fixture, assignmentId: string, role = editor, opened = consume(f, role)) {
  applied(execute(f.writer, { ...header, target: role, method: 'assignments.claim', commandId: 'claim/' + assignmentId,
    expectedVersion: 1, params: { assignmentId } }, owner, f.assignments['assignments.claim']));
  f.finish(opened.frame);
  return applied(execute(f.writer, { ...header, target: role, method: 'assignments.deliver', commandId: 'deliver/' + assignmentId,
    params: { assignmentId, claimVersion: 2, messageId: 'delivery/' + assignmentId, body: '原单已经交货', artifacts: [] } },
  owner, f.assignments['assignments.deliver'])) as Delivery;
}

function storedArtifact(f: Fixture, assignmentId: string) {
  const ref = { holder: host, artifactId: 'pdf', version: 1, digest: 'a'.repeat(64) };
  const observed = { workspace: studio, fileId: 'checkout', volumeId: 'volume' };
  f.write(tx => {
    put(tx, { domain: 'workspaces.worktree', id: 'tree' }, { holder: host, checkout: observed, repository: observed,
      worker: editor, worktreeId: 'tree', version: 1, state: 'active', baseCommit: 'base', assignmentId } satisfies Worktree);
    put(tx, { domain: 'artifacts.version', id: JSON.stringify([host.deviceId, host.instanceId, ref.artifactId, ref.version]) },
      { ref, assignmentId, tests: [], worktreeId: 'tree', contentRef: 'internal', byteLength: 100, commit: 'file-version' } satisfies ArtifactVersion);
  });
  return { kind: 'artifact', ref } as const;
}

function sealed(f: Fixture, sources: ReturnType<typeof source>[]) {
  f.write(tx => {
    put(tx, { domain: 'conversations.membership', id: 'panel' },
      { kind: 'blind', collector: author(), members: [author(), author(editor)] });
    const decision = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'panel', replyId: 'hidden',
      body: '隐藏答复正文', sourceRefs: sources }, author(), 'blind-receipt');
    if (!('changes' in decision)) throw Error('Blind reply failed');
    tx.apply(decision.changes!);
  });
}

it('keeps equal owner messages distinct by ID and never promotes the latest chat to a correction', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const post = (id: string) => f.write(tx => {
    const membership = tx.readRow(membershipRef('equal'));
    const sent = sendMessage({ ...header, commandId: id, method: 'conversation.send', params: {
      conversationId: 'equal', messageId: id, recipients: [editor], body: '同文来信', workspace: studio, ...business('a'),
    } }, { sender: { ...world, kind: 'owner', subjectId: owner.subjectId }, hasRole: () => true,
      workspace: studio, commitSequence: tx.commitSequence,
      ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
    });
    tx.apply(sent.changes);
  });
  post('same-1');
  post('same-2');
  f.post(business('a'), 'wake-equal', studio, editor);
  f.finish(consume(f).frame);
  post('same-3');
  const result = prepare(f);
  if (!result.ok) throw Error(JSON.stringify(result));
  expect(result.blocks.flatMap(block => block.items.filter(item => 'body' in item && item.body === '同文来信')
    .map(item => [block.kind, item.source]))).toEqual([['interaction', source('same-2')], ['interaction', source('same-1')]]);
  expect(prepare(f, [{ kind: 'correction', sources: [source('same-2')] }])).toMatchObject({ ok: false, reason: 'notTransferable' });
});

it('automatically collects scoped assignments, related originals, constraints, complete turns and interrupted speech at the cut', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const job = offered(f, '当前业务的目标');
  storedArtifact(f, job.assignmentId);
  const delivery = delivered(f, job.assignmentId);
  applied(execute(f.writer, { ...header, target: ceo, method: 'assignments.returnForRework', commandId: 'rework',
    params: { assignmentId: job.assignmentId, messageId: 'rework-mail', body: '原单返工：修复导出' } },
  owner, f.assignments['assignments.returnForRework']));
  applied(execute(f.writer, { ...header, target: editor, method: 'assignments.putTodo', commandId: 'pending',
    expectedVersion: 0, params: { assignmentId: job.assignmentId, todoId: 'todo', title: '待补一份校验报告',
      status: 'next', acceptance: '必须保留校验报告' } }, owner, f.assignments['assignments.putTodo']));
  const jobOriginalId = originalId({ holder: ceo, sourceId: job.assignmentId });
  const revision = originalRecord({ holder: host, sourceId: 'linked-revision', role: ceo, author: author(),
    ...business('a'), commandId: 'revision', kind: 'message', body: '显式关联的修订', occurredAtMs: 2 });
  f.write(tx => {
    tx.apply(appendOriginal(tx, revision, [explicitRelation(revision.recordId, 'supplements', jobOriginalId)]));
  });
  const hidden = offered(f, '不应传入的盲评派单');
  sealed(f, [source(hidden.assignmentId)]);

  function turn(messageId: string, state: 'completed' | 'interrupted', segments: string[], finalText?: string) {
    f.post(business('a'), messageId, studio, editor);
    const { round, frame } = f.open(editor, business('a'), studio);
    f.accept(frame);
    const vendor = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const terminal = { ...frame.header, requestId: 'terminal/' + messageId };
    const log = { ...frame.header, requestId: 'log/' + messageId };
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...log }, frame.tree, {
      kind: 'driver.activity', header: log, target: vendor, sourceRef: log.requestId,
      activity: { kind: 'toolResult', toolCallId: 'trace' },
      body: JSON.stringify({ kind: 'driver.terminal', state: 'completed', text: 'PRIVATE_LOG' }),
    }, 5));
    for (const [index, body] of segments.entries()) {
      const speech = { ...frame.header, requestId: `speech/${messageId}/${index}` };
      f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...speech }, frame.tree, {
        kind: 'driver.activity', header: speech, target: vendor, sourceRef: speech.requestId, activity: { kind: 'speech' }, body,
      }, 5 + index));
    }
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...terminal }, frame.tree, {
      kind: 'driver.terminal', header: terminal, target: vendor, sourceRef: terminal.requestId, state,
      ...(finalText !== undefined && { finalText }),
    }, 7));
    if (state === 'completed' && !segments.length) {
      // #18 keeps the reply edge for handoff, independently of the mailbox.
      const replyId = JSON.stringify([round.attemptId, 'reply', terminal.requestId, null]);
      const entry = roundReplyEntry(f.db, world, replyId);
      if (!entry) throw Error('Missing fallback reply');
      expect(entry.relations).toMatchObject([{ kind: 'reply' }]);
      const causeId = entry.record.causeId!;
      const originalMail = f.db.prepare("SELECT commit_sequence FROM current_rows WHERE domain='conversations.message' AND id=?").get(causeId)!;
      const cause = committedMail(f.db, causeId, Number(originalMail.commit_sequence), {
        ...business('a'), role: editor, occurredAtMs: 4,
      });
      f.write(tx => {
        if (!tx.readRow({ domain: 'memory.original', id: cause.record.recordId }))
          tx.apply(appendOriginal(tx, cause.record, cause.relations));
        // #18: even an explicitly supplemented work item keeps the final report in the speech block.
        tx.apply(appendOriginal(tx, entry.record, [...entry.relations,
          explicitRelation(entry.record.recordId, 'supplements', jobOriginalId)]));
      });
    }
    return round.attemptId;
  }
  turn('first-input', 'completed', [], '这是完整轮次的最终回答');
  const segmented = turn('segmented', 'completed', ['正在核实', '已核实完毕'], '不应重复收集的整轮文本');
  turn('second-input', 'interrupted', ['这是一段可见的半截输出']);
  f.post(business('b'), 'OTHER_SCOPE', shop, editor);
  f.post(business('a'), 'UNRELATED_ROLE', studio, ceo);
  const cut = watermark(f.db);
  f.post(business('a'), 'AFTER_CUT', studio, editor);
  applied(execute(f.writer, { ...header, target: editor, method: 'assignments.putTodo', commandId: 'late-todo-edit',
    expectedVersion: 1, params: { assignmentId: job.assignmentId, todoId: 'todo', title: 'AFTER_CUT_TODO',
      status: 'next', acceptance: 'AFTER_CUT_CONSTRAINT' } }, owner, f.assignments['assignments.putTodo']));
  const result = prepare(f, undefined, cut);
  if (!result.ok) throw Error(JSON.stringify(result));
  expect(result.input.body).not.toContain('PRIVATE_LOG');
  expect(result.blocks.some(block => block.kind === 'tool')).toBe(false);
  expect(result.blocks).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'objective', items: expect.arrayContaining([expect.objectContaining({ body: '当前业务的目标' })]) }),
    expect.objectContaining({ kind: 'revision', items: expect.arrayContaining([expect.objectContaining({ body: '显式关联的修订' })]) }),
    expect.objectContaining({ kind: 'revision', items: expect.arrayContaining([expect.objectContaining({ body: '原单返工：修复导出' })]) }),
    expect.objectContaining({ kind: 'progress', items: [{ body: '原单已经交货', source: source(delivery.deliveryId) }] }),
    expect.objectContaining({ kind: 'constraint', items: expect.arrayContaining([expect.objectContaining({ body: '必须保留校验报告' })]) }),
    expect.objectContaining({ kind: 'pending', items: expect.arrayContaining([expect.objectContaining({ body: expect.stringContaining('待补一份校验报告') })]) }),
    expect.objectContaining({ kind: 'interaction', items: expect.arrayContaining([expect.objectContaining({ body: '这是完整轮次的最终回答' })]) }),
    expect.objectContaining({ kind: 'interrupted', items: expect.arrayContaining([expect.objectContaining({ body: '这是一段可见的半截输出' })]) }),
    expect.objectContaining({ kind: 'file', items: expect.arrayContaining([expect.objectContaining({ commit: 'file-version' })]) }),
  ]));
  expect(result.input.body).not.toMatch(/OTHER_SCOPE|UNRELATED_ROLE|AFTER_CUT|不应传入|隐藏答复正文|不应重复收集的整轮文本/);
  const speech = result.blocks.filter(block => block.kind === 'interaction')
    .flatMap(block => block.items.filter(item => item.source.kind === 'round' && item.source.attemptId === segmented));
  expect(speech).toMatchObject(['正在核实', '已核实完毕'].map((body, index) => ({ body,
    source: { sourceId: JSON.stringify([segmented, 'action', `speech/segmented/${index}`, null]) } })));
  const finalReplyBlocks = result.blocks.filter(block => block.items.some(item => 'body' in item && item.body === '这是完整轮次的最终回答'));
  expect(finalReplyBlocks.map(block => block.kind)).toEqual(['interaction']);
});

it('keeps identical fixed-cut assignment text, file and digest across claim, delivery, rework and collection', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const job = offered(f, '固定水位前的目标');
  const file = storedArtifact(f, job.assignmentId);
  const queuedCut = watermark(f.db);
  const queued = prepare(f);
  expect(queued).toMatchObject({ ok: true, input: { body: expect.not.stringContaining('固定水位前的目标') } });
  const opened = consume(f);
  const cut = watermark(f.db);
  const blocks = [{ kind: 'objective', sources: [source(job.assignmentId)] }, { kind: 'file', sources: [file] }] as const;
  const first = prepare(f, blocks, cut);
  expect(first).toMatchObject({ ok: true, input: { body: expect.stringContaining('固定水位前的目标') },
    blocks: expect.arrayContaining([expect.objectContaining({ kind: 'file' })]) });
  const automatic = prepare(f, undefined, cut);
  delivered(f, job.assignmentId, editor, opened);
  expect(prepare(f, undefined, queuedCut)).toEqual(queued);
  applied(execute(f.writer, { ...header, target: ceo, method: 'assignments.returnForRework', commandId: 'late-rework',
    params: { assignmentId: job.assignmentId, messageId: 'late-rework-mail', body: '水位后退回' } },
  owner, f.assignments['assignments.returnForRework']));
  expect(prepare(f, blocks, cut)).toEqual(first);
  expect(prepare(f, undefined, cut)).toEqual(automatic);
});

it('does not turn another role’s reply chain and acceptance criteria into required material', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  function send(id: string, recipients: RoleAddress[], replyTo?: string) {
    f.write(tx => {
      const membership = tx.readRow(membershipRef('shared'));
      const sent = sendMessage({ ...header, commandId: id, method: 'conversation.send', params: {
        conversationId: 'shared', messageId: id, recipients, body: id, workspace: studio, ...business('a'),
        ...(replyTo && { causeKind: 'message', causeId: replyTo }),
      } }, { sender: author(), hasRole: () => true, workspace: studio, commitSequence: tx.commitSequence,
        ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
      });
      tx.apply(sent.changes);
    });
  }
  send('shared-message', [editor, ceo]);
  send('ceo-reply', [ceo], 'shared-message');
  const foreignJob = (applied(f.offer(business('a'), 'ceo-job', studio, ceo, ceo)) as AssignmentView).assignment;
  const delivery = delivered(f, foreignJob.assignmentId, ceo);
  applied(execute(f.writer, { ...header, target: ceo, method: 'assignments.putTodo', commandId: 'ceo-todo',
    expectedVersion: 0, params: { assignmentId: foreignJob.assignmentId, todoId: 'ceo-todo', title: 'CEO 的待办',
      status: 'next', acceptance: 'CEO 的验收约束' } }, owner, f.assignments['assignments.putTodo']));

  const base = { holder: host, role: ceo, author: author(), ...business('a'), occurredAtMs: 7 };
  const correction = originalRecord({ ...base, author: { ...world, kind: 'owner', subjectId: owner.subjectId },
    sourceId: 'ceo-correction', kind: 'correction', body: '只对 CEO 发出的纠偏', commandId: 'ceo-correction' });
  const replyId = originalId({ holder: ceo, sourceId: 'ceo-reply' });
  const deliveredRecordId = originalId({ holder: ceo, sourceId: delivery.deliveryId });
  f.write(tx => {
    const deliveredRecord = tx.readRow({ domain: 'memory.original', id: deliveredRecordId })!.value as OriginalRecord;
    tx.apply(appendOriginal(tx, correction, [explicitRelation(correction.recordId, 'corrects', replyId)]));
    tx.apply(appendOriginal(tx, deliveredRecord, [explicitRelation(deliveredRecord.recordId, 'reply', replyId)]));
  });

  expect(prepare(f)).toMatchObject({ ok: true, input: { body: expect.not.stringContaining('shared-message') } });
  f.post(business('a'), 'wake-editor', studio, editor);
  f.finish(consume(f).frame);
  const automatic = prepare(f);
  if (!automatic.ok) throw Error(JSON.stringify(automatic));
  expect(automatic.input.body).toContain('shared-message');
  expect(automatic.input.body).not.toMatch(/ceo-reply|ceo-job|只对 CEO 发出的纠偏|CEO 的验收约束/);
  const foreignCorrection = source(correction.sourceId);
  const foreignAcceptance = { kind: 'todo', assignmentId: foreignJob.assignmentId, todoId: 'ceo-todo', field: 'acceptance' } as const;
  for (const selection of [
    { kind: 'correction', sources: [foreignCorrection] }, { kind: 'constraint', sources: [foreignCorrection] },
    { kind: 'constraint', sources: [foreignAcceptance] },
  ] as const) expect(prepare(f, [selection])).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'notTransferable' });
  expect(prepare(f, [{ kind: 'interaction', sources: [foreignCorrection, foreignAcceptance] }])).toMatchObject({
    ok: true, blocks: [{ kind: 'interaction', items: [{ body: '只对 CEO 发出的纠偏' }, { body: 'CEO 的验收约束' }] }],
  });
});

it('uses both canonical work IDs and original letters for visibility and block deduplication', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const secret = offered(f, 'BLIND_ASSIGNMENT_BODY');
  const secretDelivery = delivered(f, secret.assignmentId);
  const publicWork = offered(f, 'VISIBLE_ONCE');
  const publicDelivery = delivered(f, publicWork.assignmentId);
  sealed(f, [source(secret.assignmentId), source(secretDelivery.deliveryId)]);
  const pair = (kind: 'objective' | 'progress', canonical: string, alias: string) => [
    { kind, sources: [source(canonical)] }, { kind, sources: [source(alias)] },
  ] as const;
  const result = prepare(f, [
    ...pair('objective', secret.assignmentId, secret.origin.messageId),
    ...pair('progress', secretDelivery.deliveryId, secretDelivery.mail.messageId),
    ...pair('objective', publicWork.assignmentId, publicWork.origin.messageId),
    ...pair('progress', publicDelivery.deliveryId, publicDelivery.mail.messageId),
  ]);
  if (!result.ok) throw Error(JSON.stringify(result));
  expect(result.input.body).not.toContain('BLIND_ASSIGNMENT_BODY');
  expect(result.omissions.filter(row => row.reason === 'unavailable')).toHaveLength(4);
  expect(result.omissions.filter(row => row.reason === 'duplicate')).toHaveLength(2);
  expect(result.blocks.flatMap(block => block.items.map(item => item.source))).toEqual([
    source(publicWork.assignmentId), source(publicDelivery.deliveryId),
  ]);
});

it('keeps signed rejection and approval-card replies as full corrections while the opening remains historical', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.post(business('a'), 'start', studio, editor);
  const { round, frame, input } = f.open(editor, business('a'), studio);
  f.accept(frame);
  const target = { kind: 'pullRequestMerge', pullRequest: { repository: 'repo', number: 4 }, targetBranch: 'main',
    headSha: 'a'.repeat(40), strategy: 'squash' } as const;
  const actionId = 'action';
  const sourceId = JSON.stringify([round.attemptId, 'action', 'tool', 'tool']);
  const vendorTarget = { round, vendorConnectionGeneration: 1, vendorSessionId: round.sessionId };
  const reportHeader = { ...frame.header, requestId: 'tool-command' };
  f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...reportHeader }, frame.tree, {
    kind: 'driver.approvalPending', header: reportHeader, target: vendorTarget, sourceRef: 'tool', toolCallId: 'tool',
    vendorRequestId: 'request', parameterDigest: 'a'.repeat(64),
  }, 700));
  const live: LiveManagedAction = { binding: { ...business('a'), actionId, operation: 'git.merge', target, execution: host,
    originalAction: { ...business('a'), sourceId, originalRef: 'tool', commandId: 'tool-command', causeId: 'start', holder: host,
      round, settingsVersion: input.settingsVersion },
    mailbox: { role: editor, conversationId: 'owner/editor', messageId: 'approval-opening' }, parameterDigest: 'tool-digest',
    request: { kind: 'vendor', target: vendorTarget,
      toolCallId: 'tool', vendorRequestId: 'request' }, expiresAtMs: 2000 }, parameters: { strategy: 'squash' }, coverage: [] };
  let observed = live;
  const lookup: LookupManagedAction = (_tx, id) => id === actionId ? observed : undefined;
  const now = () => 1000;
  const approval = applied(execute(f.writer, { ...header, method: 'approvals.request', commandId: 'ask',
    params: { actionId, target, operation: live.binding.operation, parameters: live.parameters } }, owner, requestApprovalHandler(lookup, now)));
  const opening = [{ kind: 'approval', sources: [source('approval-opening')] }] as const;
  const openingCut = watermark(f.db);
  const openingBefore = prepare(f, opening, openingCut);
  const pinnedTarget = { ...target, baseSha: 'b'.repeat(40) };
  observed = { ...live, binding: { ...live.binding, target: pinnedTarget } };
  applied(execute(f.writer, { ...header, method: 'approvals.request', commandId: 'pin',
    params: { actionId, target: pinnedTarget, operation: live.binding.operation, parameters: live.parameters } },
  owner, requestApprovalHandler(lookup, now)));
  expect(prepare(f, opening, openingCut)).toEqual(openingBefore);
  expect(openingBefore).toMatchObject({ ok: true, blocks: [{ kind: 'approval', items: [{ historicalApproval: true }] }] });
  const card = f.write(tx => readApprovalCard(tx, { approvalId: approval.approvalId }, owner, lookup, now()));
  const command = { ...header, commandId: 'reject', method: 'approvals.reject' as const, expectedVersion: card.version,
    params: { approvalId: approval.approvalId, actionId, bindingDigest: card.action.bindingDigest, reason: '完整的驳回理由' } };
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: world, controlId: 'handoff-proof', publicKey };
  const challenge = applied(issueOwnerChallenge(f.writer, { ...header, commandId: 'challenge', method: 'owner.challenge',
    params: challengeRequest(command, approval.approvalId) }, owner, control, now));
  const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
  const decision = applied(executeApprovalOwnerChange(f.writer, { ...command, params: { ...command.params, proof } },
    owner, control, lookup, now)) as ApprovalDecision;
  const beforeRead = prepare(f);
  expect(beforeRead).toMatchObject({ ok: true, input: { body: expect.not.stringContaining('完整的驳回理由') } });
  f.finish(frame);
  f.finish(consume(f).frame);
  const rejected = prepare(f);
  if (!rejected.ok) throw Error(JSON.stringify(rejected));
  const decisionRecord = f.write(tx => tx.readRow({ domain: 'memory.original', id: originalId({ holder: host, sourceId: decision.decisionId }) })?.value);
  expect(decisionRecord).toMatchObject({ kind: 'rejection', sourceId: decision.decisionId });
  expect(rejected.blocks.flatMap(block => block.items).filter(item => 'body' in item && item.body.includes('完整的驳回理由')))
    .toMatchObject([{ body: '老板已驳回 git.merge。\n完整的驳回理由' }]);

  const decisionRef = source(decision.decisionId);
  expect(prepare(f, [{ kind: 'correction', sources: [decisionRef] }])).toMatchObject({
    ok: true, blocks: [{ kind: 'correction', items: [{ source: decisionRef, body: '完整的驳回理由' }] }],
  });
  for (const holder of [{ ...host, instanceId: 'other-instance' }, { ...host, deviceId: 'other-device' }]) {
    const forged = { ...decisionRef, holder };
    expect(prepare(f, [{ kind: 'interaction', sources: [forged] }])).toMatchObject({
      ok: true, blocks: [], omissions: [{ sources: [forged], reason: 'unavailable' }],
    });
  }

  f.write(tx => {
    const membership = tx.readRow(membershipRef('owner/editor'))!;
    const sent = sendMessage({ ...header, commandId: 'owner-reply', method: 'conversation.send', params: {
      conversationId: 'owner/editor', messageId: 'owner-reply', recipients: [editor], causeKind: 'action', causeId: actionId,
      body: '老板的普通回复，请保留新的说明', workspace: studio, ...business('a'),
    } }, { sender: { ...world, kind: 'owner', subjectId: owner.subjectId }, hasRole: () => true, workspace: studio,
      commitSequence: tx.commitSequence, membership: { version: membership.version, value: membership.value as ConversationMembership } });
    tx.apply(sent.changes);
  });
  f.post(business('a'), 'wake-approval', studio, editor);
  f.finish(consume(f).frame);
  const blocks = [{ kind: 'approval', sources: [source('approval-opening')] },
    { kind: 'correction', sources: [source('owner-reply')] }] as const;
  const cut = watermark(f.db);
  const before = prepare(f, blocks, cut);
  expect(before).toMatchObject({ ok: true, blocks: [
    { kind: 'correction', items: [{ body: '老板的普通回复，请保留新的说明' }] },
    { kind: 'approval', items: [{ historicalApproval: true }] },
  ] });
  expect(prepare(f, blocks, cut)).toEqual(before);
  expect(prepare(f, [{ kind: 'interaction', sources: [source('approval-opening')] }])).toMatchObject({
    ok: true, blocks: [], omissions: [{ reason: 'notTransferable' }],
  });
  expect(prepare(f, [...blocks, { kind: 'correction', sources: [source('latest-missing')] }])).toMatchObject({
    ok: false, code: 'INVALID_ARGUMENT', reason: 'unavailable', sources: [source('latest-missing')],
  });
});

it('retains independent corrections and reports the real omission reason and source method', () => {
  const input = { settings: '', settingsVersion: '', mailbox: editor, memoryTools: [] };
  const first = source('first');
  const second = source('second');
  const old = source('old');
  const large = source('too-large');
  const candidates = [
    { kind: 'correction', sources: [first], items: [{ source: first, body: '指令甲' }], sequence: 3, correctionTopic: 'one' },
    { kind: 'correction', sources: [second], items: [{ source: second, body: '指令乙' }], sequence: 2, correctionTopic: 'two' },
    { kind: 'correction', sources: [old], items: [{ source: old, body: '旧指令甲' }], sequence: 1, correctionTopic: 'one' },
    { kind: 'objective', sources: [large], items: [{ source: large, body: 'x'.repeat(target.contextTokens) }], sequence: 4 },
    { kind: 'interaction', sources: [large], items: [{ source: large, body: 'x'.repeat(target.contextTokens) }], sequence: 4 },
    { kind: 'tool', sources: [large], reason: 'unavailable' },
    { kind: 'tool', sources: [large], reason: 'notTransferable' },
  ] as const;
  const args = { handoffId: 'local-input', sourceWatermark: 7, target, input };
  const carry = carryHandoffInput({ ...args, candidates });
  if (!carry.ok) throw Error(JSON.stringify(carry));
  expect(carry.blocks.flatMap(block => block.items.map(item => item.source))).toEqual([first, second]);
  expect(carry.omissions.map(omission => [omission.kind, omission.reason])).toEqual([
    ['correction', 'superseded'], ['objective', 'capacity'], ['interaction', 'capacity'],
    ['tool', 'notTransferable'], ['tool', 'unavailable'],
  ]);
  expect(carry.omissions[0]?.entries).toEqual([{ source: old, method: 'memory.graph' }]);
  expect(carryHandoffInput({ ...args, candidates: [...candidates].reverse() })).toEqual(carry);
  expect(carryHandoffInput({ ...args, candidates: [{ kind: 'constraint', sources: [large], reason: 'notTransferable' }] })).toMatchObject({
    ok: false, code: 'INVALID_ARGUMENT', reason: 'notTransferable',
  });
});
