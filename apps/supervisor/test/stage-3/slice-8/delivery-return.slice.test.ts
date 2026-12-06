import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { inventoryKey, publishRecord } from '../../../src/inventory.js';
import { workspaceFilesHost } from '../../../src/workspace-files.js';
import { peerDeliveryRoutes } from '../../../src/peer-delivery.js';
import { identity, trust } from '../task-17/lan-fixture.js';
import { companyKeys, dial, endpoint } from '../task-11/link.js';
import { git, repository } from '../task-13/paired-workspaces.js';

it('returns a version and commit on the paired execution link and opens both from the original office after revocation', async () => {
  const { company, editor, fixture, host, owner, deliveryCommands, execution, opened, setExecutionTrust,
    companyFile, companyReaders, createFinalReaders } = await import(new URL('../../../../engine/test/stage-3/task-21/fixture.ts', import.meta.url).href);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-executor-return-')));
  const f = fixture(), readers = createFinalReaders(new URL('../../../../engine/target/src/main.js', import.meta.url));
  const a = companyKeys(company), b = identity();
  const executor = { address: execution, fingerprint: b.fingerprint, mode: 'executor' as const, allowedCompanies: [company] };
  let client: Awaited<ReturnType<typeof endpoint>> | undefined, server: ReturnType<typeof createLanNode> | undefined;
  const routes: ReturnType<typeof workspaceFilesHost>[] = [];
  function office(address: import('@rawdesk/contracts/base').InstanceAddress) {
    const instanceRoot = join(root, address.instanceId), files = join(root, address.instanceId + '-work');
    mkdirSync(instanceRoot); mkdirSync(files);
    writeFileSync(join(instanceRoot, 'workspace-roots.json'), JSON.stringify([{ rootId: 'repo', ownerDeviceId: address.deviceId, localPath: files }]));
    const work = workspaceFilesHost({ instanceRoot, instanceId: address.instanceId }, join(root, 'version'), () => undefined);
    routes.push(work);
    return { instanceRoot, files, work, delivery: peerDeliveryRoutes(instanceRoot, work.deliveryAdapter, () => client?.pairing) };
  }
  try {
    const source = office(execution), target = office(host);
    const { caller, assignmentId, launch } = opened(f);
    setExecutionTrust(f, executor, true);
    await publishRecord(join(source.instanceRoot, 'peer-launches', inventoryKey([launch.tree.launchId]) + '.json'), { phase: 'opened', launch });
    const config = { address: execution, mode: 'executor' as const, kind: 'test' as const };
    const route = source.delivery.remote(config, source.work.remote(execution));
    const blocks: number[] = [];
    let interrupt = true;
    const upgraded = () => createLanNode(executor, b, trust(a.peer, { ...route, async *deliver(kind, wire, hello, signal, bytes) {
      if (wire.method === 'execution.deliveryBlock' && wire.commandId === 'file') {
        blocks.push(Number(wire.params.index));
        if (wire.params.index === 1 && interrupt) {
          interrupt = false;
          throw localFailure('HOST_OFFLINE', wire.commandId);
        }
      }
      yield* route.deliver(kind, wire, hello, signal, bytes);
    } }));
    server = createLanNode(executor, b, trust(a.peer, source.work.remote(execution)));
    client = await endpoint(root, a, executor, async () => { throw Error('Unexpected company attachment operation'); }, { dial: url => dial(server!)(url) });
    await client.node.connect('wss://executor.invalid', executor, 2);
    const calls: string[] = [];
    let gitRequest: Parameters<typeof target.delivery.receive>[0] | undefined;
    const { run, options } = deliveryCommands(f, target.instanceRoot, (request: object) => {
      const r = request as Parameters<typeof target.delivery.receive>[0];
      calls.push(r.commandId);
      if (r.commit) gitRequest = r;
      return target.delivery.receive(r, new AbortController().signal);
    });
    // Register a non-Git file while the execution workspace is still an ordinary directory.
    const bytes = Buffer.alloc(300_000, 42);
    writeFileSync(join(source.files, 'output.bin'), bytes);
    const executionFile = { location: { holder: execution, rootId: 'repo', relativePath: 'output.bin' },
      digest: createHash('sha256').update(bytes).digest('hex') };
    const register = { protocolMajor: 1, commandId: 'file', method: 'artifacts.register', target: editor,
      params: { assignmentId, executionFile } };
    expect(getValidator()(register)).toBe(true);
    expect(await run(register, caller)).toMatchObject({ status: 'failed', error: { code: 'PROTOCOL_UNSUPPORTED' } });
    await server.close();
    server = upgraded();
    await client.node.connect('wss://executor.invalid', executor, 3);
    expect(await run(register, caller)).toMatchObject({ status: 'failed', error: { code: 'HOST_OFFLINE' } });
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='artifacts.executionFile'").all()).toEqual([]);
    await client.node.connect('wss://executor.invalid', executor, 4);
    const [first, copy] = await Promise.all([run(register, caller), run(register, caller)]);
    expect(first).toMatchObject({ status: 'applied' });
    if (!('result' in first)) throw Error('Registration failed');
    expect(copy).toEqual(first);
    const asset = first.result;
    expect(asset.version.digest).toBe(executionFile.digest);
    expect(await run({ ...register, commandId: 'same-version' }, caller)).toMatchObject({ status: 'applied', result: asset });
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='artifacts.executionFile'").all()).toHaveLength(1);
    const revision = (await source.work.deliveryAdapter(execution).files.read({ location: executionFile.location })).revision;
    writeFileSync(join(source.files, 'output.bin'), 'edited after snapshot');
    const historical = await run({ ...register, commandId: 'pinned', params: { assignmentId, executionFile: revision } }, caller);
    expect(historical).toMatchObject({ status: 'applied', result: { version: { digest: executionFile.digest } } });
    repository(source.files); repository(target.files);
    writeFileSync(join(source.files, 'result.txt'), 'from executor'); git(source.files, 'add', 'result.txt'); git(source.files, 'commit', '-m', 'result');
    writeFileSync(join(target.files, 'keep'), 'host'); git(target.files, 'add', 'keep'); git(target.files, 'commit', '-m', 'host');
    const oid = git(source.files, 'rev-parse', 'HEAD'), base = git(target.files, 'rev-parse', 'HEAD');
    const deliver = { protocolMajor: 1, method: 'assignments.deliver', target: editor, commandId: 'finished',
      params: { assignmentId, messageId: 'returned', body: '交回文件和提交', reported: { commit: oid }, artifacts: [], attachments: [asset] } };
    expect(getValidator()(deliver)).toBe(true);
    const receipts = await Promise.all([run(deliver, caller), run(deliver, caller), run(deliver, caller)]);
    expect(receipts[0]).toMatchObject({ status: 'applied' });
    expect(receipts.slice(1)).toEqual([receipts[0], receipts[0]]);
    expect(calls).toEqual(['file', 'file', 'file', 'pinned', 'finished']);
    expect(blocks).toEqual([0, 1, 1]);
    for (const domain of ['assignments.remoteDelivery', 'assignments.delivery', 'artifacts.deliveryReceipt'])
      expect(f.db.prepare('SELECT id FROM current_rows WHERE domain=?').all(domain)).toHaveLength(1);
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='conversations.message' AND id='returned'").all()).toHaveLength(1);
    expect(await run({ ...deliver, params: { ...deliver.params, body: 'different' } }, caller)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    const link = JSON.parse(String(f.db.prepare("SELECT value_json FROM current_rows WHERE domain='artifacts.deliveryReceipt'").get()!.value_json));
    expect(link.received.commit).toBe(oid);
    await client.pairing.close(); client = undefined;
    await server.close(); server = undefined;
    git(source.files, 'update-ref', '-d', 'refs/heads/main', oid);
    rmSync(source.files, { recursive: true });
    setExecutionTrust(f, executor, false);
    expect(await target.delivery.receive(gitRequest!, new AbortController().signal)).toEqual(link.received);
    expect(git(target.files, 'show', link.received.ref + ':result.txt')).toBe('from executor');
    expect(git(target.files, 'rev-parse', 'HEAD')).toBe(base);
    // Open the committed company snapshot with the production read worker.
    f.db.prepare('VACUUM INTO ?').run(companyFile(options, company.companyId));
    const queries = companyReaders(options, { localOwner: () => true } as never, readers);
    async function query(method: string, params: Record<string, unknown>) {
      const iter = queries[method]!({ protocolMajor: 1, target: company, commandId: 'read', method, params },
        { caller: owner, company: () => ({}) } as never);
      for await (const value of iter) return value;
    }
    expect(await query('assignments.read', { assignmentId })).toMatchObject({ attachments: [asset],
      deliveries: [{ remoteSource: { consumptionId: launch.permit.consumptionId, originalRequestId: 'finished' } }] });
    const chunk = await query('artifacts.read', { asset, offset: 250_000, length: 50_000 });
    expect(Buffer.from(chunk.bytesBase64, 'base64')).toEqual(bytes.subarray(250_000));
    expect(chunk).toMatchObject({ asset, complete: true, digest: createHash('sha256').update(bytes.subarray(250_000)).digest('hex') });
  } finally {
    try { await readers.closeFinalReaders(); await client?.pairing.close(); await server?.close(); await Promise.all(routes.map(route => route.close())); }
    finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 20_000);
