import { fork, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { delimiter, join } from 'node:path';
import type { ListenerEndpoint } from '@rawdesk/contracts/devices';
import { withCleanup, stopChild } from './processes.js';
import { connectPortPreview, type PortPreviewSession } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';
import { pair, repo, withInstances, type Site } from './instances.js';

class MarkerBindError extends Error {
  constructor(readonly code: string, address: string, port: number) {
    super(`Cannot bind preview marker at [${address}]:${port} (${code})`);
  }
}

async function withMarker(address: string, port: number, body: string, run: (listener: ListenerEndpoint) => Promise<void>) {
  const child = fork(join(repo, 'apps/supervisor/target/test/workspaces/marker.js'), [address, String(port), body], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const abort = new AbortController();
  const done = once(child, 'exit');
  const exited = done.then(([code, signal]) => { throw Error(`Marker exited before listening (${signal ?? code})`); });
  await withCleanup(async () => {
    const listening = once(child, 'message', { signal: abort.signal });
    void listening.catch(() => {});
    const [message] = await Promise.race([listening, exited]).finally(() => abort.abort());
    if (message.error) throw new MarkerBindError(message.error, address, port);
    await run(message.listener);
  }, () => {
    abort.abort();
    return stopChild(child, done, () => child.disconnect());
  });
}

async function withMarkers(address: string, run: (local: ListenerEndpoint, remote: ListenerEndpoint) => Promise<void>) {
  let target = address === '::1' ? '127.0.0.1' : '::1';
  for (let attempt = 1; ; attempt++) {
    try {
      await withMarker(address, 0, 'LOCAL-MARKER', local =>
        withMarker(target, local.port, 'TARGET-MARKER', remote => run(local, remote)));
      return;
    } catch (error) {
      if (!(error instanceof MarkerBindError) || attempt >= 5) throw error;
      if (error.code === 'EADDRINUSE') continue; // Both children have exited. Request a fresh port.
      if (target === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(error.code)) target = '127.0.0.2';
      else throw error;
    }
  }
}

async function read(url: string, family: number, session?: PortPreviewSession, signal?: AbortSignal) {
  const stream = session && await session.connect(url);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(url, { headers: { connection: 'close' }, ...(signal && { signal }),
      ...(stream ? { createConnection: () => stream } : { family }) }, resolve).once('error', reject).end();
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
  const { address, family } = await lookup('localhost');
  expect(['127.0.0.1', '::1']).toContain(address);
  const abort = new AbortController();
  try {
    await withMarkers(address, async (local, remote) => {
      const origin = 'http://localhost:' + local.port + '/proof';
      expect(await read(origin, family, undefined, abort.signal)).toBe('LOCAL-MARKER 1');
      await withInstances('executor', async (a, b) => {
        await pair(a, b);
        const client = await connectPortPreview(a.endpoint);
        const snapshot = await client.listPorts(b.address);
        expect(snapshot.holder).toEqual(b.address);
        expect(snapshot.listeners).toContainEqual(remote);
        const session = await client.openPortPreview(b.address, { clientSessionId: 'preview-proof', listener: remote,
          connectionGeneration: snapshot.position.connectionGeneration });
        await withCleanup(async () => {
          expect(await read(origin, family, session, abort.signal)).toBe('TARGET-MARKER 1');
          await b.close();
          expect(await session.completion).toMatchObject({ state: 'failed', error: { code: 'HOST_OFFLINE' } });
          await expect(session.connect(origin)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
          expect(await read(origin, family, undefined, abort.signal)).toBe('LOCAL-MARKER 2');
        }, () => session.close());
      }, (a, b) => { macListener(a, local); macListener(b, remote); });
    });
  } finally { abort.abort(); }
}, 29_000);
