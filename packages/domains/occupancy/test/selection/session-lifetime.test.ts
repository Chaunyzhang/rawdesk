import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { RoundPermit, RoundRef } from '@rawdesk/contracts/round';
import {
  assignOccupant,
  bind,
  bindForRound,
  bindingMatchesSeat,
  checkHolder,
  decideSessionLifetime,
  prepareOccupant,
  start,
  type Occupant,
  type OccupantSettings,
} from '../../src/attempt.js';

const world: WorldAddress = { deviceId: 'mac', instanceId: 'inst-1', worldId: 'world-1' };
const editor: RoleAddress = { ...world, roleId: 'editor' };
const raw: RoleAddress = { ...world, roleId: 'raw' };

function makeStore() {
  const rows = new Map<string, { version: number; value: Record<string, unknown> }>();
  const key = (ref: { domain: string; id: string }) => `${ref.domain}\0${ref.id}`;
  const tx = {
    world,
    readRow: (ref: { domain: string; id: string }) => rows.get(key(ref)),
    apply(changes: { rows?: ReadonlyArray<{ ref: { domain: string; id: string }; expectedVersion?: number; next: { version: number; value: Record<string, unknown> } }> }) {
      for (const row of changes.rows ?? []) {
        rows.set(key(row.ref), row.next);
      }
    },
  };
  return { rows, tx };
}

const baseDesired = (role: RoleAddress): Omit<OccupantSettings, 'sessionId'> => ({
  execution: { deviceId: 'mac', instanceId: 'inst-1' },
  scope: role.roleId === 'raw' ? 'world' : 'node',
  worldId: world.worldId,
  ...(role.roleId !== 'raw' && { scopeId: 'biz-a' }),
  accountRef: 'acc-1',
  accountConfigVersion: '1',
  accountWindowIds: ['w-1'],
  model: 'claude-sonnet-4',
  driverVersion: '0.3.316',
  grantVersion: 0,
  ruleVersion: 0,
  relationVersion: 1,
  settingsVersion: 'v1',
  reasoningEffort: 'medium',
  permissionMode: 'default',
});

describe('session lifetime single decision point', () => {
  it('preserves sessionId and sessionReason across all non-ending configuration and scope changes', () => {
    const { tx } = makeStore();
    const initial = prepareOccupant(tx, editor, baseDesired(editor), { hotReload: false })!;
    expect(initial.sessionReason).toBe('initial');
    tx.apply(initial.changes);

    const firstSession = initial.sessionId;
    const round1: RoundRef = { role: editor, attemptId: 'att-1', roundId: 'rnd-1', sessionId: firstSession, occupancyGeneration: 1 };
    expect(bind(tx, round1)).not.toHaveProperty('sessionReason');

    const nonEndingMutations: Array<{ label: string; patch: Partial<Omit<OccupantSettings, 'sessionId'>>; opts?: { hotReload?: boolean; explicitSelection?: boolean } }> = [
      { label: 'prompt/soul/config/skills settingsVersion', patch: { settingsVersion: 'v2' } },
      { label: 'rules ruleVersion', patch: { ruleVersion: 9 } },
      { label: 'relations relationVersion', patch: { relationVersion: 5 } },
      { label: 'grantVersion', patch: { grantVersion: 3 } },
      { label: 'model', patch: { model: 'claude-opus-4' }, opts: { explicitSelection: true } },
      { label: 'reasoningEffort', patch: { reasoningEffort: 'high' }, opts: { explicitSelection: true } },
      { label: 'permissionMode', patch: { permissionMode: 'acceptEdits' }, opts: { explicitSelection: true } },
      { label: 'node scopeId change', patch: { scope: 'node', scopeId: 'biz-b' } },
      { label: 'world scope change', patch: { scope: 'world' } },
      { label: 'driverVersion', patch: { driverVersion: '0.4.0' } },
      { label: 'accountConfigVersion', patch: { accountConfigVersion: '7' } },
      { label: 'hotReload=false cold boundary', patch: { settingsVersion: 'v3' }, opts: { hotReload: false } },
    ];

    let desired = baseDesired(editor);
    for (const step of nonEndingMutations) {
      const nextDesired: Omit<OccupantSettings, 'sessionId'> = { ...desired, ...step.patch };
      if (nextDesired.scope === 'world') delete nextDesired.scopeId;
      desired = nextDesired;

      const current = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
      expect(decideSessionLifetime(current, desired), step.label).toEqual({
        action: 'keep',
        sessionId: firstSession,
        sessionReason: 'initial',
      });

      const prepared = prepareOccupant(tx, editor, desired, {
        hotReload: step.opts?.hotReload ?? true,
        ...(step.opts?.explicitSelection !== undefined && { explicitSelection: step.opts.explicitSelection }),
      });
      expect(prepared, step.label).toBeDefined();
      expect(prepared!.sessionId, step.label).toBe(firstSession);
      expect(prepared!.retiredSessionId, step.label).toBeUndefined();
      expect(prepared!.sessionReason, step.label).toBe('initial');
      tx.apply(prepared!.changes);

      const updated = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
      expect(updated.sessionReason).toBe('initial');
      const bound = bind(tx, round1);
      expect(bound).not.toHaveProperty('sessionReason');
      expect(isDeepStrictEqual(bound.execution, desired.execution)).toBe(true);
    }
  });

  it('ends session only for handoff, accountChanged, executionChanged, or resumeRefused and records reason without polluting RoundBinding', () => {
    const { tx } = makeStore();
    let desired = baseDesired(editor);
    const created = prepareOccupant(tx, editor, desired, {})!;
    tx.apply(created.changes);

    let prevSession = created.sessionId;

    // 1. Explicit handoff (reopen / clear / carry / summary)
    const handoff = prepareOccupant(tx, editor, desired, { reopen: true })!;
    expect(handoff.retiredSessionId).toBe(prevSession);
    expect(handoff.sessionId).not.toBe(prevSession);
    expect(handoff.sessionReason).toBe('handoff');
    tx.apply(handoff.changes);
    expect(tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value.sessionReason).toBe('handoff');
    prevSession = handoff.sessionId;

    // 2. accountChanged
    desired = { ...desired, accountRef: 'acc-2' };
    const accountSwap = prepareOccupant(tx, editor, desired, {})!;
    expect(accountSwap.retiredSessionId).toBe(prevSession);
    expect(accountSwap.sessionId).not.toBe(prevSession);
    expect(accountSwap.sessionReason).toBe('accountChanged');
    tx.apply(accountSwap.changes);
    prevSession = accountSwap.sessionId;

    // 3. executionChanged
    desired = { ...desired, execution: { deviceId: 'linux', instanceId: 'remote-2' } };
    const execSwap = prepareOccupant(tx, editor, desired, {})!;
    expect(execSwap.retiredSessionId).toBe(prevSession);
    expect(execSwap.sessionId).not.toBe(prevSession);
    expect(execSwap.sessionReason).toBe('executionChanged');
    tx.apply(execSwap.changes);
    prevSession = execSwap.sessionId;

    // 4. resumeRefused
    const refusal = prepareOccupant(tx, editor, desired, { resumeRefused: true })!;
    expect(refusal.retiredSessionId).toBe(prevSession);
    expect(refusal.sessionId).not.toBe(prevSession);
    expect(refusal.sessionReason).toBe('resumeRefused');
    tx.apply(refusal.changes);

    // Non-ending edit afterwards keeps the current sessionReason ('resumeRefused') and sessionId
    const nextRoundDesired = { ...desired, settingsVersion: 'v-after' };
    const kept = prepareOccupant(tx, editor, nextRoundDesired, {})!;
    expect(kept.sessionId).toBe(refusal.sessionId);
    expect(kept.sessionReason).toBe('resumeRefused');
    tx.apply(kept.changes);

    const round: RoundRef = { role: editor, attemptId: 'att-final', roundId: 'rnd-final', sessionId: refusal.sessionId, occupancyGeneration: 1 };
    const roundBinding = bind(tx, round);
    expect(roundBinding).not.toHaveProperty('sessionReason');
    expect(tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value.sessionReason).toBe('resumeRefused');
  });

  it('keeps RAW occupancy.current locked on world while binding round permit/attempt to initiating node scope, yet strictly rejects scope mismatch for non-RAW', () => {
    const { tx } = makeStore();
    const rawInit = assignOccupant(tx, raw, { ...baseDesired(raw), sessionId: 'raw-sess-1' }, 0, 'start', 'initial');
    tx.apply(rawInit);

    const rawRound: RoundRef = { role: raw, attemptId: 'raw-att-1', roundId: 'raw-rnd-1', sessionId: 'raw-sess-1', occupancyGeneration: 1 };
    const nodeBinding = bindForRound(tx, rawRound, { scope: 'node', worldId: world.worldId, scopeId: 'biz-a' });
    expect(nodeBinding.scope).toBe('node');
    expect(nodeBinding.scopeId).toBe('biz-a');

    const permit: RoundPermit = {
      permitId: 'p-1',
      intentId: 'i-1',
      reservationId: 'r-1',
      consumptionId: 'c-1',
      binding: nodeBinding,
    };
    tx.apply(start(tx, permit));
    checkHolder(tx, permit.binding);

    // Seat remains locked on world while attempt records initiating node scope
    expect(tx.readRow({ domain: 'occupancy.current', id: raw.roleId })!.value).toMatchObject({
      scope: 'world',
      worldId: world.worldId,
      sessionId: 'raw-sess-1',
      attemptId: 'raw-att-1',
    });
    expect(tx.readRow({ domain: 'occupancy.current', id: raw.roleId })!.value).not.toHaveProperty('scopeId');
    expect(tx.readRow({ domain: 'occupancy.attempt', id: 'raw-att-1' })!.value.binding).toMatchObject({
      scope: 'node',
      scopeId: 'biz-a',
    });

    // Non-RAW role on world still strictly rejects a mismatched node scope binding
    const nonRaw = assignOccupant(tx, editor, { ...baseDesired(raw), sessionId: 'ed-sess-1' }, 0, 'start', 'initial');
    tx.apply(nonRaw);
    const edRound: RoundRef = { role: editor, attemptId: 'ed-att-1', roundId: 'ed-rnd-1', sessionId: 'ed-sess-1', occupancyGeneration: 1 };
    expect(() => bindForRound(tx, edRound, { scope: 'node', worldId: world.worldId, scopeId: 'biz-a' })).toThrow();
    expect(bindingMatchesSeat(bind(tx, edRound), { ...bind(tx, edRound), scope: 'node', scopeId: 'biz-a' })).toBe(false);
  });
});
