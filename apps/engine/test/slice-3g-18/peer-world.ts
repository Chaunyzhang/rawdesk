import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync } from 'node:fs';
import { BroadcastChannel } from 'node:worker_threads';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { worldFile, type Start } from '../../src/runtime/writer-config.js';
import { mailHandlers } from '../../src/server.js';
import { interventionMailHandler } from '../../src/execution/intervene.js';
import { assignmentSettings } from '../../src/execution/round-config.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { worldAccountProbes } from '../../src/execution/account-probes.js';
import { drivePeerRound } from '../../src/execution/prepare-round.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { roundWriterActions } from '../../src/execution/reconnect-actions.js';
import { roundControls } from '../../src/execution/round-control.js';
import { worldSessions, groups } from '../../src/runtime/readers.js';
import { createSessionTools } from '../../src/mcp/server.js';
import type { PeerExecutionPort, Launch, PeerLink } from '../../src/execution/peer-placement.js';
import { business, world, editor, fixture, host, owner, studio } from '../stage-2/task-4/fixture.js';

// A world writer whose remote role runs several ordinary rounds through the formal open entry.
export function remoteWorld(root: string, executor: PeerIdentity, peer: PeerExecutionPort, seedDb?: string) {
  const execution = executor.address;
  // The world file sits where the engine's own readers open it.
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'host-process', buildId: 'engine-build' } as Start;
  const path = worldFile(options, world.worldId);
  mkdirSync(dirname(path), { recursive: true });
  if (seedDb) copyFileSync(seedDb, path, constants.COPYFILE_FICLONE);
  else {
    const seed = fixture();
    try { seed.db.prepare('VACUUM INTO ?').run(path); } finally { seed.db.close(); }
  }
  const db = openWorldDatabase({ path, world }), writer = worldTransactions(db, world);
  const commit = worldCommit(writer, world, owner);
  const account = commit('register', tx => {
    const result = registerAccount(tx, { execution, driverId: 'codex', authMode: 'subscription', configRef: 'official' });
    tx.apply(result.changes);
    put(tx, trustRef(execution), { peer: executor, connectionGeneration: 2, paired: true, decisionId: 'pair' });
    return result.result.accountRef;
  });
  const unused = (): never => { throw Error('Unexpected service'); };
  const assignments = assignmentHandlers({ settingsFor: assignmentSettings(options, world, db), sessions: { revoke: unused }, artifacts: { registered: unused } });
  const mail = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../presets/', import.meta.url)), world)('conversation.send'));
  const committed = new BroadcastChannel(randomUUID());
  const state = { active: true, closing: false, relinquished: false }, liveControls = new Map();
  const schedule = () => {};
  const controlForRound = roundControls({ options, db, commit, state, committed, liveControls, schedule });
  const probes = worldAccountProbes(options, world, db, commit, state, committed);
  const actions = roundWriterActions({ db, root, commit, identity: { world, writerEpoch: 1, engineLaunchId: options.launch,
    build: { buildId: 'engine-build', artifactDigest: 'a'.repeat(64) } }, liveControls, controlForRound, sessions: worldSessions(db),
    tools: createSessionTools(groups, new Map()), committed, schedule, observeAccount: probes.observe });
  const deps = { db, world, commit, options, state, peer, probes, prepareWake: prepareMailWake };
  // The engine's placement commands, releasing remote seats through the same executor link.
  const placement = worldPlacement({ profilesChanged() {}, peer, db, options, writer, commit, closeWorker: assignments['occupancy.close'],
    idle: new Map(), liveControls, committed, schedule, toolDescriptions: () => '' });
  return { db, commit, account, liveControls, placement, options, close() { state.closing = true; committed.close(); db.close(); },
    row(domain: string, id: string) {
      const result = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
      return result && JSON.parse(String(result.value_json));
    },
    rows(domain: string) {
      return db.prepare('SELECT id, value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence').all(domain)
        .map(row => ({ id: String(row.id), value: JSON.parse(String(row.value_json)) }));
    },
    callback(link: PeerLink, launch: Launch, method: string, params: unknown) {
      return actions.peerRound!({ peer: link, launch, method, params });
    },
    spawn() {
      const workspace = { ownerDeviceId: execution.deviceId, rootId: 'builds', relativePath: '.' };
      const spawned = execute(writer, { commandId: randomUUID(), protocolMajor: 1, method: 'organization.spawnWorker',
        target: editor, params: { ...execution, workspace, selection: { accountRef: account, driverId: 'codex', model: 'remote-model' },
          displayName: 'Memory worker', presetRoleKey: 'editor' } }, owner, assignments['organization.spawnWorker']);
      if ('error' in spawned) throw Error(spawned.error.location);
      return spawned.result.role as RoleAddress;
    },
    send(role: RoleAddress, body: string) {
      const messageId = randomUUID();
      const sent = execute(writer, { commandId: randomUUID(), protocolMajor: 1, method: 'conversation.send', target: world,
        params: { ...business('a'), conversationId: 'desk/' + role.roleId, messageId, body, recipients: [role], workspace: studio } }, owner, mail);
      if ('error' in sent) throw Error(sent.error.location);
      return messageId;
    },
    drive(role: RoleAddress) { return drivePeerRound(deps, role); },
  };
}
