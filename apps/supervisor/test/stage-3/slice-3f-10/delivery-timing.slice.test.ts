import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { expect, it, vi } from 'vitest';
import { mailboxPlatform, deliverySample } from '../../stage-2/task-wire/mailbox-platform.js';
import { sampleDeliveryTiming } from '../../stage-2/task-wire/mailbox-proof.js';
import { firstWorldPage } from '../slice-i14/performance.js';

it('reads the original engine and native stdin timestamps on ' + process.platform, async () => {
  const result = await sampleDeliveryTiming({
    firstPage: firstWorldPage,
    async deliveries(client, world, workspace, db, root) {
      const role = { ...world, roleId: 'ceo' };
      const commandId = randomUUID(), messageId = randomUUID();
      const correlationId = createHash('sha256').update(JSON.stringify([world.worldId, messageId])).digest('hex');
      const before = controlClockMs();
      const receipt = await client.command({ protocolMajor: 1, method: 'conversation.send', target: world, commandId,
        params: { scope: 'business', businessId: 'business', worldId: world.worldId, workspace, recipients: [role], mentions: [role],
          messageId, conversationId: 'timing', body: '单次投递取样' } });
      expect(receipt).toMatchObject({ commandId, status: 'received' });
      const sample = await vi.waitFor(() => {
        const marks = deliverySample(readFileSync(mailboxPlatform().deliveryLog(root), 'utf8'), correlationId);
        expect(marks).toBeDefined();
        return marks!;
      }, { timeout: 6000 });
      expect(sample.receivedMs).toBeGreaterThanOrEqual(before);
      expect(sample.stdinWrittenMs).toBeLessThanOrEqual(controlClockMs());
      const cfg = join(root, 'account');
      const prompt = await vi.waitFor(() => {
        const prompts = readFileSync(join(cfg, 'ceo.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.prompt);
        expect(prompts).toHaveLength(1);
        return prompts[0].prompt;
      }, { timeout: 6000 });
      writeFileSync(join(cfg, 'finish-' + prompt), '');
      const attempt = db.prepare("SELECT value_json->>'$.terminalSourceId' AS terminal FROM current_rows WHERE domain='occupancy.attempt' AND id=?");
      await vi.waitFor(() => expect(attempt.get(sample.attemptId)?.terminal).toBeTruthy(), { timeout: 6000 });
      const proxy = db.prepare("SELECT value_json->>'$.identity.proxy.pid' AS pid FROM current_rows WHERE domain='execution.send' AND id=?").get(sample.attemptId);
      expect(proxy?.pid).toBeGreaterThan(0);
      return { ...sample, proxyPid: Number(proxy!.pid) };
    },
  });
  expect(() => process.kill(result.deliveries.proxyPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  console.info('F10 delivery sample', JSON.stringify(result.deliveries));
}, 30_000);
