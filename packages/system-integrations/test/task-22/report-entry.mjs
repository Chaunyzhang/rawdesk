import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { macOSLayout } from '@rawdesk/contracts/base';
import { operations } from '@rawdesk/contracts/approval/operations';
import { getValidator } from '@rawdesk/contracts/approval/validate';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import { operations as originals } from '@rawdesk/contracts/original/operations';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import { readRoundActivity } from '../../../../apps/engine/target/src/execution/round-activity.js';
import { startEngine } from '../../../../apps/engine/target/src/server.js';
import { sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { listenLocal, socketDirectory } from '../../../../packages/device-transport/target/src/local.js';
import { createSessionIdentity } from '../../../../apps/engine/target/src/mcp/identity.js';
import { callCli, createSessionServer, createSessionTools } from '../../../../apps/engine/target/src/mcp/server.js';
import { submitApprovalReport } from '../../../../apps/engine/target/src/execution/approval-request.js';

export async function withReportEntries({ dir, world, role, round, owner, db, writer, observe }, proof) {
  const { deviceId, instanceId } = world;
  const instance = { deviceId, instanceId };
  const secret = randomUUID();
  const tree = { treeId: 'tree', launchId: 'launch', treeGeneration: 1 };
  const session = { role, sessionId: round.sessionId, tokenDigest: sessionDigest(secret), tree, execution: instance,
    occupancyGeneration: round.occupancyGeneration, scope: 'node', worldId: world.worldId, scopeId: 'business', revoked: false };
  const identity = createSessionIdentity(digest => digest === session.tokenDigest ? session : undefined, () => []);
  const submit = (wire, caller) => submitApprovalReport(db, writer, wire, caller, observe);
  const tools = createSessionTools([{ operations, getValidator }, { operations: work, getValidator: workValidator },
    { operations: originals, getValidator: originalValidator }], new Map([['approvals.request', submit],
    ['conversation.readRounds', (wire, caller) => readRoundActivity(db, wire, caller)],
    ['assignments.claim', () => assert.fail('Missing version reached the claim writer')]]));
  const link = { local: instance, peer: instance, connectionGeneration: 1, engineLaunchId: 'engine' };
  const mcp = createSessionServer(tools, identity, link);
  async function call(name, target, params) {
    const id = randomUUID();
    const rpc = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { target, params } } };
    const http = 'POST /' + secret + ' HTTP/1.1\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(rpc);
    const reply = await mcp.forward({ kind: 'tree.mcpRequest', commandId: id, sequence: 1, tree,
      header: { sender: instance, receiver: instance, requestId: id, connectionGeneration: 1, engineLaunchId: 'engine', protocolMajor: 1 },
      bytesBase64: Buffer.from(http).toString('base64') }, session);
    const result = JSON.parse(Buffer.from(reply.bytesBase64, 'base64').toString().split('\r\n\r\n')[1]).result;
    assert.ok(result?.content);
    return JSON.parse(result.content[0].text);
  }

  const instanceRoot = macOSLayout.instanceRoot(dir, instanceId);
  mkdirSync(instanceRoot, { recursive: true });
  writeFileSync(join(instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const endpoint = { instanceRoot, instanceId };
  const sockets = socketDirectory(endpoint);
  const listeners = [];
  let launch = 'engine';
  try {
    listeners.push(await listenLocal(endpoint, 'supervisor', async function* () { yield { ...instance, engineLaunchId: launch }; }));
    listeners.push(await listenLocal(endpoint, 'engine', async function* ({ request }) {
      if (request.method === 'session.command') yield await callCli(tools, identity, request.params.secret, instance, instance, request.params.command);
      else {
        assert.equal(getValidator()(request), true);
        yield await submit(request, owner);
      }
    }));
    const cli = async (params, asOwner = false) => {
      const command = fileURLToPath(new URL('../../../../apps/cli/target/src/main.js', import.meta.url));
      const { stdout } = await promisify(execFile)(process.execPath, [command, 'approvals', 'request', '--instance', instanceId,
        '--target', JSON.stringify(world), '--params', JSON.stringify(params)], {
        env: { HOME: dir, PATH: process.env.PATH, ...(!asOwner && { RAWDESK_SESSION_TOKEN: secret }) },
      });
      return JSON.parse(stdout);
    };
    async function cliClaim() {
      const engine = await startEngine({ endpoint, instance, launch: 'claim', buildId: 'test', presets: fileURLToPath(new URL('../../../../presets', import.meta.url)) },
        { groups: [{ operations: work, validate: workValidator() }] });
      launch = 'claim';
      try {
        const command = fileURLToPath(new URL('../../../../apps/cli/target/src/main.js', import.meta.url));
        await assert.rejects(promisify(execFile)(process.execPath, [command, 'assignments', 'claim', '--instance', instanceId,
          '--target', JSON.stringify(role), '--params', JSON.stringify({ assignmentId: 'job' })], { env: { HOME: dir, PATH: process.env.PATH } }),
          error => /WRITE_CONFLICT/.test(error.stderr) && /location:\s*['"]expectedVersion['"]/.test(error.stderr));
      } finally { launch = 'engine'; await engine.close(); }
    }
    await proof(params => call('approvals_request', world, params), cli, { call, cliClaim, session });
  } finally {
    await Promise.all(listeners.map(listener => listener.close()));
    rmSync(sockets, { recursive: true, force: true });
  }
}

export async function proveReadEntries(fixture) {
  const { db, role, round, world } = fixture;
  await withReportEntries(fixture, async (_report, _cli, { call, cliClaim, session }) => {
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,1)');
    put.run('session.token', session.tokenDigest, JSON.stringify(session));
    const long = '📚原文'.repeat(6500);
    put.run('execution.finalEvidence', 'original', JSON.stringify({ kind: 'action', round, holder: world, sourceId: 'original',
      activity: { kind: 'toolResult', vendorResult: long }, body: long }));
    const receipt = await call('assignments_claim', role, { assignmentId: 'job' });
    assert.equal(receipt.error.code, 'WRITE_CONFLICT');
    assert.equal(receipt.error.location, 'expectedVersion');
    await cliClaim();
    const page = await call('conversation_read_rounds', role, {});
    assert.equal(page.position.filter.maxBytes, 16000);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16000);
    assert.match(page.rounds[0].items[0].body, /已折叠/);
    let part;
    const chunks = [];
    do {
      const item = await call('conversation_read_rounds', role, { sourceId: 'original', ...(part && { part }) });
      assert.ok(Buffer.byteLength(JSON.stringify(item)) <= 16000);
      assert.equal(item.position.filter.maxBytes, 16000);
      chunks.push(item.sourceChunk.text);
      part = item.nextPart;
    } while (part);
    assert.equal(JSON.parse(chunks.join('')).body, long);
    assert.equal(JSON.parse(chunks.join('')).activity.vendorResult, long);
  });
}
