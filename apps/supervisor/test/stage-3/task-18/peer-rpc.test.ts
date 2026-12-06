import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { RemoteSessionRPCLookup, RemoteSessionRPCReply } from '@rawdesk/contracts/devices/execution';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { peerRoundRoute } from '../../../src/peer-round-route.js';
import { identity, trust } from '../task-17/lan-fixture.js';

it('looks up one admitted command across link and writer changes and refuses unauthorized workspace targets', async () => {
  const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
  const { A, execution, frameFor, host, hostSession, mcpSecret, origin, pairPorts, proofCompany, sha } = await import(
    pathToFileURL(join(repo, 'apps/engine/test/stage-3/task-18/fixture.ts')).href);
  const root = mkdtempSync(join(tmpdir(), 'rd-rpc-'));
  const company = proofCompany(root, A);
  const holderIdentity = identity(), executorIdentity = identity();
  const holder: PeerIdentity = { mode: 'company', companyId: A.companyId, address: host, fingerprint: holderIdentity.fingerprint };
  const executor: PeerIdentity = { mode: 'executor', address: execution, allowedCompanies: [A], fingerprint: executorIdentity.fingerprint };
  const begun = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const persisted = Promise.withResolvers<void>();
  const operations: string[] = [];
  const f = hostSession(company, new Map<string, (request: WireCommandEnvelope) => Promise<unknown>>([
    ['organization.read', async (request: WireCommandEnvelope) => {
      operations.push(request.commandId);
      if (request.commandId === 'before-break') { begun.resolve(); await complete.promise; }
      return { companies: ['fixture'] };
    }],
    ['workspaces.list', async request => {
      operations.push(request.commandId);
      return { entries: [] };
    }],
  ]));
  let engineLaunchId = 'writer-1';
  let left!: ReturnType<typeof createLanNode>;
  let right!: ReturnType<typeof createLanNode>;
  const route = peerRoundRoute(company.options.endpoint, root, () => ({
    live: address => left.live(address), request: (peer, generation, kind, wire, signal, onSending) =>
      left.request(peer, kind, wire, undefined, signal, generation, onSending),
  }));
  route.rpcWriter({ current: () => engineLaunchId, async call(_company, _writer, method, params) {
    if (method === 'peerRpcLink') return f.peerRpcLink();
    const result = await f[method](params as never);
    if (method === 'peerRpc') persisted.resolve();
    return result;
  } });
  left = createLanNode(holder, holderIdentity, { ...pairPorts(company, [executor]),
    ...route.options({ address: host, kind: 'test', mode: 'company' }).remote! });
  right = createLanNode(executor, executorIdentity, trust(holder, { operations: {}, async *deliver() {} }), () => {
    const [client, server] = duplexPair(); left.acceptStream(server); return client;
  });
  const link = () => ({ company: A, execution, engineLaunchId, connectionGeneration: right.live(host)!.connectionGeneration,
    commandVersions: right.live(host)!.commandVersions });
  const call = (frame: ReturnType<typeof frameFor> | RemoteSessionRPCLookup, kind: 'query' | 'command' = 'command') =>
    right.requestOnControl(holder, frame.header.connectionGeneration, kind, { target: A, protocolMajor: 1,
      commandId: frame.originalRequestId, method: frame.kind, params: { frame } }) as Promise<RemoteSessionRPCReply>;
  const query = (commandId: string): WireCommandEnvelope => ({ method: 'organization.read', target: host, protocolMajor: 1, commandId, params: {} });
  try {
    await right.connect('wss://host.invalid', holder, 2);
    const sentFrame = frameFor(link(), query('before-break'));
    const before = call(sentFrame).catch(error => error);
    await Promise.race([begun.promise, before.then(result => { throw Error('RPC ended before admission', { cause: result }); })]);
    expect(f.receipts()).toEqual([expect.objectContaining({ state: 'inProgress', originalRequestId: 'before-break' })]);
    const earlyLookup: RemoteSessionRPCLookup = { kind: 'execution.rpcLookup', origin, originalRequestId: sentFrame.originalRequestId,
      parameterDigest: sentFrame.parameterDigest, header: sentFrame.header };
    await expect(call(earlyLookup, 'query')).rejects.toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
    right.disconnect(holder);
    expect(await before).toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
    await expect(call(frameFor({ ...linkIfDisconnected(), engineLaunchId }, query('offline')))).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    complete.resolve();
    await persisted.promise;
    engineLaunchId = 'writer-2';
    await right.connect('wss://host.invalid', holder, 3);
    const fresh = frameFor(link(), query('new-id'));
    const lookup: RemoteSessionRPCLookup = { kind: 'execution.rpcLookup', origin, originalRequestId: 'before-break',
      parameterDigest: sentFrame.parameterDigest, header: fresh.header };
    expect(await call(lookup, 'query')).toMatchObject({ outcome: { originalRequestId: 'before-break', state: 'replied' } });
    await expect(call({ ...lookup, parameterDigest: '0'.repeat(64) }, 'query')).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await call({ ...lookup, originalRequestId: 'offline' }, 'query')).toMatchObject({ outcome: { state: 'notReceived', code: 'NOT_FOUND' } });
    expect(await call(fresh)).toMatchObject({ outcome: { state: 'replied' } });
    await expect(call({ ...fresh, tokenDigest: sha(mcpSecret) })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const list = (commandId: string, target = execution): WireCommandEnvelope => ({ method: 'workspaces.list',
      target, protocolMajor: 1, commandId, params: { rootId: 'work', relativePath: '.', holder: target } });
    const allowed = await call(frameFor(link(), list('paired-holder')));
    expect(JSON.parse(Buffer.from(allowed.outcome.replyBase64!, 'base64').toString())).toEqual({ ok: true, value: { entries: [] } });
    const denied = await call(frameFor(link(), list('unpaired-holder', { deviceId: 'other', instanceId: 'other' })));
    expect(JSON.parse(Buffer.from(denied.outcome.replyBase64!, 'base64').toString())).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
    const mismatch = await call(frameFor(link(), { ...list('mismatched-holder'), params: list('unused', host).params }));
    expect(JSON.parse(Buffer.from(mismatch.outcome.replyBase64!, 'base64').toString())).toMatchObject({
      ok: false, error: { code: 'PEER_IDENTITY_MISMATCH' },
    });
    const ownerRead = await call(frameFor(link(), { ...list('owner-only'), method: 'workspaces.gitGraph' }));
    expect(JSON.parse(Buffer.from(ownerRead.outcome.replyBase64!, 'base64').toString())).toMatchObject({
      ok: false, error: { code: 'ACCESS_DENIED' },
    });
    for (const state of ['released', 'terminated']) {
      f.attemptState(state);
      await expect(call(frameFor(link(), query(state)))).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    }
    f.revoke();
    expect(await call(lookup, 'query')).toMatchObject({ outcome: { state: 'replied' } });
    await expect(call(frameFor(link(), query('retired-token')))).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(operations).toEqual(['before-break', 'new-id', 'paired-holder']);
    expect(f.receipts().map((record: { originalRequestId: string }) => record.originalRequestId)).not.toContain('offline');
  } finally {
    complete.resolve();
    await Promise.all([left.close(), right.close()]);
    await company.close();
    rmSync(root, { recursive: true, force: true });
  }

  function linkIfDisconnected() {
    return { company: A, execution, connectionGeneration: 2 };
  }
});
