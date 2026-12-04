import { MessageChannel } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { companyThreadClient, serveCompanyThread } from '../../../src/company-db.js';

it('drains requests in arrival order through a rejected command and an asynchronous close', async () => {
  const { port1, port2 } = new MessageChannel();
  const client = companyThreadClient<string, string>(port1);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const history: string[] = [];
  serveCompanyThread<string, string>(async name => {
    history.push(name);
    if (name === 'first') { entered.resolve(); await release.promise; }
    if (name === 'fail') throw new Error('writer error');
    return name;
  }, async () => { await Promise.resolve(); history.push('close'); }, port2);
  const first = client.request('first');
  const failed = expect(client.request('fail')).rejects.toThrow('writer error');
  const last = client.request('last');
  const close = client.close();
  try {
    await entered.promise;
    expect(history).toEqual(['first']);
    await expect(client.request('late')).rejects.toThrow('closing');
    release.resolve();
    expect(await first).toBe('first');
    await failed;
    expect(await last).toBe('last');
    await close;
    expect(history).toEqual(['first', 'fail', 'last', 'close']);
  } finally { release.resolve(); port1.close(); port2.close(); }
});
