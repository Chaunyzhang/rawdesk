import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { platformLayout, operations, type CreateCompanyRequest } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { companyAddressFor } from '@rawdesk/organization/preset';
import { expect, it } from 'vitest';
import { startEngine } from '../../../src/server.js';
import { createFinalReaders } from '../../../src/runtime/final-reader.js';
import { companyReaders } from '../../../src/runtime/readers.js';
import { controls, maxControlIdBytes } from '../../../src/runtime/owner-control.js';

it.each(['organization.read', 'conversation.read'] as const)('serves %s during an interrupted first-install retry and reads the published company afterwards', async method => {
  const root = mkdtempSync(join(tmpdir(), 'rd-retry-'));
  const instance = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const options = { instance, endpoint, launch: 'retry', buildId: 'test', previous: [],
    build: { buildId: 'test', artifactDigest: '1'.repeat(64) }, presets: fileURLToPath(new URL('../../../../../presets', import.meta.url)) };
  const command: CreateCompanyRequest = { protocolMajor: 1, commandId: 'original', method: 'organization.create', target: instance,
    params: { presetId: 'default', workspace: { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' } } };
  const company = companyAddressFor(command, { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 });
  const entry = new URL('../../../target/src/main.js', import.meta.url);
  let readerStarted = false;
  const readers = createFinalReaders(entry, undefined, () => { readerStarted = true; return undefined; });
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const writerRequested = Promise.withResolvers<void>(), readEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
  const sockets = socketDirectory(endpoint);
  try {
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'test' }));
    const path = platformLayout().companyDatabase(root, company.companyId);
    mkdirSync(dirname(path), { recursive: true });
    const interrupted = new DatabaseSync(path);
    interrupted.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; CREATE TABLE unpublished(id)');
    interrupted.close();
    const validate = getValidator();
    engine = await startEngine(options, { baseGroup: false, groups: [{ operations, validate(request) {
      if ((request as { method: string }).method === method) readEntered.resolve();
      return validate(request);
    } }], writerEntry: entry, writerData: { options, enrollment },
      readers: companyReaders(options, controls(options, enrollment), readers),
      firstCompany: { prewarm() {}, async close() {}, take(binding) {
        const { port1, port2 } = new MessageChannel();
        const worker = new Worker(entry, { workerData: { companyBinding: port2 }, transferList: [port2] });
        void release.promise.then(() => { port1.postMessage(binding, binding.readerPort ? [binding.readerPort] : []); port1.close(); });
        writerRequested.resolve();
        return worker;
      } }, companyReader: id => readers.companyReader(options, id) });
    const client = engineAt(endpoint, options.launch);
    const roster = (commandId: string) => client.query({ protocolMajor: 1, method: 'organization.read', commandId, target: instance, params: {} });
    const retry = client.command(command);
    await Promise.race([writerRequested.promise, retry.then(() => { throw Error('Create ended before writer binding'); })]);
    const concurrent = Promise.allSettled([method === 'organization.read' ? roster('during') : client.query({ protocolMajor: 1,
      method, commandId: 'during', target: { ...company, roleId: 'ceo' }, params: {} })]);
    await Promise.race([readEntered.promise, concurrent.then(() => { throw Error('Read ended before validation'); })]);
    // If the reader raced ahead, let its real SQLite open finish against the empty file.
    // Otherwise the read is queued behind firstWrite and the writer can publish now.
    if (readerStarted) await concurrent;
    release.resolve();
    expect((await retry).status).toBe('applied');
    const later = await Promise.allSettled([roster('after')]);
    const results = [...await concurrent, ...later].map(result => result.status === 'fulfilled'
      ? result.value : result.reason.error?.code ?? result.reason);
    expect(results).toMatchObject([method === 'organization.read' ? { companies: [{ company }] } : { messages: [] }, { companies: [{ company }] }]);
  } finally {
    release.resolve();
    try { await engine?.close(); await readers.closeFinalReaders(); }
    finally { rmSync(sockets, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  }
}, 10_000);
