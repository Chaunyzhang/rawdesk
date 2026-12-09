import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { expect, it } from 'vitest';
import { mailboxPlatform, deliverySample } from '../../stage-2/task-wire/mailbox-platform.js';
import { mailboxCompanyIds, sampleDeliveryTiming } from '../../stage-2/task-wire/mailbox-proof.js';
import { proxyName } from '../slice-7/approval-programs.js';
import { firstWorldPage } from '../slice-i14/performance.js';

async function sampleOneDelivery(artifactRoot?: string) {
  const result = await sampleDeliveryTiming({
    firstPage: firstWorldPage,
    async deliveries(client, world, workspace, db, root, waitFor) {
      const role = { ...world, roleId: 'raw' };
      const scopeId = mailboxCompanyIds(world.worldId).nodeId;
      const commandId = randomUUID(), messageId = randomUUID();
      const correlationId = createHash('sha256').update(JSON.stringify([world.worldId, messageId])).digest('hex');
      const before = controlClockMs();
      const receipt = await client.command({ protocolMajor: 1, method: 'conversation.send', target: world, commandId,
        params: { scope: 'node', scopeId, worldId: world.worldId, workspace, recipients: [role], mentions: [role],
          messageId, conversationId: 'timing', body: '单次投递取样' } });
      expect(receipt).toMatchObject({ commandId, status: 'received' });
      const sample = await waitFor([mailboxPlatform().deliveryLog(root)], 'delivery log', () => {
        const marks = deliverySample(readFileSync(mailboxPlatform().deliveryLog(root), 'utf8'), correlationId);
        expect(marks).toBeDefined();
        return marks!;
      });
      expect(sample.receivedMs).toBeGreaterThanOrEqual(before);
      expect(sample.stdinWrittenMs).toBeLessThanOrEqual(controlClockMs());
      const cfg = join(root, 'account');
      const prompt = await waitFor([join(cfg, 'raw.ndjson')], 'raw prompt', () => {
        const prompts = readFileSync(join(cfg, 'raw.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.prompt);
        expect(prompts).toHaveLength(1);
        return prompts[0].prompt;
      });
      writeFileSync(join(cfg, 'finish-' + prompt), '');
      const attempt = db.prepare("SELECT value_json->>'$.terminalSourceId' AS terminal FROM current_rows WHERE domain='occupancy.attempt' AND id=?");
      await waitFor([], 'attempt terminal', () => expect(attempt.get(sample.attemptId)?.terminal).toBeTruthy());
      const proxy = db.prepare("SELECT value_json->>'$.identity.proxy.pid' AS pid FROM current_rows WHERE domain='execution.send' AND id=?").get(sample.attemptId);
      expect(proxy?.pid).toBeGreaterThan(0);
      return { ...sample, proxyPid: Number(proxy!.pid) };
    },
  }, artifactRoot);
  expect(() => process.kill(result.deliveries.proxyPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  console.info('F10 delivery sample', JSON.stringify(result.deliveries));
}

it('reads the original engine and native stdin timestamps on ' + process.platform, () => sampleOneDelivery(), 30_000);

it('samples the engine and driver host from the selected reference directory', async () => {
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  const reference = mkdtempSync(join(tmpdir(), 'rd-timing-reference-'));
  try {
    const bin = join(reference, 'bin');
    mkdirSync(bin);
    const supervisor = join(reference, 'apps/supervisor');
    mkdirSync(join(supervisor, 'target'), { recursive: true });
    cpSync(join(checkout, 'apps/supervisor/target/src'), join(supervisor, 'target/src'), { recursive: true });
    for (const dir of ['apps/supervisor/node_modules', 'apps/driver-host', 'apps/supervisor/config']) {
      mkdirSync(dirname(join(reference, dir)), { recursive: true });
      symlinkSync(join(checkout, dir), join(reference, dir), 'junction');
    }
    if (process.platform === 'win32') copyFileSync(join(checkout, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
    else symlinkSync(join(checkout, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
    const launches = join(reference, 'launches');
    for (const app of ['engine', 'driver-host']) {
      const entry = pathToFileURL(join(checkout, 'apps', app, 'target/src/main.js')).href;
      writeFileSync(join(bin, app + '.js'), `require('node:fs').appendFileSync(${JSON.stringify(launches)}, '${app}\\n');
import(${JSON.stringify(entry)});`);
    }
    await sampleOneDelivery(reference);
    const launched = readFileSync(launches, 'utf8').trim().split('\n');
    expect(launched).toContain('engine');
    expect(launched).toContain('driver-host');
  } finally { rmSync(reference, { recursive: true, force: true }); }
}, 30_000);

it('rejects a sample when the supervisor records a dispatch error during delivery', async () => {
  await expect(sampleDeliveryTiming({
    async firstPage() {},
    async deliveries(_client, world, _workspace, _db, root) {
      const sockets = socketDirectory({ instanceId: world.instanceId, instanceRoot: root });
      const socket = createConnection(localIpcPath(sockets, 'dispatch-engine.sock'));
      try {
        const closed = once(socket, 'close');
        socket.end('invalid-json\n');
        await closed;
      } finally { socket.destroy(); }
    },
  })).rejects.toThrow(/SyntaxError/);
}, 30_000);
