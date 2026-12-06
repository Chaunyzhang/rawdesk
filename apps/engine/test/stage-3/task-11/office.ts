import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { createDeliveryStore, registered } from '@rawdesk/artifact-store/delivery';
import { assignmentHandlers, peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { registerSessionToken, revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { CompanyAddress, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { ArtifactVersion, AssignmentView, ScopedArtifactRef, SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { reconnectCompanyPeer, trustRef } from '@rawdesk/privacy/device-trust';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { artifactLeaseCommits, companyArtifacts, type ArtifactTransport } from '../../../src/execution/peer-artifacts.js';
import { peerMailCommits, peerMailWriter, type PeerMailTransport } from '../../../src/execution/peer-mail.js';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { workCommands } from '../../../src/execution/work-commands.js';
import { createFinalReaders } from '../../../src/runtime/final-reader.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { controls } from '../../../src/runtime/owner-control.js';
import { companyReaders, sessionReadContext } from '../../../src/runtime/readers.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { editor, proofCompany } from '../task-9/fixture.js';

export const hash = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
export const peer = ({ companyId, ...address }: CompanyAddress): PeerIdentity =>
  ({ mode: 'company', companyId, address, fingerprint: hash(companyId) });
export const wire = (method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>, commandId: string = randomUUID()) =>
  ({ protocolMajor: 1, method, target, params, commandId });
const unused = (): never => { throw new Error('Unexpected fixture service'); };

export function office(root: string, company: CompanyAddress, other: PeerIdentity, transport: ArtifactTransport & PeerMailTransport) {
  const store = proofCompany(root, company);
  const { options, db, owner, workspace } = store;
  const state = { active: true, closing: false, relinquished: false };
  const writer = peerMailCommits(artifactLeaseCommits(store.writer, options, company, (peer): void => artifacts.unpaired(peer)), () => mail.notify());
  const commit = companyCommit(writer, company, owner);
  const role = editor(company);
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
  const artifacts = companyArtifacts(options, company, db, writer, state, transport, publish);
  const mail = peerMailWriter({ db, company, sourceGeneration: 1, state, commit, mailbox: companyPeerMail(db, company, writer, commit),
    transport, artifacts, manifest: artifacts.manifest, publish, wake() {} });
  const sourceRoot = join(root, company.instanceId + '-checkout');
  mkdirSync(sourceRoot, { recursive: true });
  const resolved = statSync(sourceRoot, { bigint: true });
  const identity = { workspace, volumeId: String(resolved.dev), fileId: String(resolved.ino) };
  const head = 'a'.repeat(40);
  const artifactStore = createDeliveryStore({ holder: options.instance, root: join(options.endpoint.instanceRoot, 'companies',
    'company-' + company.companyId, 'artifacts'), worktrees: {
    async identify(tree) {
      const st = statSync(sourceRoot, { bigint: true });
      if (tree.checkout.volumeId !== String(st.dev) || tree.checkout.fileId !== String(st.ino) || tree.baseCommit !== head) unused();
      return { top: realpathSync(sourceRoot), head };
    },
    async resolve(ref) {
      if (ref.relativePath !== '.' || ref.rootId !== workspace.rootId || ref.ownerDeviceId !== company.deviceId) unused();
      return { realPath: realpathSync(sourceRoot), selectedPath: sourceRoot, identity };
    } }, async readCompany(_c, run) { return commit('fixture.snapshot', run); }, canRead: unused });
  const assignments = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered }, peerMail: mail.services });
  const work = workCommands({ options, company, db, writer, commit, peerArtifacts: artifacts, artifactStore,
    mutations: new Map(Object.entries({ ...assignments, 'conversation.send': peerSendHandler(mail.services) })),
    committed: before, schedule() {}, decisionsChanged() {}, liveControls: new Map() });
  const built = new URL('../../../target/src/main.js', import.meta.url);
  const readers = createFinalReaders(existsSync(built) ? built : new URL('../../../src/main.js', import.meta.url));
  const queries = companyReaders(options, controls(options, new SharedArrayBuffer(256)), readers);
  const context = sessionReadContext(company, async q => snapshotReader(db)(q));
  async function call(w: WireCommandEnvelope, caller: AuthenticatedCaller = owner): Promise<any> {
    const group = publicGroups.find(g => Object.hasOwn(g.operations, w.method));
    if (!group?.getValidator()(w)) throw localFailure('INVALID_ARGUMENT', w.commandId);
    if (queries[w.method]) {
      for await (const item of queries[w.method]!(w, { ...context, caller })) return item;
      throw new Error('Missing query result');
    }
    const receipt: Receipt = await work.handlers.get(w.method)!(w, caller);
    if ('error' in receipt) throw receipt;
    return receipt.result;
  }
  async function source(bytes: Buffer): Promise<ScopedArtifactRef> {
    const view: AssignmentView<'wire'> = await call(wire('assignments.dispatch', role, { workspace, conversationId: 'source',
      messageId: 'source-brief', body: 'prepare the material', offeredTo: role }));
    const assignmentId = view.assignment.assignmentId, worktreeId = 'source-tree';
    commit('fixture.tree', tx => tx.apply({ rows: [{ ref: { domain: 'workspaces.worktree', id: worktreeId }, expectedVersion: 0,
      next: { version: 1, value: { worktreeId, assignmentId, worker: role, state: 'active', version: 1,
        holder: options.instance, baseCommit: head, checkout: identity, repository: identity } } }] }));
    writeFileSync(join(sourceRoot, 'material.bin'), bytes);
    const material: ArtifactVersion = await call(wire('artifacts.register', role, { file: { ...workspace, relativePath: 'material.bin' },
      artifactId: 'brief', assignmentId, worktreeId, commit: head, tests: [] }));
    return { version: material.ref, scope: { scope: 'company', companyId: company.companyId } };
  }
  function session(execution = options.instance) {
    const tokenDigest = hash(randomUUID());
    const token: SessionToken<'wire'> = { tokenDigest, sessionId, role, execution, occupancyGeneration: 1, revoked: false,
      scope: 'company', companyId: company.companyId, tree: { launchId: 'proof', treeId: 'tree', treeGeneration: 1 } };
    commit('fixture.session', tx => tx.apply(registerSessionToken(token, tokenDigest)));
    return sessionCaller(token);
  }
  return { ...store, role, commit, trust, artifacts, mail, call, source, sourceRoot, session,
    reconnect(connectionGeneration: number) { commit('fixture.reconnect', tx => tx.apply(reconnectCompanyPeer(tx, { peer: other, connectionGeneration }, { ...other.address, companyId: other.companyId! }))); },
    revoke(token: string) { commit('fixture.revoke', tx => tx.apply(revokeSessionTokens(tx, [token]))); },
    async close() { state.closing = true; mail.close(); await mail.kick(); before.close(); await readers.closeFinalReaders(); await store.close(); } };
}
