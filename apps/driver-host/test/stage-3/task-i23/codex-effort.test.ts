import { expect, it } from 'vitest';
import { executionDigest, type LiveExecution } from '@rawdesk/contracts/harness';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

type Message = Record<string, unknown>;

// A fake Codex app-server: the test answers initialize, thread/start and turn/start frame by frame.
async function codexTurn(reasoningEffort?: string) {
  const { tree, round, permit, open } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const target: VendorRoundRef = { round, vendorSessionId: 'session-A', vendorConnectionGeneration: 1 };
  const outgoing: Message[] = [];
  let sequence = 0;
  let authority: LiveExecution | undefined;
  let next = Promise.withResolvers<Message>();
  const adapter = vendorAdapter('codex', { session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '',
    url: 'http://localhost/fixture', model: 'gpt-x', ...(reasoningEffort && { reasoningEffort }), milestone: async () => {},
    live(frame) {
      if (authority?.header.requestId !== frame.header.requestId) throw Error('No issued execution');
      return { execution: authority, link: { ...frame.header, local: device, peer: device } };
    },
    report() {},
    async write(frame) { outgoing.push(frame); next.resolve(frame); next = Promise.withResolvers<Message>(); },
  });
  const receive = (frame: Message) => {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }, evidence);
  };
  const boot = adapter.initialize();
  const opening = next.promise;
  receive({ id: outgoing[0]!.id, result: {} });
  await opening;
  const thread = outgoing[2] ?? await next.promise;
  receive({ id: thread.id, result: { thread: { id: target.vendorSessionId } } });
  await boot;
  const command = { kind: 'harness.execute' as const, header: header('submit'), session, permit, target, originalRequestId: 'open',
    intent: { kind: 'submit' as const, inputs: open.inputs } };
  const frame = { ...command, parameterDigest: executionDigest(command) };
  authority = frame;
  const sending = adapter.execute(frame);
  const turn = outgoing.at(-1)!;
  receive({ id: turn.id, result: { turn: { id: 'turn', status: 'inProgress', items: [] } } });
  await sending;
  return { thread, turn };
}

it('sends the selected effort on turn/start, which is where Codex reads it, and nothing on thread/start', async () => {
  const chosen = await codexTurn('high');
  expect(chosen.turn).toMatchObject({ method: 'turn/start', params: { threadId: 'session-A', effort: 'high' } });
  expect(chosen.thread.params).not.toHaveProperty('effort');
  const vendor = await codexTurn();
  expect(vendor.turn).toMatchObject({ method: 'turn/start' });
  expect(vendor.turn.params).not.toHaveProperty('effort');
});
