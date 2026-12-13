import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { issueSessionToken, revokeSessionTokens, sessionCaller, sessionDigest, tokenRef } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson, type Receipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { Assignment, Delivery, ScopedArtifactRef, SessionToken } from '@rawdesk/contracts/work';
import { executionAttachments, peerArtifactAccess, readPeerArtifact } from '../../src/execution/peer-artifacts.js';
import { put } from '../../src/execution/wake.js';
import { applyPendingCollection, readPendingChanges, resolvePendingChange } from '../../src/memory/consume-final.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { deliveryCommands, editor, fixture, host, opened, openedLocal, peer, scope, setExecutionTrust, world } from '../support/remote-route.js';
import { ceo, global, office, repo, studio } from '../support/world.js';

const analyst = { ...world, roleId: 'analyst' };
const denied = { status: 'failed', error: { code: 'ACCESS_DENIED' } };
function applied<T>(receipt: Receipt): T {
  expect(receipt).toMatchObject({ status: 'applied' });
  if (!('result' in receipt)) throw Error('Command failed');
  return receipt.result as T;
}

async function setup(remote = false, explicit = false, workspace = repo) {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'rd-return-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const { caller, assignmentId } = remote ? opened(f) : openedLocal(f);
  f.write(tx => f.configure(tx, analyst, scope, '数据岗', 1));
  function session(role: RoleAddress) {
    const owner = role === ceo ? global : scope;
    const { round, frame } = f.open(role, owner, role === ceo ? office : workspace);
    f.accept(frame);
    return f.write(tx => {
      const issued = issueSessionToken({ ...owner, role, sessionId: round.sessionId, tree: frame.tree,
        occupancyGeneration: round.occupancyGeneration, execution: host });
      tx.apply(issued.changes);
      return sessionCaller(tx.readRow(tokenRef(sessionDigest(issued.secret)))!.value as SessionToken);
    });
  }
  const files = new Map<string, Buffer>();
  const path = (digest: string) => join(root, 'worlds', 'world-' + world.worldId, 'artifacts', 'chunks', 'upload-' + digest, digest);
  const { run, options } = deliveryCommands(f, root, async request => {
    const r = request as { file: { digest: string }; assignmentId: string };
    const bytes = files.get(r.file.digest)!;
    const artifactId = createHash('sha256').update(canonicalJson([scope, r.assignmentId, host, r.file])).digest('hex');
    const asset = { scope, version: { holder: host, artifactId, version: 1, digest: r.file.digest } };
    return { asset, byteLength: bytes.length, contentRef: `chunks/upload-${r.file.digest}/${r.file.digest}` };
  });
  const request = { protocolMajor: 1, target: editor };
  const child = explicit
    ? applied<{ assignment: Assignment }>(await run({ ...request, commandId: 'dispatch', method: 'assignments.dispatch',
      params: { ...scope, messageId: 'child', offeredTo: analyst, workspace, body: '核查', causeId: assignmentId } }, caller)).assignment.assignmentId
    : applied<{ assignmentId: string }>(await run({ ...request, commandId: 'delegate', method: 'assignments.delegate',
      params: { to: analyst.roleId, workspace, task: '复核', prompt: '核查' } }, caller)).assignmentId;
  const worker = session(analyst);
  async function register(name: string) {
    const bytes = Buffer.from(`name,value\n${name},1\n`), digest = createHash('sha256').update(bytes).digest('hex');
    files.set(digest, bytes);
    mkdirSync(dirname(path(digest)), { recursive: true });
    writeFileSync(path(digest), bytes);
    return applied<ScopedArtifactRef>(await run({ protocolMajor: 1, target: analyst, method: 'artifacts.register', commandId: 'register-' + name,
      params: { assignmentId: child, executionFile: { location: { holder: host, rootId: workspace.rootId, relativePath: name + '.csv' }, digest } } }, worker));
  }
  function submit(messageId: string, attachments: ScopedArtifactRef[], id = assignmentId) {
    const data = id === child;
    return run({ protocolMajor: 1, method: 'assignments.deliver', commandId: messageId, target: data ? analyst : editor,
      params: { assignmentId: id, messageId, body: '交付', artifacts: [], attachments } }, data ? worker : caller);
  }
  const one = await register('a'), two = await register('b');
  const first = applied<Delivery>(await submit('one', [one], child));
  const second = applied<Delivery>(await submit('two', [two], child));
  const accept = () => run({ ...request, method: 'assignments.putTodo', commandId: 'accept', expectedVersion: 0,
    params: { assignmentId: child, title: '验收', status: 'accepted', todoId: 'accept:' + second.deliveryId, acceptance: '复算通过' } }, caller);
  return { f, files, run, path, register, submit, first, second, one, two, accept, assignmentId, child, caller, worker, options, session };
}

it.each([[false, false], [true, true], [true, false]])('returns two original CSV versions to their requester (remote %s, explicit cause %s)', async (remote, explicit) => {
  const { f, accept, first, second, one, two, submit, assignmentId, session, files, options } = await setup(remote, explicit);
  applied(await accept());
  if (!explicit) {
    const unexpected = (): never => { throw Error('Unexpected memory source'); };
    const entries = readPendingChanges(f.db).map(change => resolvePendingChange(f.db, change, {
      mail: mailEvidence(f.db, world.worldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected,
    }));
    f.write(tx => applyPendingCollection(f.db, world, tx, entries));
    expect(f.db.prepare("SELECT message_id FROM memory_message_map WHERE message_id IN ('one','two')").all()).toHaveLength(2);
    f.write(tx => { for (const { mail } of [first, second]) tx.completeMail(mail.messageId, mail.conversationId); });
    f.db.exec(`DELETE FROM current_rows WHERE domain IN ('conversations.roundDelivery','conversations.delivery',
      'conversations.message','execution.mailInput')`);
  }
  const returned = applied<Delivery>(await submit('return', [one, two]));
  expect(applied(await submit('return', [one, two]))).toEqual(returned);
  const reader = session(ceo);
  expect(executionAttachments(f.db, world, reader, assignmentId)).toEqual({ attachments: [one, two] });
  for (const asset of [one, two]) {
    const data = await readPeerArtifact(options, world, { asset }, reader, async () => peerArtifactAccess(f.db, world, asset, reader));
    expect(Buffer.from(data.bytesBase64, 'base64')).toEqual(files.get(asset.version.digest));
  }
});

it('denies a cross-workspace return even when the cause names the target assignment', async () => {
  const { one, submit, accept } = await setup(false, true, studio);
  applied(await accept());
  expect(await submit('different-workspace', [one])).toMatchObject(denied);
});

it('rejects the original sender as a relay and invalidates approval on rework', async () => {
  const { f, worker, one, accept, submit, run, child, caller } = await setup();
  applied(await accept());
  const assigned = applied<{ assignment: Assignment }>(f.offer(scope, 'other-task', repo, analyst)).assignment;
  expect(await run({ protocolMajor: 1, method: 'assignments.deliver', commandId: 'different-recipient', target: analyst,
    params: { assignmentId: assigned.assignmentId, messageId: 'resend', body: '交付', artifacts: [], attachments: [one] } }, worker))
    .toMatchObject(denied);
  applied(await run({ protocolMajor: 1, method: 'assignments.returnForRework', commandId: 'rework', target: editor,
    params: { assignmentId: child, messageId: 'revise', body: '重做' } }, caller));
  expect(await submit('stale-approval', [one])).toMatchObject(denied);
});

function hide(f: ReturnType<typeof fixture>, sourceId: string) {
  const author = { ...world, kind: 'role' as const, subjectId: 'author' };
  const collector = { ...author, subjectId: 'collector' };
  f.write(tx => {
    put(tx, { domain: 'conversations.membership', id: 'private' }, { kind: 'blind', collector, members: [author, collector] });
    const result = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'private', replyId: 'blind', body: 'hidden',
      sourceRefs: [{ holder: host, sourceId }] }, author, 'private');
    if ('error' in result) throw result.error;
    tx.apply(result.changes);
  });
}

it('rechecks source visibility and also filters a hidden destination letter', async () => {
  const { f, one, submit, accept, assignmentId, caller } = await setup();
  applied(await accept());
  const returned = applied<Delivery>(await submit('return', [one]));
  expect(executionAttachments(f.db, world, caller, assignmentId)).toEqual({ attachments: [one] });
  hide(f, returned.deliveryId);
  expect(executionAttachments(f.db, world, caller, assignmentId)).toEqual({});
});

it('refuses an unreviewed, missing, forged, unrelated or corrupt original without a partial return', async () => {
  const { f, one, two, submit, accept, register, path, assignmentId, caller } = await setup();
  expect(await submit('unreviewed', [one])).toMatchObject(denied);
  applied(await accept());
  const hidden = await register('undelivered');
  expect(await submit('mixed', [one, hidden])).toMatchObject(denied);
  expect(await submit('forged', [{ ...one, version: { ...one.version, digest: 'b'.repeat(64) } }])).toMatchObject(denied);
  expect(await submit('foreign', [{ ...one, scope: { ...one.scope, worldId: 'other' } }])).toMatchObject(denied);
  const unrelated = applied<{ assignment: Assignment }>(f.offer(scope, 'unrelated', repo)).assignment;
  expect(await submit('wrong', [one], unrelated.assignmentId)).toMatchObject(denied);
  writeFileSync(path(two.version.digest), 'tamper');
  expect(await submit('tamper', [one, two])).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(executionAttachments(f.db, world, caller, assignmentId)).toEqual({});
});

it.each(['local', 'remote', 'hidden'])('rechecks authority before returning the files (%s)', async scenario => {
  const { f, first, one, submit, accept, assignmentId, caller } = await setup(scenario === 'remote');
  applied(await accept());
  const pending = submit('during-read', [one]);
  await Promise.resolve();
  expect(f.db.prepare(`SELECT 1 FROM current_rows WHERE domain='execution.deliveryIntent'
    AND value_json ->> '$.request.commandId'='during-read'`).get()).toBeDefined();
  if (scenario === 'remote') setExecutionTrust(f, peer, false);
  else if (scenario === 'hidden') hide(f, first.deliveryId);
  else f.write(tx => tx.apply(revokeSessionTokens(tx, [caller.session.tokenDigest])));
  expect(await pending).toMatchObject(denied);
  expect(f.db.prepare("SELECT 1 FROM current_rows WHERE domain='assignments.delivery' AND value_json->>'$.assignmentId'=?").get(assignmentId)).toBeUndefined();
});
