import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { grantRef } from '@rawdesk/privacy/grant';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { RoundUpdates } from '../../src/runtime/round-updates.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { mailHandlers } from '../../src/server.js';
import { interventionMailHandler } from '../../src/execution/intervene.js';
import { assignmentSettings } from '../../src/execution/round-config.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { worldAccountProbes } from '../../src/execution/account-probes.js';
import { invalidReportItemId } from '../../src/execution/ingest.js';
import { drivePeerRound } from '../../src/execution/prepare-round.js';
import { roundWriterActions } from '../../src/execution/reconnect-actions.js';
import { roundControls } from '../../src/execution/round-control.js';
import { worldSessions, groups } from '../../src/runtime/readers.js';
import { createSessionTools } from '../../src/mcp/server.js';
import type { PeerExecutionPort, Launch, PeerLink } from '../../src/execution/peer-placement.js';
import { business, world, editor, fixture, host, owner, studio } from './world.js';

let cachedPeerWorldSeed: Buffer | undefined;
function getPeerWorldSeed() {
  if (cachedPeerWorldSeed) return cachedPeerWorldSeed;
  const seedDir = mkdtempSync(join(tmpdir(), 'rawdesk-peer-world-seed-'));
  try {
    const flatPath = join(seedDir, 'world.sqlite');
    const seed = fixture();
    try { seed.db.prepare('VACUUM INTO ?').run(flatPath); } finally { seed.db.close(); }
    cachedPeerWorldSeed = readFileSync(flatPath);
    return cachedPeerWorldSeed;
  } finally { rmSync(seedDir, { recursive: true, force: true }); }
}

export function worldForPeer(root: string, executor: PeerIdentity, generation: number, peer: PeerExecutionPort, driverId = 'codex') {
  const execution = executor.address;
  const path = join(root, 'world.sqlite');
  writeFileSync(path, getPeerWorldSeed());
  const db = openWorldDatabase({ path, world, testSkipFullfsync: true, testSkipSync: true });
  const writer = worldTransactions(db, world);
  const commit = worldCommit(writer, world, owner);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'host-process', buildId: 'engine-build' } as Start;
  const registration = { execution, driverId, authMode: 'subscription' as const, configRef: 'official' };
  const account = commit('register', tx => {
    const result = registerAccount(tx, registration);
    tx.apply(result.changes);
    put(tx, trustRef(execution), { peer: executor, connectionGeneration: generation, paired: true, decisionId: 'pair' });
    return result.result.accountRef;
  });
  const ref = grantRef({ scope: 'node', worldId: world.worldId, scopeId: 'a', execution, credentialRef: 'sample' });
  const grant = (granted: boolean) => commit('test.grant', tx => put(tx, ref, { scope: 'node', worldId: world.worldId, scopeId: 'a', execution,
    credentialRef: 'sample', granted, decisionId: randomUUID() }));
  grant(true);
  commit('test.browserGrant', tx => {
    const scope = { scope: 'node' as const, worldId: world.worldId, scopeId: 'a', execution, resourceKind: 'browserIdentity' as const, credentialRef: 'missing-browser' };
    put(tx, grantRef(scope), { ...scope, granted: true, decisionId: randomUUID() });
  });
  const unused = (): never => { throw Error('Unexpected service'); };
  const assignments = assignmentHandlers({ settingsFor: assignmentSettings(options, world, db), sessions: { revoke: unused }, artifacts: { registered: unused } });
  const mail = interventionMailHandler(mailHandlers(world)('conversation.send'));
  const committed = new BroadcastChannel(randomUUID());
  const state = { active: true, closing: false, relinquished: false }, liveControls = new Map();
  const schedule = () => {};
  const controlForRound = roundControls({ options, db, commit, state, committed, liveControls, schedule });
  const probes = worldAccountProbes(options, world, db, commit, state, committed);
  const updates = new RoundUpdates(() => {});
  const actions = roundWriterActions({ drafts: async input => {
    commit('test.readDraft', tx => updates.receive({ ...tx, commitSequence: watermark(db) }, input));
    return {};
  }, observeAccount: probes.observe, db, root, commit, identity: { world, writerEpoch: 1, engineLaunchId: options.launch,
    build: { buildId: 'engine-build', artifactDigest: 'a'.repeat(64) } }, liveControls, controlForRound, sessions: worldSessions(db),
    tools: createSessionTools(groups, new Map()), committed, schedule });
  return { close() { state.closing = true; updates.close(); committed.close(); db.close(); }, grant, world, account, probes, liveControls, invalidReportItemId,
    audits(id: string) {
      return db.prepare("SELECT json_extract(value_json,'$.result') AS result FROM current_rows WHERE domain='privacy.injectionAudit' AND json_extract(value_json,'$.attemptId')=?").all(id).map(row => row.result);
    },
    row(domain: string, id: string) {
      const result = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
      return result && JSON.parse(String(result.value_json));
    },
    callback(link: PeerLink, launch: Launch, method: string, params: unknown) {
      return actions.peerRound!({ peer: link, launch, method, params });
    },
    async wake() {
      const workspace = { ownerDeviceId: execution.deviceId, rootId: 'builds', relativePath: '.' };
      const spawn = execute(writer, { commandId: randomUUID(), protocolMajor: 1, method: 'organization.spawnWorker',
        target: editor, params: { ...execution, workspace, selection: { accountRef: account, driverId, model: driverId === 'claude' ? 'fixture-model' : 'remote-model' },
          displayName: 'Fixture worker', baseRoleId: 'editor' } }, owner, assignments['organization.spawnWorker']);
      if ('error' in spawn) throw Error(spawn.error.location);
      const role = spawn.result.role as RoleAddress;
      const sent = execute(writer, { commandId: randomUUID(), protocolMajor: 1, method: 'conversation.send', target: world,
        params: { ...business('a'), conversationId: 'desk/' + role.roleId, messageId: randomUUID(), body: 'one input',
          recipients: [role], workspace: studio } }, owner, mail);
      if ('error' in sent) throw Error(sent.error.location);
      await drivePeerRound({ db, world, commit, options, state: { active: true, closing: false, relinquished: false }, peer, probes,
        prepareWake: prepareMailWake }, role);
    }
  };
}
