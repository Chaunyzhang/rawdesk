import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { PeerArtifactChunk, SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { callCli, createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';

const execution = { deviceId: 'host', instanceId: 'engine' };
const target = { ...execution, worldId: 'a'.repeat(64) };
const session: SessionToken = { role: { ...target, roleId: 'raw' }, execution, sessionId: 's', occupancyGeneration: 1,
  scope: 'world', worldId: target.worldId, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
  tokenDigest: 'digest', revoked: false };
const csv = '商品,数量\r\n苹果,17\r\n';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const byteLength = Buffer.byteLength(csv);
const chunk: PeerArtifactChunk = {
  asset: { scope: { scope: 'world', worldId: target.worldId },
    version: { holder: execution, artifactId: 'stock.csv', version: 1, digest: hash(csv) } },
  offset: 0, nextOffset: byteLength, byteLength, complete: true, digest: hash(csv), bytesBase64: Buffer.from(csv).toString('base64'),
};
const params = { asset: chunk.asset };
const request = { name: 'artifacts_read', arguments: { params } };

function harness(read: () => PeerArtifactChunk) {
  const tools = createSessionTools(groups, new Map([['artifacts.read', async () => read()]]));
  let id = 0;
  async function call(tool: { name: string; arguments: object }) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: tool });
    const bytesBase64 = Buffer.from('POST /fixture HTTP/1.1\r\n\r\n' + body).toString('base64');
    const response = await sessionHttpReply(tools, { bytesBase64, commandId: 'request-' + id }, () => session);
    const reply = JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!);
    expect(reply.error).toBeUndefined();
    return { failed: reply.result.isError, value: JSON.parse(reply.result.content[0].text),
      extra: reply.result.content.slice(1).map((entry: { text: string }) => JSON.parse(entry.text)) };
  }
  return { tools, call };
}

it('shows verified UTF-8 for both direct and discovered artifact reads', async () => {
  const { call } = harness(() => ({ ...chunk }));
  const direct = await call(request);
  expect(direct).toMatchObject({ failed: false, value: { view: 'summary', text: csv,
    verification: { scope: 'file', sha256: hash(csv), matchesChunk: true, matchesAsset: true } } });
  expect(direct.value).not.toHaveProperty('bytesBase64');
  expect(await call({ name: 'tools_call', arguments: request })).toEqual(direct);
});

it('preserves the original chunk for fullResult and CLI reads', async () => {
  const { tools, call } = harness(() => ({ ...chunk }));
  expect(await call({ name: 'tools_call', arguments: { ...request, fullResult: true } })).toEqual({
    failed: false, value: chunk, extra: [{ verification: { scope: 'file', matchesChunk: true, matchesAsset: true, sha256: hash(csv) }, text: csv }],
  });
  const wire = { protocolMajor: 1, commandId: 'cli', method: 'artifacts.read', target, params };
  expect(await callCli(tools, { authenticate: () => session }, 'fixture', execution, execution, wire)).toEqual(chunk);
});

it.each([true, false])('withholds text after a one-byte change (chunk digest recomputed: %s)', async matchesChunk => {
  const changed = csv.replace('17', '18');
  const { call } = harness(() => ({ ...chunk, bytesBase64: Buffer.from(changed).toString('base64'),
    digest: matchesChunk ? hash(changed) : chunk.digest }));
  const { value, failed } = await call(request);
  expect(failed).toBe(true);
  expect(value.verification).toMatchObject({ scope: 'file', sha256: hash(changed), matchesChunk, matchesAsset: false });
  expect(value).not.toHaveProperty('text');
  const raw = await call({ name: 'tools_call', arguments: { ...request, fullResult: true } });
  expect(raw.failed).toBe(true);
  expect(raw.extra[0].verification).toEqual(value.verification);
  expect(raw.extra[0]).not.toHaveProperty('text');
});

it('does not reuse a verified result after the reader denies access', async () => {
  let allowed = true;
  const { call } = harness(() => {
    if (!allowed) throw localFailure('ACCESS_DENIED', 'denied');
    return chunk;
  });
  expect((await call(request)).failed).toBe(false);
  allowed = false;
  const denied = await call(request);
  expect(denied).toMatchObject({ failed: true, value: { error: { code: 'ACCESS_DENIED' } } });
  expect(denied.value).not.toHaveProperty('verification');
  expect(denied.value).not.toHaveProperty('text');
  expect(denied.value).not.toHaveProperty('bytesBase64');
});

it.each([[0, 3], [3, byteLength], [byteLength, byteLength]])('checks only the requested bytes at [%i, %i)', async (offset, nextOffset) => {
  const bytes = Buffer.from(csv).subarray(offset, nextOffset);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const { call } = harness(() => ({ ...chunk, bytesBase64: bytes.toString('base64'), offset, nextOffset,
    complete: nextOffset === byteLength, digest }));
  const { value, failed } = await call({ name: request.name, arguments: { params: { ...params, offset } } });
  expect(failed).toBe(false);
  expect(value.verification).toEqual({ scope: 'range', sha256: digest, matchesChunk: true });
  expect(value).not.toHaveProperty('text');
  expect(value).not.toHaveProperty('bytesBase64');
});

it('does not attest malformed encoding, inconsistent offsets or false EOF', async () => {
  for (const patch of [{ bytesBase64: chunk.bytesBase64 + '!' }, { nextOffset: byteLength + 1 },
    { offset: 1 }, { complete: false }, { byteLength: byteLength + 1 }]) {
    const { call } = harness(() => ({ ...chunk, ...patch }));
    expect(await call(request)).toMatchObject({ failed: true, value: { verification: { scope: 'invalid' } } });
  }
});

it.each(['', '\uFEFF原文\r\n', 'a'.repeat(4096), 'a'.repeat(4097), 'a\0b', Buffer.from([0xc3, 0x28])])(
  'bounds the text view, preserves valid bytes and retains the independently readable path lease %#', async input => {
    const bytes = Buffer.from(input);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const asset = { ...chunk.asset, version: { ...chunk.asset.version, digest } };
    const readOnlyCopy = { path: '/fixture/a.csv', expiresAtMs: 200, leaseId: 'lease' };
    const { call } = harness(() => ({ ...chunk, asset, digest, byteLength: bytes.length, bytesBase64: bytes.toString('base64'),
      nextOffset: bytes.length, readOnlyCopy }));
    const { value } = await call({ name: request.name, arguments: { params: { asset, mode: 'path' } } });
    expect(value).toMatchObject({ readOnlyCopy, verification: { scope: 'file', matchesChunk: true, matchesAsset: true } });
    if (typeof input === 'string' && !input.includes('\0') && bytes.length <= 4096) expect(value.text).toBe(input);
    else expect(value).not.toHaveProperty('text');
    expect(value).not.toHaveProperty('bytesBase64');
  });
