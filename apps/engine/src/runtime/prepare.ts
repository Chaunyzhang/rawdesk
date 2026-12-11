import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { worldFile, type Start } from './writer-config.js';
import { mkdtemp, rm, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import type { EngineEndpointRegistration, RuntimeStatus } from '@rawdesk/contracts/base';
import type { BuildRef, SignedBaseline, SignedBuild, WriterIdentity } from '@rawdesk/contracts/update';
import type { PreparedLaunch } from '@rawdesk/command-runtime/activation';
import { engineVersion, runtimeBuildId } from '@rawdesk/command-runtime/update-ports';
import { engineAt, listenLocal, localFailure } from '@rawdesk/device-transport/local';
import { verifyBaseline } from '@rawdesk/sqlite-store/backup/verify';
import { verifyWorld, watermark, type WorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { checkWorldSchema, openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';

type SpaceClaim = { directory: string; additionalBytes: number };
export interface PreparationSpace {
  temporaryDirectory: string;
  walGrowthBytes: number;
  assets: SpaceClaim[];
  // The live proxy supplies the occupied bytes and its existing spool capacity.
  proxies: (SpaceClaim & { treeId: string; unconfirmedBytes: number; capacityBytes: number })[];
}

function bytes(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid preflight byte count');
  return BigInt(value);
}

async function checkSpace(database: string, space: PreparationSpace) {
  const dbBytes = (await stat(database, { bigint: true })).size;
  let walBytes = 0n;
  try { walBytes = (await stat(database + '-wal', { bigint: true })).size; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const growth = bytes(space.walGrowthBytes);
  const volumes = new Map<bigint, { path: string; required: bigint; uses: string[] }>();
  async function reserve(path: string, required: bigint, use: string) {
    const { dev } = await stat(path, { bigint: true });
    const volume = volumes.get(dev) ?? { path, required: 0n, uses: [] };
    volume.required += required;
    volume.uses.push(use);
    volumes.set(dev, volume);
  }
  await reserve(space.temporaryDirectory, dbBytes + walBytes + growth, 'migration copy');
  await reserve(dirname(database), growth, 'world WAL');
  for (const asset of space.assets) await reserve(asset.directory, bytes(asset.additionalBytes), 'assets');
  for (const proxy of space.proxies) {
    const needed = bytes(proxy.additionalBytes);
    const shortage = bytes(proxy.unconfirmedBytes) + needed - bytes(proxy.capacityBytes);
    if (shortage > 0n) throw new Error(`Proxy ${proxy.treeId} buffer short by ${shortage} bytes`);
    await reserve(proxy.directory, needed, 'proxy ' + proxy.treeId);
  }
  for (const { path, required, uses } of volumes.values()) {
    const fs = await statfs(path, { bigint: true });
    const shortage = required - fs.bavail * fs.bsize;
    if (shortage > 0n) throw new Error(`${path} short by ${shortage} bytes for ${uses.join(', ')}`);
  }
}

export interface CandidatePreparation {
  instanceRoot: string;
  database: WorldDatabase;
  previousWriter: WriterIdentity;
  updateId: string;
  nextBuild: BuildRef;
  nextEngineLaunchId: string;
  space: PreparationSpace;
  // Native updater verification of the installed version and its artifact bytes.
  verifyInstalled(build: BuildRef): Promise<SignedBuild>;
  // Load this build's dependencies against this copy and negotiate its private launch endpoint.
  probe(copy: WorldDatabase, endpoint: EngineEndpointRegistration): Promise<RuntimeStatus>;
  // Sent to the incumbent world's writer only after all isolated checks succeed.
  recordPrepared(previousWriter: WriterIdentity, prepared: PreparedLaunch): Promise<void>;
}

// running is the identity of this candidate process supplied by the trusted
// engine bootstrap. The supervisor's requested target is checked independently.
export async function prepareCandidate(running: Pick<RuntimeStatus, 'instance' | 'engineLaunchId' | 'buildId'>,
  options: CandidatePreparation): Promise<PreparedLaunch> {
  const { database, previousWriter, updateId, nextBuild, nextEngineLaunchId, instanceRoot, space } = options;
  const { world } = database;
  const instance = { deviceId: world.deviceId, instanceId: world.instanceId };
  if (!same(previousWriter.world, world) || nextEngineLaunchId === previousWriter.engineLaunchId ||
      !same(running.instance, instance) || running.engineLaunchId !== nextEngineLaunchId || running.buildId !== runtimeBuildId(nextBuild)) {
    throw new Error('Candidate requires its own launch in the same world');
  }
  const installed = await options.verifyInstalled(nextBuild);
  if (!same(installed.manifest.build, nextBuild) || installed.manifest.engineVersion !== engineVersion) {
    throw new Error('Installed candidate differs from the running preflight build');
  }
  await checkSpace(database.path, space);
  const directory = await mkdtemp(join(space.temporaryDirectory, 'candidate-'));
  try {
    const copy: WorldDatabase = { world, path: join(directory, 'world.sqlite'),
      ...(database.testSkipFullfsync && { testSkipFullfsync: true }),
      ...(database.testSkipSync && { testSkipSync: true }) };
    // The source side only takes an online backup. In particular rollback rehearses
    // the present schema and facts, even if the first backup predates the upgrade.
    const source = new DatabaseSync(database.path, { readOnly: true });
    try {
      verifyWorld(source, world);
      await backup(source, copy.path);
    } finally { source.close(); }
    const isolated = openRuntimeDatabase(copy);
    let prepared: PreparedLaunch;
    let sequence: number;
    try {
      const get = isolated.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
      const holder = get.get('runtime.writer', 'current');
      const baselineRow = get.get('runtime.baseline', updateId);
      const buildRow = get.get('runtime.build', updateId);
      if (!holder || !same(JSON.parse(String(holder.value_json)), previousWriter) || !baselineRow || !buildRow) {
        throw new Error('Current world copy lacks the expected writer or update publications');
      }
      const build: SignedBuild = JSON.parse(String(buildRow.value_json));
      const baseline: SignedBaseline = JSON.parse(String(baselineRow.value_json));
      if (same(build.manifest.build, nextBuild)) {
        if (!same(build, installed)) throw new Error('Registered signed build differs');
        await verifyBaseline(instanceRoot, world, updateId, baseline);
      }
      prepared = { previousWriter, updateId, nextBuild, nextEngineLaunchId, firstBaselineDigest: baseline.proof.manifestDigest,
        ...checkWorldSchema(isolated) };
      // Commit a write only on the disposable database and read it on a fresh connection.
      sequence = watermark(isolated) + 1;
      isolated.prepare('UPDATE world_state SET commit_sequence=? WHERE singleton=1').run(sequence);
    } finally { isolated.close(); }

    const reader = new DatabaseSync(copy.path, { readOnly: true });
    try {
      if (watermark(reader) !== sequence) throw new Error('Isolated write was not durable');
      const registration = { ...running.instance, engineLaunchId: running.engineLaunchId };
      const status = (): RuntimeStatus => ({ instance, engineLaunchId: running.engineLaunchId, buildId: running.buildId,
        worlds: [{ world, commitSequence: watermark(reader) }] });
      const listener = await listenLocal({ instanceId: world.instanceId, instanceRoot }, nextEngineLaunchId,
        async function* ({ kind, request }, source) {
          if (!same(source, instance) || kind !== 'query' || request.method !== 'runtime.status') {
            throw localFailure('ACCESS_DENIED', request.commandId);
          }
          yield status();
        });
      try {
        if (!same(await options.probe(copy, registration), status())) throw new Error('Candidate protocol probe differs');
      } finally { await listener.close(); }
    } finally { reader.close(); }
    await options.recordPrepared(previousWriter, prepared);
    return prepared;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function prepareForSupervisor(options: Start, p: NonNullable<Start['prepare']>) {
  await prepareCandidate({ instance: options.instance, engineLaunchId: options.launch, buildId: basename(process.cwd()) }, {
    ...p, instanceRoot: options.endpoint.instanceRoot,
    database: { path: worldFile(options, p.previousWriter.world.worldId), world: p.previousWriter.world },
    verifyInstalled: async () => p.signed,
    probe: (_copy, registration) => engineAt(options.endpoint, registration.engineLaunchId).query({
      method: 'runtime.status', protocolMajor: 1, commandId: randomUUID(), target: options.instance, params: {},
    }),
    async recordPrepared(_writer, prepared) {
      const reply = once(process, 'message');
      process.send!({ prepared });
      const [ack] = await reply;
      if (ack?.prepared !== prepared.nextEngineLaunchId) {
        if (ack?.error && typeof ack.error === 'object') throw ack.error;
        throw new Error(ack?.error ?? 'Preparation was not committed on the original writer');
      }
    },
  }).catch(async error => {
    const preparationError = error instanceof Error && !('code' in error) ? error.message
      : error instanceof Error ? { ...error, message: error.message } : error;
    if (process.connected) await new Promise<void>(done => process.send!({ preparationError }, undefined, undefined, () => done()));
    throw error;
  });
}
