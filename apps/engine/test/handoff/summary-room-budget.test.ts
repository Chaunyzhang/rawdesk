import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import type { Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant, type Occupant } from '@rawdesk/occupancy/attempt';
import type { FirstInput, SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { summaryHandoffInput, type CarryTarget, type ContextCalibration, type HandoffEncoder } from '@rawdesk/occupancy/handoff-input';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { handoffPrompt, summaryCapacity, summaryLimit, summaryPrompt } from '../../src/execution/handoff-material.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareMailWake, type MailIntent } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { account, business, editor, fixture, host, owner, studio, world } from '../support/world.js';

const scope = business('a');
// 0.3 tokens per ASCII byte and 1.5 per other character: the longest safe reply is room ÷ 1.5 characters.
const calibration: ContextCalibration = { version: 'cal-v1', asciiScaled: 3000, nonAsciiScaled: 15000, openingTokens: 200 };
const plain: CarryTarget = { configurationDigest: 'target-config', contextTokens: 6000, outputReserveTokens: 100, estimateMarginTokens: 50,
  toolDescriptions: 'memory.graph' };
const calibrated: CarryTarget = { ...plain, calibration };
const unused = (): never => { throw new Error('Unexpected external operation'); };
const estimate = (intentId: string) => ({ intentId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }],
  basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } });
const failedAt = (reason: string) => ({ status: 'failed', error: { location: 'handoff.summary.' + reason, retry: 'correctInput' } });

type Services = Parameters<typeof placementExecution>[3];
// The world writer with the placement commands and a target resolver whose answer the test can change between calls.
function proof(target: { capacity?: CarryTarget; encoder?: HandoffEncoder }) {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  const old = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
  const clock = { now: 1_000_000 };
  const services: Services & Pick<AccountCommandPorts, 'agentLogin'> = {
    closeWorker: old['occupancy.close'], now: () => clock.now, canReadArtifact: () => true,
    agentLogin: (_tx, agent) => ({ registration: { ...agent, configRef: 'login-' + agent.driverId, authMode: 'subscription' } }),
    resolveTarget(_tx, wanted) {
      return { ...account, accountRef: wanted.selection.accountRef, driverId: 'next', model: 'next-default',
        ...(target.capacity && { carry: target.capacity }), ...(target.encoder && { encoder: target.encoder }) };
    } };
  const placement = placementExecution(f.db, writer, commit, services, async () => {});
  const next = commit('test.register', tx => {
    const decision = registerAccount(tx, { driverId: 'next', configRef: 'next-root', authMode: 'subscription', execution: host });
    tx.apply(decision.changes);
    return decision.result.accountRef;
  });
  f.write(tx => tx.apply(assignOccupant(tx, editor, { ...scope, ...account, sessionId: 'old', settingsVersion: 'old', relationVersion: 0 }, 0)));
  const replace = async (commandId: string) => String((await replaceRaw(commandId) as { actionId: string }).actionId);
  const replaceRaw = (commandId: string) => placement.handlers.get('occupancy.replace')!({ method: 'occupancy.replace',
    commandId, protocolMajor: 1, target: editor, params: { occupancyGeneration: 1, selection: { accountRef: next }, carryContext: false } } as WireCommandEnvelope,
    owner);
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  const stored = (commandId: string) => JSON.parse(String(f.db.prepare('SELECT receipt_json FROM command_receipts WHERE command_id=?').get(commandId)!.receipt_json)) as Receipt;
  const summary = () => row('occupancy.summary', editor.roleId) as SummaryHandoff | undefined;
  return { f, clock, replace, replaceRaw, row, stored, summary, placement, advance: () => placement.advance(clock.now) };
}
type Proof = ReturnType<typeof proof>;

// One round of the current seat, opened from mail or as the summary round, confirmed like a local driver.
function open(p: Proof, handoffId?: string) {
  const { f } = p;
  return f.write(tx => {
    const seat = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
    const round = { role: editor, sessionId: seat.sessionId!, occupancyGeneration: seat.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    const tree = { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 };
    const opened = prepareMailWake(f.db, tx, f.budget, { round, tree, workspace: studio, credentialRefs: [], estimate: estimate(round.attemptId),
      ...(handoffId && { summary: { handoffId, nowMs: p.clock.now }, resume: { vendorSessionId: 'old', generation: 2 } }) });
    if (!opened) return;
    const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
    const link = { local: host, peer: host, ...header };
    const frame = takeOpen(tx, round.attemptId, link, { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'build')!;
    consumeOpenPermit(tx, f.budget, frame.permit);
    confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce', bootId: 'boot',
      executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 }, proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    return { round, tree, frame, link, target: { round, vendorSessionId: 'old', vendorConnectionGeneration: opened.resume?.generation ?? 1 } };
  });
}
type Opened = NonNullable<ReturnType<typeof open>>;

function report(p: Proof, opened: Opened, fact: Record<string, unknown>) {
  p.f.write(tx => ingestInterventionReport(p.f.db, tx, p.f.budget, opened.link, opened.tree,
    { header: { ...opened.frame.header, requestId: randomUUID() }, target: opened.target, ...fact } as Parameters<typeof ingestInterventionReport>[5]));
}
const openedReport = (opened: Opened) => ({ kind: 'driver.roundOpenedV2', openRequestId: opened.frame.header.requestId, sourceRef: 'open/' + opened.round.attemptId,
  workspaceIdentity: { workspace: studio, volumeId: 'volume', fileId: studio.relativePath },
  session: { tree: opened.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
  runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription', accountRef: opened.frame.permit.binding.accountRef,
    accountConfigVersion: opened.frame.permit.binding.accountConfigVersion, actualDriverVersion: opened.frame.permit.binding.driverVersion,
    configurationDigest: 'cfg' }, actualModel: opened.frame.permit.binding.model });
const completed = (opened: Opened, finalText: string) =>
  ({ kind: 'driver.terminal', sourceRef: 'end/' + opened.round.attemptId, state: 'completed', finalText });

// The outgoing occupant establishes its vendor session, then writes the summary and replies with the given text.
async function writeSummary(p: Proof, commandId: string, reply: string) {
  p.f.post(scope, 'first', studio, editor);
  const first = open(p)!;
  report(p, first, openedReport(first));
  report(p, first, completed(first, 'first done'));
  const id = await p.replace(commandId);
  const writing = open(p, id)!;
  report(p, writing, openedReport(writing));
  report(p, writing, completed(writing, reply));
  return id;
}

it('turns the room into a character limit at the costlier rate, and leaves a room without calibration as it is', () => {
  expect(summaryLimit({ target: calibrated, room: 1 })).toBe(0);
  expect(summaryLimit({ target: calibrated, room: 3 })).toBe(2);
  expect(summaryLimit({ target: calibrated, room: 0 })).toBe(0);
  expect(summaryLimit({ target: calibrated, room: -5 })).toBe(-5);
  expect(summaryLimit({ target: plain, room: 1 })).toBe(1);
  expect(summaryLimit({ target: { ...plain, calibration: { ...calibration, asciiScaled: 20000 } }, room: 3 })).toBe(1);
});

it('measures the mailbox text at registration and again on the reply, and lets an encoder replace the calibration', () => {
  const input = { settings: '岗位设置', settingsVersion: 'v1', mailbox: editor, memoryTools: ['memory.graph'] };
  // The mailbox text as the successor receives it, between the settings and the material.
  const mailbox = '\n\n' + JSON.stringify({ mailbox: editor, memoryTools: ['memory.graph'] }) + '\n\n';
  const ascii = [...mailbox].filter(c => c.charCodeAt(0) < 128).length, other = [...mailbox].length - ascii;
  const capacity = summaryCapacity(calibrated, input);
  expect(capacity.target).toMatchObject({ calibration, mailboxDescriptions: mailbox });
  expect(capacity.unit).toBe('cal-v1');
  const reply = summaryHandoffInput({ handoffId: 'h', target: capacity.target, input, reply: '进度' });
  // 'memory.graph' is 12 bytes: 3.6, so 4.
  expect(reply).toMatchObject({ ok: true, budget: { toolsTokens: 4 + Math.ceil((ascii * 3000 + other * 15000) / 10000), openingTokens: 200 } });
  // By bytes, the budget covers exactly the tools and the successor's first prompt.
  const bytes = summaryCapacity(plain, input);
  const first = summaryHandoffInput({ handoffId: 'h', target: bytes.target, input, reply: '进度' });
  if (!first.ok) throw Error(first.reason);
  const { settingsTokens, toolsTokens, materialTokens } = first.budget;
  expect(settingsTokens + toolsTokens + materialTokens).toBe(Buffer.byteLength('memory.graph') + Buffer.byteLength(handoffPrompt(first as FirstInput)));
  // A target encoder counts exactly: the saved target drops the calibration and the unit is the encoder's.
  const encoder = { version: 'enc-v1', count: (text: string) => [...text].length };
  const encoded = summaryCapacity(calibrated, input, encoder);
  expect(encoded.target).not.toHaveProperty('calibration');
  expect(encoded).toEqual(summaryCapacity(plain, input, encoder));
  expect(summaryLimit(encoded)).toBe(encoded.room);
});

it('asks for characters when calibrated and keeps the byte and encoder wording', async () => {
  const counted = proof({ capacity: calibrated });
  await counted.replace('counted');
  const saved = counted.summary()!;
  expect(saved.capacity).toMatchObject({ room: 4096, unit: 'cal-v1', target: { calibration } });
  const limit = Math.floor(saved.capacity!.room * 10000 / 15000);
  expect(saved.prompt!.split('\n').at(-1)).toBe('回复全文不能超过 ' + limit + ' 个字符（中英文都按 1 个字符算），超出时交接失败。');

  const bytes = proof({ capacity: plain });
  await bytes.replace('bytes');
  const room = bytes.summary()!.capacity!.room;
  expect(bytes.summary()!.prompt!.split('\n').at(-1)).toBe('回复全文不能超过 ' + room + ' 个计量单位（计量方式 utf8-bytes-v1，按 UTF-8 字节计），超出时交接失败。');
  expect(summaryPrompt('h', room, 'utf8-bytes-v1')).toBe(summaryPrompt('h', room, 'utf8-bytes-v1', false));

  const encoded = proof({ capacity: calibrated, encoder: { version: 'enc-v1', count: (text: string) => [...text].length } });
  await encoded.replace('encoded');
  const exact = encoded.summary()!;
  expect(exact.capacity!.target).not.toHaveProperty('calibration');
  expect(exact.prompt!.split('\n').at(-1)).toBe('回复全文不能超过 ' + exact.capacity!.room + ' 个计量单位（计量方式 enc-v1），超出时交接失败。');
});

it('fails before acceptance when the room is positive but holds no whole character', async () => {
  // The same seat and target with a large window: the room it leaves fixes the window for a room of 1 and of 2.
  const probe = proof({ capacity: { ...calibrated, contextTokens: 4000 } });
  await probe.replace('probe');
  const spare = probe.summary()!.capacity!.room - 1;
  for (const [room, limit] of [[1, 0], [2, 1]] as const) {
    const p = proof({ capacity: { ...calibrated, contextTokens: 4000 - spare + room - 1 } });
    if (limit) {
      await p.replace('tight');
      expect(p.summary()!.capacity!.room).toBe(room);
      expect(p.summary()!.prompt).toContain('不能超过 1 个字符');
      continue;
    }
    const receipt = await p.replaceRaw('tight');
    expect(receipt).toMatchObject(failedAt('inputTooLarge'));
    expect(receipt).not.toHaveProperty('actionId');
    expect(p.summary()).toBeUndefined();
    expect(p.row('occupancy.dispatch', editor.roleId)).toBeUndefined();
    expect(open(p, 'tight')).toBeUndefined();
    expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1, sessionId: 'old' });
  }
});

it('fails as capacityUnknown when the calibration changed while the summary was written', async () => {
  for (const version of ['cal-v1', 'cal-v2']) {
    const target: { capacity: CarryTarget } = { capacity: calibrated };
    const p = proof(target);
    const id = await writeSummary(p, 'switch', '在做：校对第三章。接下来：把批注发回作者。');
    target.capacity = { ...calibrated, calibration: { ...calibration, version } };
    p.advance();
    await p.placement.resume(id);
    if (version === 'cal-v1') {
      expect(p.stored('switch')).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
      expect(p.row('occupancy.handoffInput', id)).toMatchObject({ input: { measurement: { kind: 'estimate', version: 'cal-v1' },
        budget: { openingTokens: 200 } } });
      continue;
    }
    expect(p.stored('switch')).toMatchObject(failedAt('capacityUnknown'));
    expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1, sessionId: 'old' });
  }
});
