import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { CompanyAddress, ConversationSnapshot, Message, MessageAuthor, Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, peerParamsDigest, type AuthenticatedMailLink, type PeerMailAcknowledgement, type PeerMailEnvelope,
  type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { ChunkManifest, Delivery, RemoteAssignmentRef } from '@rawdesk/contracts/work';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { sameCompany } from '@rawdesk/conversations/members';
import type { PeerMailServices } from '../../../src/assignment-commands.js';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '../../../src/ports.js';

const engine = createRequire(new URL('../../../../../apps/engine/package.json', import.meta.url));
const { openCompanyDatabase } = engine('@rawdesk/sqlite-store/company-db') as {
  openCompanyDatabase(options: { path: string; company: CompanyAddress; testSkipFullfsync: true }): DatabaseSync;
};
const { companyTransactions } = engine('@rawdesk/sqlite-store/writer') as { companyTransactions(db: DatabaseSync, company: CompanyAddress): TransactionPort };
const { readGroupMailbox } = engine('@rawdesk/sqlite-store/group-read') as {
  readGroupMailbox(db: DatabaseSync, viewer: { author: MessageAuthor }, query: { role: RoleAddress; afterSequence: number }): ConversationSnapshot<'wire'>;
};
const { execute } = engine('@rawdesk/command-runtime/execute') as typeof import('../../../src/execute.js');
const { assignmentHandlers, peerSendHandler } = engine('@rawdesk/command-runtime/assignment-commands') as typeof import('../../../src/assignment-commands.js');
type Commit = <T>(method: string, run: (tx: WriteTransaction) => T) => T;
const { companyCommit } = engine('./target/src/runtime/writer-commands.js') as {
  companyCommit(writer: TransactionPort, company: CompanyAddress, caller: AuthenticatedCaller): Commit;
};
const { companyPeerMail } = engine('./target/src/execution/peer-receive.js') as {
  companyPeerMail(db: DatabaseSync, company: CompanyAddress, writer: TransactionPort, commit: Commit): {
    index: PeerMailServices['index'];
    prepare(link: AuthenticatedMailLink, id: string): PeerMailEnvelope<'wire'> | undefined;
    cancel(id: string): string;
    lookup(link: AuthenticatedMailLink, mail: PeerMailRecord): PeerMailAcknowledgement | undefined;
    receive(link: AuthenticatedMailLink, envelope: PeerMailEnvelope<'wire'>): Promise<PeerMailAcknowledgement>;
    acknowledge(link: AuthenticatedMailLink, ack: PeerMailAcknowledgement): Promise<void>;
  };
};

const A = { deviceId: 'mac-a', instanceId: 'instance-a', companyId: 'company-a' };
const B = { deviceId: 'mac-b', instanceId: 'instance-b', companyId: 'company-b' };
const a = { ...A, roleId: 'editor' }, b = { ...B, roleId: 'editor' };
const observer = { ...B, roleId: 'reader' };
const ab = { source: A, target: B, sourceGeneration: 4, connectionGeneration: 1 };
const ba = { source: B, target: A, sourceGeneration: 2, connectionGeneration: 1 };
const manifest: ChunkManifest = { uploadId: 'upload', byteLength: 0, chunks: [], asset: {
  scope: { scope: 'company', companyId: A.companyId },
  version: { artifactId: 'brief', version: 1, holder: { deviceId: A.deviceId, instanceId: A.instanceId },
    digest: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' } } };

function rows<T>(db: DatabaseSync, domain: string): T[] {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence').all(domain)
    .map(r => JSON.parse(String(r.value_json)) as T);
}

function open(root: string, link: AuthenticatedMailLink) {
  const company = link.source;
  const path = join(root, company.instanceId);
  mkdirSync(path, { recursive: true });
  const db = openCompanyDatabase({ path: join(path, 'company.sqlite'), company, testSkipFullfsync: true });
  const writer = companyTransactions(db, company);
  const workspace = { ownerDeviceId: company.deviceId, rootId: 'office', relativePath: '.' };
  const actor: AuthenticatedCaller = { source: { deviceId: company.deviceId, instanceId: company.instanceId },
    principal: 'role', subjectId: 'editor', sourceGeneration: 1 };
  const commit = companyCommit(writer, company, actor);
  const mailbox = companyPeerMail(db, company, writer, commit);
  const peerMail: PeerMailServices = { index: mailbox.index,
    route: (tx, destination) => sameCompany(tx.company, link.source) && sameCompany(destination, link.target) ? link : undefined,
    manifest: (tx, _caller, asset) => sameCompany(tx.company, A) && asset.version.digest === manifest.asset.version.digest ? manifest : undefined };
  const handlers = { ...assignmentHandlers({ peerMail,
    settingsFor: () => { throw Error('unexpected placement'); }, artifacts: { registered: () => undefined },
    sessions: { revoke: () => { throw Error('unexpected revocation'); } } }), 'conversation.send': peerSendHandler(peerMail) };
  if (!rows(db, 'organization.company').length) {
    const put = (domain: string, id: string, value: Record<string, unknown>) => ({ ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } });
    commit('fixture.organization', tx => tx.apply({ rows: [
      put('organization.company', company.companyId, { office: workspace, businessId: 'work', roleIds: ['editor', 'reader'] }),
      put('organization.business', 'work', { workspace }),
      ...['editor', 'reader'].flatMap(id => [put('organization.role', id, { displayName: id, businessId: 'work', scope: 'business' }),
        put('occupancy.current', id, { occupancyGeneration: 1, sessionId: 'session-' + id })]),
    ] }));
  }
  function call(method: 'assignments.dispatch' | 'assignments.deliver' | 'conversation.send', commandId: string,
    params: Record<string, unknown>, role: RoleAddress = { ...company, roleId: 'editor' }) {
    const command: WireCommandEnvelope = { protocolMajor: 1, method, commandId, params, target: method === 'conversation.send' ? company : role };
    return execute(writer, command, { ...actor, subjectId: role.roleId }, handlers[method]);
  }
  return { db, mailbox, workspace, call };
}

function result<T>(receipt: Receipt) {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result as T;
}

it('commits the offline return locally, then files it once at the original role across a lost acknowledgement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-7-'));
  let first: ReturnType<typeof open> | undefined, second: ReturnType<typeof open> | undefined;
  try {
    first = open(root, ab);
    second = open(root, ba);
    const dispatch = { conversationId: 'project', messageId: 'brief', body: '修改原稿', offeredTo: b, workspace: first.workspace };
    expect(first.call('assignments.dispatch', 'local-only', dispatch)).toMatchObject({ error: { location: 'params.offeredTo' } });
    const sent = first.call('assignments.dispatch', 'assign', { dispatch, attachments: [manifest.asset] });
    expect(sent.status).toBe('received');
    const { remoteOriginal: original } = result<{ remoteOriginal: RemoteAssignmentRef }>(sent);
    expect(original).toMatchObject({ origin: { role: a, messageId: 'brief', conversationId: 'project' }, assignee: b,
      ownershipVersion: 1, participants: [a, b] });
    const intent = rows<PeerMailRecord>(first.db, 'devices.peerOutbox')[0]!;
    const letter = first.mailbox.prepare(ab, peerOutboxKey(intent))!;
    const ack = await second.mailbox.receive(ab, letter);
    expect(ack).toMatchObject({ confirmedThrough: 1, gaps: [], attachments: [{ asset: manifest.asset, state: 'pending' }],
      roles: [{ recipient: b, status: 'pending' }] });
    await first.mailbox.acknowledge(ab, ack);
    expect(rows(second.db, 'assignments.assignment')).toEqual([]);
    expect(rows(second.db, 'assignments.peerOriginal')).toMatchObject([{ original }]);
    expect(rows(second.db, 'artifacts.version')).toEqual([]);
    first.db.close();
    first = undefined;

    const delivery = { assignmentId: original.assignmentId, messageId: 'done', body: '改好的正文', artifacts: [],
      reported: { tests: [{ command: 'proofread', result: 'passed' }] } };
    expect(second.call('assignments.deliver', 'wrong-worker', { original, delivery }, observer)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(second.call('assignments.deliver', 'wrong-version', { original: { ...original, ownershipVersion: 2 }, delivery }))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    const filed = second.call('assignments.deliver', 'return', { original, delivery });
    const mail = result<PeerMailRecord>(filed);
    expect(filed).toMatchObject({ status: 'received' });
    expect(mail.targetCommitSequence).toBeUndefined();
    expect(rows(second.db, 'assignments.peerDelivery')).toMatchObject([{ delivery: { assignmentId: original.assignmentId } }]);
    expect(second.call('assignments.deliver', 'return', { original, delivery })).toEqual(filed);
    second.db.close();
    second = open(root, ba);
    first = open(root, ab);
    const id = peerOutboxKey(mail);
    const returned = second.mailbox.prepare(ba, id)!;
    const stale = { ...returned.content, original: { ...original, ownershipVersion: 2 } };
    await expect(first.mailbox.receive(ba, { ...returned, content: stale, mail: { ...mail, paramsDigest: peerParamsDigest(stale) } }))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    expect(rows(first.db, 'assignments.delivery')).toEqual([]);
    const received = await first.mailbox.receive(ba, returned);
    expect(rows<PeerMailRecord>(second.db, 'devices.peerOutbox')[0]?.targetCommitSequence).toBeUndefined();
    const reconnected = { ...ba, connectionGeneration: 2 };
    await expect(first.mailbox.receive(reconnected, returned)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    const again = await first.mailbox.receive(reconnected, second.mailbox.prepare(reconnected, id)!);
    expect(again).toEqual({ ...received, connectionGeneration: 2 });
    await second.mailbox.acknowledge(reconnected, again);
    await second.mailbox.acknowledge(reconnected, again);
    const [record] = rows<Delivery>(first.db, 'assignments.delivery');
    expect(record).toMatchObject({ assignmentId: original.assignmentId, initiator: { subjectId: b.roleId },
      sender: { role: b }, mail: { role: a, conversationId: 'project', messageId: 'done' }, reported: delivery.reported });
    expect(rows(first.db, 'assignments.delivery')).toHaveLength(1);
    const originalMailbox = readGroupMailbox(first.db, { author: { ...A, kind: 'role', subjectId: a.roleId } }, { role: a, afterSequence: 0 });
    expect(originalMailbox.messages.map(m => m.body)).toEqual(['修改原稿', '改好的正文']);
    expect(originalMailbox.deliveries).toMatchObject([{ messageId: 'done', recipient: a, status: 'pending' }]);
    expect(rows(first.db, 'wakeups.mail')).toMatchObject([{ recipient: a, messageId: 'done' }]);
    expect(rows(first.db, 'conversations.roundDelivery')).toHaveLength(1);
    expect(rows(second.db, 'devices.peerOutbox')).toEqual([again.mail]);
    expect(second.mailbox.prepare(reconnected, id)).toBeUndefined();
  } finally { first?.db.close(); second?.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('keeps holes, member copies and wakeups independent for 1/3/3/2 and two sources with the same IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-7-'));
  let first: ReturnType<typeof open> | undefined, second: ReturnType<typeof open> | undefined;
  try {
    first = open(root, ab);
    second = open(root, ba);
    const sender = first, receiver = second;
    function send(seq: number) {
      const receipt = sender.call('conversation.send', 'send-' + seq, { destination: B,
        message: { conversationId: 'group', messageId: 'm' + seq, recipients: [b, observer], mentions: [b],
          body: '稿件 ' + seq, workspace: sender.workspace } });
      const mail = result<PeerMailRecord>(receipt);
      expect(mail.sourceSequence).toBe(seq);
      return sender.mailbox.prepare(ab, peerOutboxKey(mail))!;
    }
    const one = send(1), two = send(2), three = send(3);
    const acks = [];
    for (const env of [one, three, three, two]) {
      const ack = await receiver.mailbox.receive(ab, env);
      acks.push(ack);
      await sender.mailbox.acknowledge(ab, ack);
    }
    expect(acks.map(({ confirmedThrough, gaps }) => [confirmedThrough, gaps])).toEqual([
      [1, []], [1, [{ first: 2, last: 2 }]], [1, [{ first: 2, last: 2 }]], [3, []],
    ]);
    expect(acks[1]!.mail).toEqual(acks[2]!.mail);
    expect(sender.db.prepare("SELECT confirmed_through FROM peer_mail_watermarks WHERE domain='devices.peerOutbox'").get())
      .toEqual({ confirmed_through: 3 });
    const changed = { ...three.content, message: { ...three.content.message, body: '改参' } };
    await expect(receiver.mailbox.receive(ab, { ...three, content: changed, mail: { ...three.mail, paramsDigest: peerParamsDigest(changed) } }))
      .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    // A second authenticated origin reuses both command and message IDs, and even the device ID.
    const other = { ...A, instanceId: 'other-instance', companyId: 'other-company' };
    const otherLink = { ...ab, source: other };
    const content = { ...one.content, message: { ...one.content.message, companyId: other.companyId,
      sender: { ...one.content.message.sender, ...other }, body: '独立来稿' } };
    const independent = { ...one, mail: { ...one.mail, source: other, paramsDigest: peerParamsDigest(content) }, content };
    await expect(receiver.mailbox.receive(ab, independent)).rejects.toMatchObject({ code: 'PEER_IDENTITY_MISMATCH' });
    const foreignAck = await receiver.mailbox.receive(otherLink, independent);
    expect(foreignAck.confirmedThrough).toBe(1);
    expect(await receiver.mailbox.receive(otherLink, independent)).toEqual(foreignAck);
    const visible = rows<Message<'wire'>>(receiver.db, 'conversations.message');
    expect(visible.map(m => m.body)).toEqual(['稿件 1', '稿件 3', '稿件 2', '独立来稿']);
    expect(new Set(visible.map(m => m.messageId)).size).toBe(4);
    expect(rows(receiver.db, 'conversations.delivery')).toHaveLength(8);
    expect(receiver.db.prepare("SELECT id,version FROM current_rows WHERE domain='wakeups.mail'").all()).toEqual([{ id: b.roleId, version: 4 }]);
    expect(rows(receiver.db, 'conversations.roundDelivery')).toHaveLength(4);
    expect(getValidator('#/definitions/PeerMailAcknowledgement')(foreignAck)).toBe(true);
    const queued = result<PeerMailRecord>(sender.call('conversation.send', 'cancel', { destination: B,
      message: { messageId: 'never-sent', conversationId: 'group', body: '撤回', recipients: [b], workspace: sender.workspace } }));
    expect(sender.mailbox.cancel(peerOutboxKey(queued))).toBe('cancelled');
    expect(sender.mailbox.prepare(ab, peerOutboxKey(queued))).toBeUndefined();
    const inFlight = send(5);
    const id = peerOutboxKey(inFlight.mail);
    expect(sender.mailbox.cancel(id)).toBe('needsReconciliation');
    expect(sender.mailbox.prepare(ab, id)).toBeUndefined();
    expect(receiver.mailbox.lookup(ab, inFlight.mail)).toBeUndefined();
    expect(rows(receiver.db, 'conversations.message')).toHaveLength(4);
    await receiver.mailbox.receive(ab, inFlight);
    const confirmed = receiver.mailbox.lookup(ab, inFlight.mail)!;
    expect(confirmed).toMatchObject({ confirmedThrough: 3, gaps: [{ first: 4, last: 4 }] });
    await sender.mailbox.acknowledge(ab, confirmed);
    expect(sender.mailbox.cancel(id)).toBe('confirmed');
  } finally { first?.db.close(); second?.db.close(); rmSync(root, { recursive: true, force: true }); }
});
