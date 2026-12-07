import { expect, it } from 'vitest';
import { accountRecheckRef } from '../../../src/execution/account-recovery.js';
import { put } from '../../../src/execution/wake.js';
import { business, editor, fixture, global, office } from '../../stage-2/task-4/fixture.js';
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
