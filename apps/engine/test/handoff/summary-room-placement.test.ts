import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type { Receipt } from '@rawdesk/contracts/base';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import type { calibrationFor } from '@rawdesk/occupancy/handoff-input';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { business, editor, host } from '../support/world.js';
import { drainPlacementPool, execution, setup } from './peer-placement-fixture.js';

afterAll(() => { drainPlacementPool(); });

// The shipped table is empty. The test puts its own entries in front of the real lookup without changing worldPlacement.
type CalibrationEntry = NonNullable<Parameters<typeof calibrationFor>[2]>[number];
const table = vi.hoisted(() => ({ entries: [] as CalibrationEntry[] }));
vi.mock('@rawdesk/occupancy/handoff-input', async original => {
  const real = await original<typeof import('@rawdesk/occupancy/handoff-input')>();
  return { ...real, calibrationFor: (driverId: string, model: string) => real.calibrationFor(driverId, model, table.entries) };
});
afterEach(() => { table.entries = []; });

const rates = { asciiScaled: 3000, nonAsciiScaled: 15000, openingTokens: 200, executableVersion: '1', commit: 'c', evidence: 'test' };
const filled: CalibrationEntry[] = [
  { ...rates, version: 'claude-test-v1', driverId: 'claude', models: ['local-model'], aliases: [] },
  { ...rates, version: 'codex-test-v1', driverId: 'codex', models: ['remote-model'], aliases: [] },
];
const capacity = { contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
const scope = business('a');

function actionId(receipt: Receipt) {
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ actionId: expect.any(String) });
  return String((receipt as { actionId: string }).actionId);
}

// A seat on the remote executor; its link reports the target model's capacity.
async function remote() {
  const f = setup();
  expect(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 })).toMatchObject({ status: 'applied' });
  f.link.contextCapacity = { model: 'remote-model', ...capacity };
  return f;
}

// The same seat, then a login on this instance whose installed profile declares the model's capacity.
async function local() {
  const f = await remote();
  writeFileSync(join(f.hostRoot, 'execution.json'), JSON.stringify({ accounts: { local: { driverId: 'claude', executable: 'fixture',
    configDir: 'local', model: 'local-model', driverVersion: 'local', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [],
    contextCapacity: { model: 'local-model', ...capacity } } } }));
  refreshExecutionConfig(f.hostRoot);
  const accountRef = f.commit('registerLocal', tx => {
    const a = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'local' });
    tx.apply(a.changes);
    return a.result.accountRef;
  });
  return { ...f, accountRef };
}

const estimated = (version: string) => ({ kind: 'estimate', version, risk: 'targetTokenizerUnknown' });

it.each([['empty', [], 'utf8-bytes-v1'], ['calibrated', filled, 'claude-test-v1']] as const)(
  'measures a default local replacement by the %s table, carry and summary', async (_name, entries, version) => {
    table.entries = [...entries];
    // carry: only the generation, the selection and carryContext.
    const carried = await local();
    const id = actionId(await carried.run('occupancy.replace', editor,
      { occupancyGeneration: 1, selection: { accountRef: carried.accountRef }, carryContext: true }));
    const first = carried.row('occupancy.handoffInput', id).input;
    expect(first).toMatchObject({ mode: 'carry', measurement: estimated(version) });
    if (entries.length) expect(first.budget).toMatchObject({ openingTokens: 200, contextTokens: 20000 });
    else expect(first.budget).not.toHaveProperty('openingTokens');
    expect(carried.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 2, execution: host, model: 'local-model' });

    // summary: the same default call with carryContext: false; the saved capacity carries the unit and the calibration it was measured with.
    const summarized = await local();
    actionId(await summarized.run('occupancy.replace', editor,
      { occupancyGeneration: 1, selection: { accountRef: summarized.accountRef }, carryContext: false }));
    const saved = summarized.row('occupancy.summary', editor.roleId);
    expect(saved.capacity.unit).toBe(version);
    if (entries.length) expect(saved.capacity.target.calibration).toEqual({ version, asciiScaled: 3000, nonAsciiScaled: 15000, openingTokens: 200 });
    else expect(saved.capacity.target).not.toHaveProperty('calibration');
  });

it.each([['empty', [], 'utf8-bytes-v1'], ['calibrated', filled, 'codex-test-v1']] as const)(
  'measures a default remote replacement by the %s table, carry through replace and summary through selectAgent', async (_name, entries, version) => {
    table.entries = [...entries];
    const carried = await remote();
    const id = actionId(await carried.run('occupancy.replace', editor,
      { occupancyGeneration: 1, selection: { accountRef: carried.selection.accountRef }, carryContext: true }));
    // The seat's own model is the one probed over the link.
    expect(carried.connects.at(-1)).toBe('remote-model');
    expect(carried.row('occupancy.handoffInput', id).input).toMatchObject({ mode: 'carry', measurement: estimated(version) });

    // selectAgent names only the Agent; the model, device, instance and workspace are left out.
    const summarized = await remote();
    const binding = summarized.row('occupancy.agentBinding', JSON.stringify([editor.roleId, scope.scope, scope.scopeId]));
    actionId(await summarized.run('occupancy.selectAgent', editor, { agent: { execution, driverId: 'codex' }, scope, occupancyGeneration: 1,
      carryContext: false }, undefined, binding?.version ?? 0));
    const saved = summarized.row('occupancy.summary', editor.roleId);
    expect(saved.capacity.unit).toBe(version);
    if (entries.length) expect(saved.capacity.target.calibration).toMatchObject({ version });
    else expect(saved.capacity.target).not.toHaveProperty('calibration');
  });
