import { expect, it, vi } from 'vitest';
import { readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { accountProfileSnapshotRef, accountRecheckRef, captureAccountSample, readOriginalAccountSnapshot } from '../../../src/execution/account-recovery.js';
import { mailSchedule } from '../../../src/execution/schedule.js';
import * as holder from '../../../src/execution/broker.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { put } from '../../../src/execution/wake.js';
import { business, editor, fixture, global, host, office, owner, world } from '../../stage-2/task-4/fixture.js';
import { seat } from '../../stage-2/task-23/fixture.js';

it('U19b a lost probe preserves the original world mail under its business appointment', async () => {
  const f = fixture();
  try {
    const current = seat(f, editor, global, office, { bindingScope: business('a') });
    current.terminal('ACCOUNT_LOGIN_REQUIRED');
    current.mail('world-mail');
    const { round } = current.target;
    const ref = accountRecheckRef(editor, round.sessionId, global, current.accountRef);
    f.write(tx => put(tx, ref, { pending: true }));
    const state = () => f.write(tx => tx.readRow(ref));
    const count = () => f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.reservation'").get()?.n;
    await current.recheck(current.request(), async () => undefined);
    expect(state()?.value).toMatchObject({ pending: true, wake: { domain: 'conversations.message', id: 'world-mail' },
      occupancyGeneration: round.occupancyGeneration });
    expect(current.state().state).toBe('loginRequired');
    expect(count()).toBe(1);
    const pending = state();
    await current.recheck(current.request(), async () => undefined);
    expect(state()).toEqual(pending);
    const results = await Promise.all([1, 2].map(() => current.recheck(current.request(), async () => current.official(2500))));
    const applied = results.filter(result => result !== undefined);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.messageIds).toEqual(['world-mail']);
    expect(state()?.value).toEqual({ pending: false, attemptId: applied[0]!.round.attemptId });
    expect(count()).toBe(2);
  } finally { f.db.close(); }
});

it('the scheduler resumes the pending account check after the first probe disappears', async () => {
  const f = fixture();
  const options = { instance: host, endpoint: { instanceRoot: '', instanceId: host.instanceId }, launch: 'engine',
    buildId: 'build', previous: [], presets: '', build: { buildId: 'build', artifactDigest: '1'.repeat(64) } };
  const current = seat(f, editor, global, office);
  const { round } = current.target;
  const ref = accountRecheckRef(editor, round.sessionId, global, current.accountRef);
  const probe = vi.fn(async () => current.official(3000) as ReturnType<typeof current.official> | undefined)
    .mockResolvedValueOnce(undefined);
  const opened: string[][] = [];
  const scheduler = mailSchedule({ options, db: f.db, world, state: { active: true, closing: false, relinquished: false },
    commit: worldCommit(f.writer, world, owner), committed: { postMessage() {} }, forget() {}, liveControls: new Map(),
    async wake(role) {
      expect(role).toEqual(editor);
      const intent = await current.recheck(current.request(), probe);
      if (intent) opened.push(intent.messageIds);
    } });
  const broker = vi.spyOn(holder, 'broker').mockResolvedValue({ ready: true, generation: 'engine', commandVersions: {} });
  vi.useFakeTimers();
  try {
    const binding = current.frame.permit.binding;
    f.write(tx => put(tx, accountProfileSnapshotRef(binding), { contents: JSON.stringify({
      account: readRegisteredAccount(tx, current.accountRef)!.account,
      accountRef: current.accountRef, accountConfigVersion: binding.accountConfigVersion,
    }) }));
    current.terminal('ACCOUNT_LOGIN_REQUIRED');
    current.mail('original-letter');
    f.write(tx => captureAccountSample(tx, readOriginalAccountSnapshot(tx, round)!.intent, current.official(2000), f.budget));
    expect(current.state().state).toBe('available');
    expect(f.write(tx => tx.readRow(ref)?.value)).toEqual({ pending: true });
    scheduler.recover();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(opened).toEqual([]);
    await vi.advanceTimersToNextTimerAsync();
    expect(opened).toEqual([['original-letter']]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(f.write(tx => tx.readRow(ref)?.value.pending)).toBe(false);
  } finally { scheduler.close(); vi.useRealTimers(); broker.mockRestore(); f.db.close(); }
});
