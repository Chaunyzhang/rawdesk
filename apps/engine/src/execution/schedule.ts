import type { DatabaseSync } from 'node:sqlite';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { WriterState } from '../runtime/writer-commands.js';
import type { LiveControl } from './round-control.js';
import type { MailIntent } from './wake.js';

export function mailSchedule(deps: {
  db: DatabaseSync; state: WriterState; liveControls: Map<string, LiveControl>;
  wake(role: RoleAddress, unsent?: MailIntent): Promise<void>;
}) {
  const { db, state, liveControls, wake } = deps;
  const pendingRoles = db.prepare("SELECT value_json FROM current_rows WHERE domain='wakeups.mail' AND value_json->>'$.status'='pending'");
  function schedule() {
    if (state.closing || !state.active) return;
    for (const row of pendingRoles.all()) {
      const role = JSON.parse(String(row.value_json)).recipient as RoleAddress;
      const drive = liveControls.get(role.roleId);
      if (drive) drive.drive();
      else void wake(role).catch(error => console.error('Mail wake', role.roleId, error.message));
    }
  }
  function recover() {
    if (state.closing || !state.active) return;
    for (const controls of liveControls.values()) controls.drive();
    const unsent = db.prepare(`SELECT intent.value_json FROM outbox action
      JOIN current_rows intent ON intent.domain='execution.mailIntent' AND intent.id=action.payload_json->>'$.attemptId'
      JOIN current_rows attempt ON attempt.domain='occupancy.attempt' AND attempt.id=intent.id
      WHERE action.kind='execution.openRound' AND attempt.value_json->>'$.inputState'='intentRecorded'
      AND attempt.value_json->>'$.state'='starting'`).all();
    for (const row of unsent) {
      const intent = JSON.parse(String(row.value_json)) as MailIntent;
      void wake(intent.round.role, intent).catch(error => console.error('Mail intent', intent.round.attemptId, error.message));
    }
    schedule();
  }
  return { schedule, recover };
}
