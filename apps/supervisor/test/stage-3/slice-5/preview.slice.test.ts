import { fork, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { delimiter, join } from 'node:path';
import { connectPortPreview, type PortPreviewSession } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';
import { pair, repo, withInstances, type Site } from './instances.js';

async function marker(address: string, port: number, body: string) {
  const child = fork(join(repo, 'apps/supervisor/target/test/stage-3/slice-5/marker.js'), [address, String(port), body], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const done = once(child, 'exit');
  const exited = done.then(() => { throw Error('Marker exited before listening'); });
  try {
    const [{ listener }] = await Promise.race([once(child, 'message'), exited]);
    return { listener: listener as { port: number; address: string }, async close() {
      if (child.connected) child.disconnect();
      await done;
      expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
    } };
  } catch (error) { child.kill(); await done; throw error; }
}

async function read(url: string, session?: PortPreviewSession) {
  const stream = session && await session.connect(url);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(url, { headers: { connection: 'close' }, signal: AbortSignal.timeout(3000),
      ...(stream && { createConnection: () => stream }) }, resolve).once('error', reject).end();
  });
  const bytes: Buffer[] = [];
  for await (const chunk of response) bytes.push(chunk);
  return Buffer.concat(bytes).toString();
}

// A Mac sandbox can bind TCP while its global kernel port table is hidden.
// Supply just this process's actual bound endpoint to the native table parser in that case.
function macListener(site: Site, listener: { address: string; port: number }) {
  if (process.platform !== 'darwin') return;
  const probe = spawnSync('netstat', ['-anW', '-p', 'tcp'], { encoding: 'utf8' });
  if (!probe.stderr?.includes('Operation not permitted')) return;
  const table = `tcp${listener.address === '::1' ? 6 : 4} 0 0 ${listener.address}.${listener.port} *.* LISTEN`;
  writeFileSync(join(site.endpoint.instanceRoot, 'netstat'), "#!/bin/sh\nprintf '%s\\n' '" + table + "'\n", { mode: 0o700 });
  site.env.PATH = site.endpoint.instanceRoot + delimiter + site.env.PATH;
}

it('previews the target marker at the shared port and reports a lost tunnel while the local marker is live', async () => {
  // Both hosts use precisely the same URL. Outside the tunnel localhost resolves to the local marker.
  const { address } = await lookup('localhost');
  expect(['127.0.0.1', '::1']).toContain(address);
  const local = await marker(address, 0, 'LOCAL-MARKER');
  try {
    const remote = await marker(address === '::1' ? '127.0.0.1' : '::1', local.listener.port, 'TARGET-MARKER');
    try {
      const origin = 'http://localhost:' + local.listener.port + '/proof';
      expect(await read(origin)).toBe('LOCAL-MARKER 1');
      await withInstances('executor', async (a, b) => {
        await pair(a, b);
        const client = await connectPortPreview(a.endpoint);
        const snapshot = await client.listPorts(b.address);
        expect(snapshot.holder).toEqual(b.address);
        expect(snapshot.listeners).toContainEqual(remote.listener);
        const session = await client.openPortPreview(b.address, { clientSessionId: 'preview-proof', listener: remote.listener,
          connectionGeneration: snapshot.position.connectionGeneration });
        try {
          expect(await read(origin, session)).toBe('TARGET-MARKER 1');
          await b.close();
          expect(await session.completion).toMatchObject({ state: 'failed', error: { code: 'HOST_OFFLINE' } });
          await expect(session.connect(origin)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
          expect(await read(origin)).toBe('LOCAL-MARKER 2');
        } finally { await session.close(); }
      }, (a, b) => { macListener(a, local.listener); macListener(b, remote.listener); });
    } finally { await remote.close(); }
  } finally { await local.close(); }
}, 25_000);
