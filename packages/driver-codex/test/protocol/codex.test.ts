import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { ApprovalPending, FormPending, RoundInput, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { executionDigest, type ExecutionFrame, type ExecutionIntent,
  type LiveExecution, type SessionObservation } from '@rawdesk/contracts/harness';
import { CodexAppServer, initializeCodex, openCodexThread, type CodexHost, type CodexStdio } from '../../src/app-server.js';
import { codexCapabilities } from '../../src/capabilities.js';
import { CodexMeter, fields, observedModel, observedSkillRead, turnObservations, windowReadings, type Fields, type TurnBinding } from '../../src/events.js';

function stream(name: string): Fields[] {
  const url = new URL('../../../../fixtures/provider-streams/codex/' + name + '.jsonl', import.meta.url);
  return readFileSync(url, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
const device = { deviceId: 'mac', instanceId: 'instance' };
const role = { ...device, worldId: 'c', roleId: 'worker' };
const header = { protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine', requestId: 'cmd', sender: device, receiver: device };
const session = { tree: { treeId: 'tree', launchId: 'agent', treeGeneration: 1 }, vendorInstanceId: 'cli', driverLaunchId: 'host' };
const evidence = { header, sourceRef: 'raw:1', sequence: 1, observedAtMs: 1 };
function target(thread: string, turn: string): VendorRoundRef {
  return { vendorConnectionGeneration: 1, vendorRoundId: turn, vendorSessionId: thread, round: {
    role, roundId: turn, attemptId: 'attempt-' + turn, sessionId: 's', occupancyGeneration: 1 } };
}
function frame(t: VendorRoundRef, intent: ExecutionIntent, original = 'original', digest?: string): ExecutionFrame {
  const permit = { permitId: 'p', consumptionId: 'usage', intentId: 'i', reservationId: 'r', binding: {
    round: t.round, execution: device, scope: 'node' as const, worldId: t.round.role.worldId, scopeId: 'b', relationVersion: 1, ruleVersion: 1, grantVersion: 1,
    accountRef: 'account', accountConfigVersion: '1', accountWindowIds: [], driverVersion: 'cli', model: 'm', settingsVersion: 'v1' } };
  const base = { kind: 'harness.execute' as const, header, session, target: t, originalRequestId: original, permit };
  const parameterDigest = intent.kind === 'permissionReply' || intent.kind === 'formReply' ? digest! : executionDigest({ ...base, intent });
  return { ...base, intent, parameterDigest };
}
function rig(thread: string) {
  const reports: SessionObservation[] = [];
  const io: CodexStdio = { request: vi.fn(async () => ({ result: {} as Fields, evidence })),
    finishRequest: vi.fn(), respond: vi.fn(async () => ({ state: 'possiblySent', sourceRef: 'reply' } as const)), initialized: vi.fn(async () => {}) };
  const host: CodexHost = { session, accountRef: 'account', vendorConnectionGeneration: 1,
    activeTurn: vi.fn(), sessionEvent: vi.fn(), live: vi.fn(), claim: vi.fn(), bindTurn: vi.fn(), credential: vi.fn(() => 'private-value'),
    report: r => reports.push(r), lookupTurn: (th, turn) => ({ target: target(th, turn), consumptionId: 'usage-' + turn }) };
  const grant = (f: ExecutionFrame, extra: Partial<LiveExecution> = {}) => vi.mocked(host.live).mockReturnValue({
    link: { ...header, local: device, peer: device }, execution: { ...f, ...extra } });
  return { driver: new CodexAppServer(io, host, thread, 'start'), io, host, grant, reports };
}
const mail: RoundInput = { messageId: 'letter', conversationId: 'c', body: 'message', recipients: [role],
  sender: { ...device, worldId: 'c', kind: 'owner', subjectId: 'owner' },
  workspace: { ownerDeviceId: device.deviceId, rootId: 'root', relativePath: '.' } };

it('differences raw thread totals across turns, restores the checkpoint, and leaves missing usage absent', () => {
  const samples = stream('thread-meter').map(f => fields(f.params));
  const thread = String(samples[0]!.threadId);
  const { driver } = rig(thread);
  const report = (meter: CodexMeter, p: Fields, seq: number) => {
    const t = target(thread, String(p.turnId));
    return turnObservations('thread/tokenUsage/updated', p, { target: t, model: 'observed', consumptionId: 'usage-' + t.vendorRoundId },
      meter, session, { ...evidence, sequence: seq, sourceRef: 'raw:' + seq });
  };
  const read = (meter: CodexMeter, p: Fields, seq: number) => {
    const [r] = report(meter, p, seq);
    if (r?.kind !== 'driver.meterReading') throw Error('missing measurement');
    expect(getValidator()(r)).toBe(true);
    return r.usage.reading.tokens;
  };
  expect(read(driver.meter, samples[0]!, 1)).toEqual({ input: 14924, cacheRead: 0, cacheCreation: 0, output: 37 });
  read(driver.meter, samples[1]!, 2);
  read(driver.meter, samples[2]!, 3);
  expect(read(driver.meter, samples[3]!, 4)).toEqual({ input: 440, cacheRead: 14720, cacheCreation: 0, output: 44 });
  for (let i = 4; i < 7; i++) read(driver.meter, samples[i]!, i + 1);
  const resumed = new CodexMeter(JSON.parse(JSON.stringify(driver.meter.checkpoint)), false);
  expect(report(resumed, samples[7]!, 8)).toEqual([]); // Different turn, same total.
  expect(report(resumed, samples[0]!, 9)).toEqual([]); // Delayed lower reading.
  expect(read(resumed, samples[8]!, 10)).toEqual({ input: 26218, output: 44, cacheCreation: 0, cacheRead: 0 });
  expect(read(resumed, samples[9]!, 11)).toEqual({ input: 316, output: 13, cacheCreation: 0, cacheRead: 25984 });
  expect(report(new CodexMeter({ threadId: thread }, false), samples[7]!, 8)).toEqual([]);
  const [earlyStop] = stream('early-stop');
  const [early] = rig('early-thread').driver.observe(earlyStop!, evidence);
  expect(early).toMatchObject({ kind: 'driver.terminal', state: 'interrupted' });
  expect(early).not.toHaveProperty('reading');
});

it('charges cache writes once and keeps other deltas when an optional counter disappears across turns', () => {
  const meter = new CodexMeter({ threadId: 't' }, true);
  function update(turnId: string, input: number, read: number, output: number, write?: number) {
    const total = { totalTokens: input + output, inputTokens: input, cachedInputTokens: read, outputTokens: output,
      ...(write !== undefined && { cacheWriteInputTokens: write, reasoningOutputTokens: 0 }) };
    return meter.update({ threadId: 't', turnId, tokenUsage: { total } },
      { target: target('t', turnId), consumptionId: turnId }, evidence)?.tokens;
  }
  expect(update('a', 5, 2, 3, 1)).toEqual({ input: 2, cacheRead: 2, cacheCreation: 1, output: 3 });
  expect(update('b', 5, 2, 3)).toBeUndefined();
  expect(update('b', 7, 3, 4, 3)).toBeUndefined(); // Impossible cache overlap cannot advance the checkpoint.
  expect(update('b', 9, 3, 4, 3)).toEqual({ input: 1, cacheRead: 1, cacheCreation: 2, output: 1 });
  expect(update('c', 12, 4, 5)).toEqual({ input: 2, cacheRead: 1, output: 1 });
  expect(update('d', 15, 6, 6, 5)).toEqual({ input: 1, cacheRead: 2, output: 1 });
  expect(update('e', 18, 7, 7, 6)).toEqual({ input: 1, cacheRead: 1, cacheCreation: 1, output: 1 });
});

it('keeps the interrupted round, declined tool, and late command result on their original rounds', () => {
  const samples = stream('late-item');
  const { driver } = rig('sample-2');
  const records = samples.flatMap((f, i) => driver.observe(f, { ...evidence, sequence: i + 1 }));
  expect(records.map(r => r.kind)).toEqual(['driver.activity', 'driver.terminal', 'driver.activity',
    'driver.toolResult', 'driver.terminal', 'driver.toolResult']);
  expect(records[1]).toMatchObject({ state: 'interrupted', target: { vendorRoundId: 'sample-3' } });
  expect(records[1]).not.toHaveProperty('reading');
  expect(records[3]).toMatchObject({ kind: 'driver.toolResult', toolCallId: 'sample-4', target: { vendorRoundId: 'sample-5' } });
  expect(JSON.parse((records[3] as { body: string }).body)).toMatchObject({ status: 'declined' });
  expect(records[4]).toMatchObject({ state: 'completed', target: { vendorRoundId: 'sample-5' } });
  expect(records[5]).toMatchObject({ target: { vendorRoundId: 'sample-3' }, toolCallId: 'sample-1' });
  for (const r of records) expect(getValidator()(r)).toBe(true);
  expect(rig('other').driver.observe(samples[0]!, evidence)).toEqual([]);
});

it('replaces account windows from the bound connection and preserves the explicit ordinary-usage and credits readings', async () => {
  const [read, updated] = stream('account');
  const { driver, io } = rig('t');
  vi.mocked(io.request).mockResolvedValue({ result: fields(read!.result), evidence });
  const snapshot = await driver.readRateLimits();
  expect(io.request).toHaveBeenCalledWith('account/rateLimits/read', {});
  driver.observe(updated!, evidence);
  driver.observe(updated!, evidence);
  expect(driver.account).toEqual(snapshot);
  expect(driver.account).toMatchObject({ accountRef: 'account', ordinaryUsageAllowed: true, buckets: {
    codex: { primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796792350 },
      secondary: null, credits: { hasCredits: true, unlimited: false } } } });
});

it('shares pending and applied skill roots only on the same connection and replaces or clears changed snapshots', async () => {
  const { io } = rig('t');
  const other = rig('t').io;
  const response = { result: { thread: { id: 't' } }, evidence };
  for (const conn of [io, other]) vi.mocked(conn.request).mockResolvedValue(response);
  const settings = { cwd: '/work', developerInstructions: 'role', skillRoots: ['/a', '/a'],
    roleMcp: { name: 'role', url: 'http://127.0.0.1:12345/role' } };
  const roots = (conn: CodexStdio) => vi.mocked(conn.request).mock.calls
    .filter(([method]) => method === 'skills/extraRoots/set').map(([, params]) => params.extraRoots);
  await Promise.all([openCodexThread(io, settings), openCodexThread(io, settings, 't')]);
  await openCodexThread(io, { ...settings, skillRoots: ['/a'] }, 't');
  await openCodexThread(other, settings);
  expect(roots(io)).toEqual([['/a']]);
  expect(roots(other)).toEqual([['/a']]);
  await openCodexThread(io, { ...settings, skillRoots: ['/b'] });
  vi.mocked(io.request).mockRejectedValueOnce(Error('failure on replacement'));
  await expect(openCodexThread(io, settings)).rejects.toThrow('failure on replacement');
  await openCodexThread(io, { ...settings, skillRoots: [] });
  await openCodexThread(io, settings);
  await initializeCodex(io);
  await openCodexThread(io, settings);
  expect(roots(io)).toEqual([['/a'], ['/b'], ['/a'], [], ['/a'], ['/a']]);
});

it('retries failed registrations and keeps an unsupported discovery method non-blocking', async () => {
  const { io } = rig('t');
  vi.mocked(io.request).mockRejectedValueOnce(Error('transient failure')).mockRejectedValueOnce(Error('-32601'))
    .mockResolvedValue({ result: { thread: { id: 't' } }, evidence });
  const settings = { cwd: '/work', developerInstructions: 'role', skillRoots: ['/a'],
    roleMcp: { name: 'role', url: 'http://127.0.0.1:12345/role' } };
  await expect(openCodexThread(io, settings)).rejects.toThrow('transient failure');
  await openCodexThread(io, settings);
  await openCodexThread(io, settings, 't');
  expect(vi.mocked(io.request).mock.calls.map(([method]) => method))
    .toEqual(['skills/extraRoots/set', 'skills/extraRoots/set', 'thread/start', 'thread/resume']);
});

it('uses the same thread for settings and resume, returning the history only to the caller', async () => {
  const { io, driver, reports } = rig('t');
  const settings = { cwd: '/work', model: 'new', developerInstructions: 'new instructions', skillRoots: ['/work/skills'],
    roleMcp: { name: 'role', url: 'http://127.0.0.1:12345/role' } };
  await initializeCodex(io);
  expect(io.initialized).toHaveBeenCalledOnce();
  const history = [{ id: 'old', items: [{ type: 'commandExecution' }] }];
  vi.mocked(io.request).mockResolvedValue({ result: { thread: { id: 't', turns: history }, approvalPolicy: 'never' }, evidence });
  const result = await openCodexThread(io, settings, 't');
  expect(result.history).toEqual(history);
  expect(io.request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 't',
    approvalPolicy: 'never', sandbox: 'danger-full-access', developerInstructions: 'new instructions' }));
  await driver.setModel('new');
  await driver.reloadMcp();
  expect(io.request).toHaveBeenCalledWith('thread/settings/update', { threadId: 't', model: 'new' });
  expect(io.request).toHaveBeenCalledWith('config/mcpServer/reload', {});
  expect(reports).toEqual([]);
  const [tool1, tool2, context1, context2] = stream('settings');
  for (const [tool, context, model, marker] of [[tool1!, context1!, 'gpt-6-luna', 'MINT43'],
    [tool2!, context2!, 'gpt-5.6-luna', 'CORAL79']] as const) {
    const p = fields(tool.params);
    const t = target(String(p.threadId), String(p.turnId));
    expect(observedModel(context, t)).toBe(model);
    const [r] = rig(t.vendorSessionId).driver.observe(tool, evidence);
    expect(r).toMatchObject({ kind: 'driver.toolResult', body: expect.stringContaining(marker), target: t });
  }
});

it('sends only the verified intent, marks steer accepted and claims interrupt once for its original turn', async () => {
  const { driver, grant, io, reports } = rig('t');
  const t = target('t', 'one');
  const send = frame(t, { kind: 'intervene', inputs: [mail] });
  grant(send);
  vi.mocked(io.request).mockResolvedValue({ result: { turnId: 'one' }, evidence });
  await expect(driver.execute({ ...send, parameterDigest: 'wrong' })).rejects.toThrow('ACCESS_DENIED');
  await driver.execute(send);
  expect(io.request).toHaveBeenCalledWith('turn/steer', expect.objectContaining({ expectedTurnId: 'one' }), header.requestId);
  expect(reports.map(r => r.kind)).toEqual(['driver.accepted']);
  const steerText = vi.mocked(io.request).mock.calls[0]![1].input as { text: string }[];
  const [prefix, batch] = steerText[0]!.text.split('\n');
  expect(prefix).toBe('以下为轮中来信。');
  expect(JSON.parse(batch!)).toEqual([{ ...mail, priority: '老板，优先' }]);
  vi.mocked(io.request).mockRejectedValueOnce(Error('expectedTurnId mismatch'));
  await expect(driver.execute(send)).rejects.toThrow('expectedTurnId mismatch');
  const cancel = frame(t, { kind: 'interrupt' });
  grant(cancel);
  await driver.execute(cancel);
  await driver.execute(cancel);
  expect(vi.mocked(io.request).mock.calls.filter(([m]) => m === 'turn/interrupt')).toEqual([
    ['turn/interrupt', { threadId: 't', turnId: 'one' }, header.requestId] ]);
  expect(reports.map(r => r.kind)).toEqual(['driver.accepted', 'driver.vendorReply']);
});

it('answers an unlisted or expired permission once on its original numeric RPC id', async () => {
  const [request, resolved] = stream('approval');
  for (const basis of ['notListed', 'expired'] as const) {
    const { driver, grant, io } = rig('sample-1');
    const [pending] = driver.observe(request!, evidence) as [ApprovalPending];
    expect(getValidator()(pending)).toBe(true);
    const f = frame(pending.target, { kind: 'permissionReply', actionId: 'action', toolCallId: pending.toolCallId,
      basis, decision: basis === 'notListed' ? 'allow' : 'deny' }, pending.vendorRequestId, pending.parameterDigest);
    grant(f, { permission: { basis, request: pending } });
    await driver.execute(f);
    expect(io.respond).toHaveBeenCalledWith(0, { decision: basis === 'expired' ? 'decline' : 'accept' });
    expect(driver.observe(resolved!, evidence)).toMatchObject([{ kind: 'driver.activity', body: expect.stringContaining('serverRequest/resolved') }]);
    await expect(driver.execute(f)).rejects.toThrow('Codex request no longer matches');
    expect(io.respond).toHaveBeenCalledOnce();
  }
});

it('declines only unanswered permissions when the original peer disconnects', async () => {
  const { driver, grant, io } = rig('thread');
  const params = { threadId: 'thread', turnId: 'turn', itemId: 'call' };
  const ask = (id: number, method: string) => driver.observe({ id, method, params }, evidence)[0] as ApprovalPending;
  const sent = ask(0, 'item/commandExecution/requestApproval');
  const command = ask(1, 'item/commandExecution/requestApproval');
  const permission = ask(2, 'item/permissions/requestApproval');
  const [, form] = driver.observe({ id: 3, method: 'mcpServer/elicitation/request', params: { threadId: 'thread', turnId: 'turn',
    mode: 'form', message: 'Name?', requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } } } }, evidence) as [unknown, FormPending];
  const f = frame(sent.target, { kind: 'permissionReply', actionId: 'action', toolCallId: sent.toolCallId,
    basis: 'notListed', decision: 'allow' }, sent.vendorRequestId, sent.parameterDigest);
  grant(f, { permission: { basis: 'notListed', request: sent } });
  await driver.execute(f);
  expect(driver.disconnectPermissions()).toEqual([command, permission]);
  expect(driver.disconnectPermissions()).toEqual([]);
  expect(vi.mocked(io.finishRequest).mock.calls).toEqual([[1, { result: { decision: 'decline' } }],
    [2, { result: { permissions: {}, scope: 'turn' } }]]);
  const answer = frame(form.target, { kind: 'formReply', answers: [{ fieldId: 'answer', text: 'ok' }] }, form.vendorRequestId, form.parameterDigest);
  grant(answer, { form });
  await driver.execute(answer);
  expect(io.respond).toHaveBeenLastCalledWith(3, { action: 'accept', content: { answer: 'ok' }, _meta: null });
});

it('keeps a secret form field name until the trusted reply and rejects non-secret requestUserInput questions', async () => {
  const { driver, grant, io } = rig('thread');
  const [form] = driver.observe({ id: 'q', method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn',
    questions: [{ id: 'secret', question: 'private label', isSecret: true }] } }, evidence) as [FormPending];
  expect(getValidator()(form)).toBe(true);
  expect(JSON.stringify(form)).not.toContain('private label');
  const f = frame(form.target, { kind: 'formReply', answers: [{ fieldId: 'secret', credentialRef: 'vault/ref' }] },
    form.vendorRequestId, form.parameterDigest);
  grant(f, { form });
  await driver.execute(f);
  expect(io.respond).toHaveBeenCalledWith('q', { answers: { secret: { answers: ['private-value'] } } });
  expect(driver.observe({ id: 'non-secret', method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn',
    questions: [{ id: 'color', question: 'color?', isSecret: false, options: [{ label: 'red' }] }] } }, evidence).every(r => r.kind === 'driver.activity')).toBe(true);
  expect(io.finishRequest).toHaveBeenCalledWith('non-secret', { error: { code: -32601, message: 'Unsupported Codex request: item/tool/requestUserInput' } });
});

it('reports unmeasured child capabilities as unknown', () => {
  const cap = codexCapabilities({ accountConfigVersion: '1', accountRef: 'account', driverId: 'codex', authMode: 'subscription',
    execution: device, platform: 'darwin-arm64', configurationDigest: 'config' }, 'init');
  expect(Object.values(cap.subagents).every(c => c.state === 'unknown')).toBe(true);
});

it('binds the original submitted batch and enables interrupt only after receiving the actual turn id', async () => {
  const { driver, io, host, grant, reports } = rig('t');
  const t = target('t', 'placeholder');
  delete t.vendorRoundId;
  const cancel = frame(t, { kind: 'interrupt' });
  grant(cancel);
  await expect(driver.execute(cancel)).rejects.toThrow('turn id pending');
  const occurrence = { kind: 'occurrence', occurrenceId: 'o', prompt: 'prompt', reason: 'reason',
    scope: { scope: 'node', worldId: 'c', scopeId: 'b' } } as const;
  const colleague = { ...mail, messageId: 'colleague-mail', sender: { ...mail.sender, kind: 'role' as const, subjectId: 'peer' } };
  const submit = frame(t, { kind: 'submit', inputs: [mail, occurrence, colleague] });
  grant(submit);
  vi.mocked(io.request).mockResolvedValue({ result: { turn: { id: 'actual' } }, evidence });
  await driver.execute(submit);
  expect(host.claim).toHaveBeenCalledWith(submit);
  expect(io.request).toHaveBeenCalledWith('turn/start', { threadId: 't',
    input: [{ type: 'text', text: JSON.stringify({ self: role, inputs: [mail, occurrence, colleague] }),
      text_elements: [] }] }, header.requestId);
  expect(host.bindTurn).toHaveBeenCalledWith({ consumptionId: 'usage', target: { ...t, vendorRoundId: 'actual' } });
  expect(reports).toMatchObject([{ kind: 'driver.accepted', target: { ...t, vendorRoundId: 'actual' },
    messageIds: [mail.messageId, colleague.messageId] }, { kind: 'driver.cancelReady', target: { ...t, vendorRoundId: 'actual' } }]);
});

it('appends owner images after the round text on turn start and on steer', async () => {
  const { driver, io, grant } = rig('t');
  const shown = { ...mail, attachments: [{ name: 'a.png', mediaType: 'image/png', byteLength: 3, path: '/copy/a.png', shownAsImage: true }] };
  const media = { inputs: [shown], images: [{ mediaType: 'image/png', path: '/copy/a.png' }] };
  const image = { type: 'localImage', path: '/copy/a.png' };
  const t = target('t', 'placeholder');
  delete t.vendorRoundId;
  const submit = frame(t, { kind: 'submit', inputs: [mail] });
  grant(submit);
  vi.mocked(io.request).mockResolvedValue({ result: { turn: { id: 'actual' } }, evidence });
  await driver.execute(submit, media);
  expect(io.request).toHaveBeenLastCalledWith('turn/start', { threadId: 't', input: [{ type: 'text',
    text: JSON.stringify({ self: role, inputs: [shown] }), text_elements: [] }, image] }, header.requestId);
  const steer = frame(target('t', 'actual'), { kind: 'intervene', inputs: [mail] });
  grant(steer);
  await driver.execute(steer, media);
  expect(io.request).toHaveBeenLastCalledWith('turn/steer', { threadId: 't', expectedTurnId: 'actual', input: [{ type: 'text',
    text: '以下为轮中来信。\n' + JSON.stringify([{ ...shown, priority: '老板，优先' }]), text_elements: [] }, image] }, header.requestId);
});

it('attributes the version marker to the observed successful read of the selected skill', () => {
  const [f] = stream('skill-read');
  const t = target('thread-skill', 'turn-read');
  expect(observedSkillRead(f!, t, '/work/SKILL.md', 'rawdesk-skill-v9')).toMatchObject({
    itemId: 'call_read', target: t, path: '/work/SKILL.md', marker: 'rawdesk-skill-v9' });
  expect(observedSkillRead(f!, t, '/other/SKILL.md', 'rawdesk-skill-v9')).toBeUndefined();
  expect(observedSkillRead(f!, t, '/work/SKILL.md', 'v8')).toBeUndefined();
});

it('binds same-read notifications in wire order, including a failed terminal before execute resumes', async () => {
  const { driver, host, io, grant, reports } = rig('t');
  const bindings = new Map<string, TurnBinding>();
  host.lookupTurn = (_, id) => bindings.get(id);
  host.activeTurn = () => bindings.get('actual');
  host.bindTurn = b => { bindings.set(b.target.vendorRoundId!, b); };
  const original = target('t', 'local');
  delete original.vendorRoundId;
  const submit = frame(original, { kind: 'submit', inputs: [mail] });
  grant(submit);
  let resolve!: (response: { result: Fields; evidence: typeof evidence }) => void;
  vi.mocked(io.request).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const opening = driver.execute(submit);
  resolve({ result: { turn: { id: 'actual' } }, evidence });
  const params = { threadId: 't', turnId: 'actual' };
  const item = { method: 'item/started', params: { ...params, item: { type: 'userMessage', id: 'input' } } };
  const failed = { method: 'turn/completed', params: { threadId: 't',
    turn: { id: 'actual', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'quota' } } } };
  const form = { id: 7, method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: null, mode: 'form',
    message: 'Name?', requestedSchema: { properties: { name: { type: 'string' } } } } };
  const resolved = { method: 'serverRequest/resolved', params: { threadId: 't', requestId: 7 } };
  for (const [i, f] of [item, form, resolved, failed].entries()) {
    for (const report of driver.observe(f, { ...evidence, sourceRef: 'stdout:' + i })) host.report(report);
  }
  await opening;
  expect(reports).toMatchObject([{ kind: 'driver.accepted', messageIds: [mail.messageId] }, { kind: 'driver.cancelReady' },
    { kind: 'driver.activity', sourceRef: 'stdout:0' },
    { kind: 'driver.activity', body: JSON.stringify(form) }, { kind: 'driver.formPending', vendorRequestId: '7' },
    { kind: 'driver.activity', body: JSON.stringify(resolved) },
    { kind: 'driver.terminal', state: 'failed', sourceRef: 'stdout:3', error: { code: 'ACCOUNT_QUOTA_EXHAUSTED' } }]);
  expect(host.sessionEvent).not.toHaveBeenCalled();
  expect(io.finishRequest).not.toHaveBeenCalled();
  for (const r of reports) expect(r).toMatchObject({ target: { ...original, vendorRoundId: 'actual' } });
});

it('routes nullable elicitation to the active turn and preserves the question and ordinary string fields', async () => {
  const { driver, host, grant, io } = rig('t');
  vi.mocked(host.activeTurn).mockReturnValue({ target: target('t', 'live'), consumptionId: 'c' });
  const f = { id: 0, method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: null, mode: 'form',
    message: 'Which address?', requestedSchema: { properties: { address: { type: 'string', format: 'email' } } } } };
  const [activity, form] = driver.observe(f, evidence);
  expect(activity).toMatchObject({ kind: 'driver.activity', body: JSON.stringify(f), target: target('t', 'live') });
  if (form?.kind !== 'driver.formPending') throw Error('missing form');
  expect(activity?.header.requestId).not.toBe(form.header.requestId);
  expect(form.fields).toEqual([{ kind: 'text', fieldId: 'address', label: 'address' }]);
  const reply = frame(form.target, { kind: 'formReply', answers: [{ fieldId: 'address', text: 'a@example.org' }] },
    form.vendorRequestId, form.parameterDigest);
  grant(reply, { form });
  await driver.execute(reply);
  expect(io.respond).toHaveBeenCalledWith(0, { action: 'accept', content: { address: 'a@example.org' }, _meta: null });
});

it.each([
  { mode: 'url', url: 'https://example.org/verify' },
  ...['boolean', 'number', 'array'].map(type => ({ mode: 'form', requestedSchema: { properties: { x: { type } } } })),
])('reports unsupported elicitation and cancels the original request (%j)', params => {
  const { driver, io } = rig('t');
  const f = { id: '0', method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: 'one', message: 'Proceed?', ...params } };
  expect(driver.observe(f, evidence)).toMatchObject([{ kind: 'driver.activity', activity: { kind: 'vendorEvent' },
    body: JSON.stringify(f), sourceRef: evidence.sourceRef }]);
  expect(io.finishRequest).toHaveBeenCalledExactlyOnceWith('0', { result: { action: 'cancel', content: null, _meta: null } });
});

it('leaves another thread’s approval and resolution to its owner on shared stdio', () => {
  const owner = rig('sample-1');
  const { host, reports } = rig('other');
  const other = new CodexAppServer(owner.io, host, 'other', 'start');
  const [request, resolved] = stream('approval');

  expect(other.observe(request!, evidence)).toEqual([]);
  expect(owner.driver.observe(request!, evidence)).toMatchObject([{ kind: 'driver.approvalPending', target: target('sample-1', 'sample-2') }]);
  expect(other.observe(resolved!, evidence)).toEqual([]);
  expect(owner.driver.observe(resolved!, evidence)).toMatchObject([{ kind: 'driver.activity' }]);
  expect(owner.io.finishRequest).not.toHaveBeenCalled();
  expect(owner.io.respond).not.toHaveBeenCalled();
  expect(host.sessionEvent).not.toHaveBeenCalled();
  expect(reports).toEqual([]);
});

it('exposes unsupported requests and replies on the bound connection even without a thread or active round', () => {
  const { driver, host, io } = rig('t');
  const call = { id: 1, method: 'item/tool/call', params: { threadId: 't', turnId: 'one', tool: 'example' } };
  expect(driver.observe(call, evidence)).toMatchObject([{ kind: 'driver.activity', body: JSON.stringify(call) }]);
  const attest = { id: 0, method: 'attestation/generate', params: {} };
  const idle = { id: 'q', method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: null, mode: 'url' } };
  for (const f of [attest, idle]) {
    driver.observe(f, evidence);
    expect(host.sessionEvent).toHaveBeenCalledWith(f, evidence);
  }
  expect(io.finishRequest).toHaveBeenCalledTimes(3);
  expect(io.finishRequest).toHaveBeenCalledWith(0, { error: { code: -32601, message: expect.any(String) } });
  expect(io.finishRequest).toHaveBeenCalledWith(1, { result: { success: false,
    contentItems: [{ type: 'inputText', text: expect.any(String) }] } });
  expect(io.finishRequest).toHaveBeenCalledWith('q', { result: { action: 'cancel', content: null, _meta: null } });
});

it('accepts a reused form request ID after the original turn has ended', () => {
  const { driver } = rig('t');
  const ask = (turnId: string) => driver.observe({ id: 7, method: 'item/tool/requestUserInput',
    params: { threadId: 't', turnId, questions: [{ id: 'key', isSecret: true }] } }, evidence);
  expect(ask('first')).toMatchObject([{ kind: 'driver.formPending', target: target('t', 'first') }]);
  driver.observe({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'first', status: 'interrupted', items: [] } } }, evidence);
  expect(ask('second')).toMatchObject([{ kind: 'driver.formPending', target: target('t', 'second') }]);
});

it('publishes contract window readings for queries and sparse notifications with the original basis', async () => {
  const { driver, io, host, reports } = rig('t');
  vi.mocked(host.activeTurn).mockReturnValue({ target: target('t', 'one'), consumptionId: 'c' });
  const [raw] = stream('account');
  vi.mocked(io.request).mockResolvedValue({ result: fields(raw!.result), evidence });
  const snapshot = await driver.readRateLimits();
  expect(windowReadings(snapshot)).toEqual([{ accountRef: 'account', windowId: 'codex.primary', usedBps: 1200,
    basis: { kind: 'reported', sourceRef: 'raw:1', observedAtMs: 1 } }]);
  expect(reports).toMatchObject([{ kind: 'driver.accountState', account: { windows: windowReadings(snapshot) } }]);
  const [update] = driver.observe({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex',
    secondary: { usedPercent: 42.125 } } } }, { ...evidence, sourceRef: 'raw:2', observedAtMs: 2 });
  if (update?.kind !== 'driver.accountState') throw Error('missing account state');
  expect(getValidator()(update)).toBe(true);
  expect(update.account.windows).toEqual([...windowReadings(snapshot), { accountRef: 'account', windowId: 'codex.secondary',
    usedBps: 4213, basis: { kind: 'reported', sourceRef: 'raw:2', observedAtMs: 2 } }]);
});

it('attaches the exhausted window reset only to Codex quota failures and keeps explicit rate-limit deadlines', () => {
  const { driver, host } = rig('t');
  const binding = { target: target('t', 'one'), consumptionId: 'c' };
  host.activeTurn = () => binding;
  host.lookupTurn = () => binding;
  driver.observe({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex',
    primary: { usedPercent: 100, resetsAt: 450 }, secondary: { usedPercent: 25, resetsAt: 900 } } } }, evidence);
  const failure = (error: Fields) => driver.observe({ method: 'turn/completed', params: { threadId: 't',
    turn: { id: 'one', status: 'failed', error } } }, evidence);
  expect(failure({ codexErrorInfo: 'usageLimitExceeded', message: 'quota' })).toMatchObject([
    { kind: 'driver.terminal', error: { code: 'ACCOUNT_QUOTA_EXHAUSTED', retryAtMs: 450000 } },
  ]);
  expect(failure({ httpStatusCode: 429, message: 'busy', retryAtMs: 10000 })).toMatchObject([
    { kind: 'driver.terminal', error: { code: 'VENDOR_ERROR', rateLimited: true, retryAtMs: 10000 } },
  ]);
});

it('preserves retry, reroute and unknown notifications and prices subsequent readings on the reported model', () => {
  const { driver, host } = rig('t');
  let binding = { target: target('t', 'one'), model: 'old', consumptionId: 'c' };
  host.bindTurn = b => { binding = { ...binding, ...b }; };
  host.lookupTurn = () => binding;
  const p = { threadId: 't', turnId: 'one' };
  for (const f of [
    { method: 'error', params: { ...p, error: { message: 'rate limited' }, willRetry: true } },
    { method: 'model/rerouted', params: { ...p, fromModel: 'old', toModel: 'replacement', reason: 'highRiskCyberActivity' } },
    { method: 'vendor/new', params: { ...p, details: ['opaque'] }, emittedAtMs: 123 },
  ]) {
    expect(driver.observe(f, evidence)).toMatchObject([{ kind: 'driver.activity', target: binding.target,
      activity: { kind: 'vendorEvent' }, body: JSON.stringify(f) }]);
  }
  const [meter] = stream('thread-meter');
  expect(driver.observe({ ...meter, params: { ...fields(meter!.params), ...p } }, evidence))
    .toMatchObject([{ kind: 'driver.meterReading', usage: { reading: { model: 'replacement' } } }]);
});

it('advertises approval as observed only for the measured reference runtime', () => {
  const runtime = { accountConfigVersion: '1', accountRef: 'a', driverId: 'codex', authMode: 'subscription' as const,
    execution: device, actualExecutableVersion: '0.171.0', platform: 'darwin-arm64', configurationDigest: 'd' };
  expect(codexCapabilities(runtime, 'init').features.preExecutionApproval)
    .toEqual({ state: 'observedOnly', sourceRef: 'fixtures/provider-streams/codex/README.md' });
  expect(codexCapabilities({ ...runtime, actualExecutableVersion: 'unmeasured' }, 'init').features.preExecutionApproval).toBeUndefined();
});

it('only confirms the exact completed user input on the original turn, once', async () => {
  const { driver, io, grant } = rig('t');
  const steer = frame(target('t', 'one'), { kind: 'intervene', inputs: [mail] });
  grant(steer);
  vi.mocked(io.request).mockResolvedValue({ result: { turnId: 'one' }, evidence });
  await driver.execute(steer);
  const input = vi.mocked(io.request).mock.calls[0]![1].input as { text: string }[];
  const echo = (turnId: string, text: string) => driver.observe({ method: 'item/completed', params: {
    threadId: 't', turnId, item: { id: 'echo', type: 'userMessage', content: [{ type: 'text', text }] },
  } }, evidence).filter(r => r.kind === 'driver.consumed');
  const text = input[0]!.text;
  expect(echo('other', text)).toEqual([]);
  expect(echo('one', text + 'x')).toEqual([]);
  expect(echo('one', text)).toMatchObject([{ messageIds: [mail.messageId], vendorRequestId: header.requestId }]);
  expect(echo('one', text)).toEqual([]);
});
