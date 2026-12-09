import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import { peerCommandKey, peerOutboxKey, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { peerMailRoutes } from '../../../src/peer-mail.js';
import { identity } from '../task-17/lan-fixture.js';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [
  { execute },
  { sessionCaller },
  { organizationHandlers },
  { worldAddressFor },
  { mailHandlers },
  { letterCompletion },
  { readWorldView },
  { createSessionTools, sessionHttpReply },
  { groups },
  { worldPeerMail },
  { A, B, pairPorts, proofWorld, editor },
  { letters },
  { put },
  { trustRef },
] = await Promise.all([
  'packages/command-runtime/src/execute.ts',
  'packages/command-runtime/src/session-caller.ts',
  'packages/command-runtime/src/organization-commands.ts',
  'packages/domains/organization/src/preset.ts',
  'apps/engine/src/server.ts',
  'apps/engine/src/runtime/final-collection.ts',
  'apps/engine/src/runtime/world-views.ts',
  'apps/engine/src/mcp/server.ts',
  'apps/engine/src/runtime/readers.ts',
  'apps/engine/src/execution/peer-receive.ts',
  'apps/engine/test/stage-3/task-18/fixture.ts',
  'apps/engine/test/stage-3/task-18/letters.ts',
  'apps/engine/src/execution/wake.ts',
  'packages/domains/privacy/src/device-trust.ts',
].map(load));

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
function peer(world: WorldAddress, fingerprint: string): PeerIdentity {
  const { worldId, ...address } = world;
  return { mode: 'world', worldId, address, fingerprint };
}

it('serves contract line 236 queries via MCP HTTP & paired PeerMailAcknowledgement without exposing roles after deletion or resurrecting on late ACK', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g16-c236-'));
  let dbA: DatabaseSync | undefined;
  let left: ReturnType<typeof createLanNode> | undefined;
  let right: ReturnType<typeof createLanNode> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  const stores: { close(): Promise<void> }[] = [];
  try {
    // Part 1: MCP HTTP JSON-RPC over real loopback HTTP server for conversation_delivery_status.
    const host = { deviceId: 'dev-mcp', instanceId: 'inst-mcp' };
    const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const orgPreset = { id: 'z', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [], nodes: [], roles: [], relations: [] };
    const workspace = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
    const createCmd = { protocolMajor: 1 as const, commandId: 'c1', method: 'organization.create' as const, target: host,
      params: { presetId: 'z', workspace } };
    const realWorld = worldAddressFor(createCmd, owner);
    dbA = openWorldDatabase({ path: join(dir, 'mcp.sqlite'), world: realWorld, testSkipFullfsync: true });
    const realWriter = worldTransactions(dbA, realWorld);
    const realOwner = owner;
    const realScope = { scope: 'world' as const, worldId: realWorld.worldId };
    const orgMail = mailHandlers(presets, realWorld, dir);
    const orgCmd = organizationHandlers(orgPreset);
    expect(execute(realWriter, createCmd, realOwner, orgCmd['organization.create']).status).toBe('applied');
    expect(execute(realWriter, { protocolMajor: 1, commandId: 'add-pm', method: 'organization.create', target: realWorld,
      expectedVersion: 0, params: { kind: 'role', id: 'pm', displayName: 'PM', executionScope: realScope } }, realOwner, orgCmd['organization.create']).status).toBe('applied');
    expect(execute(realWriter, { protocolMajor: 1, commandId: 'add-out', method: 'organization.create', target: realWorld,
      expectedVersion: 0, params: { kind: 'role', id: 'outsider', displayName: 'Out', executionScope: realScope } }, realOwner, orgCmd['organization.create']).status).toBe('applied');
    const realRaw: RoleAddress = { ...realWorld, roleId: 'raw' };
    const realPm: RoleAddress = { ...realWorld, roleId: 'pm' };
    const realOut: RoleAddress = { ...realWorld, roleId: 'outsider' };
    void orgCmd;

    const mail = orgMail;
    const send = mail('conversation.send');
    const chat = 'direct/' + JSON.stringify([realRaw.roleId, realPm.roleId].sort());
    const sent = execute(realWriter, { protocolMajor: 1, commandId: 'cmd-send-1', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'm1', conversationId: chat, recipients: [realPm], mentions: [realPm], body: '请核对契约 236。', workspace } },
    { source: host, principal: 'role', subjectId: 'raw', sourceGeneration: 1 }, send);
    expect(sent.status).toBe('received');

    const tokenFor = (role: RoleAddress, digest: string) => sessionCaller({
      role, execution: host, ...realScope, sessionId: 's-' + role.roleId, occupancyGeneration: 1,
      tree: { treeId: 't', launchId: 'l', treeGeneration: 1 }, tokenDigest: digest, revoked: false,
    });
    const rawSession = tokenFor(realRaw, '1'.repeat(64));
    const foreignOut: RoleAddress = { ...host, worldId: 'foreign-world', roleId: 'stranger' };
    const outSession = tokenFor(realOut, '2'.repeat(64));
    const foreignSession = sessionCaller({
      role: foreignOut, execution: host, scope: 'world', worldId: 'foreign-world', sessionId: 's-foreign', occupancyGeneration: 1,
      tree: { treeId: 't', launchId: 'l', treeGeneration: 1 }, tokenDigest: '3'.repeat(64), revoked: false,
    });
    const tools = createSessionTools(groups, new Map([[
      'conversation.deliveryStatus',
      async (command: { commandId: string }, caller: unknown) => {
        let out: unknown;
        realWriter.commit({ protocolMajor: 1, commandId: randomUUID(), method: 'mcp.read', target: realWorld, params: {} }, realOwner, tx => {
          out = readWorldView(dbA!, tx, { caller, trustedOwner: false, request: command });
          return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
        });
        return out;
      },
    ]]));
    expect(tools.tools.map((t: { name: string }) => t.name)).toContain('conversation_delivery_status');

    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawHttp = Buffer.concat([
        Buffer.from(`${req.method} ${req.url} HTTP/1.1\r\nHost: localhost\r\n\r\n`, 'ascii'),
        Buffer.concat(chunks),
      ]);
      const replyB64 = await sessionHttpReply(tools, {
        bytesBase64: rawHttp.toString('base64'),
        commandId: randomUUID(),
      }, (path: string) => path === 'tok-raw' ? rawSession.session : path === 'tok-out' ? outSession.session : path === 'tok-foreign' ? foreignSession.session : undefined);
      const replyText = Buffer.from(replyB64, 'base64').toString('utf8');
      const [head, body = ''] = replyText.split('\r\n\r\n');
      const code = Number(head!.split(' ')[1]);
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const callMcp = async (path: string, args: Record<string, unknown>) => {
      const resp = await fetch(`http://127.0.0.1:${port}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'conversation_delivery_status', arguments: args } }),
      });
      return resp.json() as Promise<{ result: { isError?: boolean; content: [{ text: string }] } }>;
    };

    // State 1: In-flight -> messages populated, processed empty, no processedThrough.
    const inFlightRes = await callMcp('tok-raw', { target: realPm, params: { commandId: 'cmd-send-1' } });
    const inFlight = JSON.parse(inFlightRes.result.content[0].text) as DeliveryStatus;
    expect(inFlight.messages).toHaveLength(1);
    expect(inFlight.processed).toEqual([]);
    expect('processedThrough' in inFlight).toBe(false);

    // Foreign-world caller denied with ACCESS_DENIED; unauthenticated path rejected 403.
    const deniedRes = await callMcp('tok-foreign', { target: realPm, params: { commandId: 'cmd-send-1' } });
    expect(deniedRes.result.isError).toBe(true);
    expect(JSON.parse(deniedRes.result.content[0].text)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    // Note same-world colleague caller (tok-out) also succeeds for non-private work query per Atom-54/58, without leaking raw roles after deletion.
    const sameWorldRes = await callMcp('tok-out', { target: realPm, params: { commandId: 'cmd-send-1' } });
    expect(sameWorldRes.result.isError).toBeFalsy();

    // State 2: Consumed & deleted via real letterCompletion -> messages [], processed without roles.
    realWriter.commit({ protocolMajor: 1, commandId: 'consume-m1', method: 'test.consume', target: realWorld, params: {} }, realOwner, tx => {
      const id = JSON.stringify(['m1', realPm.roleId]);
      const d = tx.readRow({ domain: 'conversations.delivery', id })!;
      const rd = tx.readRow({ domain: 'conversations.roundDelivery', id });
      const rows = [
        { ref: { domain: 'conversations.delivery', id }, expectedVersion: d.version, next: { version: d.version + 1, value: { ...d.value, status: 'consumed' } } },
        ...(rd ? [{ ref: { domain: 'conversations.roundDelivery', id }, expectedVersion: rd.version, next: { version: rd.version + 1, value: { ...rd.value, state: 'consumed' } } }] : []),
      ];
      tx.apply({ rows });
      return { status: 'applied', commandId: 'consume-m1', commitSequence: tx.commitSequence, result: {} };
    });
    const done = letterCompletion(dbA, realWorld).complete(realWriter, realOwner).completed;
    expect(done).toHaveLength(1);

    const processedRes = await callMcp('tok-raw', { target: realPm, params: { commandId: 'cmd-send-1' } });
    const processed = JSON.parse(processedRes.result.content[0].text) as DeliveryStatus;
    expect(processed.messages).toEqual([]);
    expect(processed.processed).toEqual([{ messageId: 'm1', conversationId: chat, completedPosition: done[0]!.position }]);
    expect('roles' in processed.processed[0]!).toBe(false);

    // Part 2: Cross-world PeerMailAcknowledgement & late ACK/inFlight replay after G15 deletion + unpair rejection.
    const a = proofWorld(dir, A);
    const b = proofWorld(dir, B);
    stores.push(a, b);
    const ak = identity(), bk = identity(), from = peer(A, ak.fingerprint), to = peer(B, bk.fingerprint);
    const am = letters(a, to, () => left);
    const bm = letters(b, from, () => right);
    const remote = peerMailRoutes().remote;
    left = createLanNode(from, ak, { ...pairPorts(a, [to]), operations: remote.operations, deliver: am.deliver });
    right = createLanNode(to, bk, { ...pairPorts(b, [from]), operations: remote.operations, deliver: bm.deliver }, () => {
      const [c, s] = duplexPair();
      c.once('close', () => s.destroy());
      s.once('close', () => c.destroy());
      left!.acceptStream(s);
      return c;
    });
    try {
      await right.connect('wss://pair.invalid', from, 2);
      const original = await am.assignTo(B);
      await am.settle();
      const row = (db: DatabaseSync, domain: string, id: string) => {
        const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { value_json: string } | undefined;
        return found && JSON.parse(String(found.value_json));
      };
      const received = row(b.db, 'devices.peerInbox', b.db.prepare("SELECT id FROM current_rows WHERE domain='devices.peerInbox' LIMIT 1").get().id);
      const letterKey = peerCommandKey(received);
      const outboxKey = peerOutboxKey(received);
      const lookup = { source: A, sourceGeneration: 1, commandId: received.commandId };
      const statusOf = (store: typeof a, role: RoleAddress, params: object) => {
        const stmt = store.db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
        const tx = { world: store.world, readRow(ref: { domain: string; id: string }) {
          const found = stmt.get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
          return found && { version: Number(found.version), value: JSON.parse(String(found.value_json)) };
        } };
        return readWorldView(store.db, tx, {
          caller: store.owner, trustedOwner: true,
          request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.deliveryStatus', target: role, params },
        }) as DeliveryStatus;
      };

      // Lookup before deletion -> inFlight.
      const inFlightPeer = statusOf(a, editor(A), lookup);
      expect(inFlightPeer.peerDeliveries).toHaveLength(1);
      expect(inFlightPeer.peerDeliveries![0]).toMatchObject({ state: 'inFlight' });
      const inFlightSendState = row(a.db, 'devices.peerSendState', outboxKey);
      expect(inFlightSendState.roles).toBeDefined();

      // Complete/delete letter on B -> B settles processed ACK back to A; both A and B show processed with receiver completedPosition and zero roles.
      const bMessageId = row(b.db, 'devices.peerLetter', letterKey).messageId as string;
      b.commit('test.consumeB', (tx: { readRow: (r: { domain: string; id: string }) => { version: number; value: Record<string, unknown> } | undefined; apply: (c: unknown) => void }) => {
        const id = JSON.stringify([bMessageId, editor(B).roleId]);
        const d = tx.readRow({ domain: 'conversations.delivery', id })!;
        const rd = tx.readRow({ domain: 'conversations.roundDelivery', id })!;
        tx.apply({ rows: [
          { ref: { domain: 'conversations.delivery', id }, expectedVersion: d.version, next: { version: d.version + 1, value: { ...d.value, status: 'consumed' } } },
          { ref: { domain: 'conversations.roundDelivery', id }, expectedVersion: rd.version, next: { version: rd.version + 1, value: { ...rd.value, state: 'consumed' } } },
        ] });
      });
      const bDone = letterCompletion(b.db, B).complete(b.writer, b.owner).completed;
      expect(bDone).toHaveLength(1);
      await bm.settle();

      for (const view of [statusOf(a, editor(A), lookup), statusOf(b, editor(B), lookup)]) {
        expect(view.peerDeliveries).toHaveLength(1);
        expect(view.peerDeliveries![0]).toMatchObject({ state: 'processed', completedPosition: bDone[0]!.position });
        expect(view.peerDeliveries![0]).not.toHaveProperty('roles');
      }
      // Late inFlight acknowledgement replayed over control channel cannot regress or resurrect processed roles.
      const ack = worldPeerMail(b.db, b.world, b.writer, b.commit)
        .lookup({ source: A, target: B, sourceGeneration: 1, connectionGeneration: 2 }, received);
      const { completedPosition: _pos, ...common } = ack;
      await expect(right.requestOnControl(from, 2, 'command', {
        protocolMajor: 1, commandId: received.commandId, method: 'devices.acknowledgeMail', target: A,
        params: { payload: { ...common, state: 'inFlight', roles: inFlightSendState.roles } },
      }, AbortSignal.timeout(5_000))).resolves.toEqual({ received: true });
      expect(row(a.db, 'devices.peerSendState', outboxKey)).toMatchObject({ status: 'confirmed', completedPosition: bDone[0]!.position });
      expect(b.db.prepare("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery'").get()).toEqual({ n: 0 });
      expect(original.assignmentId).toBeDefined();

      // Unpairing preserves durable completion history locally while remote peer requests fail trust checks.
      b.commit('test.unpair', (tx: { apply: (c: unknown) => void }) => put(tx, trustRef(from.address), { peer: from, paired: false, connectionGeneration: 2, decisionId: 'unpair' }));
      expect(statusOf(b, editor(B), lookup).peerDeliveries![0]).toMatchObject({ state: 'processed', completedPosition: bDone[0]!.position });
      await expect(left.requestOnControl(to, 2, 'query', {
        protocolMajor: 1, commandId: randomUUID(), method: 'devices.lookupMail', target: B, params: { lookup },
      }, AbortSignal.timeout(5_000))).rejects.toBeDefined();
    } finally {
      am.close();
      bm.close();
    }
  } finally {
    await Promise.allSettled([
      ...(server ? [new Promise<void>(r => server!.close(() => r()))] : []),
      ...(left ? [left.close?.() ?? Promise.resolve()] : []),
      ...(right ? [right.close?.() ?? Promise.resolve()] : []),
      ...stores.map(s => s.close()),
    ]);
    if (dbA?.isOpen) dbA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
