import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ApprovalPending, FormPending, RoundInput, VendorRoundRef } from '@rawdesk/contracts/driver';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { executionDigest, type ExecutionFrame, type ExecutionIntent,
  type LiveExecution, type SessionObservation } from '@rawdesk/contracts/harness';
import { CodexAppServer, initializeCodex, openCodexThread, type CodexHost, type CodexStdio } from '../../../src/app-server.js';
import { codexCapabilities, codexLaunchArgs, globalMcpNames } from '../../../src/capabilities.js';
import { CodexMeter, fields, observedModel, observedSkillRead, turnObservations, windowReadings, type Fields, type TurnBinding } from '../../../src/events.js';

function stream(name: string): Fields[] {
  const url = new URL('../../../../../fixtures/provider-streams/codex/' + name + '.jsonl', import.meta.url);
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

it('keeps the interrupted round and its late command result on the original pair', () => {
  const samples = stream('late-item');
  const { driver } = rig('sample-2');
  const records = samples.flatMap((f, i) => driver.observe(f, { ...evidence, sequence: i + 1 }));
  expect(records.map(r => r.kind)).toEqual(['driver.activity', 'driver.terminal', 'driver.activity',
    'driver.toolResult', 'driver.terminal', 'driver.toolResult']);
  expect(records[1]).toMatchObject({ state: 'interrupted', target: { vendorRoundId: 'sample-3' } });
  expect(records[1]).not.toHaveProperty('reading');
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

it('uses the same thread for settings and resume, returning the history only to the caller', async () => {
  const { io, driver, reports } = rig('t');
  const settings = { cwd: '/work', model: 'new', baseInstructions: 'new instructions', skillPaths: ['/work/SKILL.md'],
    roleMcp: { name: 'role', url: 'http://127.0.0.1:12345/role' } };
  await initializeCodex(io);
  expect(io.initialized).toHaveBeenCalledOnce();
  const history = [{ id: 'old', items: [{ type: 'commandExecution' }] }];
  vi.mocked(io.request).mockResolvedValue({ result: { thread: { id: 't', turns: history }, approvalPolicy: 'untrusted' }, evidence });
  const result = await openCodexThread(io, settings, 't');
  expect(result.history).toEqual(history);
  expect(io.request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 't',
    approvalPolicy: 'untrusted', sandbox: 'danger-full-access', baseInstructions: 'new instructions\n/work/SKILL.md' }));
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
  await expect(driver.execute({ ...send, parameterDigest: 'wrong' })).rejects.toThrow();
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
    await expect(driver.execute(f)).rejects.toThrow();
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
  const [form] = driver.observe({ id: 3, method: 'item/tool/requestUserInput', params: { ...params,
    questions: [{ id: 'answer', question: 'Name?' }] } }, evidence) as [FormPending];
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
  expect(io.respond).toHaveBeenLastCalledWith(3, { answers: { answer: { answers: ['ok'] } } });
});

it('keeps a secret as a field name until the trusted reply and preserves ordinary option ids', async () => {
  const { driver, grant, io } = rig('thread');
  const [form] = driver.observe({ id: 'q', method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn',
    questions: [{ id: 'secret', question: 'private label', isSecret: true }, { id: 'color', question: 'color?',
      isSecret: false, options: [{ label: 'red' }] }] } }, evidence) as [FormPending];
  expect(getValidator()(form)).toBe(true);
  expect(JSON.stringify(form)).not.toContain('private label');
  const f = frame(form.target, { kind: 'formReply', answers: [{ fieldId: 'secret', credentialRef: 'vault/ref' },
    { fieldId: 'color', optionId: 'red' }] }, form.vendorRequestId, form.parameterDigest);
  grant(f, { form });
  await driver.execute(f);
  expect(io.respond).toHaveBeenCalledWith('q', { answers: { secret: { answers: ['private-value'] }, color: { answers: ['red'] } } });
});

it('uses only global MCP names for disable overrides and reports unmeasured child capabilities as unknown', async () => {
  const names = globalMcpNames('doc = """\n[mcp_servers.fake]\n"""\n[mcp_servers."extra"]\ncommand = "secret"\n[mcp_servers.kept.env]\nX="Y"');
  expect(names).toEqual(['extra', 'kept']);
  expect(globalMcpNames('mcp_servers = { extra = { command = "s" }, kept.command = "v" }')).toEqual(names);
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-codex-mcp-'));
  try {
    writeFileSync(join(dir, 'config.toml'), '[mcp_servers."extra.name"]\ncommand="global"\n[mcp_servers.kept]\ncommand="keep"');
    expect(await codexLaunchArgs(dir, ['kept'])).toEqual(['app-server', '--stdio', '-c', 'mcp_servers={"extra.name"={enabled=false}}']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
    input: [{ type: 'text', text: JSON.stringify({ self: role, inputs: [{ ...mail, priority: '老板，优先' }, occurrence, colleague] }),
      text_elements: [] }] }, header.requestId);
  expect(host.bindTurn).toHaveBeenCalledWith({ consumptionId: 'usage', target: { ...t, vendorRoundId: 'actual' } });
  expect(reports).toMatchObject([{ kind: 'driver.accepted', target: { ...t, vendorRoundId: 'actual' },
    messageIds: [mail.messageId, colleague.messageId] }, { kind: 'driver.cancelReady', target: { ...t, vendorRoundId: 'actual' } }]);
});

it('appends owner images after the round text on turn start and on steer', async () => {
  const { driver, io, grant } = rig('t');
  const shown = { ...mail, attachments: [{ name: 'a.png', mediaType: 'image/png', byteLength: 3, path: '/copy/a.png', shownAsImage: true }] };
  const media = { inputs: [shown], images: [{ mediaType: 'image/png', data: 'AAAA' }] };
  const image = { type: 'image', url: 'data:image/png;base64,AAAA' };
  const t = target('t', 'placeholder');
  delete t.vendorRoundId;
  const submit = frame(t, { kind: 'submit', inputs: [mail] });
  grant(submit);
  vi.mocked(io.request).mockResolvedValue({ result: { turn: { id: 'actual' } }, evidence });
  await driver.execute(submit, media);
  expect(io.request).toHaveBeenLastCalledWith('turn/start', { threadId: 't', input: [{ type: 'text',
    text: JSON.stringify({ self: role, inputs: [{ ...shown, priority: '老板，优先' }] }), text_elements: [] }, image] }, header.requestId);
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

it('preserves the question header and sends other text under the original vendor question ID', async () => {
  const { driver, io, grant } = rig('t');
  const [form] = driver.observe({ id: 0, method: 'item/tool/requestUserInput', params: { threadId: 't', turnId: 'one',
    questions: [{ id: 'color', header: 'Palette', question: 'Which color?', isOther: true, options: [{ label: 'Red' }] },
      { id: 'color.other', question: 'Separate question' }] } }, evidence);
  if (form?.kind !== 'driver.formPending') throw Error('missing form');
  expect(form.fields).toMatchObject([{ fieldId: 'color', kind: 'choice', label: 'Palette — Which color?' },
    { kind: 'text', label: expect.stringContaining('其他') }, { fieldId: 'color.other' }]);
  const reply = frame(form.target, { kind: 'formReply', answers: [{ fieldId: form.fields[1]!.fieldId, text: 'Teal' },
    { fieldId: 'color.other', text: 'Independent' }] }, form.vendorRequestId, form.parameterDigest);
  grant(reply, { form });
  await driver.execute(reply);
  expect(io.respond).toHaveBeenCalledWith(0, { answers: { color: { answers: ['Teal'] }, 'color.other': { answers: ['Independent'] } } });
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

it('keeps a declined Codex tool separate from the terminals of the two recorded turns', () => {
  const { driver } = rig('sample-2');
  const frames = stream('late-item');
  const reports = frames.map((f, i) => driver.observe(f, { ...evidence, sequence: i + 1 }));
  expect(reports[1]).toMatchObject([{ kind: 'driver.terminal', state: 'interrupted', target: { vendorRoundId: 'sample-3' } }]);
  expect(reports[3]).toMatchObject([{ kind: 'driver.toolResult', toolCallId: 'sample-4', target: { vendorRoundId: 'sample-5' } }]);
  expect(JSON.parse((reports[3]![0] as { body: string }).body)).toMatchObject({ status: 'declined' });
  expect(reports[4]).toMatchObject([{ kind: 'driver.terminal', state: 'completed', target: { vendorRoundId: 'sample-5' } }]);
});
