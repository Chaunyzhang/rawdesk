import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { SessionToken } from '@rawdesk/contracts/work';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { runPairedDeliveryCycle } from './paired-proof.js';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [
  { execute },
  { issueSessionToken, sessionCaller, sessionDigest },
  { organizationHandlers },
  { worldAddressFor },
  { mailHandlers },
  { letterCompletion },
  { readWorldView },
  { createSessionTools, sessionHttpReply },
  { groups, worldSessions },
  { interventionMailHandler },
  consume,
  { mailEvidence },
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
  'apps/engine/src/execution/intervene.ts',
  'apps/engine/src/memory/consume-final.ts',
  'apps/engine/src/memory/mail-evidence.ts',
].map(load));

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));

it('serves contract line 236 queries via MCP HTTP & paired PeerMailAcknowledgement using read-only SQLite and real SessionTokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g16-c236-'));
  const dbPath = join(dir, 'mcp.sqlite');
  let dbA: DatabaseSync | undefined;
  let readDb: DatabaseSync | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  try {
    // Part 1: MCP HTTP JSON-RPC over real loopback HTTP server backed by read-only DB & genuine persisted SessionTokens.
    const host = { deviceId: 'dev-mcp', instanceId: 'inst-mcp' };
    const realOwner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const orgPreset = { id: 'z', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [], nodes: [], roles: [], relations: [] };
    const workspace = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
    const createCmd = { protocolMajor: 1 as const, commandId: 'c1', method: 'organization.create' as const, target: host,
      params: { presetId: 'z', workspace } };
    const realWorld = worldAddressFor(createCmd, realOwner);
    dbA = openWorldDatabase({ path: dbPath, world: realWorld, testSkipFullfsync: true });
    const realWriter = worldTransactions(dbA, realWorld);
    const realScope = { scope: 'world' as const, worldId: realWorld.worldId };
    const mail = mailHandlers(presets, realWorld, dir);
    const send = interventionMailHandler(mail('conversation.send'));
    const orgCmd = organizationHandlers(orgPreset);
    expect(execute(realWriter, createCmd, realOwner, orgCmd['organization.create']).status).toBe('applied');
    expect(execute(realWriter, { protocolMajor: 1, commandId: 'add-pm', method: 'organization.create', target: realWorld,
      expectedVersion: 0, params: { kind: 'role', id: 'pm', displayName: 'PM', executionScope: realScope } }, realOwner, orgCmd['organization.create']).status).toBe('applied');
    expect(execute(realWriter, { protocolMajor: 1, commandId: 'add-out', method: 'organization.create', target: realWorld,
      expectedVersion: 0, params: { kind: 'role', id: 'outsider', displayName: 'Out', executionScope: realScope } }, realOwner, orgCmd['organization.create']).status).toBe('applied');
    const realRaw: RoleAddress = { ...realWorld, roleId: 'raw' };
    const realPm: RoleAddress = { ...realWorld, roleId: 'pm' };
    const realOut: RoleAddress = { ...realWorld, roleId: 'outsider' };

    const chat = 'direct/' + JSON.stringify([realRaw.roleId, realPm.roleId].sort());
    expect(execute(realWriter, { protocolMajor: 1, commandId: 'cmd-send-1', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'm1', conversationId: chat, recipients: [realPm], mentions: [realPm], body: '请核对契约 236。', workspace } },
    { source: host, principal: 'role', subjectId: 'raw', sourceGeneration: 1 }, send).status).toBe('received');

    // Seed an active action + correction targeting it so corrections[] is covered post-deletion too!
    const roundRef = { role: realPm, occupancyGeneration: 1, sessionId: 'sess-pm', attemptId: 'att-pm-1', roundId: 'rnd-pm-1' };
    const actionSourceId = JSON.stringify([roundRef.attemptId, 'action', 'pm/say-1', null]);
    realWriter.commit({ protocolMajor: 1, commandId: 'seed-act', method: 'execution.test', target: realWorld, params: {} }, realOwner, tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'execution.finalEvidence', id: actionSourceId }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'action', round: roundRef, holder: host, sourceId: actionSourceId,
            ...realScope, settingsVersion: '1', body: 'PM 原话', occurredAtMs: 1000, activity: { kind: 'speech' },
            commandId: 'cmd-pm-say', originalRef: 'pm/say-1' } },
        }, {
          ref: { domain: 'memory.roundSource', id: actionSourceId }, expectedVersion: 0,
          next: { version: 1, value: { sourceId: actionSourceId, holder: host,
            ...realScope, settingsVersion: '1', round: roundRef, commandId: 'cmd-pm-say', originalRef: 'pm/say-1', causeId: 'cmd-pm-say' } },
        }],
      });
      return { status: 'applied', commandId: 'seed-act', commitSequence: tx.commitSequence, result: {} };
    });
    expect(execute(realWriter, { protocolMajor: 1, commandId: 'cmd-corr-1', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'm-corr-1', conversationId: chat, recipients: [realPm], mentions: [realPm],
        body: '更正为正式口径。', causeKind: 'correction', causeId: actionSourceId, workspace } },
    realOwner, send).status).toBe('received');

    // Issue real persisted SessionTokens in SQLite for raw, outsider, and revoked token.
    const issue = (role: RoleAddress, revoked = false) => {
      let secret = '';
      realWriter.commit({ protocolMajor: 1, commandId: 'tok-' + role.roleId + '-' + revoked, method: 'test.tok', target: realWorld, params: {} }, realOwner, tx => {
        const issued = issueSessionToken({ role, execution: host, ...realScope, sessionId: 's-' + role.roleId,
          occupancyGeneration: 1, tree: { treeId: 't-' + role.roleId, launchId: 'l-' + role.roleId, treeGeneration: 1 } });
        tx.apply(issued.changes);
        if (revoked) {
          const ref = { domain: 'session.token', id: sessionDigest(issued.secret) };
          const cur = tx.readRow(ref)!;
          tx.apply({ rows: [{ ref, expectedVersion: cur.version, next: { version: cur.version + 1, value: { ...cur.value, revoked: true } } }] });
        }
        secret = issued.secret;
        return { status: 'applied', commandId: 'tok', commitSequence: tx.commitSequence, result: {} };
      });
      return secret;
    };
    const rawSecret = issue(realRaw);
    const outSecret = issue(realOut);
    const revokedSecret = issue(realRaw, true);
    const foreignSession = sessionCaller({
      role: { ...host, worldId: 'foreign-world', roleId: 'stranger' }, execution: host,
      scope: 'world', worldId: 'foreign-world', sessionId: 's-foreign', occupancyGeneration: 1,
      tree: { treeId: 't-f', launchId: 'l-f', treeGeneration: 1 }, tokenDigest: '3'.repeat(64), revoked: false,
    }).session;

    readDb = new DatabaseSync(dbPath, { readOnly: true });
    const identity = worldSessions(readDb);
    const tools = createSessionTools(groups, new Map([[
      'conversation.deliveryStatus',
      async (command: { commandId: string }, caller: unknown) => {
        readDb!.exec('BEGIN');
        try {
          const readTx = {
            world: realWorld,
            readRow(ref: { domain: string; id: string }) {
              const found = readDb!.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
              return found && { version: Number(found.version), value: JSON.parse(String(found.value_json)) };
            },
          };
          return readWorldView(readDb!, readTx, { caller, trustedOwner: false, request: command });
        } finally { readDb!.exec('ROLLBACK'); }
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
      }, (path: string) => path === 'tok-foreign' ? foreignSession
        : identity.authenticate(sessionDigest(path), host) as SessionToken | undefined);
      const replyText = Buffer.from(replyB64, 'base64').toString('utf8');
      const [head, body = ''] = replyText.split('\r\n\r\n');
      res.writeHead(Number(head!.split(' ')[1]), { 'Content-Type': 'application/json' });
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
      return { status: resp.status, body: await resp.json().catch(() => undefined) as { result?: { isError?: boolean; content: [{ text: string }] } } };
    };

    // State 1: In-flight + corrections over real read-only DB + invalid/revoked 403 + foreign ACCESS_DENIED.
    const inFlightRes = await callMcp(rawSecret, { target: realPm, params: { commandId: 'cmd-send-1' } });
    expect(inFlightRes.status).toBe(200);
    const inFlight = JSON.parse(inFlightRes.body!.result!.content[0].text) as DeliveryStatus;
    expect(inFlight.messages).toMatchObject([{ message: { messageId: 'm1' }, state: 'queued' }]);
    expect(inFlight.processed).toEqual([]);
    expect('processedThrough' in inFlight).toBe(false);

    const inFlightCorrRes = await callMcp(rawSecret, { target: realPm, params: { commandId: 'cmd-corr-1' } });
    const inFlightCorr = JSON.parse(inFlightCorrRes.body!.result!.content[0].text) as DeliveryStatus;
    expect(inFlightCorr.corrections).toHaveLength(1);
    expect(inFlightCorr.corrections[0]!.originalAction.sourceId).toBe(actionSourceId);

    const deniedRes = await callMcp('tok-foreign', { target: realPm, params: { commandId: 'cmd-send-1' } });
    expect(deniedRes.body!.result!.isError).toBe(true);
    expect(JSON.parse(deniedRes.body!.result!.content[0].text)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect((await callMcp('unknown-secret', { target: realPm, params: { commandId: 'cmd-send-1' } })).status).toBe(403);
    expect((await callMcp(revokedSecret, { target: realPm, params: { commandId: 'cmd-send-1' } })).status).toBe(403);

    // Same-world colleague (outSecret) succeeds on non-private work query per Atom-54/58.
    const sameWorldRes = await callMcp(outSecret, { target: realPm, params: { commandId: 'cmd-send-1' } });
    expect(sameWorldRes.body!.result!.isError).toBeFalsy();

    // State 2: Reconcile memory sources, consume both m1 and m-corr-1, run REAL letterCompletion deletion.
    const ev = { mail: mailEvidence(dbA, realWorld.worldId), event: () => [], round: () => [], owner: () => [], approval: () => [] };
    const entries = consume.readPendingChanges(dbA).map((c: unknown) => consume.resolvePendingChange(dbA!, c, ev));
    if (entries.length) {
      realWriter.commit({ protocolMajor: 1, commandId: 'reconcile-c236', method: 'memory.reconcilePending', target: realWorld, params: {} }, realOwner, tx => {
        consume.applyPendingCollection(dbA!, realWorld, tx, entries);
        return { status: 'applied', commandId: 'reconcile-c236', commitSequence: tx.commitSequence, result: {} };
      });
    }
    realWriter.commit({ protocolMajor: 1, commandId: 'consume-all', method: 'test.consume', target: realWorld, params: {} }, realOwner, tx => {
      for (const msgId of ['m1', 'm-corr-1']) {
        const id = JSON.stringify([msgId, realPm.roleId]);
        const d = tx.readRow({ domain: 'conversations.delivery', id })!;
        const rd = tx.readRow({ domain: 'conversations.roundDelivery', id });
        tx.apply({ rows: [
          { ref: { domain: 'conversations.delivery', id }, expectedVersion: d.version, next: { version: d.version + 1, value: { ...d.value, status: 'consumed' } } },
          ...(rd ? [{ ref: { domain: 'conversations.roundDelivery', id }, expectedVersion: rd.version, next: { version: rd.version + 1, value: { ...rd.value, state: 'consumed' } } }] : []),
        ] });
      }
      return { status: 'applied', commandId: 'consume-all', commitSequence: tx.commitSequence, result: {} };
    });
    const done = letterCompletion(dbA, realWorld).complete(realWriter, realOwner).completed;
    expect(done.map((c: { messageId: string }) => c.messageId).sort()).toEqual(['m-corr-1', 'm1']);
    const m1Pos = done.find((c: { messageId: string; position: unknown }) => c.messageId === 'm1')!.position;

    const processedRes = await callMcp(rawSecret, { target: realPm, params: { commandId: 'cmd-send-1' } });
    const processed = JSON.parse(processedRes.body!.result!.content[0].text) as DeliveryStatus;
    expect(processed.messages).toEqual([]);
    expect(processed.processed).toEqual([{ messageId: 'm1', conversationId: chat, completedPosition: m1Pos }]);
    expect('roles' in processed.processed[0]!).toBe(false);

    const processedCorr = JSON.parse((await callMcp(rawSecret, { target: realPm, params: { commandId: 'cmd-corr-1' } })).body!.result!.content[0].text) as DeliveryStatus;
    expect(processedCorr.messages).toEqual([]);
    expect(processedCorr.corrections).toHaveLength(1);
    expect(processedCorr.corrections[0]!.originalAction.sourceId).toBe(actionSourceId);

    // Part 2: Cross-world PeerMailAcknowledgement + dual-side letterCompletion deletion (B & A) + late inFlight + unpair.
    await runPairedDeliveryCycle(dir);
  } finally {
    if (server) await new Promise<void>(r => server!.close(() => r()));
    if (readDb?.isOpen) readDb.close();
    if (dbA?.isOpen) dbA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
