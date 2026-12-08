import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { platformLayout, type CreateWorldRequest, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations as owner } from '@rawdesk/contracts/owner/operations';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import { operations as round } from '@rawdesk/contracts/round/operations';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world-preset';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { controls, maxControlIdBytes } from '../../src/runtime/owner-control.js';
import { worldReaders } from '../../src/runtime/readers.js';
import { startEngine } from '../../src/server.js';

const entry = new URL('../../target/src/main.js', import.meta.url);

function instanceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'rd-f01-'));
  const instance = { deviceId: 'fixture', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const options = { instance, endpoint, launch: 'first', buildId: 'test', previous: [],
    build: { buildId: 'test', artifactDigest: '1'.repeat(64) }, presets: fileURLToPath(new URL('../../../../presets/', import.meta.url)) };
  const create: CreateWorldRequest = { protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: instance,
    params: { presetId: 'default', workspace: { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' } } };
  const world = worldAddressFor(create, { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 });
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'fixture' }));
  const sockets = socketDirectory(endpoint);
  return { root, options, create, world, role: { ...world, roleId: BUILTIN_RAW_ROLE_ID }, close() {
    rmSync(sockets, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  } };
}

it('holds all five default page reads behind the retried first writer', async () => {
  const f = instanceFixture();
  const { options, world, role } = f;
  const requested = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>(), seen = new Set<string>();
  const page = [
    ['organization.read', options.instance], ['organization.listWorkers', world], ['inbox.list', world],
    ['conversation.read', role], ['occupancy.status', role],
  ] as const;
  let readerStarts = 0;
  const readers = createFinalReaders(entry, undefined, () => { readerStarts++; return undefined; });
  let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
  try {
    const path = platformLayout().worldDatabase(f.root, world.worldId);
    mkdirSync(dirname(path), { recursive: true });
    const interrupted = new DatabaseSync(path);
    try { interrupted.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; CREATE TABLE unpublished(id)'); }
    finally { interrupted.close(); }
    const groups = [...publicGroups,
      { operations: { 'inbox.list': owner['inbox.list'] }, getValidator: ownerValidator },
      { operations: { 'occupancy.status': round['occupancy.status'] }, getValidator: roundValidator }];
    const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
    engine = await startEngine(options, { baseGroup: false, groups: groups.map(({ operations, getValidator }) => {
      const validate = getValidator();
      return { operations, validate(wire) {
        const method = (wire as WireCommandEnvelope).method;
        if (page.some(([read]) => read === method)) seen.add(method);
        if (seen.size === page.length) entered.resolve();
        return validate(wire);
      } };
    }), writerEntry: entry, writerData: { options, enrollment }, worldReader: id => readers.worldReader(options, id),
    readers: worldReaders(options, controls(options, enrollment), readers),
    firstWorld: { prewarm() {}, async close() {}, take(binding) {
      const { port1, port2 } = new MessageChannel();
      const worker = new Worker(entry, { workerData: { worldBinding: port2 }, transferList: [port2] });
      void release.promise.then(() => { port1.postMessage(binding, binding.readerPort ? [binding.readerPort] : []); port1.close(); });
      requested.resolve();
      return worker;
    } } });
    const client = engineAt(options.endpoint, options.launch);
    const retry = client.command(f.create);
    await Promise.race([requested.promise, retry.then(() => { throw Error('Create returned before binding its writer'); })]);
    const reads = Promise.all(page.map(([method, target]) => client.query({
      protocolMajor: 1, method, commandId: method, target, params: {},
    } as Parameters<typeof client.query>[0])));
    try {
      await Promise.race([entered.promise, reads.then(() => { throw Error('Reads returned before first write'); })]);
      expect(readerStarts).toBe(0);
    } finally { release.resolve(); }
    expect(await retry).toMatchObject({ commandId: 'create-world', status: 'applied', result: { world } });
    expect(await reads).toMatchObject([{ worlds: [{ world }] }, { workers: [] }, { items: [] },
      { entries: [] }, { commitSequence: expect.any(Number) }]);
    expect(readerStarts).toBe(1);
  } finally {
    release.resolve();
    try { await (engine?.close() ?? Promise.resolve()).finally(readers.closeFinalReaders); }
    finally { f.close(); }
  }
});

it('reopens the old default writer, recovers from reader construction failure and replays the original receipt', async () => {
  const f = instanceFixture();
  const { options, world, role } = f;
  const { startEngine: start }: typeof import('../../src/server.js') = await import(new URL('../../target/src/server.js', import.meta.url).href);
  let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
  let starts = 0;
  const readers = createFinalReaders(entry, undefined, () => {
    if (++starts === 1) return new Worker('invalid-worker-path');
  });
  try {
    engine = await start(options);
    const client = engineAt(options.endpoint, options.launch);
    expect(await client.command(f.create)).toMatchObject({ status: 'applied', result: { world } });
    const letter = { protocolMajor: 1, method: 'conversation.send', commandId: 'send', target: world,
      params: { messageId: 'letter', conversationId: `owner/${BUILTIN_RAW_ROLE_ID}`, recipients: [role], body: '岗位来信',
        workspace: f.create.params.workspace } } as const;
    const receipt = await client.command(letter);
    expect(receipt).toMatchObject({ commandId: 'send', status: 'received', result: { deliveries: [{ status: 'pending' }] } });
    await engine.close();
    engine = undefined;
    const reopened = { ...options, launch: 'reopened' };
    engine = await start(reopened, { worldReader: id => readers.worldReader(reopened, id) });
    const next = engineAt(reopened.endpoint, reopened.launch);
    const inbox = { protocolMajor: 1, method: 'conversation.read', commandId: 'read', target: role, params: {} } as const;
    await expect(next.query(inbox)).rejects.toEqual({ error: {
      code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'local', correlationId: 'read',
    } });
    const recovered = await next.query(inbox);
    expect(recovered.entries.filter((e: any) => e.kind === 'message').map((e: any) => e.value)).toEqual([
      expect.objectContaining({ messageId: 'letter', body: '岗位来信' }),
    ]);
    expect(await next.command(letter)).toEqual(receipt);
    expect((await next.query(inbox)).position.watermark).toBe(recovered.position.watermark);
    expect(starts).toBe(2);
  } finally {
    try { await (engine?.close() ?? Promise.resolve()).finally(readers.closeFinalReaders); }
    finally { f.close(); }
  }
});
