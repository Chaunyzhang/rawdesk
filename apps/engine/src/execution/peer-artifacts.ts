import { executionFileRef, type ExecutionFile } from './peer-delivery.js';
import { locateMessageAttachment } from './message-attachments.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, constants, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, open } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { ChunkSendError, sendMissingChunks, type ChunkChannel } from '@rawdesk/artifact-store/chunk-client';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import { registered } from '@rawdesk/artifact-store/delivery';
import { workScope, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { PeerSentLetter } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { isLocalOwner } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson, readExecutionScope, type WorldAddress, type ExecutionScope, type InstanceAddress, type Message,
  type Receipt, type RoleAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerCommandKey, sameWorld, sameInstance, type ChunkProgress, type ChunkTransferRef, type DeviceObservation,
  type PeerAttachmentEvidence, type PeerHello, type PeerMailRecord } from '@rawdesk/contracts/devices';
import { getValidator as deviceValidator } from '@rawdesk/contracts/devices/validate';
import type { ArtifactVersionRef, Assignment, ChunkManifest, ChunkRef, Delivery, PeerArtifactChunk,
  ReadPeerArtifactParams, ScopedArtifactRef, SessionToken } from '@rawdesk/contracts/work';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { hasRole } from '@rawdesk/organization/workers';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import type { Start } from '../runtime/writer-config.js';
import { worldCommit, type WriterState } from '../runtime/writer-commands.js';
import { broker, BrokerNotConnected } from './broker.js';
import type { PeerMailTransport } from './peer-mail.js';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const validAsset = workValidator('#/definitions/ScopedArtifactRef');
const validManifest = workValidator('#/definitions/ChunkManifest');
const validHello = deviceValidator('#/definitions/PeerHello');
const validTransfer = deviceValidator('#/definitions/ChunkTransferRef');
type Reader = Pick<TransactionReader, 'world' | 'readRow'>;
type Letter = { messageId: string; attachments: PeerAttachmentEvidence[]; manifests: ChunkManifest[] };
type FileRef = { contentRef: string; byteLength: number; peers: InstanceAddress[] };
type Received = { asset: ScopedArtifactRef; contentRef: string; byteLength: number; letters: string[] };
type Lease = { expiresAtMs: number; token: string; peers: InstanceAddress[] };
function denied(): never { throw localFailure('ACCESS_DENIED'); }
function transferConflict(): never {
  throw { error: { ...localFailure('WRITE_CONFLICT').error, location: 'transfer', retry: 'reconcileFirst' } };
}
function invalid(): never { throw localFailure('INVALID_ARGUMENT'); }
function value<T>(reader: Reader, domain: string, id: string) { return reader.readRow({ domain, id })?.value as T | undefined; }
function assetRoot(options: Start, world: WorldAddress) {
  return join(options.endpoint.instanceRoot, 'worlds', 'world-' + encodeURIComponent(world.worldId), 'artifacts');
}
function rows(db: DatabaseSync, world: WorldAddress): Reader {
  const get = db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  return { world, readRow({ domain, id }) {
    const r = get.get(domain, id);
    return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
  } };
}
function currentSession(tx: Reader, caller: AuthenticatedCaller) {
  if (isLocalOwner(caller, tx.world)) return;
  const token = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
  if (caller.principal !== 'role' || !token || caller.subjectId !== token.role.roleId || !sameWorld(token.role, tx.world) ||
      token.revoked || token.occupancyGeneration !== caller.sourceGeneration || !sameInstance(token.execution, caller.source) ||
      !equal(token, value(tx, 'session.token', token.tokenDigest))) denied();
  if (!sameInstance(token.execution, tx.world)) {
    const execution = readWorldTrust(tx, token.execution);
    if (!execution?.paired || execution.peer.mode !== 'executor' || checkPeerIdentity(execution.peer, execution.peer, tx.world)) denied();
  }
  return token;
}
function paired(tx: Reader, address: WorldAddress) {
  const record = readWorldTrust(tx, address);
  return record?.paired && record.peer.mode === 'world' && record.peer.worldId === address.worldId &&
    sameInstance(record.peer.address, address);
}
function holderPaired(tx: Reader, asset: ScopedArtifactRef) {
  const holder = { ...asset.version.holder, worldId: asset.scope.worldId };
  return sameWorld(tx.world, holder) || paired(tx, holder);
}
function visible(db: DatabaseSync, world: WorldAddress, caller: AuthenticatedCaller) {
  return openRoleActivityRead(db, { world }, { author: { ...world, kind: caller.principal, subjectId: caller.subjectId },
    trustedOwner: isLocalOwner(caller, world) });
}
function messageScope(db: DatabaseSync, tx: Reader, messageId: string): { scope: ExecutionScope['scope']; scopeId?: string } | undefined {
  const message = value<Message>(tx, 'conversations.message', messageId);
  if (message) return { scope: message.scope, ...(message.scopeId !== undefined && { scopeId: message.scopeId }) };
  const mapped = db.prepare('SELECT scope, scope_id FROM memory_message_map WHERE message_id=?').get(messageId) as
    { scope?: unknown; scope_id?: unknown } | undefined;
  if (mapped) {
    return {
      scope: String(mapped.scope) as ExecutionScope['scope'],
      ...(typeof mapped.scope_id === 'string' && { scopeId: mapped.scope_id }),
    };
  }
  const pending = db.prepare(`SELECT scope, scope_id FROM memory_pending_sources
    WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`).get(messageId) as
    { scope?: unknown; scope_id?: unknown } | undefined;
  if (pending) {
    return {
      scope: String(pending.scope) as ExecutionScope['scope'],
      ...(typeof pending.scope_id === 'string' && { scopeId: pending.scope_id }),
    };
  }
}
function permitsLetter(db: DatabaseSync, tx: Reader, caller: AuthenticatedCaller, letter: Letter) {
  const session = currentSession(tx, caller);
  const scope = messageScope(db, tx, letter.messageId);
  return scope && (!session || session.scope === 'world' || (scope.scope === 'node' && session.scopeId === scope.scopeId)) &&
    visible(db, tx.world, caller).mailIsVisible(letter.messageId);
}
function receivedKey(asset: ScopedArtifactRef) {
  const { holder, artifactId, version } = asset.version;
  return { domain: 'artifacts.peerVersion', id: canonicalJson([holder, asset.scope.worldId, artifactId, version]) };
}
function locate(db: DatabaseSync, tx: Reader, asset: ScopedArtifactRef, caller: AuthenticatedCaller): FileRef {
  const session = currentSession(tx, caller);
  const version = asset.version;
  let activityView: ReturnType<typeof visible> | undefined;
  const view = () => (activityView ??= visible(db, tx.world, caller));
  if (sameInstance(version.holder, tx.world)) {
    const attached = locateMessageAttachment(tx, asset, session, id => view().mailIsVisible(id));
    if (attached) return attached;
    const received = tx.readRow(executionFileRef(asset))?.value as ExecutionFile | undefined;
    if (received) {
      const a = value<Assignment>(tx, 'assignments.assignment', received.assignmentId);
      if (!a || !equal(received.asset, asset) || !equal(asset.scope, readExecutionScope(tx.world.worldId, a)) ||
          (session && session.scope !== 'world' && (a.scope !== 'node' || session.scopeId !== a.scopeId))) denied();
      const v = view();
      if (!v.canReadId(version.artifactId) || !v.canReadId(a.assignmentId) || !v.mailIsVisible(a.origin.messageId)) denied();
      for (const r of db.prepare("SELECT value_json FROM current_rows WHERE domain='artifacts.deliveryReceipt' AND value_json->>'$.assignmentId'=?").iterate(a.assignmentId)) {
        const link = JSON.parse(String(r.value_json));
        if (!link.attachments?.some((item: ScopedArtifactRef) => equal(item, asset))) continue;
        const delivery = value<Delivery>(tx, 'assignments.delivery', link.deliveryId);
        if (!delivery || !v.canReadId(delivery.deliveryId) || !v.mailIsVisible(delivery.mail.messageId)) denied();
      }
      return { contentRef: received.contentRef, byteLength: received.byteLength, peers: [] };
    }
    const artifact = registered(tx, version);
    if (!artifact) transferConflict();
    const assignment = value<Assignment>(tx, 'assignments.assignment', artifact.assignmentId);
    if (!assignment || !equal(asset.scope, readExecutionScope(tx.world.worldId, assignment)) ||
        (session && session.scope !== 'world' && (assignment.scope !== 'node' || session.scopeId !== assignment.scopeId))) denied();
    const v = view();
    const id = JSON.stringify([version.holder.deviceId, version.holder.instanceId, version.artifactId, version.version]);
    if (!v.canReadId(id) || !v.canReadId(version.artifactId) || !v.canReadId(artifact.assignmentId) ||
        !v.mailIsVisible(assignment.origin.messageId)) denied();
    for (const row of db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.delivery' AND value_json->>'$.assignmentId'=?").iterate(artifact.assignmentId)) {
      const delivery = JSON.parse(String(row.value_json)) as Delivery;
      if (delivery.artifacts.some(ref => equal(ref, version)) &&
          (!v.canReadId(delivery.deliveryId) || !v.mailIsVisible(delivery.mail.messageId))) denied();
    }
    return { contentRef: artifact.contentRef, byteLength: artifact.byteLength, peers: [] };
  }
  if (!holderPaired(tx, asset)) denied();
  const record = tx.readRow(receivedKey(asset))?.value as Received | undefined;
  if (!record) throw localFailure('NOT_FOUND');
  if (!equal(record.asset, asset)) transferConflict();
  for (const id of record.letters) {
    const mail = value<PeerMailRecord>(tx, 'devices.peerInbox', id);
    const letter = value<Letter>(tx, 'devices.peerLetter', id);
    if (mail && paired(tx, mail.source) && letter?.attachments.some(e => e.state === 'ready' && equal(e.asset, asset)) &&
        permitsLetter(db, tx, caller, letter)) {
      return { byteLength: record.byteLength, contentRef: record.contentRef, peers: [version.holder, mail.source] };
    }
  }
  denied();
}
export function peerArtifactAccess(db: DatabaseSync, world: WorldAddress, asset: ScopedArtifactRef, caller: AuthenticatedCaller) {
  return locate(db, rows(db, world), asset, caller);
}
function readableAttachments(db: DatabaseSync, world: WorldAddress, caller: AuthenticatedCaller,
  evidence: PeerAttachmentEvidence[]) {
  const assets: ScopedArtifactRef[] = [];
  const tx = rows(db, world);
  for (const item of evidence) {
    if (item.state !== 'ready' || assets.some(asset => equal(asset, item.asset))) continue;
    try { locate(db, tx, item.asset, caller); assets.push(item.asset); }
    catch (reason) {
      if (!['ACCESS_DENIED', 'NOT_FOUND', 'WRITE_CONFLICT'].includes((reason as { error?: { code: string } }).error?.code ?? '')) throw reason;
    }
  }
  return assets.length ? { attachments: assets } : {};
}
export function executionAttachments(db: DatabaseSync, world: WorldAddress, caller: AuthenticatedCaller, assignmentId: string) {
  const evidence: PeerAttachmentEvidence[] = [];
  for (const row of db.prepare("SELECT value_json FROM current_rows WHERE domain='artifacts.deliveryReceipt' AND value_json->>'$.assignmentId'=?").iterate(assignmentId)) {
    const link = JSON.parse(String(row.value_json));
    for (const asset of link.attachments ?? []) evidence.push({ asset, state: 'ready' });
  }
  return readableAttachments(db, world, caller, evidence);
}

export function assignmentAttachments(db: DatabaseSync, world: WorldAddress, caller: AuthenticatedCaller,
  original: NonNullable<import('@rawdesk/contracts/work').AssignmentView['remoteOriginal']>, incoming: PeerAttachmentEvidence[] = []) {
  const tx = rows(db, world);
  const evidence = paired(tx, original.origin.role) ? [...incoming] : [];
  const view = visible(db, world, caller);
  for (const row of db.prepare(`SELECT l.value_json AS letter, s.value_json AS state FROM current_rows l JOIN current_rows s
    ON s.domain='devices.peerSendState' AND s.id=l.id WHERE l.domain='devices.peerSentLetter'
    AND l.value_json->>'$.original.assignmentId'=?`).iterate(original.assignmentId)) {
    const letter = JSON.parse(String(row.letter)) as PeerSentLetter;
    if (equal(letter.original, original) && paired(tx, letter.mail.target) && view.mailIsVisible(letter.messageId)) {
      evidence.push(...JSON.parse(String(row.state)).attachments ?? []);
    }
  }
  if (!sameWorld(original.origin.role, world) || !paired(tx, original.assignee)) return readableAttachments(db, world, caller, evidence);
  // Returned deliveries have their own local mailbox IDs and attachment receipts.
  for (const row of db.prepare(`SELECT l.value_json FROM current_rows l JOIN current_rows d
    ON d.domain='assignments.delivery' AND d.value_json->>'$.mail.messageId'=l.value_json->>'$.messageId'
    WHERE l.domain='devices.peerLetter' AND d.value_json->>'$.assignmentId'=?`).iterate(original.assignmentId)) {
    const letter = JSON.parse(String(row.value_json)) as Letter;
    if (view.mailIsVisible(letter.messageId)) evidence.push(...letter.attachments);
  }
  return readableAttachments(db, world, caller, evidence);
}

async function readRange(file: string, offset: number, count: number) {
  const fd = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw localFailure('NOT_FOUND');
    throw error;
  });
  try {
    const bytes = Buffer.alloc(count);
    let at = 0;
    while (at < count) {
      const { bytesRead } = await fd.read(bytes, at, count - at, offset + at);
      if (!bytesRead) transferConflict();
      at += bytesRead;
    }
    return bytes;
  } finally { await fd.close(); }
}
function removeTreeAttachmentEntry(path: string) {
  if (!existsSync(path)) return;
  const walk = (entry: string) => {
    let entries: string[] | undefined;
    try { entries = readdirSync(entry); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTDIR') {
        try { chmodSync(entry, 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        return;
      }
      if (code !== 'ENOENT') throw error;
      return;
    }
    try { chmodSync(entry, 0o700); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    for (const child of entries) walk(join(entry, child));
  };
  walk(path);
  rmSync(path, { recursive: true, force: true });
}
function cleanTreeLeases(instanceRoot: string, remove: (tokenDigest: string | undefined, expiresAtMs: number) => boolean) {
  const treesDir = join(instanceRoot, 'trees');
  if (!existsSync(treesDir)) return;
  for (const launchId of readdirSync(treesDir)) {
    const dir = join(treesDir, launchId, 'attachments');
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const lease = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { tokenDigest?: string; expiresAtMs?: number };
        const id = name.slice(0, -5);
        if ((typeof lease.expiresAtMs === 'number' && lease.expiresAtMs <= Date.now()) ||
            remove(lease.tokenDigest, lease.expiresAtMs ?? 0)) {
          removeTreeAttachmentEntry(join(dir, id));
          rmSync(join(dir, name), { force: true });
        }
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
  }
}
function removeLease(dir: string, id: string) {
  const file = join(dir, id);
  try { chmodSync(file, 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  rmSync(file, { force: true }); rmSync(file + '.json', { force: true });
}
function cleanLeases(dir: string, remove: (lease: Lease) => boolean, rearm = false) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const lease = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Lease;
      if (lease.expiresAtMs <= Date.now() || remove(lease)) removeLease(dir, name.slice(0, -5));
      else if (rearm) setTimeout(() => removeLease(dir, name.slice(0, -5)), lease.expiresAtMs - Date.now()).unref();
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
export function artifactLeaseCommits(writer: TransactionPort, options: Start, world: WorldAddress,
  onUnpair: (peer: InstanceAddress) => void): TransactionPort {
  const dir = join(assetRoot(options, world), 'leases');
  return { commit(command, caller, run) {
    const tokens = new Set<string>(), peers = new Map<string, InstanceAddress>(), trees = new Set<string>();
    const result = writer.commit(command, caller, tx => run({ ...tx, apply(changes) {
      tx.apply(changes);
      for (const { ref, next } of changes.rows ?? []) {
        if (ref.domain === 'session.token' && next.value.revoked) {
          tokens.add(ref.id);
          const launchId = (next.value as Partial<SessionToken>).tree?.launchId;
          if (launchId) trees.add(launchId);
        }
        if (ref.domain === 'devices.trust' && next.value.paired === false)
          peers.set(ref.id, (next.value.peer as DeviceObservation['peer']).address);
      }
    } }));
    if ('error' in result) return result;
    for (const peer of peers.values()) onUnpair(peer);
    if (tokens.size || peers.size) cleanLeases(dir, lease => tokens.has(lease.token) ||
      lease.peers.some(p => peers.has(JSON.stringify([p.deviceId, p.instanceId]))));
    for (const launchId of trees) removeTreeAttachmentEntry(join(options.endpoint.instanceRoot, 'trees', launchId, 'attachments'));
    return result;
  } };
}
export async function readPeerArtifact(options: Start, world: WorldAddress, params: ReadPeerArtifactParams,
  caller: AuthenticatedCaller, authorize: () => Promise<FileRef>): Promise<PeerArtifactChunk> {
  const file = await authorize();
  const root = assetRoot(options, world);
  const source = join(root, file.contentRef);
  const { asset, offset = 0, length = 64 * 1024 } = params;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.byteLength || !Number.isSafeInteger(length) || length < 1) invalid();
  const bytes = await readRange(source, offset, Math.min(length, 64 * 1024, file.byteLength - offset));
  const nextOffset = offset + bytes.length;
  const result: PeerArtifactChunk = { asset, offset, byteLength: file.byteLength, bytesBase64: bytes.toString('base64'),
    nextOffset, complete: nextOffset === file.byteLength, digest: digest(bytes) };
  if (params.mode === 'path') {
    const session = (caller as AuthenticatedCaller & { session?: SessionToken }).session;
    if (caller.principal !== 'role' || !session) result.pathUnavailableReason = 'noVendorSession';
    else if (!sameInstance(session.execution, options.instance)) result.pathUnavailableReason = 'sessionOnAnotherInstance';
    else {
      const dir = join(root, 'leases'), leaseId = randomUUID(), expiresAtMs = Date.now() + 5 * 60_000;
      const path = join(dir, leaseId);
      let metadataCreated = false;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const lease: Lease = { expiresAtMs, peers: file.peers, token: session.tokenDigest };
        writeFileSync(path + '.tmp', JSON.stringify(lease), { mode: 0o600, flag: 'wx' });
        metadataCreated = true;
        renameSync(path + '.tmp', path + '.json');
        await copyFile(source, path, constants.COPYFILE_EXCL);
        await chmod(path, 0o400);
        if (!equal(file, await authorize())) denied();
        if (!existsSync(path + '.json') || Date.now() >= expiresAtMs) denied();
        result.readOnlyCopy = { path, leaseId, expiresAtMs };
        setTimeout(() => removeLease(dir, leaseId), expiresAtMs - Date.now()).unref();
        return result;
      } catch (error) {
        if (metadataCreated) {
          removeLease(dir, leaseId);
          rmSync(path + '.tmp', { force: true });
        }
        if ((error as { error?: unknown }).error) throw error;
        result.pathUnavailableReason = 'copyUnavailable';
      }
    }
  }
  await authorize();
  return result;
}

function refOf({ uploadId, asset, byteLength }: ChunkManifest): ChunkTransferRef { return { uploadId, asset, byteLength }; }

async function prepareManifest(root: string, file: FileRef, asset: ScopedArtifactRef, uploadId: string) {
  const chunks: ChunkRef[] = [];
  const hash = createHash('sha256');
  const fd = await open(join(root, file.contentRef), 'r');
  try {
    const bytes = Buffer.alloc(256 * 1024);
    let offset = 0;
    while (offset < file.byteLength) {
      const length = Math.min(bytes.length, file.byteLength - offset);
      let n = 0;
      while (n < length) {
        const { bytesRead } = await fd.read(bytes, n, length - n, offset + n);
        if (!bytesRead) transferConflict();
        n += bytesRead;
      }
      const block = bytes.subarray(0, n);
      hash.update(block);
      chunks.push({ offset, length, digest: digest(block) });
      offset += length;
    }
    if ((await fd.stat()).size !== file.byteLength || hash.digest('hex') !== asset.version.digest) transferConflict();
    return { uploadId, asset, byteLength: file.byteLength, chunks };
  } finally { await fd.close(); }
}

export interface ArtifactTransport {
  control: PeerMailTransport['control'];
  chunk(target: WorldAddress, generation: number, wire: WireCommandEnvelope, bytes: Uint8Array | undefined,
    signal: AbortSignal): Promise<ChunkProgress>;
}
export function artifactTransport(options: Start, source: WorldAddress, control: PeerMailTransport['control']): ArtifactTransport {
  return { control, chunk(target, generation, wire, bytes, signal) {
    const deadline = AbortSignal.timeout(30_000);
    return broker<ChunkProgress>(options, { peerArtifacts: { source, target, generation, wire,
      ...(bytes && { bytesBase64: Buffer.from(bytes).toString('base64') }) } }, AbortSignal.any([signal, deadline])).catch(error => {
      if (signal.aborted || (error as { error?: unknown })?.error) throw error;
      throw localFailure(error instanceof BrokerNotConnected ? 'HOST_OFFLINE' : 'EFFECT_UNKNOWN', wire.commandId);
    });
  } };
}
export function hasPeerAttachments({ method, params }: WireCommandEnvelope) {
  const attachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  if (method === 'assignments.deliver' && 'original' in params) {
    const delivery = params.delivery as { artifacts?: ArtifactVersionRef[] };
    return attachments || Boolean(delivery?.artifacts?.length);
  }
  return attachments && (method === 'conversation.send' && 'destination' in params ||
    method === 'assignments.dispatch' && 'dispatch' in params);
}

export function worldArtifacts(options: Start, world: WorldAddress, db: DatabaseSync, writer: TransactionPort,
  state: WriterState, transport: ArtifactTransport, publish: (sequence: number) => void) {
  const tx = rows(db, world);
  const actor = { source: options.instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const commit = worldCommit(writer, world, actor);
  const root = assetRoot(options, world);
  const receiver = createChunkReceiver(join(root, 'chunks'));
  const manifests = new AsyncLocalStorage<Map<string, ChunkManifest>>();
  const manifest: NonNullable<PeerMailServices['manifest']> = (reader, caller, asset) => {
    locate(db, reader, asset, caller);
    return manifests.getStore()?.get(canonicalJson(asset));
  };
  const replay = db.prepare(`SELECT 1 FROM command_receipts WHERE world_id=? AND source_device_id=?
    AND principal=? AND subject_id=? AND source_generation=? AND command_id=?`);
  async function prepare<T>(wire: WireCommandEnvelope, caller: AuthenticatedCaller, run: () => T): Promise<T> {
    const p = wire.params;
    const assets = [...(p.attachments as ScopedArtifactRef[] | undefined) ?? []];
    const implicit = (p.delivery as { artifacts: ArtifactVersionRef[] } | undefined)?.artifacts ?? [];
    if (replay.get(world.worldId, caller.source.deviceId, caller.principal,
      caller.subjectId, caller.sourceGeneration, wire.commandId)) return run();
    if (implicit.length) {
      const session = currentSession(tx, caller);
      const scope = workScope({ ...tx, commitSequence: 0, findReceipt: () => undefined }, session ?? {}, wire.target as RoleAddress);
      for (const version of implicit) if (!assets.some(asset => equal(asset.version, version))) assets.push({ version, scope });
    }
    const ready = new Map<string, ChunkManifest>();
    for (const asset of assets) {
      if (!validAsset(asset)) invalid();
      const key = canonicalJson(asset);
      if (ready.has(key)) continue;
      const id = digest(canonicalJson([world, caller.source, caller.principal, caller.subjectId, caller.sourceGeneration, wire.commandId, asset]));
      ready.set(key, await prepareManifest(root, locate(db, tx, asset, caller), asset, id));
    }
    return manifests.run(ready, run);
  }

  function checkActive() { if (!state.active || state.closing || state.relinquished) throw localFailure('HOST_OFFLINE'); }
  function incomingLetter(reader: Reader, hello: PeerHello, wire: WireCommandEnvelope) {
    checkActive();
    if (!validHello(hello) || hello.channel !== 'chunks' || hello.target.mode !== 'world' || hello.source.mode !== 'world' ||
        !hello.source.worldId || !sameWorld(world, { ...hello.target.address, worldId: hello.target.worldId! }) ||
        !sameWorld(world, wire.target as WorldAddress)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const source = { ...hello.source.address, worldId: hello.source.worldId };
    const trust = readWorldTrust(reader, source);
    if (!trust?.paired || !equal(trust.peer, hello.source)) denied();
    if (trust.connectionGeneration !== hello.connectionGeneration) throw localFailure('WRITE_CONFLICT', wire.commandId);
    const id = peerCommandKey({ source, sourceGeneration: hello.sourceGeneration, commandId: wire.commandId });
    const mail = value<PeerMailRecord>(reader, 'devices.peerInbox', id);
    const letter = value<Letter>(reader, 'devices.peerLetter', id);
    if (!letter || !mail || !sameWorld(mail.source, source) || !sameWorld(mail.target, world)) denied();
    const payload = wire.params.payload as ChunkManifest | ChunkTransferRef | { transfer: ChunkTransferRef };
    const transfer = 'transfer' in payload ? payload.transfer : payload;
    const saved = letter.manifests.find(m => m.uploadId === transfer.uploadId);
    if (!saved) denied();
    const opening = wire.method === 'artifacts.chunk.open';
    if (!(opening ? validManifest(transfer) : validTransfer(transfer)) ||
        !equal(opening ? saved : refOf(saved), transfer)) transferConflict();
    if (!holderPaired(reader, saved.asset)) denied();
    if (sameInstance(saved.asset.version.holder, world)) locate(db, reader, saved.asset, actor);
    return { id, saved, letter, mail };
  }
  type Match = ReturnType<typeof incomingLetter>;
  function publicLetter(reader: Reader, transfer: ChunkManifest, caller: AuthenticatedCaller, role: RoleAddress): Match {
    checkActive();
    currentSession(reader, caller);
    if (!sameWorld(world, role) || caller.principal === 'role' && caller.subjectId !== role.roleId ||
        !hasRole(reader, role) || !holderPaired(reader, transfer.asset)) denied();
    if (sameInstance(transfer.asset.version.holder, world)) locate(db, reader, transfer.asset, caller);
    const candidates = db.prepare(`SELECT DISTINCT l.id FROM current_rows l,json_each(l.value_json,'$.manifests') m
      WHERE l.domain='devices.peerLetter' AND m.value->>'$.uploadId'=?`).iterate(transfer.uploadId);
    let visibleUpload = false;
    for (const row of candidates) {
      const id = String(row.id);
      const letter = value<Letter>(reader, 'devices.peerLetter', id)!;
      const mail = value<PeerMailRecord>(reader, 'devices.peerInbox', id);
      if (!mail || !paired(reader, mail.source) || !permitsLetter(db, reader, caller, letter)) continue;
      visibleUpload = true;
      if (letter.manifests.some(m => equal(m, transfer))) return { id, saved: transfer, letter, mail };
    }
    if (visibleUpload) transferConflict();
    denied();
  }

  async function registerReady(wire: WireCommandEnvelope, caller: AuthenticatedCaller,
    match: (reader: Reader) => Match, progress?: ChunkProgress) {
    const { saved } = match(tx);
    const ref = refOf(saved);
    const content = await receiver.published(ref);
    if (!content || !equal(saved.asset, content.asset) || saved.byteLength !== content.byteLength) transferConflict();
    const file = { contentRef: posix.join('chunks', content.contentRef), byteLength: content.byteLength, peers: [] };
    // The private guardian port reports a durable publication only after Task-10's whole-file
    // verification. A public registration has no such witness and checks the file independently.
    if (!progress) {
      const hash = createHash('sha256');
      let size = 0;
      for await (const bytes of createReadStream(join(root, file.contentRef))) {
        hash.update(bytes);
        size += bytes.length;
      }
      if (size !== saved.byteLength || hash.digest('hex') !== saved.asset.version.digest) transferConflict();
    }
    const current = progress ?? await receiver.status(ref);
    if (!current.ready || !equal(current.received, saved.chunks) || !equal(current.readableAs, saved.asset)) transferConflict();
    const receipt = writer.commit(wire, caller, transaction => {
      const { id, letter, mail } = match(transaction);
      return execute({ commit: (_wire, _caller, run) => run(transaction) }, wire, caller, {
        decide(reader) {
          const receiptRef = { commandId: wire.commandId, commitSequence: reader.commitSequence };
          const key = receivedKey(saved.asset);
          const previous = reader.readRow(key);
          const record = previous?.value as Received | undefined;
          if (record && !equal(record.asset, saved.asset)) transferConflict();
          const letterRef = { domain: 'devices.peerLetter', id };
          const version = reader.readRow(letterRef)!.version;
          const evidence = letter.attachments.find(a => equal(a.asset, saved.asset));
          if (!evidence) denied();
          if (evidence.state === 'ready' && record?.letters.includes(id))
            return { status: 'applied', result: saved.asset, changes: {} };
          const attachments = letter.attachments.map(item => equal(item.asset, saved.asset)
            ? { asset: item.asset, state: 'ready' as const, readyReceipt: receiptRef, progress: current } : item);
          return { status: 'applied', result: saved.asset, changes: { rows: [
            { ref: key, expectedVersion: previous?.version ?? 0, next: { version: (previous?.version ?? 0) + 1, value: {
              asset: saved.asset, byteLength: saved.byteLength, contentRef: file.contentRef,
              letters: [...new Set([...(record?.letters ?? []), id])] } } },
            { ref: letterRef, expectedVersion: version, next: { version: version + 1, value: { ...letter, attachments } } },
          ], events: [{ kind: 'devices.deliveryChanged', commandId: wire.commandId, eventId: randomUUID(), target: world,
            data: { mail, state: 'inFlight', attachments } }] } };
        },
      });
    });
    if (!('error' in receipt)) publish(receipt.commitSequence);
    return receipt;
  }
  async function incoming({ hello, wire, progress }: { hello: PeerHello; wire: WireCommandEnvelope; progress?: ChunkProgress }) {
    const match = (reader: Reader) => incomingLetter(reader, hello, wire);
    const { letter, saved, id } = match(tx);
    if (!progress) return {};
    if (!equal(progress.asset, saved.asset) || progress.uploadId !== saved.uploadId) transferConflict();
    if (progress.ready) {
      if (!letter.attachments.some(a => a.state === 'ready' && equal(a.asset, saved.asset))) {
        const command = { protocolMajor: 1, method: 'artifacts.register', target: world,
          commandId: canonicalJson(['peerArtifact', id, saved.uploadId]), params: { transfer: saved } };
        const receipt = await registerReady(command, actor, match, progress);
        if ('error' in receipt) throw receipt;
      }
    } else if (['artifacts.chunk.open', 'artifacts.chunk.status', 'artifacts.chunk.cancel'].includes(wire.method)) {
      const advanced = (letter: Letter) => letter.attachments.some(item => equal(item.asset, saved.asset) &&
        item.state === 'pending' && progress.received.length > (item.progress?.received.length ?? 0));
      if (advanced(letter)) {
        const sequence = commit('devices.attachmentProgress', transaction => {
          const { letter, mail } = match(transaction);
          if (!advanced(letter)) return;
          const ref = { domain: 'devices.peerLetter', id };
          const version = transaction.readRow(ref)!.version;
          const attachments = letter.attachments.map(item => equal(item.asset, saved.asset) ? { ...item, progress } : item);
          transaction.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: { ...letter, attachments } } }],
            events: [{ kind: 'devices.deliveryChanged', eventId: randomUUID(), target: world, commandId: mail.commandId,
              data: { mail, state: 'inFlight', attachments } }] });
          return transaction.commitSequence;
        });
        if (sequence !== undefined) publish(sequence);
      }
    }
    return {};
  }
  async function register(wire: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt> {
    const transfer = wire.params.transfer as ChunkManifest;
    if (!validManifest(transfer)) invalid();
    return registerReady(wire, caller, reader => publicLetter(reader, transfer, caller, wire.target as RoleAddress));
  }

  // Upload work starts only after a durable authenticated mail receipt. Nothing here writes the sender's receipt.
  const active = new Map<string, { source: WorldAddress; stop: AbortController }>();
  const settled = new Map<string, WorldAddress>();
  const retries = new Map<string, { target: WorldAddress; delay: number; timer: NodeJS.Timeout | undefined }>();
  function clearRetry(key: string) {
    clearTimeout(retries.get(key)?.timer);
    retries.delete(key);
  }
  const pending = db.prepare(`SELECT l.id AS action_id, l.value_json AS letter, s.value_json FROM current_rows l
    JOIN current_rows s ON s.domain='devices.peerSendState' AND s.id=l.id
    WHERE l.domain='devices.peerSentLetter' AND s.value_json->>'$.status'='confirmed'
      AND EXISTS (SELECT 1 FROM json_each(s.value_json, '$.attachments') e WHERE e.value->>'$.state'='pending')`);
  async function upload(mail: PeerMailRecord, manifest: ChunkManifest, signal: AbortSignal) {
    const link = await transport.control(mail.target, signal);
    const methods = ['open', 'write', 'finish', 'status', 'cancel'];
    if (!methods.every(m => link.commandVersions['artifacts.chunk.' + m] === 1)) throw localFailure('PROTOCOL_UNSUPPORTED');
    function authorized() {
      signal.throwIfAborted();
      checkActive();
      const trust = readWorldTrust(tx, mail.target);
      if (!trust?.paired || !equal(trust.peer, link.peer) || !paired(tx, mail.target)) denied();
      if (trust.connectionGeneration !== link.connectionGeneration || trust.version !== link.trustVersion ||
          link.sourceGeneration !== mail.sourceGeneration) throw localFailure('WRITE_CONFLICT', mail.commandId);
      // The world fulfils its committed outbox intent after the original session ends.
      return locate(db, tx, manifest.asset, actor);
    }
    const call = (method: string, payload: unknown, bytes?: Uint8Array) => {
      authorized();
      return transport.chunk(mail.target, link.connectionGeneration, { method: 'artifacts.chunk.' + method, protocolMajor: 1,
        target: mail.target, commandId: mail.commandId, params: { payload } }, bytes, signal);
    };
    const channel: ChunkChannel = { open: m => call('open', m), write: (h, b) => call('write', h, b),
      finish: ref => call('finish', ref), status: ref => call('status', ref), cancel: ref => call('cancel', ref) };
    await sendMissingChunks(channel, manifest, chunk => readRange(join(root, authorized().contentRef), chunk.offset, chunk.length), signal);
  }
  function scan() {
    if (!state.active || state.closing || state.relinquished) return;
    const wanted = new Set<string>();
    for (const row of pending.iterate()) {
      const { mail, attachments } = JSON.parse(String(row.letter)) as PeerSentLetter;
      if (!paired(tx, mail.target)) continue;
      const evidence: PeerAttachmentEvidence[] = JSON.parse(String(row.value_json)).attachments ?? [];
      for (const m of attachments) {
        if (evidence.some(e => e.state === 'ready' && equal(e.asset, m.asset))) continue;
        const key = canonicalJson([row.action_id, m.uploadId]);
        wanted.add(key);
        if (active.has(key) || settled.has(key) || retries.get(key)?.timer) continue;
        const stop = new AbortController();
        active.set(key, { source: mail.target, stop });
        void upload(mail, m, stop.signal).then(() => {
          if (!stop.signal.aborted) settled.set(key, mail.target);
        }).catch((error: unknown) => {
          if (stop.signal.aborted) return;
          const cause = error instanceof ChunkSendError ? error.cause : error;
          const problem = (cause as { error?: { code: string; location: string } })?.error;
          if (problem?.code === 'WRITE_CONFLICT' && (problem.location === 'transfer' || problem.location?.startsWith('transfer.'))) {
            settled.set(key, mail.target);
            clearRetry(key);
            return;
          }
          const linkConflict = problem?.code === 'WRITE_CONFLICT' &&
            ['local', 'devices.connectionGeneration', 'devices.trust.version'].includes(problem.location);
          if (!linkConflict && problem?.code !== 'HOST_OFFLINE' && problem?.code !== 'EFFECT_UNKNOWN') return;
          const delay = Math.min(30_000, (retries.get(key)?.delay ?? 250) * 2);
          const job = { target: mail.target, delay, timer: undefined as NodeJS.Timeout | undefined };
          job.timer = setTimeout(() => { job.timer = undefined; scan(); }, delay).unref();
          retries.set(key, job);
        })
          .finally(() => { if (active.get(key)?.stop === stop) active.delete(key); });
      }
    }
    for (const key of retries.keys()) if (!wanted.has(key)) clearRetry(key);
    for (const key of settled.keys()) if (!wanted.has(key)) settled.delete(key);
    for (const [key, job] of active) if (!wanted.has(key)) { active.delete(key); job.stop.abort(); }
  }
  function reset(peer?: InstanceAddress) {
    for (const [key, job] of retries) if (!peer || sameInstance(peer, job.target)) clearRetry(key);
    for (const [key, job] of active) if (!peer || sameInstance(peer, job.source)) { active.delete(key); job.stop.abort(); }
    for (const [key, target] of settled) if (!peer || sameInstance(peer, target)) settled.delete(key);
  }
  const leases = join(root, 'leases');
  function recover() {
    cleanLeases(leases, lease => value<SessionToken>(tx, 'session.token', lease.token)?.revoked !== false ||
      lease.peers.some(peer => !readWorldTrust(tx, peer)?.paired), true);
    cleanTreeLeases(options.endpoint.instanceRoot, tokenDigest =>
      !tokenDigest || value<SessionToken>(tx, 'session.token', tokenDigest)?.revoked !== false);
    reset(); scan();
  }
  return { manifest, prepare, register, incoming, scan, recover, unpaired: (peer: InstanceAddress) => reset(peer), close: () => reset(),
    changed(observation: DeviceObservation) { reset(observation.peer.address); if (observation.state === 'online') scan(); } };
}
