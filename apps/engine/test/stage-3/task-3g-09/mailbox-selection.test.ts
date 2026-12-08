import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { ledgerId } from '@rawdesk/budget/limits';
import type { Message, RoleAddress } from '@rawdesk/contracts/base';
import { markUnconfirmed } from '../../../src/execution/dispatch.js';
import { interventionMailHandler, takeInterventionMail } from '../../../src/execution/intervene.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import {
  advanceMailPosition, attemptBatchKeys, available, deliveryRef, inputRef, nextMail, nextMailSelection,
  prepareMailWake, put, readInFlightMailbox, refreshWake,
} from '../../../src/execution/wake.js';
import { applyPendingCollection, readPendingChanges, resolvePendingChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { account, business, ceo, editor, fixture, global, host, office, owner, repo, shop, studio, world } from '../../stage-2/task-4/fixture.js';

const reviewer: RoleAddress = { ...world, roleId: 'reviewer' };
const foreignEditor: RoleAddress = { deviceId: host.deviceId, instanceId: 'other-inst', worldId: world.worldId, roleId: editor.roleId };

function author(role: RoleAddress) {
  return { ...world, kind: 'role' as const, subjectId: role.roleId };
}

function deleteMailRows(f: ReturnType<typeof fixture>, messageId: string, roleId: string) {
  const pair = JSON.stringify([messageId, roleId]);
  f.db.prepare("DELETE FROM current_rows WHERE domain='execution.mailInput' AND id=?").run(pair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").run(pair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.delivery' AND id=?").run(pair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run(messageId);
}

it('selects exact first wake trigger and round batch on a mixed mailbox with mentions, mailSource suppression, silent group, scope/workspace filters, origin copy, RoleAddress collisions, and intervene filtering', () => {
  const f = fixture();
  try {
    const groups = groupHandlers({ trustedOwner: () => true, readBlindReply: () => undefined });
    const sendGroup = interventionMailHandler(groups['conversation.send']);
    f.write(tx => {
      f.configure(tx, reviewer, business('a'), '审校', 1);
      f.configure(tx, editor, business('a'), '编辑', 1);
    });
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'open-grp', target: world, method: 'conversation.open',
      params: { conversationId: 'team', members: [author(ceo), author(editor), author(reviewer)] },
    }, owner, groups['conversation.open']).status).toBe('applied');

    // 1. Assignment origin copy (offeredTo = reviewer): editor has delivery/origin history, must NEVER wake editor
    expect(f.offer(business('a'), 'origin-copy', studio, reviewer, editor).status).toBe('applied');
    // 2. Delivery with same roleId but DIFFERENT RoleAddress instanceId: must NEVER match editor
    f.write(tx => {
      const m: Message = {
        ...business('a'), workspace: studio, messageId: 'foreign-inst', conversationId: 'desk/editor', commandId: 'foreign-inst',
        body: 'wrong instance', sender: { ...world, kind: 'owner', subjectId: 'owner' },
        recipients: [editor], mentions: [editor], memberVersion: 0, commitSequence: tx.commitSequence,
      };
      put(tx, { domain: 'conversations.message', id: m.messageId }, m);
      put(tx, deliveryRef(m.messageId, editor.roleId), {
        messageId: m.messageId, memberVersion: 0, recipient: foreignEditor, commitSequence: m.commitSequence, status: 'pending',
      });
    });
    // 3. Self-written letter flagged with execution.mailSource: wakes=false (does NOT wake alone, still in available, carried by matching-scope/ws trigger)
    f.post(business('a'), 'self-mail', studio, editor);
    f.post(business('a'), 'self-mail-other-ws', repo, editor);
    f.write(tx => {
      put(tx, { domain: 'execution.mailSource', id: 'self-mail' }, { sourceId: 'self-mail', round: { role: editor, sessionId: 's0', occupancyGeneration: 0, roundId: 'r0', attemptId: 'a0' } });
      put(tx, { domain: 'execution.mailSource', id: 'self-mail-other-ws' }, { sourceId: 'self-mail-other-ws', round: { role: editor, sessionId: 's0', occupancyGeneration: 0, roundId: 'r0', attemptId: 'a0' } });
    });
    // 4. Already occupied (unconfirmed) input: must be skipped
    f.post(business('a'), 'occupied', studio, editor);
    f.write(tx => put(tx, inputRef(deliveryRef('occupied', editor.roleId)), { attemptId: 'unconfirmed-att' }));
    // 5. Silent group message in matching scope & workspace (no mention -> !requestsWake)
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'silent-same', target: world, method: 'conversation.send',
      params: { kind: 'post', conversationId: 'team', messageId: 'silent-same', body: 'fyi' },
    }, { source: host, principal: 'role', subjectId: reviewer.roleId, sourceGeneration: 1 }, sendGroup).status).toBe('received');

    // So far: NO waking mail for editor! mailSource entries must have wakes=false and refreshWake stays idle while available retains them
    f.write(tx => {
      const entries = readInFlightMailbox(f.db, editor);
      expect(entries.map(e => ({ id: e.mail.messageId, wakes: e.wakes }))).toEqual([
        { id: 'self-mail', wakes: false },
        { id: 'self-mail-other-ws', wakes: false },
        { id: 'silent-same', wakes: false },
      ]);
      refreshWake(f.db, tx, editor);
      expect(tx.readRow({ domain: 'wakeups.mail', id: editor.roleId })?.value.status).toBe('idle');
      expect(nextMail(f.db, tx, editor)).toBeUndefined();
      expect(available(f.db, editor).map(m => m.messageId)).toEqual(['self-mail', 'self-mail-other-ws', 'silent-same']);
    });

    // 6. Different scope (business b / shop) and different workspace (repo in business a): must NOT join studio/business-a batch
    f.post(business('b'), 'other-scope', shop, editor);
    f.post(business('a'), 'other-ws', repo, editor);
    f.write(tx => {
      put(tx, inputRef(deliveryRef('other-scope', editor.roleId)), { attemptId: 'block-b' });
      put(tx, inputRef(deliveryRef('other-ws', editor.roleId)), { attemptId: 'block-repo' });
    });
    // 7. Explicit mention trigger in team group -> inherits reviewer scope business('a') and editor's default workspace (studio)
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'wake-mention', target: world, method: 'conversation.send',
      params: { kind: 'post', conversationId: 'team', messageId: 'wake-mention', body: '@editor please check', mentions: [editor] },
    }, { source: host, principal: 'role', subjectId: reviewer.roleId, sourceGeneration: 1 }, sendGroup).status).toBe('received');

    f.write(tx => {
      put(tx, inputRef(deliveryRef('other-scope', editor.roleId)), { attemptId: null });
      put(tx, inputRef(deliveryRef('other-ws', editor.roleId)), { attemptId: null });
      // Mutate delivery.commitSequence artificially to verify immutable m.commit_sequence order is used
      const d = tx.readRow(deliveryRef('wake-mention', editor.roleId))!.value;
      put(tx, deliveryRef('wake-mention', editor.roleId), { ...d, commitSequence: 1 });
    });
    f.post(global, 'later-world', office, editor);
    f.post(business('a'), 'later-repo', repo, editor);
    // And another later silent group message in the SAME scope/workspace
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'silent-after', target: world, method: 'conversation.send',
      params: { kind: 'post', conversationId: 'team', messageId: 'silent-after', body: 'extra note' },
    }, { source: host, principal: 'role', subjectId: reviewer.roleId, sourceGeneration: 1 }, sendGroup).status).toBe('received');

    // Keep earlier other-scope/other-ws & self-mail-other-ws occupied/distinct so wake-mention is first waking trigger, while later-world & later-repo sit unoccupied after wake-mention
    f.write(tx => {
      put(tx, inputRef(deliveryRef('other-scope', editor.roleId)), { attemptId: 'block-b' });
      put(tx, inputRef(deliveryRef('other-ws', editor.roleId)), { attemptId: 'block-repo' });
    });

    const selected = f.write(tx => nextMail(f.db, tx, editor)!);
    expect(selected.role).toEqual(editor);
    expect(selected.first.messageId).toBe('wake-mention');
    expect(selected.selection).toEqual({ scope: business('a'), workspace: studio });

    const opened = f.open(editor, business('a'), studio);
    expect(opened.intent.causeId).toBe('wake-mention');
    // Must carry same-scope/workspace self-mail (wakes=false) + silent-same + wake-mention + silent-after in immutable send order,
    // and EXCLUDE origin-copy, foreign-inst, self-mail-other-ws, occupied, other-scope/ws, later-world, later-repo
    expect(opened.intent.messageIds).toEqual(['self-mail', 'silent-same', 'wake-mention', 'silent-after']);

    // takeInterventionMail while round is inRound filters mixed incoming mail identically (same scope/ws joins, others go to nextRound)
    f.accept(opened.frame);
    expect(f.post(business('a'), 'iv-match', studio, editor).status).toBe('received');
    expect(f.post(business('b'), 'iv-wrong-scope', shop, editor).status).toBe('received');
    expect(f.post(business('a'), 'iv-wrong-ws', repo, editor).status).toBe('received');
    const taken = f.write(tx => takeInterventionMail(f.db, tx, opened.round, 'inRound')!);
    expect(taken.messageIds).toEqual(['iv-match']);
    expect(f.write(tx => tx.readRow({ domain: 'conversations.roundDelivery', id: JSON.stringify(['iv-wrong-scope', editor.roleId]) })?.value.state)).toBe('nextRound');
    expect(f.write(tx => tx.readRow({ domain: 'conversations.roundDelivery', id: JSON.stringify(['iv-wrong-ws', editor.roleId]) })?.value.state)).toBe('nextRound');
    expect(f.write(tx => tx.readRow(deliveryRef('foreign-inst', editor.roleId))?.value.status)).toBe('pending');
  } finally {
    f.db.close();
  }
});

it('decouples wake selection from consumePosition, works without optional args, and re-verifies role, received state, and stale selection across transactions', () => {
  const f = fixture();
  try {
    // Seed an artificially high consumePosition ahead of incoming mail
    f.write(tx => put(tx, { domain: 'conversations.consumePosition', id: editor.roleId }, { throughSequence: 999999 }));
    f.post(business('a'), 'm-unread', repo, editor);
    f.write(tx => {
      expect(available(f.db, editor).map(m => m.messageId)).toEqual(['m-unread']);
      expect(refreshWake(f.db, tx, editor)).toBe(true);
      expect(nextMailSelection(f.db, tx, editor)).toEqual({ scope: business('a'), workspace: repo });
    });

    // Capture selection in tx1, then verify currentMailWake rejects mismatched role OR 'received' delivery even at matching watermark
    const { mailSelection, round, tree } = f.write(tx => {
      const mailSelection = nextMail(f.db, tx, editor)!;
      const input = settingsFor(tx, editor, mailSelection.selection);
      const session = prepareRoleSession(f.db, tx, editor, input, account, { hotReload: true })!;
      const round = { role: editor, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: session.sessionId, treeId: session.sessionId, treeGeneration: 1 };
      return { mailSelection, round, tree };
    });

    const studioInput = f.write(tx => settingsFor(tx, editor, { scope: business('a'), workspace: studio }));
    // Wrong preselected.role (ceo) with studio selection must force fallback to nextMail (repo) -> roleInput mismatch
    expect(() => f.write(tx => prepareMailWake(f.db, tx, f.budget, {
      round, tree, workspace: studio, roleInput: studioInput,
      mailSelection: { ...mailSelection, role: ceo, selection: { scope: business('a'), workspace: studio } },
      credentialRefs: ['ref'],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
    }))).toThrow('Configured role input differs from the selected wake');

    // Delivery marked 'received' (same watermark) must also invalidate preselection and re-run nextMail (repo) -> mismatch with studioInput
    f.write(tx => {
      const d = tx.readRow(deliveryRef('m-unread', editor.roleId))!.value;
      put(tx, deliveryRef('m-unread', editor.roleId), { ...d, status: 'received' });
    });
    const receivedSel = f.write(tx => nextMail(f.db, tx, editor)!);
    expect(() => f.write(tx => prepareMailWake(f.db, tx, f.budget, {
      round, tree, workspace: studio, roleInput: studioInput,
      mailSelection: { ...receivedSel, selection: { scope: business('a'), workspace: studio } },
      credentialRefs: ['ref'],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
    }))).toThrow('Configured role input differs from the selected wake');

    // Now consume m-unread + post m-fresh in studio; omitted mailSelection selects only m-fresh in studio
    f.post(business('a'), 'm-fresh', studio, editor);
    f.write(tx => {
      const d = tx.readRow(deliveryRef('m-unread', editor.roleId))!.value;
      put(tx, deliveryRef('m-unread', editor.roleId), { ...d, status: 'consumed' });
      advanceMailPosition(f.db, tx, editor);
    });
    const prepared = f.write(tx => prepareMailWake(f.db, tx, f.budget, {
      round, tree, workspace: studio, roleInput: studioInput, credentialRefs: ['ref'],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
    }));
    expect(prepared?.messageIds).toEqual(['m-fresh']);
  } finally {
    f.db.close();
  }
});

it('preserves temp Worker assignment workspace after original mail deletion, isolates unconfirmed sibling roles, and keeps active rounds/inbox under budget exhaustion', () => {
  const f = fixture();
  const tempWorker: RoleAddress = { ...world, roleId: 'worker-temp' };
  const sibling: RoleAddress = { ...world, roleId: 'sibling' };
  const checkout = { ...repo, relativePath: 'worktrees/worker-temp' };
  try {
    f.write(tx => {
      f.configure(tx, tempWorker, business('a'), '临时工', 1);
      f.configure(tx, sibling, business('a'), '同僚', 1);
      put(tx, { domain: 'organization.worker', id: tempWorker.roleId }, {
        role: tempWorker, initiatorRole: ceo, commandId: 'spawn', archived: false,
        version: 1, presetRoleKey: 'editor', ...business('a'), displayName: '临时工',
      });
    });
    expect(f.offer(business('a'), 'dispatch-worker', checkout, tempWorker, ceo).status).toBe('applied');
    const pending = readPendingChanges(f.db);
    const unexpected = () => { throw new Error('Unexpected pending source'); };
    const entries = pending.map(ch => resolvePendingChange(f.db, ch, {
      mail: mailEvidence(f.db, world.worldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected,
    }));
    f.write(tx => applyPendingCollection(f.db, world, tx, entries));
    const round1 = f.open(tempWorker, business('a'), checkout);
    f.accept(round1.frame);
    f.finish(round1.frame);
    // Physically delete the assignment origin message & its per-letter rows after real G06 memory mapping exists
    deleteMailRows(f, 'dispatch-worker', tempWorker.roleId);

    // Continuation rootless letter (no workspace) must still resolve tempWorker's original checkout!
    expect(f.post(business('a'), 'worker-followup', undefined, tempWorker).status).toBe('received');
    expect(f.write(tx => nextMailSelection(f.db, tx, tempWorker))).toEqual({ scope: business('a'), workspace: checkout });
    const round2 = f.open(tempWorker, business('a'), checkout);
    f.accept(round2.frame);
    expect(round2.intent.messageIds).toEqual(['worker-followup']);

    // Put editor into an unconfirmed round (needsReconciliation); sibling role must remain completely unblocked
    expect(f.post(business('a'), 'ed-unconfirmed', repo, editor).status).toBe('received');
    const edOpen = f.open(editor, business('a'), repo);
    f.write(tx => markUnconfirmed(tx, { attemptId: edOpen.round.attemptId, reason: 'lost report' }));
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: edOpen.round.attemptId })?.value.state)).toBe('needsReconciliation');

    // Sibling still wakes & opens normally; exhaust node budget while round2 (tempWorker) & sibling round are active
    expect(f.post(business('a'), 'sib-work', studio, sibling).status).toBe('received');
    const sibOpen = f.open(sibling, business('a'), studio);
    f.accept(sibOpen.frame);

    // Exhaust business('a') node budget (limit = 0), verify active rounds are NOT killed, and new mail for ceo in business('a') stays pending in mailbox!
    const limitScope = { kind: 'node' as const, scopeId: 'a', currency: 'USD' };
    f.write(tx => put(tx, { domain: 'budget.limit', id: ledgerId(limitScope) }, { scope: limitScope, limit: 0 }));
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: sibOpen.round.attemptId })?.value)).toMatchObject({ state: 'inRound' });
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: round2.round.attemptId })?.value)).toMatchObject({ state: 'inRound' });
    expect(f.post(business('a'), 'exhausted-mail', studio, ceo).status).toBe('received');
    const denied = prepareRound({
      options: { instance: host, endpoint: { instanceId: host.instanceId, instanceRoot: '/tmp/unused' }, launch: 'l', buildId: 'b', presets: '', previous: [] } as any,
      world, db: f.db, commit: (_m, run) => f.write(run), idle: new Map(), prepareWake: prepareMailWake,
    }, ceo);
    expect(denied).toBeUndefined();
    expect(f.write(tx => tx.readRow(deliveryRef('exhausted-mail', ceo.roleId))?.value.status)).toBe('pending');
    expect(available(f.db, ceo).map(m => m.messageId)).toEqual(['exhausted-mail']);
  } finally {
    f.db.close();
  }
});

it('uses indexes and primary-key lookups with zero full-history or cross-role scans in EXPLAIN QUERY PLAN', () => {
  const f = fixture();
  try {
    const plan = (sql: string, ...args: (string | number | null)[]) =>
      f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => String((r as { detail: string }).detail)).join('\n');

    const [lo, hi] = attemptBatchKeys('att-1');
    const addr = [editor.roleId, editor.worldId, editor.deviceId, editor.instanceId];

    // 1. readInFlightMailbox: must drive from mail_recipient_sequence on d, never SCAN or drive from conversations.message
    const inboxPlan = plan(`SELECT m.value_json AS mail, d.value_json AS delivery, ms.id AS mail_source
      FROM current_rows d
      JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
      LEFT JOIN current_rows ms ON ms.domain='execution.mailSource' AND ms.id=m.id
      LEFT JOIN current_rows mv ON mv.domain='conversations.membershipVersion'
        AND mv.id=json_array(m.value_json ->> '$.conversationId', m.value_json ->> '$.memberVersion')
      WHERE d.domain='conversations.delivery'
        AND d.value_json ->> '$.recipient.roleId'=? AND d.value_json ->> '$.recipient.worldId'=?
        AND d.value_json ->> '$.recipient.deviceId'=? AND d.value_json ->> '$.recipient.instanceId'=?
        AND d.value_json ->> '$.status' <> 'consumed'`, ...addr);
    expect(inboxPlan).toContain('USING INDEX mail_recipient_sequence');
    expect(inboxPlan).not.toContain('SCAN current_rows');
    expect(inboxPlan).not.toContain('current_rows_sequence');

    // 2. takeInterventionMail: must drive from mail_recipient_sequence on d, never full-scan conversations.message
    const ivPlan = plan(`SELECT m.value_json AS mail, d.value_json AS delivery
      FROM current_rows d
      JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
      LEFT JOIN current_rows ms ON ms.domain='execution.mailSource' AND ms.id=m.id
      LEFT JOIN current_rows i ON i.domain='execution.mailInput' AND i.id=d.id
      JOIN current_rows e ON e.domain='conversations.roundDelivery' AND e.id=d.id
      WHERE d.domain='conversations.delivery'
        AND d.value_json ->> '$.recipient.roleId'=? AND d.value_json ->> '$.recipient.worldId'=?
        AND d.value_json ->> '$.recipient.deviceId'=? AND d.value_json ->> '$.recipient.instanceId'=?
        AND d.value_json ->> '$.status'='pending' AND ms.id IS NULL
        AND i.value_json ->> '$.attemptId' IS NULL AND e.value_json ->> '$.state'='queued'`, ...addr);
    expect(ivPlan).toContain('USING INDEX mail_recipient_sequence');
    expect(ivPlan).not.toContain('SCAN current_rows');
    expect(ivPlan).not.toContain('current_rows_sequence');

    // 3. seatWorkspace temp Worker attempt query + PK lookups + attemptBatch range
    const roleAttemptsPlan = plan(`SELECT value_json FROM current_rows
      WHERE domain='occupancy.attempt' AND value_json ->> '$.binding.round.role.roleId'=?`, editor.roleId);
    expect(roleAttemptsPlan).toContain('USING INDEX round_history_role');
    expect(roleAttemptsPlan).not.toContain('current_rows_sequence');

    const attemptBatchPlan = plan(`SELECT id FROM current_rows WHERE domain='execution.attemptBatch' AND id>=? AND id<?`, lo, hi);
    expect(attemptBatchPlan).toContain('sqlite_autoindex_current_rows_1');
    expect(attemptBatchPlan).not.toContain('current_rows_sequence');

    // 4. readRoundActivity main source query + lazy finalEvidence intervention lookup must hit round_activity_attempt
    const activityPlan = plan(`SELECT s.id,s.value_json,s.commit_sequence,s.domain FROM json_each(?) a CROSS JOIN current_rows s
      WHERE s.domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')
        AND s.value_json ->> '$.round.attemptId'=a.value`, JSON.stringify(['att-1']));
    expect(activityPlan).toContain('USING INDEX round_activity_attempt');
    expect(activityPlan).not.toContain('SCAN current_rows');

    const feInterventionPlan = plan(`SELECT value_json ->> '$.body' AS body FROM current_rows
      WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')
        AND value_json ->> '$.round.attemptId'=?
        AND domain='execution.finalEvidence' AND value_json ->> '$.activity.kind'='intervention'`, 'att-1');
    expect(feInterventionPlan).toContain('USING INDEX round_activity_attempt');
    expect(feInterventionPlan).not.toContain('SCAN current_rows');
    expect(feInterventionPlan).not.toContain('current_rows_sequence');
  } finally {
    f.db.close();
  }
});
