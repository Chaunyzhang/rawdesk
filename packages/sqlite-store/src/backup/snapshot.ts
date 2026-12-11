import { replaceFile, syncDirectory } from '@rawdesk/process-platform/files';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { baselinePaths, type UpdaterPort } from '@rawdesk/command-runtime/update-ports';
import type { BaselineReference, SignedBaseline } from '@rawdesk/contracts/update';
import { verifyWorld, type WorldDatabase } from '../world-db.js';
import { inspectBaseline, openBaselineCopy, readCut, verifyBaseline, type ConfigurationVersion } from './verify.js';

export const baselineManifestFile = 'baseline.json';
export const retentionRef = { domain: 'backups.retention', id: 'world' } as const;
type Job = { updateId: string; jobId: string; engineLaunchId: string };
type Published = { state: 'published'; baseline: SignedBaseline };
type Active = { state: 'active'; job: Job };
type Mutation =
  | { operation: 'claim'; job: Job; stoppedLaunchId?: string }
  | { operation: 'publish'; job: Job; baseline: SignedBaseline }
  | { operation: 'release'; job: Job };
type WriterReply = Published | Active | { state: 'claimed' | 'released' };

// Dispatch on the trusted world writer. An active row retains source files from
// collection. stoppedLaunchId is supplied only after the old backup owner has exited.
export function applyBaselineMutation(tx: WriteTransaction, request: Mutation): WriterReply {
  const { job } = request;
  const ref = { domain: 'runtime.baseline', id: job.updateId };
  const published = tx.readRow(ref);
  if (published) return { state: 'published', baseline: published.value as SignedBaseline };
  const previous = tx.readRow(retentionRef);
  const version = previous?.version ?? 0;
  const active = previous?.value.job as Job | undefined;
  function retain(value: Record<string, unknown>) {
    tx.apply({ rows: [{ ref: retentionRef, expectedVersion: version, next: { version: version + 1, value } }] });
  }
  if (request.operation === 'claim') {
    if (active && active.engineLaunchId !== request.stoppedLaunchId) return { state: 'active', job: active };
    retain({ job });
    return { state: 'claimed' };
  }
  if (!isDeepStrictEqual(job, active)) throw new Error('Baseline retention belongs to another job');
  if (request.operation === 'publish') {
    if (request.baseline.manifest.updateId !== job.updateId) throw new Error('Baseline publication update mismatch');
    tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: request.baseline } }] });
    retain({});
    return { state: 'published', baseline: request.baseline };
  }
  retain({});
  return { state: 'released' };
}

export interface BaselinePreparation {
  database: WorldDatabase;
  onDatabaseCopy?(phase: 'started' | 'completed'): void;
  instanceRoot: string;
  engineLaunchId: string;
  stoppedLaunchId?: string;
  write(request: Mutation): Promise<WriterReply>;
  configurationFile(version: ConfigurationVersion): Promise<{ file: string; digest: string }>;
  pinReferences(files: readonly (BaselineReference & { file: string; bytes?: number })[], directory: string): Promise<BaselineReference[]>;
  updater: Pick<UpdaterPort, 'signBaseline'>;
  /** Test-only override for directory rename (e.g. simulating Windows EPERM). Production callers leave unset. */
  testRename?: typeof rename;
}

async function syncFile(path: string) {
  const handle = await open(path, process.platform === 'win32' ? 'r+' : 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function readSignedFile(directory: string): Promise<SignedBaseline | undefined> {
  try { return JSON.parse(await readFile(join(directory, baselineManifestFile), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function prepareSignedCandidate(options: BaselinePreparation, updateId: string, directory: string) {
  const { database } = options;
  const skipSync = Boolean(database.testSkipSync);
  const skipFullfsync = Boolean(database.testSkipSync || database.testSkipFullfsync);
  const filename = basename(baselinePaths(updateId).database);
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  // Reclaim the unpublished workspace left by a stopped backup owner on its next job.
  const key = createHash('sha256').update(database.world.worldId).digest('hex');
  const workspace = join(parent, '.preparing-' + key);
  const temporary = join(workspace, 'candidate');
  await rm(workspace, { recursive: true, force: true });
  let installedUnsigned = false;
  try {
    await mkdir(temporary, { recursive: true, mode: 0o700 });
    const destination = join(temporary, filename);
    const reader = new DatabaseSync(database.path, { readOnly: true });
    let cut;
    try {
      reader.exec('BEGIN');
      cut = readCut(reader, database.world, updateId);
      const copying = backup(reader, destination);
      options.onDatabaseCopy?.('started');
      await copying;
      options.onDatabaseCopy?.('completed');
      reader.exec('COMMIT');
    } finally { reader.close(); }

    // A standalone reader must be able to open page one without a WAL or shared-memory file.
    const standalone = new DatabaseSync(destination);
    try {
      standalone.exec(skipSync ? 'PRAGMA synchronous=OFF; PRAGMA fullfsync=OFF; PRAGMA journal_mode=MEMORY'
        : `PRAGMA synchronous=FULL; PRAGMA fullfsync=${skipFullfsync ? 'OFF' : 'ON'}; PRAGMA journal_mode=DELETE`);
    } finally { standalone.close(); }

    const copy = openBaselineCopy(destination);
    let pinned;
    try {
      const copied = readCut(copy, database.world, updateId);
      if (!isDeepStrictEqual(copied, cut)) throw new Error('Copied commit sequence or reference set differs from the fixed cut');
      const files = [];
      for (const source of copied.references) {
        if (source.kind === 'configuration') {
          const { file, digest } = await options.configurationFile(source.configuration);
          files.push({ kind: source.kind, ref: source.ref, file, digest });
        } else {
          files.push(source);
        }
      }
      pinned = await options.pinReferences(files, temporary);
    } finally { copy.close(); }
    if (!skipSync) {
      await syncFile(destination);
      await syncDirectory(temporary);
    }

    const move = options.testRename ?? rename;
    // Only an unsigned candidate can be left here by an interrupted attempt.
    // The exclusive world claim covers candidate replacement through publication.
    try {
      await move(temporary, directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && code === 'EPERM') {
        const existing = await lstat(directory).catch(() => undefined);
        if (!existing?.isDirectory()) throw error;
      } else if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
      const old = openBaselineCopy(join(directory, filename));
      try { verifyWorld(old, database.world); } finally { old.close(); }
      if (await readSignedFile(directory)) throw new Error('Baseline already signed');
      await move(directory, join(workspace, 'discarded'));
      await move(temporary, directory);
    }
    installedUnsigned = true;
    if (!skipSync) {
      await syncDirectory(parent);
      await syncDirectory(dirname(parent));
    }
    const manifest = await inspectBaseline(options.instanceRoot, database.world, updateId);
    if (manifest.commitSequence !== cut.commitSequence || !isDeepStrictEqual(manifest.references, pinned)) {
      throw new Error('Prepared baseline differs from the fixed cut or pinned files');
    }
    const reply = await options.updater.signBaseline(structuredClone(manifest));
    if (!isDeepStrictEqual(reply.manifest, manifest)) throw new Error('Updater returned a different baseline manifest');
    const signed = await verifyBaseline(options.instanceRoot, database.world, updateId, reply);
    const destinationEnvelope = join(directory, baselineManifestFile);
    const envelope = process.platform === 'win32' ? destinationEnvelope + '.tmp' : join(workspace, baselineManifestFile);
    await writeFile(envelope, JSON.stringify(signed), { flag: 'wx', mode: 0o600, flush: !skipSync });
    if (process.platform === 'win32') await (skipSync ? rename(envelope, destinationEnvelope) : replaceFile(envelope, destinationEnvelope));
    else await rename(envelope, destinationEnvelope);
    installedUnsigned = false; // A failed world commit can now resume from this envelope.
    await rm(workspace, { recursive: true });
    return signed;
  } catch (error) {
    const discard = installedUnsigned ? [directory, workspace] : [workspace];
    await Promise.allSettled(discard.map(path => rm(path, { recursive: true, force: true })));
    throw error;
  }
}

export async function prepareBaseline(options: BaselinePreparation, updateId: string): Promise<Published | Active> {
  const { database, instanceRoot, engineLaunchId, write } = options;
  const job = { updateId, engineLaunchId, jobId: randomUUID() };
  const directory = join(await realpath(instanceRoot), baselinePaths(updateId).directory);
  const claim = await write({ operation: 'claim', job, ...(options.stoppedLaunchId && { stoppedLaunchId: options.stoppedLaunchId }) });
  if (claim.state === 'active') return claim;
  if (claim.state === 'published') {
    const file = await readSignedFile(directory);
    if (!isDeepStrictEqual(file, claim.baseline)) throw new Error('Published baseline manifest missing or changed');
    await verifyBaseline(instanceRoot, database.world, updateId, claim.baseline);
    return claim;
  }
  if (claim.state !== 'claimed') throw new Error('Baseline job was not registered');
  try {
    let signed = await readSignedFile(directory);
    if (signed === undefined) {
      signed = await prepareSignedCandidate(options, updateId, directory);
    } else {
      await verifyBaseline(instanceRoot, database.world, updateId, signed);
    }
    if (!database.testSkipSync) await syncDirectory(directory);
    const result = await write({ operation: 'publish', job, baseline: signed });
    if (result.state !== 'published' || !isDeepStrictEqual(result.baseline, signed)) throw new Error('Baseline publication mismatch');
    return result;
  } catch (error) {
    try { await write({ operation: 'release', job }); }
    catch (releaseError) {
      throw new AggregateError([error, releaseError], error instanceof Error ? error.message : String(error), { cause: error });
    }
    throw error;
  }
}
