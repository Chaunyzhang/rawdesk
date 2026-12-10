import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';

let cachedSeedDbBytes: Buffer | undefined;
function seedDbBytes() {
  if (cachedSeedDbBytes) return cachedSeedDbBytes;
  const seedDir = mkdtempSync(join(tmpdir(), 'rawdesk-s3-placement-seed-'));
  try {
    const flatPath = join(seedDir, 'flat.db');
    const seed = fixture();
    try { seed.db.prepare('VACUUM INTO ?').run(flatPath); } finally { seed.db.close(); }
    cachedSeedDbBytes = readFileSync(flatPath);
    return cachedSeedDbBytes;
  } finally { rmSync(seedDir, { recursive: true, force: true }); }
}
import { wake } from '../../src/execution/open-round.js';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldPlacement } from '../../src/execution/placement.js';
import { drivePeerRound } from '../../src/execution/prepare-round.js';
import type { Launch, PeerExecutionPort, PeerLink } from '../../src/execution/peer-placement.js';
import { assignmentSettings } from '../../src/execution/round-config.js';
import { interventionMailHandler } from '../../src/execution/intervene.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/server.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { business, world, editor, fixture, host, owner, studio } from '../support/world.js';

export const execution = { deviceId: 'linux', instanceId: 'blue' };
export const workspace = { ownerDeviceId: execution.deviceId, rootId: 'builds', relativePath: '.' };
export const unused = (): never => { throw Error('Unexpected service call'); };

export function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-placement-'));
  const hostRoot = join(root, 'host'), peerRoot = join(root, 'executor');
  mkdirSync(hostRoot); mkdirSync(peerRoot);
  const path = join(hostRoot, 'world.db');
  writeFileSync(path, seedDbBytes());
  const db = openWorldDatabase({ path, world, testSkipFullfsync: true });
  const reader = new DatabaseSync(path, { readOnly: true });
  onTestFinished(() => { reader.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: hostRoot }, launch: 'host-process', buildId: 'engine-build' } as Start;
  const writer = worldTransactions(db, world);
  const commit = worldCommit(writer, world, owner);
  const state = { active: true, closing: false, relinquished: false };
  const subject = { peer: { address: execution, fingerprint: 'a'.repeat(64), mode: 'executor' as const,
    allowedWorlds: [world] }, connectionGeneration: 1 };
  const account = commit('register', tx => {
    const change = registerAccount(tx, { execution, driverId: 'codex', authMode: 'apiKey', configRef: 'official' });
    tx.apply(change.changes);
    put(tx, trustRef(execution), { ...subject, paired: true, decisionId: 'pair' });
    return change.result.accountRef;
  });
  const selection = { accountRef: account, driverId: 'codex', model: 'remote-model' };
  const link: PeerLink = { accountRef: account, world, execution, subject, trustVersion: 1, engineLaunchId: 'host-process',
    connectionGeneration: 1, commandVersions: { 'execution.openRound': 1 }, driverVersion: 'observed-1',
    estimate: { estimatedMicros: 80, windows: [] } };
  const frames: RemoteOpenRound[] = [], lookups: Launch[] = [];
  function row(domain: string, id: string) {
    const r = reader.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return r && JSON.parse(String(r.value_json));
  }
  const connects: (string | undefined)[] = [];
  const behavior = { online: true, drop: false, known: true, reject: false };
  const peer: PeerExecutionPort = {
    async connect(c, e, ref, model) {
      connects.push(model);
      expect([c.worldId, e, ref]).toEqual([world.worldId, execution, account]);
      return behavior.online ? structuredClone(link) : undefined;
    },
    async open(channel, frame) {
      const { launch } = frame, { permit } = launch;
      const issued = row('execution.remoteLaunch', permit.binding.round.attemptId);
      expect(issued).toEqual(launch);
      expect(row('budget.reservation', permit.intentId)).toMatchObject({ permit, state: 'reserved' });
      expect(checkRemoteOpenRound(channel, issued, frame)).toBeUndefined();
      writeFileSync(join(peerRoot, launch.header.requestId), JSON.stringify(launch), { flag: 'wx' });
      frames.push(frame);
      if (behavior.drop) throw Error('Lost reply after durable receipt');
      return { state: 'accepted', launch };
    },
    async lookup(channel, original) {
      expect(channel.connectionGeneration).toBe(link.connectionGeneration);
      expect(JSON.parse(readFileSync(join(peerRoot, original.header.requestId), 'utf8'))).toEqual(original);
      lookups.push(original);
      if (behavior.reject) {
        const { header, permit } = original;
        const rejected = { kind: 'driver.openRejected' as const, dispatch: 'notSent' as const,
          attemptId: permit.binding.round.attemptId, permitId: permit.permitId,
          header: { protocolMajor: 1, sender: channel.execution, receiver: { deviceId: channel.world.deviceId,
            instanceId: channel.world.instanceId }, requestId: header.requestId, engineLaunchId: channel.engineLaunchId,
            connectionGeneration: channel.connectionGeneration },
          error: { code: 'PROTOCOL_UNSUPPORTED' as const, location: 'execution.openRound', retry: 'none' as const,
            correlationId: header.requestId } };
        writeFileSync(join(peerRoot, header.requestId + '.rejected'), JSON.stringify(rejected));
        return { launch: original, state: 'rejected', rejection: rejected };
      }
      return { launch: original, state: behavior.known ? 'accepted' : 'unknown' };
    },
    async release(channel, seat) {
      expect(channel.subject).toEqual(link.subject);
      expect(channel.execution).toEqual(seat.execution);
      for (const tree of seat.trees) {
        const frame = frames.find(f => f.launch.tree.launchId === tree.launchId);
        expect(frame?.launch.tree).toEqual(tree);
        expect(frame?.launch.permit.binding.round).toMatchObject({ role: seat.role, occupancyGeneration: seat.occupancyGeneration });
      }
      return { released: seat };
    },
  };
  const assignments = assignmentHandlers({ settingsFor: assignmentSettings(options, world, db),
    sessions: { revoke: unused }, artifacts: { registered: unused } });
  const placed = worldPlacement({ profilesChanged() {}, peer, db, options, writer, commit, closeWorker: assignments['occupancy.close'],
    idle: new Map(), liveControls: new Map(), committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '' });
  async function run(method: string, target: RoleAddress, params: Record<string, unknown>, commandId = randomUUID(), expectedVersion?: number) {
    const command: WireCommandEnvelope = { protocolMajor: 1, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) };
    const groups = publicGroups.filter(g => Object.hasOwn(g.operations, method));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.getValidator()(command)).toBe(true);
    return method === 'organization.spawnWorker' ? execute(writer, command, owner, assignments[method]) :
      placed.handlers.get(method)!(command, owner);
  }
  const mail = interventionMailHandler(mailHandlers(world)('conversation.send'));
  function post(target: RoleAddress, id: string) {
    return execute(writer, { commandId: id, protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...business('a'), conversationId: 'desk/' + target.roleId, recipients: [target], messageId: id, body: id,
        workspace: studio } }, owner, mail);
  }
  function localConfig() {
    writeFileSync(join(hostRoot, 'execution.json'), JSON.stringify({ accounts: { local: {
      driverId: 'claude', executable: 'fixture', configDir: 'local', model: 'local-model',
      driverVersion: 'local', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [],
      contextCapacity: { model: 'local-model', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256 } } } }));
    commit('bindLocal', tx => {
      const a = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'local' });
      tx.apply(a.changes);
      tx.apply(accountBindingChange({ role: editor, scope: business('a'), version: 1, occupancyGeneration: 0,
        selection: { accountRef: a.result.accountRef } }));
      return a.result.accountRef;
    });
  }
  const deps = { peer, options, world, db, commit, state, prepareWake: prepareMailWake, idle: new Map() };
  return { run, row, post, connects, link, frames, lookups, behavior, hostRoot, localConfig, db, writer, commit, deps, selection,
    params: { ...execution, selection, workspace }, spawn: { displayName: 'Worker', baseRoleId: 'editor' },
    wake: (role: RoleAddress) => drivePeerRound(deps, role) };
}
