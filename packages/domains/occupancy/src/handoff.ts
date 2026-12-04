import type { InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { AccountBinding, HarnessSelection, PlacementReceipt } from '@rawdesk/contracts/harness';
import type { TreeRef } from '@rawdesk/contracts/round';
import { accountBindingChange, readRegisteredAccount } from './accounts.js';
import { assignOccupant, currentRef, handoffInputRef, placementRef, type OccupantSettings } from './attempt.js';
import { closeOccupant, dispatchRef, dispatchStatus } from './close-worker.js';
import type { carryHandoffInput, clearHandoffInput } from './handoff-input.js';

type Reader = Parameters<typeof assignOccupant>[0];
export type FirstInput = ReturnType<typeof clearHandoffInput> | Extract<ReturnType<typeof carryHandoffInput>, { ok: true }>;
export type Successor = { settings: OccupantSettings; selection: HarnessSelection; binding?: AccountBinding };
export type OutgoingSeat = { execution: InstanceAddress; sessionId: string; attemptId?: string; trees: TreeRef[] };
export type PlacementHandoff = {
  handoffId: string;
  commandId: string;
  role: RoleAddress;
  generation: number;
  operator: { principal: 'owner' | 'role'; subjectId: string; sourceGeneration: number; source: { deviceId: string; instanceId: string } };
  operation: 'start' | 'replace' | 'reset' | 'bindAccount' | 'close' | 'retireWorker';
  state: 'pendingHandoff' | 'active' | 'closed';
  outgoing?: OutgoingSeat;
  successor?: Successor;
  sourceWatermark: number;
};

export const handoffRef = (id: string) => ({ domain: 'occupancy.handoff', id });
export { claimHandoffInput } from './attempt.js';

function change(ref: { domain: string; id: string }, version: number, value: Record<string, unknown>) {
  return { ref, expectedVersion: version, next: { version: version + 1, value } };
}

function conflict() {
  return Object.assign(new Error('occupancy.placement'), { code: 'WRITE_CONFLICT', location: 'occupancy.placement', retry: 'reconcileFirst' });
}

export function placementReceipt(handoff: PlacementHandoff): PlacementReceipt {
  const { role, generation, handoffId, state } = handoff;
  return { role, handoffId, state, occupancyGeneration: state === 'active' ? generation + 1 : generation,
    ...(state === 'active' && { sessionId: handoff.successor!.settings.sessionId }) };
}

// The account binding, session and generation become visible in the same company commit.
function appoint(tx: Reader, record: PlacementHandoff) {
  const { role, generation, successor, handoffId, operation } = record;
  const { settings, binding } = successor!;
  const seat = assignOccupant(tx, role, settings, generation, operation === 'start' ? 'start' : { handoffId });
  return [...seat.rows, ...(binding ? accountBindingChange({ ...binding, occupancyGeneration: generation + 1 }).rows : [])];
}

function transition(tx: Reader, record: PlacementHandoff, version: number) {
  const { handoffId, role, operator, commandId, state, operation } = record;
  const head = placementRef(role);
  const previous = tx.readRow(head);
  const dispatch = dispatchStatus(tx, role);
  const saved = previous?.value.dispatchAfterRelease as { paused: boolean; version: number } | undefined;
  const desired = saved?.version === dispatch.version ? saved.paused : dispatch.paused;
  const hold = state !== 'active' && operation !== 'retireWorker';
  const paused = hold || desired;
  const rows = [change(handoffRef(handoffId), version, record)];
  let dispatchVersion = dispatch.version;
  if (dispatch.paused !== paused) {
    dispatchVersion++;
    rows.push(change(dispatchRef(role), dispatch.version, { role, paused, version: dispatchVersion }));
  }
  rows.push(change(head, previous?.version ?? 0, { handoffId, state,
    ...(hold && { dispatchAfterRelease: { paused: desired, version: dispatchVersion } }) }));
  return { rows,
    events: [{ eventId: JSON.stringify([handoffId, state]), kind: 'occupancy.placement', commandId, target: role,
      data: { ...placementReceipt(record), operation, operator } }] };
}

export function beginHandoff(tx: Reader, record: PlacementHandoff, input?: FirstInput) {
  const { role, generation, outgoing, operation } = record;
  const current = tx.readRow(currentRef(role));
  if (tx.readRow(placementRef(role))?.value.state === 'pendingHandoff' ||
      (current?.value.occupancyGeneration ?? 0) !== generation || current?.value.sessionId !== outgoing?.sessionId) throw conflict();
  const changes = transition(tx, record, 0);
  if (input) changes.rows.push(change(handoffInputRef(record.handoffId), 0, { input }));
  if (!outgoing) changes.rows.push(...appoint(tx, record));
  // Keep the selected account and the outgoing generation visible until release. Detach
  // its round so late input and permission callbacks cannot acquire new work on it.
  else if (operation !== 'retireWorker' && current?.value.attemptId !== undefined) {
    const { attemptId, ...seat } = current.value;
    changes.rows.push(change(currentRef(role), current.version, seat));
  }
  return changes;
}

// Called by the writer after the authenticated holder finishes releasing this exact seat.
// Legacy Worker retirement already archived the Worker and closed its seat in the command.
export function publishHandoff(tx: Reader, id: string) {
  const row = tx.readRow(handoffRef(id));
  if (!row) throw conflict();
  const record = row.value as PlacementHandoff;
  const { role, generation, handoffId, outgoing, successor } = record;
  const head = tx.readRow(placementRef(role))?.value;
  const seat = tx.readRow(currentRef(role))?.value;
  if (!outgoing || record.state !== 'pendingHandoff' || head?.handoffId !== handoffId ||
      head.state !== 'pendingHandoff' || seat?.occupancyGeneration !== generation ||
      seat.sessionId !== (record.operation === 'retireWorker' ? undefined : outgoing.sessionId)) throw conflict();
  if (successor?.binding) {
    const account = readRegisteredAccount(tx, successor.selection.accountRef);
    if (!account || account.suspectedIdentitySourceRef) throw conflict();
  }
  const published: PlacementHandoff = { ...record, state: successor ? 'active' : 'closed' };
  const changes = transition(tx, published, row.version);
  if (successor) changes.rows.push(...appoint(tx, record));
  else if (record.operation !== 'retireWorker') changes.rows.push(...closeOccupant(tx, role, generation,
    { handoffId, ...(outgoing.attemptId && { attemptId: outgoing.attemptId }) }).rows);
  return { result: placementReceipt(published), changes };
}
