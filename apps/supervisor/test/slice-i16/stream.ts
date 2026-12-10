import { randomUUID } from 'node:crypto';
import { existsSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActivityUpdate, ConversationUpdate } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { expect, it } from 'vitest';
import { runMailbox } from '../stage-2/task-wire/mailbox-proof.js';

function waitForFile(filePath: string, label: string, timeoutMs = 8000): Promise<void> {
  if (existsSync(filePath)) return Promise.resolve();
  const targetName = basename(filePath);
  return new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(filePath), (_event, name) => {
      if ((!name || String(name) === targetName) && existsSync(filePath)) {
        cleanup();
        resolve();
      }
    });
    const timer = setTimeout(() => { // test-rules: allow 等待模拟厂商进程写出信号文件的兜底超时
      cleanup();
      reject(Error(label + ' timed out waiting for ' + filePath));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      watcher.close();
    }
    watcher.on('error', error => {
      cleanup();
      reject(error);
    });
    if (existsSync(filePath)) {
      cleanup();
      resolve();
    }
  });
}

export function streamProof(driver: 'claude' | 'codex' | 'agy') {
  it.runIf(process.platform === 'darwin')('streams ' + driver + ' incremental drafts before round completion and clears them after finish', async () => {
    await runMailbox('stream', { driver, program: fileURLToPath(new URL('./vendor.cjs', import.meta.url)), async run({ client, world, role, workspace, scope, root }) {
      const request = (method: string, params: Record<string, unknown>, target = role as typeof world) => ({ protocolMajor: 1, commandId: randomUUID(), method, target, params });
      const query = (method: string, params: Record<string, unknown>) => client.query(request(method, params));
      const conversationId = 'owner/' + role.roleId;
      const read = () => query('conversation.read', { conversationId, includeRoundActivity: true });
      const initial = await read();
      const events = client.subscribe(request('conversation.subscribe', { conversationId, includeRoundActivity: true,
        includeTiming: true, after: initial.resumeAfter }))[Symbol.asyncIterator]();
      const states = new Map<string, Set<string>>();
      const receipts = new Map<string, Set<string>>();
      const mailStates = new Map<string, Set<string>>();
      let recent: unknown;
      async function until(label: string, match: (update: ConversationUpdate) => boolean, timeoutMs = 6500) {
        let timeout: NodeJS.Timeout | undefined;
        const stalled = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error(label + ' stalled; last event ' + JSON.stringify(recent))), timeoutMs); // test-rules: allow 等待订阅流事件的兜底超时
        });
        try {
          for (;;) {
            const { done, value } = await Promise.race([events.next(), stalled]);
            if (done) throw Error('Subscription ended before ' + label);
            const update = value as ConversationUpdate;
            if (!update.speechDraft) expect(update.timing?.firstDeltaAtMs).toBeUndefined();
            for (const change of update.roundChanges ?? []) {
              const seen = states.get(change.attemptId) ?? new Set<string>();
              seen.add(change.state);
              states.set(change.attemptId, seen);
            }
            for (const entry of update.entries) {
              for (const receipt of entry.deliveries ?? []) {
                const seen = receipts.get(receipt.messageId) ?? new Set<string>();
                seen.add(receipt.status);
                receipts.set(receipt.messageId, seen);
              }
              const messageId = entry.kind === 'message' ? entry.value.messageId : undefined;
              if (messageId !== undefined && entry.mailState) {
                const seen = mailStates.get(messageId) ?? new Set<string>();
                seen.add(entry.mailState);
                mailStates.set(messageId, seen);
              }
            }
            recent = update;
            if (match(update)) return update;
          }
        } finally { clearTimeout(timeout); }
      }
      try {
        await until('subscription snapshot', u => u.draftCleared === true);
        for (let i = 0; i < 2; i++) {
          const id = 'stream-mail-' + i;
          writeFileSync(join(root, 'current-mail'), id);
          const gate = (step: string) => writeFileSync(join(root, id + '-' + step), '');
          const sendReq = request('conversation.send', { ...scope, workspace, recipients: [role], mentions: [role],
            messageId: id, conversationId, body: id }, world);
          const receipt = await client.command(sendReq);
          expect(receipt.status).toBe('received');
          await until(id + ' delivery', u => u.entries.some(e => e.deliveries?.some(d => d.messageId === id && d.status === 'received')), i === 0 ? 15_000 : 6500);
          gate('write');
          const first = await until(id + ' first text', u => u.speechDraft?.text === '收');
          expect(first.timing?.firstDeltaAtMs).toBeTypeOf('number');
          expect((await read()).speechDraft).toEqual(first.speechDraft);
          if (i === 0) expect(await query('conversation.read', { conversationId })).not.toHaveProperty('speechDraft');
          gate('more');
          const more = await until(id + ' next burst', u => u.speechDraft?.text === '收到。');
          expect(more.speechDraft!.sequence).toBeGreaterThan(first.speechDraft!.sequence);
          gate('speech');
          const final = await until(id + ' full speech', u => u.draftCleared === true && !!u.roundChanges?.length);
          const change = final.roundChanges!.find(c => c.roundId === first.speechDraft!.roundId)!;
          expect(final.timing?.commitSequence).toBe(change.position.commitSequence);
          expect((await read()).speechDraft).toBeUndefined();
          const history = await query('conversation.readRounds', { attemptId: change.attemptId });
          expect(history.rounds[0].items).toContainEqual(expect.objectContaining({ body: '收到。', activity: { kind: 'speech', speechSource: 'action' } }));
          gate('finish');
          await until(id + ' terminal', u => u.roundChanges?.some(c => c.attemptId === change.attemptId && ['idle', 'released', 'terminated'].includes(c.state)) === true);
          expect([...states.get(change.attemptId)!]).toEqual(expect.arrayContaining(['starting', 'inRound']));
          // The letter is deleted once consumed. A subscriber that reads after the deletion gets this letter's processed state instead.
          expect([...receipts.get(id)!]).toEqual(expect.arrayContaining(['pending', 'received']));
          expect(receipts.get(id)!.has('consumed') || mailStates.get(id)?.has('processed'),
            id + ' ' + JSON.stringify([...receipts.get(id)!]) + ' ' + JSON.stringify([...mailStates.get(id) ?? []])).toBe(true);
          const finished = await query('conversation.readRounds', { attemptId: change.attemptId });
          expect(finished.rounds[0].items).toContainEqual(expect.objectContaining({ body: '收到。', activity: { kind: 'speech', speechSource: 'reply' } }));
          const deliveryStatus = await query('conversation.deliveryStatus', { commandId: sendReq.commandId }) as DeliveryStatus;
          expect(deliveryStatus.messages).toEqual([]);
          expect(deliveryStatus.processed).toContainEqual(expect.objectContaining({ messageId: id, conversationId }));
        }
      } finally { await events.return(); }
    } });
  }, 15_000);

  it.runIf(process.platform === 'darwin')('attributes ' + driver + ' ack-only receipts via deliveryStatus, wakes activity.subscribe, preserves spoken speech on interrupt and catches up on reconnect', async () => {
    await runMailbox('stream', { driver, program: fileURLToPath(new URL('./vendor.cjs', import.meta.url)), async run({ client, world, role, workspace, scope, root }) {
      const request = (method: string, params: Record<string, unknown>, target: Record<string, unknown> = role) =>
        ({ protocolMajor: 1, commandId: randomUUID(), method, target, params });
      const query = (method: string, params: Record<string, unknown>, target: Record<string, unknown> = role) =>
        client.query(request(method, params, target) as Parameters<typeof client.query>[0]);
      const conversationId = 'owner/' + role.roleId;
      const read = () => query('conversation.read', { conversationId, includeRoundActivity: true });
      const initial = await read();
      const events = client.subscribe(request('conversation.subscribe', {
        conversationId, includeRoundActivity: true, includeTiming: true, after: initial.resumeAfter,
      }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
      let actEvents: AsyncIterator<ActivityUpdate> | undefined;

      async function nextWithTimeout<T>(iter: AsyncIterator<T>, label: string, timeoutMs = 8000): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        try {
          const step = await Promise.race([
            iter.next(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error(label + ' timed out')), timeoutMs); // test-rules: allow 等待订阅流事件的兜底超时
            }),
          ]);
          if (step.done) throw Error(label + ' ended unexpectedly');
          return step.value;
        } finally { clearTimeout(timer); }
      }
      async function until(label: string, match: (update: ConversationUpdate) => boolean, timeoutMs = 8000) {
        for (;;) {
          const update = await nextWithTimeout(events as AsyncIterator<ConversationUpdate>, label, timeoutMs);
          if (match(update)) return update;
        }
      }

      try {
        await until('initial snapshot', u => u.draftCleared === true);
        const id = 'interrupt-mail-1';
        writeFileSync(join(root, 'current-mail'), id);
        const gate = (step: string) => writeFileSync(join(root, id + '-' + step), '');
        const sendReq = request('conversation.send', {
          ...scope, workspace, recipients: [role], mentions: [role], messageId: id, conversationId, body: id,
        }, world);
        const sent = await client.command(sendReq as Parameters<typeof client.command>[0]);
        expect(sent.status).toBe('received');

        // Wait until the stdin frame has genuinely reached the vendor process, BEFORE vendor ack is released.
        await waitForFile(join(root, id + '-stdin'), id + ' stdin');
        const beforeAckStatus = await query('conversation.deliveryStatus', { commandId: sendReq.commandId }) as DeliveryStatus;
        expect(beforeAckStatus.processed).toEqual([]);
        expect(beforeAckStatus.messages).toEqual([
          expect.objectContaining({
            commandId: sendReq.commandId,
            message: expect.objectContaining({ messageId: id, conversationId, role }),
            state: 'queued',
          }),
        ]);
        const beforeAckRead = await read() as {
          entries: { kind: string; value?: { messageId?: string }; deliveries?: { messageId: string; status: string }[] }[];
        };
        expect(beforeAckRead.entries.find(e => e.kind === 'message' && e.value?.messageId === id)?.deliveries).toEqual([
          expect.objectContaining({ messageId: id, status: 'pending' }),
        ]);

        // Release vendor acknowledgement and verify only this acknowledged message reaches vendorAccepted,
        // while consumption stays unrecorded BEFORE model output begins.
        gate('ack');
        await until('vendor delivery', u => u.entries.some(e => e.deliveries?.some(d => d.messageId === id && d.status === 'received')));
        const afterAckStatus = await query('conversation.deliveryStatus', { commandId: sendReq.commandId }) as DeliveryStatus;
        expect(afterAckStatus.processed).toEqual([]);
        expect(afterAckStatus.messages).toEqual([
          expect.objectContaining({
            commandId: sendReq.commandId,
            message: expect.objectContaining({ messageId: id, conversationId, role }),
            state: 'vendorAccepted',
            evidenceRef: expect.any(String),
            round: expect.objectContaining({ role }),
          }),
        ]);

        // Subscribe activity.subscribe and consume its current roleSnapshot so the engine subscription
        // is confirmed parked at once(wake, 'abort') BEFORE releasing partial speech.
        const beforeWrite = (await query('activity.query', { roleId: role.roleId }, world) as { position: { watermark: number } }).position.watermark;
        actEvents = client.subscribe(request('activity.subscribe', {
          roleId: role.roleId, after: { commitSequence: Math.max(0, beforeWrite - 1), atCommitEnd: true },
        }, world) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
        for (;;) {
          const primed = await nextWithTimeout(actEvents as AsyncIterator<ActivityUpdate>, 'activity.subscribe primed');
          if (primed.caughtUp) {
            expect(primed.through.commitSequence).toBeGreaterThanOrEqual(beforeWrite);
            break;
          }
        }
        const pendingAct = driver === 'claude'
          ? nextWithTimeout(actEvents as AsyncIterator<ActivityUpdate>, 'claude activity.subscribe interrupt wake')
          : undefined;
        void pendingAct?.catch(() => {});

        // Release partial speech delta and verify conversation.subscribe + conversation.read observe live draft,
        // Codex/Agy advance deliveryStatus to consumed (while Claude stays vendorAccepted until assistant/num_turns>0),
        // and activity.subscribe wakes with commitSequence > beforeWrite.
        gate('write');
        const first = await until('partial speechDraft', u => u.speechDraft?.text === '说了一半');
        expect((await read()).speechDraft).toEqual(first.speechDraft);
        if (driver !== 'claude') {
          let woke = false;
          for (;;) {
            const firstAct = await nextWithTimeout(actEvents as AsyncIterator<ActivityUpdate>, 'activity.subscribe wake');
            if (firstAct.events.some(e => e.commitSequence > beforeWrite)) woke = true;
            if (firstAct.events.some(e => e.commitSequence > beforeWrite && e.kind === 'conversations.roundDelivery' && e.data?.state === 'consumed')) {
              break;
            }
          }
          expect(woke).toBe(true);
          const afterWriteStatus = await query('conversation.deliveryStatus', { commandId: sendReq.commandId }) as DeliveryStatus;
          expect(afterWriteStatus.messages).toEqual([
            expect.objectContaining({
              commandId: sendReq.commandId,
              message: expect.objectContaining({ messageId: id, conversationId, role }),
              state: 'consumed',
              evidenceRef: expect.any(String),
              round: expect.objectContaining({ role }),
            }),
          ]);
          await actEvents.return?.();
          actEvents = undefined;
        } else {
          const afterWriteStatus = await query('conversation.deliveryStatus', { commandId: sendReq.commandId }) as DeliveryStatus;
          expect(afterWriteStatus.messages).toEqual([
            expect.objectContaining({
              commandId: sendReq.commandId,
              message: expect.objectContaining({ messageId: id, conversationId, role }),
              state: 'vendorAccepted',
              evidenceRef: expect.any(String),
              round: expect.objectContaining({ role }),
            }),
          ]);
        }

        const beforeInterrupt = (await query('activity.query', { roleId: role.roleId }, world) as { position: { watermark: number } }).position.watermark;

        // Interrupt via public occupancy.interrupt using live RoundRef.
        const occ = await query('occupancy.status', {}) as { attempt?: { binding: { round: Record<string, unknown> } } };
        const roundRef = occ.attempt!.binding.round;
        const interruptReceipt = await client.command(request('occupancy.interrupt', { round: roundRef }, role) as Parameters<typeof client.command>[0]);
        expect('error' in interruptReceipt).toBe(false);

        const stopped = await until('interrupt terminal', u =>
          u.roundChanges?.some(c => c.attemptId === roundRef.attemptId && ['idle', 'released', 'terminated'].includes(c.state)) === true);
        expect(stopped.roundChanges?.some(c => c.attemptId === roundRef.attemptId)).toBe(true);
        expect((await read()).speechDraft).toBeUndefined();
        if (pendingAct && actEvents) {
          const interruptAct = await pendingAct;
          expect(interruptAct.events.some(e => e.commitSequence > beforeWrite)).toBe(true);
          await actEvents.return?.();
          actEvents = undefined;
        }

        const history = await query('conversation.readRounds', { attemptId: roundRef.attemptId }) as {
          rounds: { items: { body?: string; activity?: { kind?: string } }[] }[];
        };
        expect(history.rounds[0]!.items.filter(i => i.activity?.kind === 'speech')).toEqual([
          expect.objectContaining({ activity: expect.objectContaining({ kind: 'speech' }), body: '说了一半' }),
        ]);

        // Reconnect both activity.subscribe and conversation.subscribe from beforeInterrupt watermark.
        const resumedAct = client.subscribe(request('activity.subscribe', {
          roleId: role.roleId, after: { commitSequence: beforeInterrupt, atCommitEnd: true },
        }, world) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
        const resumedConv = client.subscribe(request('conversation.subscribe', {
          conversationId, includeRoundActivity: true, after: { commitSequence: beforeInterrupt, atCommitEnd: true },
        }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();
        try {
          const resumedBatch = await nextWithTimeout(resumedAct as AsyncIterator<ActivityUpdate>, 'resumed activity.subscribe');
          const resumedEvents = resumedBatch.events;
          expect(resumedEvents.length).toBeGreaterThan(0);
          expect(resumedEvents[0]!.commitSequence).toBeGreaterThan(beforeInterrupt);
          expect(resumedEvents.some(e => e.eventId.length > 0)).toBe(true);
          const resumedConvUpdate = await nextWithTimeout(resumedConv as AsyncIterator<ConversationUpdate>, 'resumed conversation.subscribe');
          expect(resumedConvUpdate.speechDraft).toBeUndefined();
          expect(resumedConvUpdate.roundChanges?.some(c => c.attemptId === roundRef.attemptId)).toBe(true);
        } finally {
          await resumedAct.return?.();
          await resumedConv.return?.();
        }
      } finally {
        await actEvents?.return?.();
        await events.return?.();
      }
    } });
  }, 15_000);
}
