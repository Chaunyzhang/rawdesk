import { seat } from '../support/login-seat.js';
import { expect, it } from 'vitest';
import type { AccountReport } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { recordDriverAccountState } from '../../src/execution/account-recovery.js';
import { beginRoundReconnect, confirmRoundReconnect } from '../../src/execution/dispatch.js';
import { link, scope } from '../support/role-commands.js';
import { editor, fixture, repo } from '../support/world.js';

it('accepts the original host observation drained after reconnect on the authenticated tree', () => {
  const f = fixture();
  try {
    const a = seat(f, editor, scope, repo);
    const { round } = a.target;
    const { attemptId } = round;
    const { request, permit } = f.write(tx => beginRoundReconnect(tx, attemptId, 'replacement-engine'));
    const resumedLink = { ...link, engineLaunchId: request.header.engineLaunchId, connectionGeneration: request.header.connectionGeneration };
    const original = f.write(tx => tx.readRow({ domain: 'execution.send', id: attemptId }))!.value.identity as TreeIdentityReport;
    const tree = a.session.tree;
    f.write(tx => confirmRoundReconnect(tx, attemptId, resumedLink,
      { ...original, header: request.header, challenge: request.challenge, activeRound: round },
      { kind: 'driver.checkpoint', tree, header: request.header, challenge: request.challenge, driverLaunchId: 'replacement-host',
        capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: true, accountIdentityAnchor: true },
        positions: [], liveRound: { consumptionId: permit.consumptionId, target: a.target, pendingRequests: [] } }));
    const report: AccountReport = { kind: 'driver.accountState', header: { ...request.header, requestId: 'drained-account' },
      target: a.target, session: a.session,
      account: { accountRef: a.accountRef, state: 'cooldown', observedAtMs: 1000, retryAtMs: 2000, sourceRef: 'old-host-429' } };
    expect(() => f.write(tx => recordDriverAccountState(tx, resumedLink, { ...tree, treeId: 'other-tree' }, report))).toThrow();
    expect(a.state().state).toBe('unknown');
    expect(f.write(tx => recordDriverAccountState(tx, resumedLink, tree, report))).toEqual(report.account);
    const current = { ...report, session: { ...a.session, driverLaunchId: 'replacement-host' },
      account: { ...report.account, observedAtMs: 3000, retryAtMs: 4000, sourceRef: 'new-host-429' } };
    expect(f.write(tx => recordDriverAccountState(tx, resumedLink, tree, current))).toEqual(current.account);
  } finally { f.db.close(); }
});

it('uses the latest observation without carrying a stop, retry deadline or window into the next sample', () => {
  const fixtureWorld = fixture();
  try {
    const live = seat(fixtureWorld, editor, scope, repo);
    live.driverState({ state: 'cooldown', sourceRef: 'limited', observedAtMs: 100, retryAtMs: 500 });
    live.driverState({ state: 'loginRequired', sourceRef: 'logout', observedAtMs: 101 });
    expect(live.state().state).toBe('loginRequired');
    live.driverState({ state: 'unknown', sourceRef: 'probe', observedAtMs: 102 });
    expect(live.state()).toEqual({ accountRef: live.accountRef, state: 'unknown', sourceRef: 'probe', observedAtMs: 102 });
  } finally { fixtureWorld.db.close(); }
});
