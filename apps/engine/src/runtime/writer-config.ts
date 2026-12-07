import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { platformLayout, type WorldAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { BuildRef, ProxyWatermark, SignedBuild, VersionSelection, WriterIdentity } from '@rawdesk/contracts/update';
import type { WorldPreset } from '@rawdesk/organization/preset';
import type { ConfigurationVersion } from '@rawdesk/sqlite-store/backup/verify';
import { openWorldDatabase, type WorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { executionConfig } from '../execution/round-config.js';
import type { startEngine } from '../server.js';
import { bindRuntimeWriter } from './handoff.js';
import type { PreparationSpace } from './prepare.js';

type Preparation = { previousWriter: WriterIdentity; updateId: string; nextBuild: BuildRef;
  nextEngineLaunchId: string; signed: SignedBuild; space: PreparationSpace };
export type Start = Parameters<typeof startEngine>[0] & {
  build: BuildRef; previous: WriterIdentity[]; initial?: WorldAddress[]; candidate?: WriterIdentity; prepare?: Preparation;
};
export const runtimeKey = process.env.RAWDESK_EXECUTION_LINK;
export const privateMethod = 'runtime.writerControl';
export type Cut = { proxyWatermarks: ProxyWatermark[] };

export function presetManifest(directory: string): WorldPreset {
  return JSON.parse(readFileSync(join(directory, 'default', 'world.json'), 'utf8'));
}

export const privateWriterGroup = {
  operations: { [privateMethod]: { kind: 'command' as const } },
  validate: (request: unknown) => !!runtimeKey && (request as WireCommandEnvelope)?.params?.key === runtimeKey &&
    (request as WireCommandEnvelope).method === privateMethod,
};

export function bindWorldWriter(options: Start, world: WorldAddress, binding: WorldDatabase & { initializeEmpty?: boolean }) {
  const db = existsSync(binding.path) ? openRuntimeDatabase(binding, { initializeEmpty: binding.initializeEmpty ?? false }) : openWorldDatabase(binding);
  const previous = options.previous.find(w => isDeepStrictEqual(w.world, world));
  const candidate = options.candidate && isDeepStrictEqual(options.candidate.world, world) ? options.candidate : undefined;
  const identity: WriterIdentity = candidate ?? { world, build: options.build, engineLaunchId: options.launch,
    writerEpoch: previous?.writerEpoch ?? 1 };
  const cut: Cut = { proxyWatermarks: [] };
  const bound = bindRuntimeWriter(db, identity, sources(options, cut));
  const state = { relinquished: false, active: !candidate, closing: false };
  if (state.active) bound.start(previous);
  return { db, identity, cut, bound, state, previous, candidate };
}

export function sources(options: Pick<Start, 'endpoint'>, cut: Cut) {
  return {
    ticketLifetimeMs: 60_000,
    proxyWatermarks: () => cut.proxyWatermarks,
    readSelection(updateId: string) {
      // Read synchronously inside activateWriter's transaction, including after revocation.
      const journal = JSON.parse(readFileSync(join(options.endpoint.instanceRoot, 'supervisor-updates.json'), 'utf8'));
      const latest = journal.updates.at(-1);
      return latest?.updateId === updateId ? latest.selection as VersionSelection | undefined : undefined;
    },
  };
}

export function worldFile(options: Pick<Start, 'endpoint'>, worldId: string) {
  return platformLayout().worldDatabase(options.endpoint.instanceRoot, worldId);
}

// Keep the managed bytes with the version that was actually used. In an older
// world a missing version can be recovered only from an exactly matching source.
export function configurationBytes(tx: WriteTransaction, options: Start, version: ConfigurationVersion, db?: import('node:sqlite').DatabaseSync) {
  const { kind, ownerId, roleKey } = version;
  if (!isDeepStrictEqual(version.execution, options.instance)) throw new Error('Configuration belongs to another execution instance');
  const ref = { domain: 'backups.configuration', id: JSON.stringify([kind, ownerId, version.version, roleKey ?? null]) };
  const stored = tx.readRow(ref);
  if (stored) return String(stored.value.contents);
  // Stage-2 records the resolved prompt and registered execution profile on
  // the admitted mail intent. Read those immutable bytes for this exact version.
  if (db && (kind === 'account' || kind === 'settings')) {
    const selection = kind === 'account'
      ? "value_json->>'$.launchProfile.accountRef'=? AND value_json->>'$.launchProfile.accountConfigVersion'=?"
      : "value_json->>'$.round.role.roleId'=? AND value_json->>'$.roleInput.settingsVersion'=?";
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND " + selection +
      " AND value_json->>'$.execution.deviceId'=? AND value_json->>'$.execution.instanceId'=? ORDER BY commit_sequence, id LIMIT 1")
      .get(ownerId, version.version, version.execution.deviceId, version.execution.instanceId);
    if (row) {
      const intent = JSON.parse(String(row.value_json)) as import('../execution/wake.js').MailIntent;
      const frozen = kind === 'account' ? intent.launchProfile : intent.roleInput;
      if (frozen) {
        const contents = canonicalOwnerJSON(frozen);
        tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: { contents } } }] });
        return contents;
      }
    }
  }
  let contents: string;
  if (kind === 'account') {
    const config = executionConfig(options.endpoint.instanceRoot);
    if (!config || config.accountRef !== ownerId || config.accountConfigVersion !== version.version) return;
    contents = canonicalOwnerJSON(config);
  } else if (kind === 'settings') {
    const role = tx.readRow({ domain: 'organization.role', id: ownerId });
    if (!role || String(role.version) !== version.version) return;
    contents = canonicalOwnerJSON(role.value);
  } else {
    const directory = join(options.presets, 'default');
    contents = readFileSync(join(directory, 'world.json'), 'utf8');
    const preset: WorldPreset = JSON.parse(contents);
    if (preset.id !== ownerId || String(preset.version) !== version.version ||
        (roleKey !== undefined && !preset.roles.includes(roleKey))) return;
    if (roleKey !== undefined) contents = readFileSync(join(directory, 'roles', roleKey + '.json'), 'utf8');
  }
  tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: { contents } } }] });
  return contents;
}
