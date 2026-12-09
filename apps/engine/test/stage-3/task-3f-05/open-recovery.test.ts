import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailHandlers } from '../../../src/server.js';
import { interventionMailHandler } from '../../../src/execution/intervene.js';
import { mailSchedule } from '../../../src/execution/schedule.js';
import { attemptRef, deliveryRef, inputRef, prepareMailWake } from '../../../src/execution/wake.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { takeOpen, consumeOpenPermit } from '../../../src/execution/dispatch.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { account, business, ceo, editor, fixture, global, host, office, owner, repo, world } from '../../stage-2/task-4/fixture.js';

it.each([false, true])('K048a K056 restart after local dispatch before tree identity, permit used = %s', async used => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f05-open-')), path = join(root, 'world.sqlite');
  let db = openWorldDatabase({ path, world });
  onTestFinished(() => { try { if (db.isOpen) db.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  const f = fixture(db);
  const scope = business('a');
  expect(f.post(scope, 'original-mail', repo, editor).status).toBe('received');
  const { round, frame } = f.write(tx => {
    const input = settingsFor(tx, editor, { scope, workspace: repo });
    const seat = prepareRoleSession(f.db, tx, editor, input, account, { hotReload: true })!;
    const round = { role: editor, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration,
      attemptId: 'original-attempt', roundId: 'original-round' };
    const header = { sender: host, receiver: host, protocolMajor: 1, requestId: 'open', engineLaunchId: 'prior-engine', connectionGeneration: 1 };
    const tree = { treeId: 'original-tree', launchId: 'original-launch', treeGeneration: 1 };
    const intent = prepareMailWake(f.db, tx, f.budget, { round, roleInput: input, workspace: repo, credentialRefs: [],
      tree, estimate: { intentId: 'original-reservation', currency: 'USD', estimatedMicros: 20,
        windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } } })!;
    const frame = takeOpen(tx, intent.round.attemptId, { ...header, local: host, peer: host }, { kind: 'tree.challenge', header, tree, challenge: 'original' }, 'build')!;
    if (used) consumeOpenPermit(tx, f.budget, frame.permit);
    return { round, frame };
  });
  db.close();
  db = openWorldDatabase({ path, world });
  const writer = worldTransactions(db, world), commit = worldCommit(writer, world, owner);
  const state = { active: true, closing: false, relinquished: false };
  const read = (domain: string, id: string) => commit('inspect', tx => tx.readRow({ domain, id }));
  const wake = vi.fn(async () => {});
  const releaseTree = vi.fn(async () => {});
  const scheduler = mailSchedule({ options: { instance: host, launch: 'new-engine', buildId: 'build', previous: [],
    presets: '', endpoint: { instanceRoot: '', instanceId: host.instanceId }, build: { buildId: 'build', artifactDigest: '1'.repeat(64) } },
    world, db, state, commit, committed: { postMessage() {} },
    forget() {}, liveControls: new Map(), releaseTree, wake });
  try {
    scheduler.recover();
    // Boss 2026-12-09: a used round whose engine quit before it knew the round's process stops its tree first, then hands over.
    if (used) await vi.waitFor(() => expect(read('occupancy.attempt', round.attemptId)?.value.state).toBe('terminated'));
    const result = read('occupancy.attempt', round.attemptId);
    expect(result?.value.state).toBe(used ? 'terminated' : 'released');
    if (used) expect(releaseTree).toHaveBeenCalledWith({ role: editor, occupancyGeneration: round.occupancyGeneration, tree: frame.tree });
    expect(releaseTree).toHaveBeenCalledTimes(used ? 1 : 0);
    expect(read('budget.reservation', frame.permit.intentId)?.value.state).toBe(used ? 'settled' : 'released');
    const delivery = deliveryRef('original-mail', editor.roleId);
    const input = inputRef(delivery);
    expect(read(input.domain, input.id)?.value.attemptId).toBeNull();
    expect(read('execution.handOver', delivery.id)?.value).toEqual(used ? expect.objectContaining({ fromAttemptId: round.attemptId, count: 1 }) : undefined);
    expect(db.prepare(`SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item' AND value_json ->> '$.status'='open'`).get()?.n).toBe(used ? 0 : 1);
    scheduler.recover();
    expect(read(attemptRef(round.attemptId).domain, round.attemptId)).toEqual(result);
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='occupancy.attempt'").get()?.n).toBe(1);
    expect(wake).toHaveBeenCalledWith(editor, undefined, undefined);
    if (used) {
      const disposition = (value: 'check' | 'abandon') => execute(writer, { protocolMajor: 1, method: 'actions.reconcile',
        target: editor, commandId: randomUUID(), params: { originalRequestId: frame.permit.intentId, round, disposition: value } },
      owner, reconcileAction(db));
      expect(disposition('check')).toMatchObject({ result: { state: 'unknown' } });
      expect(disposition('abandon')).toMatchObject({ result: { state: 'abandoned' } });
    }
    const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
    const send = interventionMailHandler(mailHandlers(presets, world)('conversation.send'));
    expect(execute(writer, { commandId: 'neighbor', protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...global, conversationId: 'desk/ceo', recipients: [ceo], messageId: 'neighbor-mail', body: 'another role', workspace: office } },
    owner, send).status).toBe('received');
    scheduler.schedule();
    expect(wake).toHaveBeenCalledWith(ceo, undefined, undefined);
  } finally { scheduler.close(); }
});
