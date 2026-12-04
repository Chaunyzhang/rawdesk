import { expect, it } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { deliveryRef, prepareMailWake, put } from '../../../src/execution/wake.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { account, ceo, fixture, global, office } from '../task-4/fixture.js';

it('keeps every letter pending through login, cooldown and exhaustion, then redeems one original mail intent', () => {
  const f = fixture();
  try {
    const budget = createBudgetPort(() => undefined);
    const roleInput = f.write(tx => settingsFor(tx, ceo, { scope: global, workspace: office }));
    const session = f.write(tx => prepareRoleSession(f.db, tx, ceo, roleInput, account, { hotReload: true }))!;
    const round = { role: ceo, roundId: 'original', attemptId: 'one-attempt', sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration };
    const request = { round, tree: { launchId: round.sessionId, treeId: round.sessionId, treeGeneration: 1 }, roleInput, workspace: office, credentialRefs: [],
      estimate: { intentId: 'wake/original', currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated' as const, reason: 'last round', confidence: 'low' as const, sourceRef: 'config', observedAtMs: 1 } } };
    const redeem = () => f.write(tx => prepareMailWake(f.db, tx, budget, request));
    function status(state: AccountBudgetState['state'], retryAtMs?: number) {
      f.write(tx => put(tx, { domain: 'occupancy.accountStatus', id: account.accountRef }, { accountRef: account.accountRef, state,
        sourceRef: 'official/' + state, observedAtMs: Date.now(), ...(retryAtMs && { retryAtMs }) }));
    }
    for (const state of ['loginRequired', 'cooldown', 'exhausted'] as const) {
      status(state, state === 'cooldown' ? Date.now() + 60_000 : undefined);
      expect(f.post(global, state).status).toBe('received');
      expect(redeem()).toBeUndefined();
      expect(f.write(tx => tx.readRow(deliveryRef(state, ceo.roleId)))).toBeDefined();
      expect(f.write(tx => tx.readRow(mailWakeupRef(ceo)))?.value.status).toBe('pending');
    }
    expect(f.db.prepare("SELECT COUNT(*) n FROM current_rows WHERE domain='budget.reservation'").get()!.n).toBe(0);
    status('available');
    const intent = redeem();
    expect([...intent!.messageIds].sort()).toEqual(['cooldown', 'exhausted', 'loginRequired']);
    expect(redeem()).toEqual(intent);
    expect(f.db.prepare("SELECT COUNT(*) n FROM current_rows WHERE domain='budget.reservation'").get()!.n).toBe(1);
    expect(f.db.prepare("SELECT COUNT(*) n FROM outbox WHERE kind='execution.openRound'").get()!.n).toBe(1);
  } finally { f.db.close(); }
});
