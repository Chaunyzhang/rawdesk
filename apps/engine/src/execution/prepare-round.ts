import type { RoleAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import { currentPlacement } from './peer-placement.js';
import { executionConfig } from './round-config.js';
import { admitLocalRound, selectLocalMail, type LocalRoundDeps, type OccurrenceRequest } from './round-admission.js';
import { prepareLocalInput } from './round-preparation.js';
import type { MailIntent } from './wake.js';

export { drivePeerRound, reconcileRetiredLaunch } from './round-admission.js';
export type { IdleRound } from './round-preparation.js';

export function prepareRound(deps: LocalRoundDeps, role: RoleAddress, unsent?: MailIntent, occurrence?: OccurrenceRequest) {
  const { db, options, commit } = deps;
  return commit('execution.prepare', tx => {
    const placed = currentPlacement(tx, role);
    if (placed && !sameInstance(placed.execution, options.instance)) return;
    const local = executionConfig(options.endpoint.instanceRoot);
    const source = selectLocalMail(db, tx, role, unsent, occurrence);
    if (!source) return;
    const input = prepareLocalInput(deps, tx, role, source, local, unsent);
    if (!input) return;
    const intent = admitLocalRound(deps, tx, source, input, unsent);
    if (intent) return input.finish(intent);
  });
}
