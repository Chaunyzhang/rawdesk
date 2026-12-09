import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { AgentModel } from '@rawdesk/contracts/harness';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { header, setup } from '../../stage-2/task-7/fixtures.js';

type Message = Record<string, unknown>;
type Observed = { models: AgentModel[]; sourceRef: string; executableVersion?: string };
const recorded = JSON.parse(readFileSync(new URL('../../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));

// Opens one agy session through the production adapter and answers with the given session/new result.
// With a model asked for, the adapter then sends session/set_model, and setModel answers that request.
async function open(result: Message, model?: string, setModel?: Message) {
  const { tree, permit } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const outgoing: Message[] = [];
  const observed: Observed[] = [];
  let next = Promise.withResolvers<Message>();
  let sequence = 0;
  const adapter = vendorAdapter('agy', { session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '',
    url: 'http://localhost/fixture', milestone: async () => {}, report: () => {}, ...(model && { model }),
    observedModels: list => observed.push(list),
    live() { throw Error('No execution in this test'); },
    async write(frame) { outgoing.push(frame); next.resolve(frame); next = Promise.withResolvers<Message>(); } });
  const receive = (frame: Message) => {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }, evidence);
  };
  const booting = adapter.initialize();
  let request = next.promise;
  receive({ ...recorded.initialize, id: outgoing[0]!.id });
  const opening = await request;
  expect(opening).toMatchObject({ method: 'session/new' });
  request = next.promise;
  receive({ jsonrpc: '2.0', id: opening.id, result });
  if (setModel) {
    const choosing = await request;
    expect(choosing).toMatchObject({ method: 'session/set_model' });
    receive({ jsonrpc: '2.0', id: choosing.id, ...setModel });
  }
  return { booting, observed };
}

it('reports the models a new agy session listed, with its current model as the default when listed', async () => {
  const models = { ...recorded.opened.result.models, currentModelId: 'gemini-4-carbon-medium' };
  const { booting, observed } = await open({ sessionId: 'session-A', models });
  expect(await booting).toMatchObject({ version: '1.5.22', model: 'gemini-4-carbon-medium' });
  expect(observed).toEqual([{ executableVersion: '1.5.22', sourceRef: 'wire/2', models: [
    { model: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)', efforts: [], isDefault: true },
    { model: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)', efforts: [] },
  ] }]);
});

it('reports the list before choosing a model, so a refused choice still leaves the list recorded', async () => {
  const { booting, observed } = await open({ sessionId: 'session-A', models: recorded.opened.result.models },
    'gemini-4-hydrogen-low', { error: { code: -32602, message: 'unknown model' } });
  await expect(booting).rejects.toThrow();
  expect(observed.map(list => list.models.map(row => row.model))).toEqual([['gemini-4-carbon-medium', 'gemini-4-hydrogen-low']]);
});

it('reports nothing when the session reply carries no list', async () => {
  for (const result of [{ sessionId: 'session-A' }, { sessionId: 'session-A', models: { currentModelId: 'x', availableModels: [] } }]) {
    const { booting, observed } = await open(result);
    await booting;
    expect(observed).toEqual([]);
  }
});
