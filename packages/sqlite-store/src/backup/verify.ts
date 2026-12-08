import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { WorldAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { OriginalSource, RoundBinding } from '@rawdesk/contracts/round';
import type { ArtifactVersion } from '@rawdesk/contracts/work';
import type { BaselineManifest, BaselineReference, SignedBaseline } from '@rawdesk/contracts/update';
import { getValidator } from '@rawdesk/contracts/update/validate';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import { baselinePaths, buildPublicKeyFile } from '@rawdesk/command-runtime/update-ports';
import { verifyWorld, watermark } from '../world-db.js';

export type ConfigurationVersion = {
  execution: InstanceAddress;
  kind: 'account' | 'settings' | 'preset';
  ownerId: string;
  roleKey?: string;
  version: string;
};

type Source =
  | { kind: 'asset' | 'segment'; ref: string; file: string; digest: string; bytes: number }
  | { kind: 'configuration'; ref: string; configuration: ConfigurationVersion };

function relativeFile(file: string): string {
  if (!file || file.includes('\\') || file.includes('\0') ||
      file.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid managed file reference');
  }
  return file;
}

function readBaselineSources(db: DatabaseSync): Source[] {
  const files = new Map<string, Source>();
  function add(source: Source) {
    const old = files.get(source.ref);
    if (old && !isDeepStrictEqual(old, source)) throw new Error('Conflicting snapshot file: ' + source.ref);
    files.set(source.ref, source);
  }
  function config(execution: InstanceAddress, kind: ConfigurationVersion['kind'], ownerId: string, version: string,
    ...role: [] | [roleKey: string]) {
    const identity = [execution.deviceId, execution.instanceId, kind, ownerId, version, ...role];
    if (!identity.every(s => typeof s === 'string' && s.length > 0)) {
      throw new Error('Incomplete snapshot configuration identity');
    }
    const [roleKey] = role;
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    add({ kind: 'configuration', ref: 'files/configuration/' + key, configuration: { execution: { deviceId: execution.deviceId, instanceId: execution.instanceId },
      kind, ownerId, version, ...(roleKey !== undefined && { roleKey }) } });
  }
  function presetVersion(value: unknown): string {
    if (typeof value === 'number' && Number.isInteger(value)) return String(value);
    if (typeof value === 'string' && value.length > 0) return value;
    throw new Error('Incomplete snapshot configuration identity');
  }
  function originalSettings(source: OriginalSource) {
    config(source.holder, 'settings', source.round.role.roleId, source.settingsVersion);
  }

  const rows = db.prepare(`SELECT domain, value_json FROM current_rows WHERE domain IN
    ('artifacts.version', 'artifacts.rawSegment', 'occupancy.current', 'occupancy.attempt', 'budget.reservation',
     'memory.roundSource', 'memory.original', 'approvals.action', 'conversations.correction',
     'organization.world', 'organization.role')`);
  for (const row of rows.iterate()) {
    const value = JSON.parse(String(row.value_json));
    if (row.domain === 'artifacts.version') {
      const asset: ArtifactVersion = value;
      const file = relativeFile(asset.contentRef);
      add({ kind: 'asset', ref: 'files/asset/' + file, file, digest: asset.ref.digest, bytes: asset.byteLength });
    } else if (row.domain === 'artifacts.rawSegment') {
      const segment = value; // artifacts.rawSegment stores the archived file, byte count and SHA-256.
      const file = relativeFile(segment.file);
      add({ kind: 'segment', ref: 'files/segment/' + file, file, digest: segment.sha256, bytes: segment.bytes });
    } else if (row.domain === 'organization.world') {
      if (value.presetId === undefined) continue;
      config(value.world, 'preset', value.presetId, presetVersion(value.presetVersion));
    } else if (row.domain === 'organization.role') {
      if (value.presetId === undefined) continue;
      config(value.address, 'preset', value.presetId, presetVersion(value.presetVersion), value.key);
    } else if (row.domain === 'memory.original') {
      if (value.settingsVersion !== undefined) {
        if (!value.role?.roleId) throw new Error('Memory original with settingsVersion requires role');
        config(value.holder, 'settings', value.role.roleId, value.settingsVersion);
      }
    } else if (row.domain === 'approvals.action') {
      originalSettings(value.binding.originalAction);
    } else if (row.domain === 'conversations.correction') {
      originalSettings(value.originalAction);
    } else if (row.domain === 'memory.roundSource') {
      originalSettings(value);
    } else {
      if (row.domain === 'occupancy.current' && !value.sessionId) continue; // released seat
      const binding: RoundBinding = row.domain === 'occupancy.current' ? value :
        row.domain === 'budget.reservation' ? value.permit.binding : value.binding;
      const role = row.domain === 'occupancy.current' ? value.role : binding.round.role;
      config(binding.execution, 'settings', role.roleId, binding.settingsVersion);
      config(binding.execution, 'account', binding.accountRef, binding.accountConfigVersion);
    }
  }
  return [...files.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
}

export function openBaselineCopy(path: string): DatabaseSync {
  return new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true });
}

export function readCut(db: DatabaseSync, world: WorldAddress, updateId: string) {
  verifyWorld(db, world);
  const ticket = db.prepare(`SELECT value_json FROM current_rows WHERE domain='runtime.updateTicket'
    AND json_extract(value_json, '$.updateId')=?`).get(updateId);
  if (!ticket || !isDeepStrictEqual(JSON.parse(String(ticket.value_json)).world, world)) {
    throw new Error('Snapshot has no matching world update ticket');
  }
  return { commitSequence: watermark(db), references: readBaselineSources(db) };
}

async function digestFile(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular baseline file: ' + path);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

// Rebuild the entire manifest independently of the submitted list. Only the public
// instance root and the copy are needed, including when the original stores are offline.
export async function inspectBaseline(
  instanceRoot: string, world: WorldAddress, updateId: string,
): Promise<BaselineManifest> {
  const paths = baselinePaths(updateId);
  const root = await realpath(instanceRoot);
  const directory = join(root, paths.directory);
  const database = join(root, paths.database);
  if (await realpath(database) !== database) throw new Error('Redirected baseline database');
  const db = openBaselineCopy(database);
  let cut;
  try { cut = readCut(db, world, updateId); }
  finally { db.close(); }
  const files: BaselineReference[] = [];
  const validReference = getValidator('#/definitions/BaselineReference');
  for (const file of cut.references) {
    const path = join(directory, file.ref);
    if (await realpath(path) !== path) {
      throw new Error('Invalid baseline reference: ' + file.ref);
    }
    const digest = await digestFile(path);
    if (file.kind !== 'configuration' && digest !== file.digest) throw new Error('Baseline file changed: ' + file.ref);
    const reference = { kind: file.kind, ref: file.ref, digest };
    if (!validReference(reference)) throw new Error('Invalid copied reference: ' + file.ref);
    files.push(reference);
  }
  return { updateId, commitSequence: cut.commitSequence, databaseDigest: await digestFile(database), references: files };
}

export async function verifyBaseline(
  instanceRoot: string, world: WorldAddress, updateId: string, baseline: SignedBaseline,
): Promise<SignedBaseline> {
  if (!getValidator('#/definitions/SignedBaseline')(baseline) || baseline.manifest.updateId !== updateId) {
    throw new Error('Invalid signed baseline for update');
  }
  const manifest = await inspectBaseline(instanceRoot, world, updateId);
  if (!isDeepStrictEqual(baseline.manifest, manifest)) throw new Error('Signed manifest differs from the snapshot');
  const point = await readFile(join(instanceRoot, buildPublicKeyFile));
  const message = Buffer.from(canonicalOwnerJSON(manifest), 'utf8');
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const { proof } = baseline;
  if (point.length !== 65 || point[0] !== 4 || proof.publicKeyRef !== 'sha256:' + sha256(point) ||
      proof.manifestDigest !== sha256(message)) throw new Error('Baseline manifest or instance key digest mismatch');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  if (!verify('sha256', message, key, Buffer.from(proof.signature, 'base64'))) throw new Error('Invalid baseline signature');
  return baseline;
}
