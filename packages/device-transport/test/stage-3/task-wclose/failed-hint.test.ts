import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { FailedReceipt } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { connectLocal, listenLocal, type LocalEndpoint } from '../../../src/local.js';

const validFailedReceipt = getValidator('#/definitions/FailedReceipt');

it('preserves FailedReceipt.hint over local IPC and omits it when absent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-wclose-ipc-'));
  const instanceId = 'inst-wclose';
  const instanceRoot = join(root, instanceId);
  mkdirSync(instanceRoot, { recursive: true });
  const instance = { deviceId: 'dev-wclose', instanceId };
  writeFileSync(join(instanceRoot, 'local-identity.json'), JSON.stringify({
    instance, key: randomBytes(32).toString('hex'),
  }));
  const endpoint: LocalEndpoint = { instanceId, instanceRoot };
  const launch = 'eng-wclose';
  const hint = '对方是已收回的临时 Worker，收不到信了。去掉它再发；要接着用，就重新派一个。';

  const supervisor = await listenLocal(endpoint, 'supervisor', async function* () {
    yield { ...instance, engineLaunchId: launch };
  });
  const engine = await listenLocal(endpoint, launch, async function* ({ request }) {
    const withHint = request.params.withHint === true;
    const receipt: FailedReceipt = {
      commandId: request.commandId,
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', location: 'params.recipients', retry: 'correctInput', correlationId: request.commandId },
      ...(withHint && { hint }),
    };
    expect(validFailedReceipt(receipt)).toBe(true);
    yield receipt;
  });
  onTestFinished(async () => {
    await engine.close();
    await supervisor.close();
    rmSync(root, { recursive: true, force: true });
  });

  const client = await connectLocal(endpoint);
  const world = { ...instance, worldId: 'w1' };
  const baseCommand = (withHint: boolean) => ({
    protocolMajor: 1 as const,
    commandId: randomUUID(),
    method: 'conversation.send' as const,
    target: world,
    params: {
      conversationId: 'owner/w',
      messageId: randomUUID(),
      recipients: [],
      body: 'hi',
      withHint,
    },
  });

  await expect(client.command(baseCommand(true) as never)).rejects.toEqual({
    error: expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.recipients' }),
    hint,
  });

  let withoutHint: unknown;
  try {
    await client.command(baseCommand(false) as never);
  } catch (err) {
    withoutHint = err;
  }
  expect(withoutHint).toEqual({
    error: expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.recipients' }),
  });
  expect('hint' in (withoutHint as Record<string, unknown>)).toBe(false);
});
