import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { summaryTitle } from '@rawdesk/occupancy/handoff-input';
import { live, liveSuite } from '../support/live.js';

const vendorScript = fileURLToPath(new URL('../remote/memory-vendor.cjs', import.meta.url));
type LiveNodes = Parameters<Parameters<typeof live>[1]>[0];
liveSuite();

async function setupDiscoveredRole(nodes: LiveNodes, withCodex: boolean) {
  const localBin = join(nodes.w.home, '.local', 'bin');
  const claudeDir = join(nodes.w.home, '.claude');
  const codexDir = join(nodes.w.instanceRoot, 'agent-homes', 'codex', '.codex');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  if (withCodex) mkdirSync(codexDir, { recursive: true });

  for (const name of withCodex ? ['claude', 'codex'] : ['claude']) {
    const exe = join(localBin, name + (process.platform === 'win32' ? '.exe' : ''));
    writeFileSync(exe, '#!' + process.execPath + '\nrequire(' + JSON.stringify(vendorScript) + ');\n');
    chmodSync(exe, 0o700);
  }
  writeFileSync(join(claudeDir, 'models.json'), JSON.stringify({
    version: '2.1.316',
    defaultModel: 'claude-opus-5-5',
    aliases: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' },
    models: [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: '' },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
      { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: '' },
      { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '' },
    ],
  }));
  if (withCodex) writeFileSync(join(codexDir, 'mode'), 'loginRequired');

  // Trigger real supervisor discovery + model probing -> execution.json + agent-models.json (zero hand-injected capacity).
  expect(await nodes.cli(['agents', 'rescan'], nodes.world, {})).toMatchObject({ status: 'applied' });
  const execDoc = JSON.parse(readFileSync(join(nodes.w.instanceRoot, 'execution.json'), 'utf8'));
  const discoveredClaude = Object.entries(execDoc.accounts).find(([, v]: [string, any]) => v.discovered === true && v.driverId === 'claude')!;
  expect(discoveredClaude).toBeDefined();
  const [claudeConfigRef, claudeProfile] = discoveredClaude as [string, any];
  expect(claudeProfile.contextCapacity).toMatchObject({ model: 'sonnet', contextTokens: 1_000_000, outputReserveTokens: 128_000 });

  const claudeAcc = String((await nodes.cli(['occupancy', 'register-account'], nodes.world, {
    execution: nodes.w.address, driverId: 'claude', configRef: claudeConfigRef, authMode: 'subscription',
  })).result.accountRef);
  let codexAcc: string | undefined;
  if (withCodex) {
    const discoveredCodex = Object.entries(execDoc.accounts).find(([, v]: [string, any]) => v.discovered === true && v.driverId === 'codex')!;
    expect(discoveredCodex).toBeDefined();
    const [codexConfigRef, codexProfile] = discoveredCodex as [string, any];
    expect(codexProfile).not.toHaveProperty('contextCapacity');
    expect(codexProfile).not.toHaveProperty('contextCapacities');
    codexAcc = String((await nodes.cli(['occupancy', 'register-account'], nodes.world, {
      execution: nodes.w.address, driverId: 'codex', configRef: codexConfigRef, authMode: 'subscription',
    })).result.accountRef);
  }

  const docsWorkspace = { ownerDeviceId: nodes.w.address.deviceId, rootId: 'docs', relativePath: '.' };
  const spawn = await nodes.cli(['organization', 'spawn-worker'], { ...nodes.world, roleId: 'editor' }, {
    ...nodes.w.address, workspace: docsWorkspace, baseRoleId: 'editor', displayName: 'Claude Switcher',
    selection: { accountRef: claudeAcc, driverId: 'claude', model: 'sonnet' },
  });
  expect(spawn).toMatchObject({ status: 'applied' });
  const claudeEvents = () => {
    const file = join(claudeDir, 'vendor-events');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  };
  return { claudeAcc, codexAcc, role: spawn.result.role as RoleAddress, claudeEvents };
}

it('runs Claude model-switch carry and summary via real profile discovery', ctx => live(ctx, async nodes => {
  const { claudeAcc, role, claudeEvents } = await setupDiscoveredRole(nodes, false);

  // Round 1 on Claude Sonnet 5.5.
  expect((await nodes.round(role, 'remember 青柠')).reply).toBe('noted');

  // Claude -> Claude model switch (carry): sonnet -> opus.
  const carryRes = await nodes.cli(['occupancy', 'replace'], role, {
    occupancyGeneration: 1, selection: { accountRef: claudeAcc, driverId: 'claude', model: 'opus' }, carryContext: true,
  });
  expect(carryRes).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  const afterCarry = await nodes.round(role, 'remember 青葡');
  expect(afterCarry.reply).toBe('noted');
  expect(afterCarry.attempt.binding).toMatchObject({ model: 'claude-opus-5-5' });
  const gen2Thread = afterCarry.handle.vendorSessionId as string;
  const gen2Inst = claudeEvents().find(e => e.event === 'instructions' && e.thread === gen2Thread)!;
  expect(gen2Inst.model).toBe('claude-opus-5-5');
  expect(gen2Inst.text).toContain('remember 青柠');
  expect(gen2Inst.text).toContain('noted');

  // Claude -> Claude model switch (summary): opus -> official-default (model: null -> claude-opus-5-5).
  const sumRes = await nodes.cli(['occupancy', 'replace'], role, {
    occupancyGeneration: 2, selection: { accountRef: claudeAcc, driverId: 'claude', model: null }, carryContext: false,
  });
  expect(sumRes).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  await nodes.until(() => expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 3 }), 'summary occupancyGeneration 3');
  const afterSum = await nodes.round(role, 'recall');
  const gen3Thread = afterSum.handle.vendorSessionId as string;
  const gen3Inst = claudeEvents().find(e => e.event === 'instructions' && e.thread === gen3Thread)!;
  expect(gen3Inst.model).toBeNull();
  expect(gen3Inst.text).toContain(summaryTitle + 'summary: word 青葡');
}), 30_000);

it('rejects summary for unknown discovered capacity before acceptance without pausing dispatch', ctx => live(ctx, async nodes => {
  const { codexAcc, role } = await setupDiscoveredRole(nodes, true);

  await expect(nodes.cli(['occupancy', 'replace'], role, {
    occupancyGeneration: 1, selection: { accountRef: codexAcc!, driverId: 'codex' }, carryContext: false,
  }, { commandId: randomUUID() })).rejects.toThrow(/PROTOCOL_UNSUPPORTED[\s\S]*handoff\.summary\.capacityUnknown/);
  expect(nodes.row('occupancy.summary', role.roleId)).toBeUndefined();
  expect((await nodes.status(role)).summaryHandoff).toBeUndefined();
  expect(nodes.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 1 });
  expect(nodes.row('occupancy.dispatch', role.roleId)?.paused ?? false).toBe(false);

  // Dispatch remained unpaused and serves subsequent rounds.
  expect((await nodes.round(role, 'remember 青柠')).reply).toBe('noted');
}), 30_000);
