import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { AgentModel, AgentPermissionMode } from '@rawdesk/contracts/harness';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { header, setup } from '../../stage-2/task-7/fixtures.js';

type Message = Record<string, unknown>;
type Observed = { models: AgentModel[]; permissionModes?: AgentPermissionMode[] };
const recorded = JSON.parse(readFileSync(new URL('../../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));
// The modes agy 1.5 lists in its session/new reply.
const modes = { currentModeId: 'default', availableModes: [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
  { id: 'accept-edits', name: 'Accept edits' },
  { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
  { id: 'plan', name: 'Plan' }] };

async function open(permissionMode?: string, setMode?: Message) {
  const { tree, permit } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const outgoing: Message[] = [];
  const observed: Observed[] = [];
  let next = Promise.withResolvers<Message>();
  let sequence = 0;
  const adapter = vendorAdapter('agy', { session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '',
    url: 'http://localhost/fixture', milestone: async () => {}, report: () => {}, ...(permissionMode && { permissionMode }),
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
  request = next.promise;
  receive({ jsonrpc: '2.0', id: opening.id, result: { sessionId: 'session-A', models: recorded.opened.result.models, modes } });
  if (setMode) {
    const choosing = await request;
    expect(choosing).toMatchObject({ method: 'session/set_mode', params: { sessionId: 'session-A', modeId: permissionMode } });
    receive({ jsonrpc: '2.0', id: choosing.id, ...setMode });
  }
  return { booting, observed, outgoing };
}

it('reports agy modes with the models, every one of them asking, the current one as default', async () => {
  const { booting, observed } = await open();
  await booting;
  expect(observed[0]!.permissionModes).toEqual([
    { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
    { mode: 'accept-edits', displayName: 'Accept edits', asks: true },
    { mode: 'auto', displayName: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.', asks: true },
    { mode: 'plan', displayName: 'Plan', asks: true }]);
});

it('switches to the chosen mode after opening, and sends nothing when agy is already in it', async () => {
  const chosen = await open('auto', { result: {} });
  await chosen.booting;
  expect(chosen.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_mode']);
  const same = await open('default');
  await same.booting;
  expect(same.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new']);
});

it('fails the opening when agy refuses the chosen mode', async () => {
  const { booting } = await open('auto', { error: { code: -32602, message: 'unknown mode' } });
  await expect(booting).rejects.toThrow();
});
