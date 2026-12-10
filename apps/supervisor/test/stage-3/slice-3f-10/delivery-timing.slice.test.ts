import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConversationUpdate } from '@rawdesk/contracts/base';
import type { ControlReadings, DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { OccupancyStatus } from '@rawdesk/contracts/work';
import { expect, it } from 'vitest';
import { runMailbox } from '../../stage-2/task-wire/mailbox-proof.js';

function waitForVendorInput(filePath: string, timeoutMs = 8000): Promise<{ id: string; body: string }[]> {
  const readComplete = () => {
    if (!existsSync(filePath)) return;
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.includes('\n')) return;
    const lines = raw.trimEnd().split('\n').filter(Boolean);
    return lines.length > 0 ? lines.map(line => JSON.parse(line) as { id: string; body: string }) : undefined;
  };
  const immediate = readComplete();
  if (immediate) return Promise.resolve(immediate);
  const targetName = basename(filePath);
  return new Promise((resolve, reject) => {
    const watcher = watch(dirname(filePath), (_event, name) => {
      if (name && String(name) !== targetName) return;
      try {
        const parsed = readComplete();
        if (parsed) {
          cleanup();
          resolve(parsed);
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    const timer = setTimeout(() => { // test-rules: allow 等待模拟厂商写入输入记录的兜底超时
      cleanup();
      reject(Error('Timed out waiting for vendor input at ' + filePath));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      watcher.close();
    }
    watcher.on('error', error => {
      cleanup();
      reject(error);
    });
    const concurrent = readComplete();
    if (concurrent) {
      cleanup();
      resolve(concurrent);
    }
  });
}

it('delivers a letter verbatim to vendor input once and exits the proxy process after the round ends', async () => {
  let proxyPid = 0;
  await runMailbox('stream', {
    driver: 'claude',
    program: fileURLToPath(new URL('../../slice-ichain/vendor.cjs', import.meta.url)),
    async run({ client, world, role, workspace, scope, root }) {
      const request = (method: string, params: Record<string, unknown>, target: Record<string, unknown> = role) =>
        ({ protocolMajor: 1 as const, commandId: randomUUID(), method, target, params });
      const query = (method: string, params: Record<string, unknown>, target: Record<string, unknown> = role) =>
        client.query(request(method, params, target) as Parameters<typeof client.query>[0]);
      const conversationId = 'owner/' + role.roleId;
      const initial = await query('conversation.read', { conversationId, includeRoundActivity: true }) as { resumeAfter: unknown };
      const events = client.subscribe(request('conversation.subscribe', {
        conversationId, includeRoundActivity: true, after: initial.resumeAfter,
      }) as Parameters<typeof client.subscribe>[0])[Symbol.asyncIterator]();

      async function until(label: string, match: (update: ConversationUpdate) => boolean, timeoutMs = 8000) {
        let timer: NodeJS.Timeout | undefined;
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error(label + ' timed out')), timeoutMs); // test-rules: allow 等待订阅流事件的兜底超时
        });
        try {
          for (;;) {
            const step = await Promise.race([events.next(), stalled]);
            if (step.done) throw Error('Subscription ended before ' + label);
            const update = step.value as ConversationUpdate;
            if (match(update)) return update;
          }
        } finally {
          clearTimeout(timer);
        }
      }

      try {
        await until('initial snapshot', u => u.draftCleared === true);
        const messageId = randomUUID();
        const body = '单次投递原样写进厂商输入';
        const sendReq = request('conversation.send', {
          ...scope, workspace, recipients: [role], mentions: [role], messageId, conversationId, body,
        }, world);
        const receipt = await client.command(sendReq as Parameters<typeof client.command>[0]);
        expect(receipt).toMatchObject({ commandId: sendReq.commandId, status: 'received' });

        const inputLog = join(root, 'account', role.roleId + '.jsonl');
        const inputs = await waitForVendorInput(inputLog);
        expect(inputs).toHaveLength(1);
        const written = JSON.parse(inputs[0]!.body) as { self: unknown; inputs: unknown[] };
        expect(written.self).toEqual(role);
        expect(written.inputs).toEqual([
          expect.objectContaining({ messageId, conversationId, body }),
        ]);

        const occ = await query('occupancy.status', {}) as OccupancyStatus;
        const round = occ.attempt!.binding.round;
        const liveReadings = await query('occupancy.controlReadings', { round }) as ControlReadings;
        proxyPid = liveReadings.live?.processes.find(p => p.process === 'proxy')?.pid ?? 0;
        expect(proxyPid).toBeGreaterThan(0);
        expect(() => process.kill(proxyPid, 0)).not.toThrow();

        writeFileSync(join(root, 'account', 'finish-' + inputs[0]!.id), '');
        await until('round terminal', u =>
          u.roundChanges?.some(c => c.attemptId === round.attemptId && ['idle', 'released', 'terminated'].includes(c.state)) === true);

        const afterFinish = readFileSync(inputLog, 'utf8').trimEnd().split('\n').filter(Boolean);
        expect(afterFinish).toHaveLength(1);

        const status = await query('conversation.deliveryStatus', { commandId: sendReq.commandId }) as DeliveryStatus;
        expect(status.messages).toEqual([]);
        expect(status.processed).toContainEqual(expect.objectContaining({ messageId, conversationId }));

        const resetReceipt = await client.command(request('occupancy.reset', {
          occupancyGeneration: round.occupancyGeneration,
        }) as Parameters<typeof client.command>[0]);
        expect(resetReceipt).toMatchObject({ status: 'applied' });

        const afterResetReadings = await query('occupancy.controlReadings', { round }) as ControlReadings;
        expect(afterResetReadings.live).toBeUndefined();
        expect(() => process.kill(proxyPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      } finally {
        await events.return?.();
      }
    },
  });
  expect(proxyPid).toBeGreaterThan(0);
  expect(() => process.kill(proxyPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
}, 25_000);
