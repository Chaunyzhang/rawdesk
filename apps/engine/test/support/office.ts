import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { createDeliveryStore, registered } from '@rawdesk/artifact-store/delivery';
import { assignmentHandlers, peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { registerSessionToken, revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { WorldAddress, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { ArtifactVersion, AssignmentView, ScopedArtifactRef, SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { reconnectWorldPeer, trustRef } from '@rawdesk/privacy/device-trust';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { artifactLeaseCommits, worldArtifacts, type ArtifactTransport } from '../../src/execution/peer-artifacts.js';
import { peerMailCommits, peerMailWriter, type PeerMailTransport } from '../../src/execution/peer-mail.js';
import { worldPeerMail } from '../../src/execution/peer-receive.js';
import { workCommands } from '../../src/execution/work-commands.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { controls } from '../../src/runtime/owner-control.js';
import { worldReaders, sessionReadContext } from '../../src/runtime/readers.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { editor, proofWorld } from './attachments-world.js';

export const hash = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
export const peer = ({ worldId, ...address }: WorldAddress): PeerIdentity =>
  ({ mode: 'world', worldId, address, fingerprint: hash(worldId) });
export const wire = (method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>, commandId: string = randomUUID()) =>
  ({ protocolMajor: 1, method, target, params, commandId });
const unused = (): never => { throw new Error('Unexpected fixture service'); };

const builtMain = new URL('../../target/src/main.js', import.meta.url);
const readerEntry = existsSync(builtMain) ? builtMain : new URL('../../src/main.js', import.meta.url);
let sharedReaders: ReturnType<typeof createFinalReaders> | undefined;
process.once('exit', () => { void sharedReaders?.closeFinalReaders(); });
export function borrowFinalReaders() {
  return sharedReaders ??= createFinalReaders(readerEntry);
}

export function office(root: string, world: WorldAddress, other: PeerIdentity, transport: ArtifactTransport & PeerMailTransport) {
  const store = proofWorld(root, world);
  const { options, db, owner, workspace } = store;
  const state = { active: true, closing: false, relinquished: false };
  const writer = peerMailCommits(artifactLeaseCommits(store.writer, options, world, (peer): void => artifacts.unpaired(peer)), () => mail.notify());
  const commit = worldCommit(writer, world, owner);
  const role = editor(world);
  function trust(paired: boolean, generation: number) {
    commit('fixture.trust', tx => {
      const ref = trustRef(other.address), version = tx.readRow(ref)?.version ?? 0;
      tx.apply({ rows: [{ ref, expectedVersion: version, next: { version: version + 1,
        value: { peer: other, connectionGeneration: generation, paired, decisionId: 'paired' } } }] });
    });
  }
  trust(true, 1);
  const sessionId = randomUUID();
  commit('fixture.occupant', tx => {
    const ref = { domain: 'occupancy.current', id: role.roleId }, row = tx.readRow(ref)!;
    tx.apply({ rows: [{ ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...row.value, sessionId } } }] });
  });
  const before = new BroadcastChannel(randomUUID());
  const publish = (seq: number) => before.postMessage(seq);
  const artifacts = worldArtifacts(options, world, db, writer, state, transport, publish);
  const mail = peerMailWriter({ db, world, sourceGeneration: 1, state, commit, mailbox: worldPeerMail(db, world, writer, commit),
    transport, artifacts, manifest: artifacts.manifest, publish, wake() {} });
  const sourceRoot = join(root, world.instanceId + '-checkout');
  mkdirSync(sourceRoot, { recursive: true });
  const resolved = statSync(sourceRoot, { bigint: true });
  const identity = { workspace, volumeId: String(resolved.dev), fileId: String(resolved.ino) };
  const head = 'a'.repeat(40);
  const artifactStore = createDeliveryStore({ holder: options.instance, root: join(options.endpoint.instanceRoot, 'worlds',
    'world-' + world.worldId, 'artifacts'), testSkipSync: true, worktrees: {
    async identify(tree) {
      const st = statSync(sourceRoot, { bigint: true });
      if (tree.checkout.volumeId !== String(st.dev) || tree.checkout.fileId !== String(st.ino) || tree.baseCommit !== head) unused();
      return { top: realpathSync(sourceRoot), head };
    },
    async resolve(ref) {
      if (ref.relativePath !== '.' || ref.rootId !== workspace.rootId || ref.ownerDeviceId !== world.deviceId) unused();
      return { realPath: realpathSync(sourceRoot), selectedPath: sourceRoot, identity };
    } }, async readWorld(_c, run) { return commit('fixture.snapshot', run); }, canRead: unused });
  const assignments = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered }, peerMail: mail.services });
  const work = workCommands({ options, world, db, writer, commit, peerArtifacts: artifacts, artifactStore,
    mutations: new Map(Object.entries({ ...assignments, 'conversation.send': peerSendHandler(mail.services) })),
    committed: before, schedule() {}, decisionsChanged() {}, liveControls: new Map() });
  let queries: ReturnType<typeof worldReaders> | undefined;
  const context = sessionReadContext(world, async q => snapshotReader(db)(q));
  const getQueries = () => {
    if (queries) return queries;
    sharedReaders ??= createFinalReaders(readerEntry);
    queries = worldReaders(options, controls(options, new SharedArrayBuffer(256)), sharedReaders);
    return queries;
  };
  async function call(w: WireCommandEnvelope, caller: AuthenticatedCaller = owner): Promise<any> {
    const group = publicGroups.find(g => Object.hasOwn(g.operations, w.method));
    if (!group?.getValidator()(w)) throw localFailure('INVALID_ARGUMENT', w.commandId);
    const query = work.handlers.has(w.method) ? undefined : getQueries()[w.method];
    if (query) {
      for await (const item of query(w, { ...context, caller })) return item;
      throw new Error('Missing query result');
    }
    const receipt: Receipt = await work.handlers.get(w.method)!(w, caller);
    if ('error' in receipt) throw receipt;
    return receipt.result;
  }
  let sourceCount = 0;
  let activeTreeId: string | undefined;
  async function source(bytes: Buffer, fileName?: string): Promise<ScopedArtifactRef> {
    const n = ++sourceCount;
    const suffix = n === 1 ? '' : '-' + n;
    const relativePath = fileName ?? (n === 1 ? 'material.bin' : `material-${n}.bin`);
    const view: AssignmentView = await call(wire('assignments.dispatch', role, { workspace, conversationId: 'source' + suffix,
      messageId: 'source-brief' + suffix, body: 'prepare the material', offeredTo: role }));
    const assignmentId = view.assignment.assignmentId, worktreeId = 'source-tree' + suffix;
    commit('fixture.tree', tx => {
      const rows = [];
      if (activeTreeId) {
        const prev = tx.readRow({ domain: 'workspaces.worktree', id: activeTreeId });
        if (prev?.value.state === 'active') {
          rows.push({ ref: { domain: 'workspaces.worktree', id: activeTreeId }, expectedVersion: prev.version,
            next: { version: prev.version + 1, value: { ...prev.value, version: prev.version + 1, state: 'released' } } });
        }
      }
      rows.push({ ref: { domain: 'workspaces.worktree', id: worktreeId }, expectedVersion: 0,
        next: { version: 1, value: { worktreeId, assignmentId, worker: role, state: 'active', version: 1,
          holder: options.instance, baseCommit: head, checkout: identity, repository: identity } } });
      tx.apply({ rows });
    });
    activeTreeId = worktreeId;
    writeFileSync(join(sourceRoot, relativePath), bytes);
    const material: ArtifactVersion = await call(wire('artifacts.register', role, { file: { ...workspace, relativePath },
      artifactId: 'brief' + suffix, assignmentId, worktreeId, commit: head, tests: [] }));
    return { version: material.ref, scope: { scope: 'world', worldId: world.worldId } };
  }
  function session(execution = options.instance) {
    const tokenDigest = hash(randomUUID());
    const token: SessionToken = { tokenDigest, sessionId, role, execution, occupancyGeneration: 1, revoked: false,
      scope: 'world', worldId: world.worldId, tree: { launchId: 'proof', treeId: 'tree', treeGeneration: 1 } };
    commit('fixture.session', tx => tx.apply(registerSessionToken(token, tokenDigest)));
    return sessionCaller(token);
  }
  return { ...store, role, commit, trust, artifacts, mail, call, source, sourceRoot, session,
    reconnect(connectionGeneration: number) { commit('fixture.reconnect', tx => tx.apply(reconnectWorldPeer(tx, { peer: other, connectionGeneration }, { ...other.address, worldId: other.worldId! }))); },
    revoke(token: string) { commit('fixture.revoke', tx => tx.apply(revokeSessionTokens(tx, [token]))); },
    async close() { state.closing = true; mail.close(); await mail.kick(); before.close(); await store.close(); } };
}
