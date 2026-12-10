import { expect, it } from 'vitest';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { consumeOpenPermit } from '../../src/execution/dispatch.js';
import { fixture, opened, route } from '../stage-3/task-21/fixture.js';

it('rejects the old remote launch permit on a new generation and keeps its single recorded consumption', () => {
  const f = fixture();
  try {
    const { launch, round, permit, budget } = opened(f);
    const context = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.peerOpenContext' AND id=?").get(round.attemptId);
    const { open } = JSON.parse(String(context?.value_json)) as { open: { inputs: RemoteOpenRound['inputs'] } };
    const frame: RemoteOpenRound = { kind: 'execution.openRound', launch, inputs: open.inputs };
    const link = { ...route(1, launch.header.engineLaunchId, launch.permit.binding.accountRef) };
    expect(checkRemoteOpenRound(link, launch, frame)).toBeUndefined();
    const reconnected = { ...link, connectionGeneration: 2 };
    expect(checkRemoteOpenRound(reconnected, launch, frame)).toBe('WRITE_CONFLICT');
    expect(checkRemoteOpenRound(reconnected, launch, {
      ...frame, launch: { ...launch, header: { ...launch.header, connectionGeneration: 2 } },
    })).toBe('WRITE_CONFLICT');
    expect(f.write(tx => consumeOpenPermit(tx, budget, permit))).toBe('alreadyUsed');
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='budget.permitUse'").all()).toEqual([{ id: permit.permitId }]);
  } finally { f.db.close(); }
});
