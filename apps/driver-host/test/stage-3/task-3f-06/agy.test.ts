import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { agyArguments, agyResumeEvidence } from '@rawdesk/driver-agy/capabilities';
import { vendorAdapter } from '../../../src/vendor-adapter.js';
import { header, setup } from '../../stage-2/task-7/fixtures.js';

it('projects the negotiated ACP handshake, mode and option values from the adapter into resume evidence', async () => {
  const sample = JSON.parse(readFileSync(new URL('../../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));
  const { tree } = setup('agy', '1');
  async function initialize(currentModeId: string, currentValue: string) {
    let sequence = 0;
    const modes = { currentModeId }, configOptions = [{ id: 'permissions', currentValue }];
    const adapter = vendorAdapter('agy', {
      session: { tree, driverLaunchId: 'host', vendorInstanceId: 'agy' }, accountRef: 'account', cwd: '/work',
      url: 'http://127.0.0.1/mcp', systemPrompt: 'test', milestone: async () => {}, report() {},
      live() { throw Error('Unexpected execution'); },
      async write(message) {
        await Promise.resolve();
        expect(message.method).toBe(sequence === 0 ? 'initialize' : 'session/new');
        const result = sequence === 0 ? sample.initialize.result : { ...sample.opened.result, modes, configOptions };
        const line = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
        const h = header('reply-' + ++sequence);
        adapter.observe({ kind: 'tree.output', sequence, tree, header: h, stream: 'stdout',
          bytesBase64: Buffer.from(line + '\n').toString('base64'), continued: false },
        { sequence, header: h, sourceRef: h.requestId, observedAtMs: sequence });
      },
    });
    const observed = await adapter.initialize();
    expect(observed).toMatchObject({ sessionId: 'session-A', model: 'gemini-4-neon-high', modes, configOptions,
      handshake: { executableVersion: '1.5.22', resume: true, load: true, append: true } });
    if (!observed.handshake) throw Error('Missing ACP handshake');
    return agyResumeEvidence({ cwd: '/work' }, agyArguments, observed);
  }
  const old = await initialize('manual', 'ask');
  for (const next of [await initialize('auto', 'ask'), await initialize('manual', 'allow')]) {
    expect(next.executionDigest).toBe(old.executionDigest);
    expect(next.authorizationDigest).not.toBe(old.authorizationDigest);
  }
});
