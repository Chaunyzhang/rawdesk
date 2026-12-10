import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { messageAttachments } from '@rawdesk/artifact-store/attachments';
import { execute } from '@rawdesk/command-runtime/execute';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { registerSessionToken, revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { ConversationEntry, MessageAttachment } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { attachmentRef, locateMessageAttachment, uploadAttachmentCommand } from '../../../src/execution/message-attachments.js';
import { interventionMailHandler } from '../../../src/execution/intervene.js';
import { artifactLeaseCommits, peerArtifactAccess, readPeerArtifact, safeName } from '../../../src/execution/peer-artifacts.js';
import { mailHandlers } from '../../../src/server.js';
import { business, editor, fixture, host, owner, studio, world } from '../../stage-2/task-4/fixture.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300 * 1024, 7)]);
const role: AuthenticatedCaller = { source: host, subjectId: editor.roleId, principal: 'role', sourceGeneration: 1 };
const ownerView = { author: { ...world, kind: 'owner' as const, subjectId: 'owner' }, trustedOwner: true };

function setup() {
  const instanceRoot = mkdtempSync(join(tmpdir(), 'rd attach '));
  roots.push(instanceRoot);
  const f = fixture();
  const store = messageAttachments(join(instanceRoot, 'worlds', 'world-' + encodeURIComponent(world.worldId)));
  const upload = uploadAttachmentCommand(store, f.writer);
  const send = interventionMailHandler(mailHandlers(world)('conversation.send'));
  let n = 0;
  async function put(bytes: Buffer, name = 'shot.png', mediaType = 'image/png', caller: AuthenticatedCaller = owner) {
    let last: unknown;
    for (let offset = 0; offset === 0 || offset < bytes.length; offset += 256 * 1024) {
      last = await upload({ commandId: 'upload/' + ++n, protocolMajor: 1, method: 'artifacts.upload', target: world,
        params: { uploadId: 'u/' + name, name, mediaType, byteLength: bytes.length, digest: sha(bytes), offset,
          bytesBase64: bytes.subarray(offset, offset + 256 * 1024).toString('base64') } }, caller);
    }
    return last as { status: string; result: { received: number; attachment?: MessageAttachment } };
  }
  function message(messageId: string, attachments: unknown[], caller: AuthenticatedCaller = owner) {
    return execute(f.writer, { commandId: 'send/' + messageId, protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...business('a'), conversationId: 'desk/editor', recipients: [editor], mentions: [editor], messageId,
        body: '看这张图', workspace: studio, attachments } }, caller, send) as { status: string; error?: { location?: string } };
  }
  return { f, instanceRoot, put, message };
}

it('keeps an owner upload once by content, returns a world-scoped attachment and never saves the bytes in receipts', async () => {
  const { f, instanceRoot, put } = setup();
  const done = await put(png);
  expect(done).toMatchObject({ status: 'applied', result: { received: png.length } });
  const { attachment } = done.result;
  expect(attachment).toEqual({ name: 'shot.png', mediaType: 'image/png', byteLength: png.length, asset: {
    scope: { scope: 'world', worldId: world.worldId },
    version: { holder: host, artifactId: 'attachment/' + sha(png), version: 1, digest: sha(png) } } });
  const kept = join(instanceRoot, 'worlds', 'world-studio', 'artifacts', 'attachments', sha(png));
  expect(readFileSync(kept).equals(png)).toBe(true);
  expect(f.db.prepare("SELECT value_json FROM current_rows WHERE domain='artifacts.attachment'").all().map(r => JSON.parse(String(r.value_json))))
    .toEqual([{ digest: sha(png), byteLength: png.length, mediaTypes: ['image/png'], messages: [] }]);
  const receipts = f.db.prepare("SELECT request_json FROM command_receipts WHERE command_id LIKE 'upload/%'").all();
  expect(receipts).toHaveLength(2);
  for (const r of receipts) expect(JSON.parse(String(r.request_json)).params).not.toHaveProperty('bytesBase64');
  // Uploading the same content again finds it kept; a role may not upload.
  expect((await put(png, 'again.png')).result.attachment?.asset).toEqual(attachment!.asset);
  await expect(put(png, 'role.png', 'image/png', role)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
});

it('binds an owner attachment to the message scope, hands it to the round and keeps it in the chat after the letter is gone', async () => {
  const { f, put, message } = setup();
  const { attachment } = (await put(png)).result;
  expect(message('with-shot', [attachment]).status).toBe('received');
  const bound = { ...attachment!, asset: { ...attachment!.asset, scope: business('a') } };
  expect(f.db.prepare("SELECT value_json FROM current_rows WHERE domain='artifacts.attachment'").get()?.value_json)
    .toBe(JSON.stringify({ digest: sha(png), byteLength: png.length, mediaTypes: ['image/png'],
      messages: [{ messageId: 'with-shot', scope: business('a'), name: 'shot.png' }] }));

  const opened = f.open(editor, business('a'), studio);
  expect(opened.frame.inputs[0]).toMatchObject({ messageId: 'with-shot', body: '看这张图', attachments: [bound] });
  const chat = () => readGroupMailbox(f.db, ownerView, { role: editor, conversationId: 'desk/editor' }).entries
    .find((e: ConversationEntry) => e.kind === 'message' && e.value.messageId === 'with-shot');
  expect(chat()).toMatchObject({ mailState: 'inFlight', value: { attachments: [bound] } });
  f.accept(opened.frame);
  f.finish(opened.frame);
});

it('refuses attachments from roles, unbound sends, peer sends, unverified mediaTypes, and unknown uploads', async () => {
  const { f, put, message } = setup();
  const { attachment } = (await put(png)).result;
  const forged = { ...attachment!, asset: { ...attachment!.asset, version: { ...attachment!.asset.version, digest: 'b'.repeat(64), artifactId: 'attachment/' + 'b'.repeat(64) } } };
  const elsewhere = { ...attachment!, asset: { ...attachment!.asset, version: { ...attachment!.asset.version, holder: { deviceId: 'pc', instanceId: 'other' } } } };
  const resized = { ...attachment!, byteLength: 1 };
  const swappedType = { ...attachment!, mediaType: 'image/jpeg' };
  for (const [bad, index] of [[forged, 0], [elsewhere, 0], [resized, 1], [swappedType, 0]] as const) {
    const receipt = message('bad-' + index + bad.byteLength + bad.mediaType, index ? [attachment, bad] : [bad]);
    expect(receipt).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.attachments.' + index } });
  }
  expect(message('from-role', [attachment], role)).toMatchObject({ status: 'failed', error: { location: 'params.attachments' } });

  // Direct sendMessage calls always reject params.attachments (even empty); only MailContext.attachments carries bound attachments.
  for (const raw of [[attachment!], []]) {
    expect(() => sendMessage({ commandId: 'direct-unbound', protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...business('a'), conversationId: 'desk/editor', recipients: [editor], messageId: 'unbound',
        body: 'hi', workspace: studio, attachments: raw } },
      { workspace: studio, sender: { ...world, kind: 'owner', subjectId: 'owner' },
        hasRole: () => true, closed: () => false, commitSequence: 1 })).toThrow(expect.objectContaining({
      code: 'INVALID_ARGUMENT', location: 'params.attachments',
    }));
  }

  // Cross-world peer send rejects message.attachments (whether populated or empty) with INVALID_ARGUMENT.
  const peerSend = peerSendHandler({ route: () => undefined } as never);
  for (const att of [[attachment!], []]) {
    const peerReceipt = execute(f.writer, {
      commandId: 'peer-with-attach-' + att.length, protocolMajor: 1, method: 'conversation.send', target: world,
      params: { destination: { deviceId: 'pc', instanceId: 'other', worldId: 'remote' },
        message: { conversationId: 'desk/editor', messageId: 'pm', body: 'hi', recipients: [editor], workspace: studio, attachments: att } },
    } as never, role, peerSend);
    expect(peerReceipt).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.message.attachments' } });
  }

  // Content uploaded under multiple valid non-conflicting mediaTypes allows only those declared types.
  const plain = Buffer.from('notes in text');
  const firstUpload = await put(plain, 'notes.txt', 'text/plain');
  expect(firstUpload.result.attachment).toBeDefined();
  expect(message('spoof-plain-to-png', [{ ...firstUpload.result.attachment!, mediaType: 'image/png' }]))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.attachments.0' } });
  await put(plain, 'notes.md', 'text/markdown');
  expect(message('valid-md', [{ ...firstUpload.result.attachment!, mediaType: 'text/markdown' }]).status).toBe('received');
  expect(message('unregistered-pdf', [{ ...firstUpload.result.attachment!, mediaType: 'application/pdf' }]))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.attachments.0' } });
});

it('lets the owner and visible recipient read in scope as leases/<leaseId>/<safeName>, denies other nodes and revoked sessions', async () => {
  const { f, instanceRoot, put, message } = setup();
  const { attachment } = (await put(png, '../CON:shot.png')).result;
  message('with-shot', [attachment]);
  const bound = { ...attachment!.asset, scope: business('a') };
  const file = { contentRef: 'attachments/' + sha(png), byteLength: png.length, peers: [], name: '../CON:shot.png' };
  expect(peerArtifactAccess(f.db, world, bound, owner)).toEqual(file);
  // Still world-scoped (never sent in that scope): nobody reads it.
  expect(() => peerArtifactAccess(f.db, world, attachment!.asset, owner)).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  const session = (scope: 'world' | 'node', scopeId?: string) => ({ scope, ...(scopeId && { scopeId }) }) as SessionToken;
  f.write(tx => {
    expect(locateMessageAttachment(tx, bound, session('node', 'a'), () => true)).toEqual(file);
    expect(locateMessageAttachment(tx, bound, session('world'), () => true)).toEqual(file);
    for (const [s, seen] of [[session('node', 'b'), true], [session('node', 'a'), false]] as const) {
      expect(() => locateMessageAttachment(tx, bound, s, () => seen)).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    }
    // Other assets are left to the existing rules.
    expect(locateMessageAttachment(tx, { ...bound, version: { ...bound.version, artifactId: 'delivery/1' } }, undefined, () => true)).toBeUndefined();
    expect(tx.readRow(attachmentRef(sha(png)))).toBeDefined();
  });
  const options = { endpoint: { instanceRoot }, instance: host } as never;
  const first = await readPeerArtifact(options, world, { asset: bound, length: 1024 * 1024 }, owner, async () => file);
  expect(first).toMatchObject({ offset: 0, nextOffset: 64 * 1024, byteLength: png.length, complete: false });
  expect(Buffer.from(first.bytesBase64, 'base64').equals(png.subarray(0, 64 * 1024))).toBe(true);
  const path = await readPeerArtifact(options, world, { asset: bound, mode: 'path' }, owner, async () => file);
  expect(path.pathUnavailableReason).toBe('noVendorSession');
  expect(statSync(join(instanceRoot, 'worlds', 'world-studio', 'artifacts', file.contentRef)).size).toBe(png.length);

  // Real role sessions via peerArtifactAccess + readPeerArtifact(mode: 'path') + revocation:
  const issue = (targetRole: typeof editor, scope: ReturnType<typeof business>, sessionId: string, tokenDigest: string) => {
    const changes = registerSessionToken({
      ...scope, role: targetRole, execution: host, occupancyGeneration: 1, sessionId,
      tree: { launchId: 'launch-' + sessionId, treeId: 'tree-' + sessionId, treeGeneration: 1 },
    }, tokenDigest);
    f.write(tx => tx.apply(changes));
    return changes.rows![0]!.next.value as SessionToken;
  };
  const editorToken = issue(editor, business('a'), 's-editor', '1'.repeat(64));
  const editorOtherNodeToken = issue(editor, business('b'), 's-other-node', '2'.repeat(64));
  const outsiderRole = { ...world, roleId: 'outsider' };
  const outsiderOtherNodeToken = issue(outsiderRole, business('b'), 's-outsider-b', '3'.repeat(64));
  const editorCaller = sessionCaller(editorToken);
  const otherNodeCaller = sessionCaller(editorOtherNodeToken);
  const outsiderOtherNodeCaller = sessionCaller(outsiderOtherNodeToken);

  // Visible recipient role session can read metadata & acquire a path lease; another node/business role or mismatched scope is denied.
  expect(peerArtifactAccess(f.db, world, bound, editorCaller)).toEqual(file);
  expect(() => peerArtifactAccess(f.db, world, bound, otherNodeCaller))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  expect(() => peerArtifactAccess(f.db, world, bound, outsiderOtherNodeCaller))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  expect(() => peerArtifactAccess(f.db, world, { ...bound, scope: business('b') }, editorCaller))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));

  const leased = await readPeerArtifact(options, world, { asset: bound, mode: 'path' }, editorCaller,
    async () => peerArtifactAccess(f.db, world, bound, editorCaller));
  const leaseRoot = join(instanceRoot, 'worlds', 'world-studio', 'artifacts', 'leases', leased.readOnlyCopy!.leaseId);
  const expectedCopy = join(leaseRoot, '__CON_shot.png');
  expect(leased.readOnlyCopy).toMatchObject({ leaseId: expect.any(String), path: expectedCopy, expiresAtMs: expect.any(Number) });
  expect(statSync(expectedCopy).size).toBe(png.length);
  expect(statSync(expectedCopy).mode & 0o777).toBe(0o400);

  // Windows reserved/disallowed filename rules on engine safeName:
  expect(safeName('a:b*c?d"e<f>g|h.png')).toBe('a_b_c_d_e_f_g_h.png');
  expect(safeName('trail.txt.. ')).toBe('trail.txt');
  expect(safeName('CON')).toBe('_CON');
  expect(safeName('nul.png')).toBe('_nul.png');
  expect(safeName('Com1.tar.gz')).toBe('_Com1.tar.gz');
  expect(safeName('lpt9')).toBe('_lpt9');
  expect(safeName('COM0.txt')).toBe('COM0.txt');
  expect(safeName('   ')).toBe('attachment');

  // Revoking the role session token immediately removes leases/<leaseId>/<safeName> and denies further reads.
  const leaseWriter = artifactLeaseCommits(f.writer, options, world, () => {});
  leaseWriter.commit({ commandId: 'revoke-editor', protocolMajor: 1, method: 'occupancy.close', target: editor, params: {} }, owner, tx => {
    tx.apply(revokeSessionTokens(tx, [editorToken.tokenDigest]));
    return { commandId: 'revoke-editor', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  expect(existsSync(expectedCopy)).toBe(false);
  expect(existsSync(leaseRoot)).toBe(false);
  expect(existsSync(leaseRoot + '.json')).toBe(false);
  expect(() => peerArtifactAccess(f.db, world, bound, editorCaller))
    .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
});
