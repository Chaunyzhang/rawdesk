import { describe, expect, it } from 'vitest';
import { canonicalJson, type RoleAddress } from '@rawdesk/contracts/base';
import {
  calibrationFor, carryHandoffInput, estimateTokens, summaryHandoffInput, summaryRoom, summaryTitle,
  type CarryTarget, type ContextCalibration, type HandoffCandidate, type HandoffEncoder,
} from '@rawdesk/occupancy/handoff-input';
import type { CalibrationEntry } from '../../src/context-calibration.js';

const mailbox = { deviceId: 'd', instanceId: 'i', worldId: 'w', roleId: 'editor' } as RoleAddress;
// 0.3 tokens per ASCII byte and 1.5 per other character, with a vendor opening of 200.
const calibration: ContextCalibration = { version: 'cal-v1', asciiScaled: 3000, nonAsciiScaled: 15000, openingTokens: 200 };
const todo = { kind: 'todo' as const, assignmentId: 'a', todoId: 't', field: 'status' as const };
const block = (body: string, kind: 'constraint' | 'progress' = 'progress') =>
  ({ kind, sources: [todo], items: [{ source: todo, body }], sequence: 1 }) satisfies HandoffCandidate;
const carry = (target: CarryTarget, settings: string, candidates: HandoffCandidate[], encoder?: HandoffEncoder) =>
  carryHandoffInput({ handoffId: 'h', sourceWatermark: 0, target, input: { settings, settingsVersion: 'v', mailbox, memoryTools: ['memory.graph'] },
    candidates }, encoder);
const summary = (target: CarryTarget, settings: string, reply: string, encoder?: HandoffEncoder) =>
  summaryHandoffInput({ handoffId: 'h', target, input: { settings, settingsVersion: 'v', mailbox, memoryTools: ['memory.graph'] }, reply }, encoder);

// An independent count for long or generated texts: ASCII bytes and other characters at the test rates, rounded up.
function oracle(text: string) {
  const ascii = text.replace(/[^\x00-\x7f]/gu, '').length;
  const other = [...text.replace(/[\x00-\x7f]/g, '')].length;
  return Math.floor((ascii * 3 + other * 15 + 9) / 10);
}

describe('fixed-point estimate', () => {
  it('rounds the scaled sum up once, by code points', () => {
    // 2 ASCII bytes and 3 other characters (the emoji is one code point): (6000 + 45000) / 10000 = 5.1, so 6.
    expect(estimateTokens('ab中文😀', calibration)).toBe(6);
    // 10 bytes at 0.28 and 22 characters at 1.1 is exactly 27. In floating point 10 × 0.28 + 22 × 1.1 is 27.000000000000004,
    // which would round up to 28.
    expect(estimateTokens('abcdefghij' + '中'.repeat(22), { ...calibration, asciiScaled: 2800, nonAsciiScaled: 11000 })).toBe(27);
    expect(estimateTokens('', calibration)).toBe(0);
  });
});

describe('without a calibration', () => {
  // Tools '工具清单X' (13 bytes), mailbox '\n\n信箱\n\n' (10 bytes), settings '设定' (6 bytes).
  const split: CarryTarget = { configurationDigest: 'c', contextTokens: 1000, outputReserveTokens: 100, estimateMarginTokens: 50,
    toolDescriptions: '工具清单X', mailboxDescriptions: '\n\n信箱\n\n' };
  const joined: CarryTarget = { configurationDigest: 'c', contextTokens: 1000, outputReserveTokens: 100, estimateMarginTokens: 50,
    toolDescriptions: '工具清单X\n\n信箱\n\n' };

  it('counts UTF-8 bytes, tools and mailbox together, with the same records as before', () => {
    // 1000 - (6 + 23 + 100 + 50) - 71 for the heading = 750.
    expect(summaryRoom(split, { settings: '设定', settingsVersion: 'v', mailbox, memoryTools: [] })).toBe(750);
    const fit = summary(split, '设定', 'a'.repeat(750));
    expect(fit).toMatchObject({ ok: true, measurement: { kind: 'estimate', version: 'utf8-bytes-v1', risk: 'targetTokenizerUnknown' },
      budget: { contextTokens: 1000, settingsTokens: 6, toolsTokens: 23, outputReserveTokens: 100, estimateMarginTokens: 50, materialTokens: 821 } });
    expect(Object.keys((fit as { budget: object }).budget)).not.toContain('openingTokens');
    expect(summary(split, '设定', 'a'.repeat(751))).toMatchObject({ ok: false, reason: 'inputTooLarge', neededTokens: 1001 });
  });

  it('gives the same package and digest whether the mailbox text is separate or appended to the tools', () => {
    // A target encoder that is not additive: tools 13 bytes and mailbox 10 bytes give 4 + 3 apart, but 6 together.
    const encoder = { version: 'enc', count: (text: string) => Math.ceil(Buffer.byteLength(text) / 4) };
    for (const used of [undefined, encoder]) {
      const one = summary(split, '设定', '进度：第 3 章。', used), two = summary(joined, '设定', '进度：第 3 章。', used);
      expect(one).toEqual(two);
      const material = [block('材料'.repeat(20))];
      expect(carry(split, '设定', material, used)).toEqual(carry(joined, '设定', material, used));
    }
    expect(summary(split, '设定', '进度', encoder)).toMatchObject({ budget: { toolsTokens: 6, estimateMarginTokens: 0 } });
  });
});

describe('with a calibration', () => {
  // Tools 'memory.graph' (12 bytes: 4), mailbox '\n\n信箱说明\n\n' (4 bytes and 4 characters: 8), settings '岗位设置' (4 characters: 6).
  // Reserved: 200 opening + 6 + 12 + 100 + 50 = 368. The heading is 8 bytes and 21 characters: 34.
  const target: CarryTarget = { configurationDigest: 'c', contextTokens: 1000, outputReserveTokens: 100, estimateMarginTokens: 50,
    toolDescriptions: 'memory.graph', mailboxDescriptions: '\n\n信箱说明\n\n', calibration };

  it('estimates the heading, the room and the exact boundary of a summary', () => {
    expect(estimateTokens(summaryTitle, calibration)).toBe(34);
    expect(summaryRoom(target, { settings: '岗位设置', settingsVersion: 'v', mailbox, memoryTools: [] })).toBe(1000 - 368 - 34);
    // Heading plus 1993 ASCII bytes: (2001 × 3000 + 21 × 15000) / 10000 = 631.8, so 632 = 1000 - 368.
    const fit = summary(target, '岗位设置', 'a'.repeat(1993));
    expect(fit).toMatchObject({ ok: true, measurement: { kind: 'estimate', version: 'cal-v1', risk: 'targetTokenizerUnknown' } });
    expect((fit as { budget: object }).budget).toEqual({ contextTokens: 1000, openingTokens: 200, settingsTokens: 6, toolsTokens: 12,
      outputReserveTokens: 100, estimateMarginTokens: 50, materialTokens: 632 });
    // One byte more is 632.1, so 633.
    expect(summary(target, '岗位设置', 'a'.repeat(1994))).toEqual({ ok: false, reason: 'inputTooLarge', neededTokens: 1001, availableTokens: 1000 });
  });

  it('estimates the mailbox text apart from the tools', () => {
    // Appended to the tools it would be 16 bytes and 4 characters: 10.8, so 11. Apart it is 4 + 8 = 12.
    // A mailbox JSON with a Chinese name, 18 bytes and 3 characters: 9.9, so 10.
    expect(carry(target, '岗位设置', [])).toMatchObject({ ok: true, budget: { toolsTokens: 12, openingTokens: 200, materialTokens: 0 } });
    expect(carry({ ...target, mailboxDescriptions: '\n\n{"mailbox":"编辑部"}\n\n' }, '岗位设置', []))
      .toMatchObject({ budget: { toolsTokens: 4 + 10 } });
  });

  it('fits carry material to the last unit and fails a constraint one unit over', () => {
    const material = [block('第 3 章已交稿，等作者回批注。'.repeat(5), 'constraint')];
    const text = '交接材料（历史审批引用不授予权限）\n' + canonicalJson([{ kind: 'constraint', items: material[0]!.items }]);
    const needed = oracle(text);
    expect(carry({ ...target, contextTokens: 368 + needed }, '岗位设置', material)).toMatchObject({ ok: true, budget: { materialTokens: needed },
      measurement: { version: 'cal-v1' } });
    expect(carry({ ...target, contextTokens: 368 + needed - 1 }, '岗位设置', material))
      .toMatchObject({ ok: false, code: 'HANDOFF_INPUT_TOO_LARGE', neededTokens: 368 + needed });
  });

  it('lets a target encoder replace the calibration', () => {
    const encoder = { version: 'enc', count: (text: string) => [...text].length };
    const { calibration: _dropped, ...plain } = target;
    const encoded = summary(target, '岗位设置', '进度', encoder);
    expect(encoded).toMatchObject({ ok: true, measurement: { kind: 'encoder', version: 'enc' }, budget: { estimateMarginTokens: 0 } });
    expect(Object.keys((encoded as { budget: object }).budget)).not.toContain('openingTokens');
    expect(encoded).toEqual(summary(plain, '岗位设置', '进度', encoder));
    expect(carry(target, '岗位设置', [block('材料')], encoder)).toEqual(carry(plain, '岗位设置', [block('材料')], encoder));
  });
});

describe('a 200k target with the measured tool list', () => {
  // The served tool JSON: 201342 ASCII bytes and 1236 other characters (205050 bytes); settings 3000 bytes.
  const tools = 'a'.repeat(201342) + '中'.repeat(1236);
  const target: CarryTarget = { configurationDigest: 'c', contextTokens: 200000, outputReserveTokens: 32000, estimateMarginTokens: 10000,
    toolDescriptions: tools };
  const calibrated = { ...target, calibration: { ...calibration, openingTokens: 30000 } };
  const input = { settings: 'x'.repeat(3000), settingsVersion: 'v', mailbox, memoryTools: [] };

  it('leaves no room by bytes and more than 60000 by the calibrated estimate', () => {
    // (201342 × 3000 + 1236 × 15000) / 10000 = 62256.6, so 62257. Room: 200000 - (30000 + 900 + 62257 + 32000 + 10000) - 34.
    expect(estimateTokens(tools, calibration)).toBe(62257);
    expect(summaryRoom(target, input)).toBeLessThan(0);
    expect(summary(target, input.settings, '进度')).toMatchObject({ ok: false, reason: 'inputTooLarge' });
    expect(summaryRoom(calibrated, input)).toBe(64809);
    expect(summaryRoom(calibrated, input)).toBeGreaterThanOrEqual(60000);
  });

  it('keeps a required 50KB constraint with calibration and omits optional history of the same size', () => {
    const material = [block('x'.repeat(50 * 1024))];
    expect(carry(target, input.settings, material)).toMatchObject({ ok: false, code: 'HANDOFF_INPUT_TOO_LARGE' });
    expect(carry(calibrated, input.settings, material)).toMatchObject({
      ok: true, blocks: [], omissions: [{ reason: 'capacity' }], input: { body: '' },
    });
    const fitted = carry(calibrated, input.settings, [block('x'.repeat(50 * 1024), 'constraint')]);
    expect(fitted).toMatchObject({ ok: true, omissions: [] });
    expect((fitted as { blocks: unknown[] }).blocks).toHaveLength(1);
  });
});

describe('calibration lookup', () => {
  const entry = (driverId: string, models: string[], aliases: string[], version: string): CalibrationEntry =>
    ({ ...calibration, version, driverId, models, aliases, executableVersion: '1', commit: 'c', evidence: 'e' });
  const table = [entry('claude', ['claude-sonnet-x'], ['sonnet'], 'claude-v1'), entry('agy', ['gemini-x'], [], 'agy-gemini-v1')];

  it('matches a full model or a verified alias of the same driver, case-insensitively, and nothing else', () => {
    expect(calibrationFor('Claude', 'CLAUDE-Sonnet-X', table)).toEqual({ ...calibration, version: 'claude-v1' });
    expect(calibrationFor('claude', 'Sonnet', table)?.version).toBe('claude-v1');
    expect(calibrationFor('claude', 'claude-sonnet-x-2', table)).toBeUndefined();
    expect(calibrationFor('claude', 'claude-sonnet', table)).toBeUndefined();
    expect(calibrationFor('codex', 'claude-sonnet-x', table)).toBeUndefined();
    expect(calibrationFor('agy', 'gemini-x', table)?.version).toBe('agy-gemini-v1');
    expect(calibrationFor('agy', 'claude-sonnet-x', table)).toBeUndefined();
  });
});

it('accounts for UTF-8, separators and rounding across many blocks and defends against raw tools at the boundary', () => {
  const target = { configurationDigest: 'test', contextTokens: 200000, outputReserveTokens: 0, estimateMarginTokens: 0,
    toolDescriptions: '', calibration };
  const candidates: HandoffCandidate[] = Array.from({ length: 500 }, (_, sequence) => {
    const source = { ...todo, todoId: String(sequence) };
    return { sequence, kind: 'interaction', sources: [source], items: [{ source, body: 'progress 🌟 ' + sequence }] };
  });
  candidates.push({ ...block('TOOL_RAW'), kind: 'tool' });
  const result = carry(target, '', candidates);
  if (!result.ok) throw Error(result.code);
  expect(result.budget.materialTokens).toEqual(oracle(result.input.body));
  expect(result.budget.materialTokens).toBeLessThanOrEqual(8192);
  expect(result.input.body).toContain('progress 🌟 499');
  expect(result.input.body).not.toContain('TOOL_RAW');
  expect(result.omissions.at(-1)).toMatchObject({ kind: 'tool', reason: 'notTransferable' });
  expect(carry(target, '', candidates.reverse())).toEqual(result);
});
