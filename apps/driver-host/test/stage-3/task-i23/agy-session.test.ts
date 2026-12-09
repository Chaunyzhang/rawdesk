import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { header, setup } from '../../stage-2/task-7/fixtures.js';

type Message = Record<string, unknown>;
const recorded = JSON.parse(readFileSync(new URL('../../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));

// Opens one agy session through the production adapter and answers with the given session/new result.
async function open(result: Message) {
  const { tree, round, permit } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const outgoing: Message[] = [];
  let next = Promise.withResolvers<Message>();
  let sequence = 0;
  const adapter = vendorAdapter('agy', { session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '',
    url: 'http://localhost/fixture', milestone: async () => {}, report: () => {},
    live() { throw Error('No execution in this test'); },
    async write(frame) { outgoing.push(frame); next.resolve(frame); next = Promise.withResolvers<Message>(); } });
  const receive = (frame: Message) => {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }, evidence);
  };
  const booting = adapter.initialize();
  const opening = next.promise;
  receive({ ...recorded.initialize, id: outgoing[0]!.id });
  const request = await opening;
  expect(request).toMatchObject({ method: 'session/new' });
  receive({ jsonrpc: '2.0', id: request.id, result });
  return booting;
}

it('returns the models a new agy session reported, with its current model as the default when listed', async () => {
  const models = { ...recorded.opened.result.models, currentModelId: 'gemini-4-carbon-medium' };
  const runtime = await open({ sessionId: 'session-A', models });
  expect(runtime).toMatchObject({ version: '1.5.22', model: 'gemini-4-carbon-medium', models: [
    { model: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)', efforts: [], isDefault: true },
    { model: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)', efforts: [] },
  ] });
});

it('returns no models when the session reply carries no list', async () => {
  expect(await open({ sessionId: 'session-A' })).not.toHaveProperty('models');
  expect(await open({ sessionId: 'session-A', models: { currentModelId: 'x', availableModels: [] } })).not.toHaveProperty('models');
});
