import { expect, it, onTestFinished } from 'vitest';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { canonicalJson, type MessageAuthor } from '@rawdesk/contracts/base';
import type { ActivityDetail, RoundInput } from '@rawdesk/contracts/driver';
import type { ArtifactVersion, Worktree } from '@rawdesk/contracts/work';
import { originalId, originalRecord } from '@rawdesk/memory/originals';
import type { HandoffSource } from '@rawdesk/occupancy/handoff-input';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { prepareHandoffMaterial } from '../../../src/execution/handoff-material.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { put } from '../../../src/execution/wake.js';
import { business, ceo, company, editor, fixture, host, studio } from '../task-4/fixture.js';

const author = (role = ceo): MessageAuthor => ({ ...company, kind: 'role', subjectId: role.roleId });
const source = (sourceId: string) => ({ kind: 'original', sourceId, holder: host } as const);
const target = { configurationDigest: 'target-config-42', contextTokens: 8_000, outputReserveTokens: 512,
  estimateMarginTokens: 256, toolDescriptions: 'memory.graph: retrieve original records by source' };

it('freezes a measured carry for the target role and keeps clear free of old input', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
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
  const reasoning = activity('reasoning', 'PRIVATE_REASONING', { kind: 'vendorEvent' });
  const approval = activity('approval', '{"decisionId":"OLD_APPROVAL_TOKEN"}', { kind: 'approval' });
  const tool = activity('tool', '已记录的工具结果', { kind: 'toolResult', toolCallId: 'tool' });

  function original(sourceId: string, body: string, kind: 'correction' | 'message' = 'message') {
    const record = originalRecord({ holder: host, sourceId, role: editor, author: author(), body, kind,
      commandId: sourceId, occurredAtMs: 42 });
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
  const offer = f.offer(business('a'), 'assignment-offer', studio);
  if (!('result' in offer)) throw new Error('Expected a committed assignment');
  const assignmentId = (offer.result as { assignment: { assignmentId: string } }).assignment.assignmentId;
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
  const currentMail = { ...frame.inputs[0], body: '本轮新信' };
  const requestBytes = (body: string | undefined) => {
    const inputs: RoundInput[] = body ? [{ ...currentMail, body, messageId: 'handoff',
      sender: { ...company, kind: 'system', subjectId: 'handoff' } }, currentMail] : [currentMail];
    return Buffer.from(canonicalJson({ settings: clear.settings, tools: clear.memoryTools, inputs }), 'utf8');
  };
  const bytes = requestBytes(carry.input.body).toString('utf8');
  expect(bytes).toContain('半截可见回复：正在验证');
  expect(bytes).toContain('最新纠偏：用已签的文件');
  expect(bytes).toContain('必要约束：保留原派单');
  expect(bytes).toContain('已证进展：校验完成');
  expect(bytes).toContain('assignment-offer');
  expect(bytes).toContain('historicalApproval');
  expect(bytes).toContain('已记录的工具结果');
  expect(bytes).toContain('file-commit');
  expect(bytes).toContain('50000');
  for (const excluded of ['旧做法已撤回', 'PRIVATE_REASONING', 'LATE_TOOL_BODY', 'OLD_APPROVAL_TOKEN', 'LARGE_OPTIONAL',
    'HIDDEN_SOURCE', 'HIDDEN_BLIND_REPLY', 'PRIVATE_CONTENT_PATH', 'blind-source', 'sealed']) expect(bytes).not.toContain(excluded);
  expect(requestBytes(undefined).toString('utf8')).not.toMatch(/半截|最新纠偏|必要约束|已证进展|file-commit|historicalApproval/);
  expect(carry.budget.materialTokens).toBe(Buffer.byteLength(carry.input.body));
  expect(carry.blocks.map(block => block.kind)).toEqual([
    'correction', 'constraint', 'objective', 'progress', 'interrupted', 'file', 'tool', 'approval',
  ]);
  expect(carry.omissions).toEqual(expect.arrayContaining([
    { kind: 'correction', sources: [old], reason: 'superseded' },
    { kind: 'interaction', sources: [progress], reason: 'duplicate' },
    { kind: 'interaction', sources: [large, progress], reason: 'capacity' },
    { kind: 'interrupted', sources: [reasoning], reason: 'notTransferable' },
    { kind: 'tool', sources: [late], reason: 'unavailable' },
    { kind: 'interaction', sources: [blindSource], reason: 'unavailable' },
    { kind: 'interaction', sources: [{ kind: 'blindReply', conversationId: 'panel', replyId: 'sealed' }], reason: 'unavailable' },
  ]));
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
    budget: { estimateMarginTokens: 0 }, omissions: expect.arrayContaining([{ kind: 'file', sources: [file], reason: 'unavailable' }]) });
});
