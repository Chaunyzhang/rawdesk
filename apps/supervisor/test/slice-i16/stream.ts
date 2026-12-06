import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConversationUpdate } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';
import { runMailbox } from '../stage-2/task-wire/mailbox-proof.js';

export function streamProof(driver: 'claude' | 'codex' | 'agy') {
  it.runIf(process.platform === 'darwin')('measures 20 ' + driver + ' turns over the public conversation subscription', async () => {
    await runMailbox('stream', { driver, program: fileURLToPath(new URL('./vendor.cjs', import.meta.url)), async run({ client, company, role, workspace, scope, root, db }) {
      const request = (method: string, params: Record<string, unknown>, target = role as typeof company) => ({ protocolMajor: 1, commandId: randomUUID(), method, target, params });
      const query = (method: string, params: Record<string, unknown>) => client.query(request(method, params));
      const conversationId = 'owner/' + role.roleId;
      const read = () => query('conversation.read', { conversationId, includeRoundActivity: true });
      const initial = await read();
      const events = client.subscribe(request('conversation.subscribe', { conversationId, includeRoundActivity: true,
        includeTiming: true, afterSequence: initial.position.watermark }))[Symbol.asyncIterator]();
      const samples: { send: number; change: number; first: number }[] = [];
      const states = new Map<string, Set<string>>();
      const receipts = new Map<string, Set<string>>();
      let recent: unknown;
      async function until(label: string, match: (update: ConversationUpdate<'wire'>) => boolean, timeoutMs = 6500) {
        let timeout: NodeJS.Timeout | undefined;
        const stalled = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(Error(label + ' stalled; last event ' + JSON.stringify(recent) +
          '; attempt ' + JSON.stringify(db.prepare("SELECT value_json->>'$.state' state FROM current_rows WHERE domain='occupancy.attempt' ORDER BY rowid DESC LIMIT 1").get()))), timeoutMs); });
        try {
          for (;;) {
            const { done, value } = await Promise.race([events.next(), stalled]);
            const arrived = Date.now();
            if (done) throw Error('Subscription ended before ' + label);
            const update = value as ConversationUpdate<'wire'>;
            if (!update.speechDraft) expect(update.timing?.firstDeltaAtMs).toBeUndefined();
            for (const change of update.roundChanges ?? []) {
              const seen = states.get(change.attemptId) ?? new Set<string>();
              seen.add(change.state);
              states.set(change.attemptId, seen);
            }
            for (const receipt of update.deliveries) {
              const seen = receipts.get(receipt.messageId) ?? new Set<string>();
              seen.add(receipt.status);
              receipts.set(receipt.messageId, seen);
            }
            recent = update;
            if (match(update)) return { update, arrived };
          }
        } finally { clearTimeout(timeout); }
      }
      try {
        await until('subscription snapshot', u => u.draftCleared === true);
        for (let i = 0; i < 20; i++) {
          const id = 'stream-mail-' + i;
          writeFileSync(join(root, 'current-mail'), id);
          const gate = (step: string) => writeFileSync(join(root, id + '-' + step), '');
          const sent = Date.now();
          const receipt = await client.command(request('conversation.send', { ...scope, workspace, recipients: [role], mentions: [role],
            messageId: id, conversationId, body: id }, company));
          expect(receipt.status).toBe('received');
          const received = await until(id + ' delivery', u => u.deliveries.some(d => d.messageId === id && d.status === 'received'), i === 0 ? 15_000 : 6500);
          gate('write');
          const first = await until(id + ' first text', u => u.speechDraft?.text === '收');
          const began = Number(readFileSync(join(root, id + '-began'), 'utf8'));
          expect(first.update.timing?.firstDeltaAtMs).toBeTypeOf('number');
          expect((await read()).speechDraft).toEqual(first.update.speechDraft);
          if (i === 0) expect(await query('conversation.read', { conversationId })).not.toHaveProperty('speechDraft');
          gate('more');
          const more = await until(id + ' next burst', u => u.speechDraft?.text === '收到。');
          expect(more.update.speechDraft!.sequence).toBeGreaterThan(first.update.speechDraft!.sequence);
          gate('speech');
          const final = await until(id + ' full speech', u => u.draftCleared === true && !!u.roundChanges?.length);
          const change = final.update.roundChanges!.find(c => c.roundId === first.update.speechDraft!.roundId)!;
          expect(final.update.timing?.commitSequence).toBe(change.commitSequence);
          expect((await read()).speechDraft).toBeUndefined();
          const history = await query('conversation.readRounds', { attemptId: change.attemptId });
          expect(history.rounds[0].items).toContainEqual(expect.objectContaining({ body: '收到。', activity: { kind: 'speech', speechSource: 'action' } }));
          gate('finish');
          await until(id + ' terminal', u => u.roundChanges?.some(c => c.attemptId === change.attemptId && ['idle', 'released', 'terminated'].includes(c.state)) === true);
          expect([...states.get(change.attemptId)!]).toEqual(expect.arrayContaining(['starting', 'inRound']));
          expect([...receipts.get(id)!]).toEqual(expect.arrayContaining(['pending', 'received', 'consumed']));
          const finished = await query('conversation.readRounds', { attemptId: change.attemptId });
          expect(finished.rounds[0].items).toContainEqual(expect.objectContaining({ body: '收到。', activity: { kind: 'speech', speechSource: 'reply' } }));
          samples.push({ send: received.arrived - sent, change: final.arrived - final.update.timing!.committedAtMs!, first: first.arrived - began });
        }
        expect(db.prepare("SELECT COUNT(*) n FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.kind'='driver.speechDraft'").get()?.n).toBe(0);
        console.log(driver, 'latencies-ms', JSON.stringify(samples));
      } finally { await events.return(); }
    } });
  }, 30_000);
}
