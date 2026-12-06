import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmodSync, constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildTypeScript, root } from './build.mjs';
import { addOfficeWork, checkUnknown, createOfficeCompany, engineModules, handoffOffice,
  legacyMail, prepareOfficeUpdate, preservedFacts, readBack, runWriter, verifyOfficeFixture, verifyOfficeWork, withOfficeTree } from '../fixtures/upgrades/stage-2.mjs';
import { addPeerAnchor, verifyPeerAnchor, verifyStage3Fixture } from '../fixtures/upgrades/stage-3.mjs';

// --fixtures runs the format proof. The updater passes the real instance root,
// its current company DB copy and older retained directories, newest first.
// The candidate defaults to the just-compiled checkout, before signing/installation.
const { values } = parseArgs({ options: {
  'instance-root': { type: 'string' }, 'database-copy': { type: 'string' },
  candidate: { type: 'string' }, retained: { type: 'string', multiple: true },
  window: { type: 'string' }, 'first-install': { type: 'boolean' }, fixtures: { type: 'boolean' },
  'stage-3-fixtures': { type: 'boolean' },
} });
const formatOnly = values.fixtures;
const stage3Only = values['stage-3-fixtures'];
if ((formatOnly || stage3Only) && Object.keys(values).length !== 1) throw new Error('Fixture modes take no instance or build inputs');
if (!formatOnly && !stage3Only && !values['instance-root']) {
  throw new Error('Supply --instance-root with --database-copy for an upgrade or --first-install for a new instance. Use --fixtures for the local format proof.');
}

// The Stage-3 selector uses the already built native checkout on each site.
if (!stage3Only) buildTypeScript(['apps/engine', 'apps/supervisor']);
const require = createRequire(import.meta.url);
const engineRequire = createRequire(new URL('../apps/engine/package.json', import.meta.url));
const updatePorts = await import(pathToFileURL(engineRequire.resolve('@rawdesk/command-runtime/update-ports')));
const { defaultRollbackWindow, buildManifestFile, runtimeBuildId } = updatePorts;
const { platformLayout } = await import('@rawdesk/contracts/base');
const layout = platformLayout();
const { selectedDirectory, selectDirectory } = engineRequire('../../apps/supervisor/target/src/runtime/launcher.js');
const { getValidator } = await import('@rawdesk/contracts/update/validate');
const { addFormatSample, verifyFormatSample, verifyReaders } = await import('../fixtures/upgrades/format.mjs');
const fixtureDirectory = fileURLToPath(new URL('../fixtures/upgrades/', import.meta.url));

async function retainedBuilds(instance, older, limit, firstInstall) {
  assert.ok(Number.isSafeInteger(limit) && limit >= 1, 'The rollback window must include at least the active build');
  const current = join(realpathSync(instance), layout.instanceFiles.current);
  if (firstInstall) {
    const versions = join(instance, 'versions');
    const installedManifest = existsSync(versions) &&
      readdirSync(versions).some(name => existsSync(join(versions, name, buildManifestFile)));
    assert.ok(!lstatSync(current, { throwIfNoEntry: false }) && !older.length && !installedManifest,
      'First install already has a version');
    return [];
  }
  const versions = realpathSync(join(instance, 'versions'));
  const retained = new Set();
  const selected = join(instance, await selectedDirectory(instance));
  for (const path of [selected, ...older]) {
    const directory = realpathSync(path);
    assert.equal(dirname(directory), versions, 'Retained build belongs to a different instance');
    retained.add(directory);
    if (retained.size === limit) break;
  }
  return [...retained];
}

function installed(directory) {
  return { directory, node: join(directory, layout.versionFiles.node),
    entry: join(directory, layout.versionFiles.binaries, 'engine.js'), presets: join(directory, 'presets') };
}

async function copyCompany(source, instanceRoot, companyId) {
  const path = join(instanceRoot, layout.companyDatabase(companyId));
  mkdirSync(dirname(path), { recursive: true });
  await backup(source, path);
  return { instanceRoot, path };
}

// Keep signed execute bits and verbatim links. Installed directories can be
// read-only; their disposable copies must allow creation and cleanup of children.
function copyCandidate(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(destination, entry.name);
    if (entry.isDirectory()) copyCandidate(from, to);
    else if (entry.isSymbolicLink()) {
      const type = process.platform === 'win32' && statSync(from, { throwIfNoEntry: false })?.isDirectory() ? 'dir' : 'file';
      const target = process.platform === 'win32' ? readlinkSync(from) : readlinkSync(from, { encoding: 'buffer' });
      symlinkSync(target, to, type);
      const mode = lstatSync(from).mode & 0o777;
      if (typeof fs.lchmodSync === 'function' && (lstatSync(to).mode & 0o111) !== (mode & 0o111)) fs.lchmodSync(to, mode);
    }
    else {
      assert.ok(entry.isFile(), 'Unsupported candidate entry: ' + from);
      copyFileSync(from, to, constants.COPYFILE_FICLONE);
    }
  }
  chmodSync(destination, (lstatSync(source).mode & 0o777) | 0o200);
}

async function verifiedBuild(instanceRoot, directory, stagingRoot) {
  const load = engineModules(root);
  const { installedBuildVerifier } = load('../../apps/supervisor/target/src/runtime/launcher.js');
  const { canonicalOwnerJSON } = load('@rawdesk/command-runtime/owner-authorize');
  const point = readFileSync(join(instanceRoot, updatePorts.buildPublicKeyFile));
  assert.ok(point.length === 65 && point[0] === 4);
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  const sha256 = data => createHash('sha256').update(data).digest('hex');
  const signed = JSON.parse(readFileSync(join(directory, buildManifestFile), 'utf8'));
  assert.ok(getValidator('#/definitions/SignedPlatformBuild')(signed), 'Invalid signed build manifest in ' + directory);
  assert.equal(signed.manifest.platform, process.platform, 'Build targets another platform');
  const bytes = Buffer.from(canonicalOwnerJSON(signed.manifest));
  assert.equal(signed.proof.publicKeyRef, 'sha256:' + sha256(point));
  assert.equal(signed.proof.manifestDigest, sha256(bytes));
  assert.ok(verify('sha256', bytes, key, Buffer.from(signed.proof.signature, 'base64')), 'Invalid build signature');
  const { build } = signed.manifest;
  const relative = layout.versionDirectory(build.buildId, build.artifactDigest);
  let layoutRoot = stagingRoot ? dirname(dirname(directory)) : instanceRoot;
  if (stagingRoot && directory !== join(layoutRoot, relative)) {
    // The production verifier hashes a canonical versions/<id> directory. For a
    // loose signed candidate, verify and then execute the same disposable copy.
    layoutRoot = stagingRoot;
    const copy = join(layoutRoot, relative);
    copyCandidate(directory, copy);
    assert.deepEqual(JSON.parse(readFileSync(join(copy, buildManifestFile), 'utf8')), signed);
    directory = copy;
  }
  assert.equal(directory, join(layoutRoot, relative), 'Build directory differs from its manifest');
  await installedBuildVerifier(layoutRoot, async () => signed)(build);
  if (stagingRoot) {
    const { engineVersion } = engineModules(directory)('@rawdesk/command-runtime/update-ports');
    assert.equal(signed.manifest.engineVersion, engineVersion, 'Signed engineVersion differs from the candidate runtime');
  }
  return { directory, manifest: signed.manifest };
}

// Restart using the actual packaged Node, its engine's epoch-guarded writer
// and its supervisor's kernel/socket verification of the original tree.
function reconnect(build, options) {
  const output = execFileSync(build.node, [join(fixtureDirectory, 'stage-2.mjs')], { encoding: 'utf8',
    input: JSON.stringify({ directory: build.directory, ...options }), stdio: ['pipe', 'pipe', 'inherit'] });
  return JSON.parse(output);
}

// Hold an authenticated old response in its own process while the successor
// takes the writer and reconnects. Only then let the late response commit.
async function duringReconnect(build, options, replace) {
  const child = fork(join(fixtureDirectory, 'stage-2.mjs'), [], { execPath: build.node,
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const message = () => Promise.race([once(child, 'message').then(([reply]) => reply),
    exited.then(([code]) => { throw new Error('Reconnect probe exited before replying: ' + code); })]);
  try {
    const ready = message();
    child.send({ directory: build.directory, ...options });
    const { waiting } = await ready;
    const confirmed = await replace();
    assert.equal(confirmed.generation, waiting.generation + 1);
    assert.equal(confirmed.writer.writerEpoch, waiting.writer.writerEpoch + 1);
    const late = message();
    child.send('confirm');
    assert.deepEqual(await late, { rejected: 'WRITE_CONFLICT' });
    assert.deepEqual(await exited, [0, null]);
    return confirmed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

async function checkOffice(temp, instance, candidate, candidateManifest, retained, active, updateId) {
  const previous = installed(retained.directory);
  const current = candidate.directory;
  const office = createOfficeCompany(current, temp, instance);
  return withOfficeTree(current, retained.directory, office, async (identity, inventory) => {
    const sample = addOfficeWork(current, office, identity, active.sourceRepository, updateId, candidateManifest.sourceCommit);
    const publication = await prepareOfficeUpdate(current, sample, retained.manifest.build, candidateManifest);
    const db = new DatabaseSync(sample.path);
    try {
      await handoffOffice(sample, retained.directory, current, candidateManifest.build, publication);
      const cut = db.prepare('SELECT commit_sequence FROM company_state').get().commit_sequence;
      const facts = preservedFacts(db, cut);
      const format = addFormatSample(db);
      verifyOfficeWork(current, db, sample);
      const opts = { toolsDirectory: retained.directory, sample, inventory, format };
      const first = reconnect(candidate, opts);
      const reply = legacyMail(db);
      let written;
      const old = await duringReconnect(candidate, opts, async () => {
        const retired = await handoffOffice(sample, current, retained.directory, retained.manifest.build, publication);
        [written] = runWriter(previous, sample, [reply], retained.manifest.build);
        const confirmed = reconnect(previous, opts);
        assert.deepEqual(confirmed.writer.build, retired.build);
        assert.equal(confirmed.writer.writerEpoch, retired.writerEpoch);
        assert.notEqual(confirmed.writer.engineLaunchId, retired.engineLaunchId);
        return confirmed;
      });
      const restored = await duringReconnect(previous, opts, async () => {
        await handoffOffice(sample, retained.directory, current, candidateManifest.build, publication);
        readBack(candidate, sample, reply, written);
        return reconnect(candidate, opts);
      });
      const connections = [first, old, restored];
      for (const observed of connections) {
        assert.deepEqual(observed.round, sample.round);
        assert.deepEqual(observed.tree, sample.tree);
        assert.deepEqual(observed.proxy, identity.proxy);
        assert.deepEqual(observed.agent, identity.agent);
      }
      const controlGenerations = connections.map(connection => connection.generation);
      const writerEpochs = connections.map(connection => connection.writer.writerEpoch);
      assert.deepEqual(controlGenerations, [identity.header.connectionGeneration + 1, first.generation + 2, first.generation + 4]);
      assert.deepEqual(writerEpochs, [2, 3, 4]);
      assert.deepEqual(preservedFacts(db, cut), facts);
      const accounting = verifyOfficeWork(current, db, sample);
      verifyFormatSample(db, format);
      return { company: sample.company.companyId, session: sample.round.sessionId, tree: sample.tree.treeId,
        reply: reply.params.messageId, writerEpochs, controlGenerations, proxy: first.proxy, agent: first.agent,
        approval: sample.approval.consumptionId,
        usage: sample.permit.consumptionId, chargedConsumption: sample.paid, ...accounting };
    } finally { db.close(); }
  });
}

async function checkBuilds(temp, instanceRoot, history, candidateDirectory, signedManifest) {
  assert.ok(values['database-copy'], 'An upgrade requires --database-copy');
  const candidate = candidateDirectory ? installed(candidateDirectory) : {
    directory: root, node: process.execPath, entry: join(root, 'apps/engine/target/src/main.js'), presets: join(root, 'presets'),
  };
  const { engineVersion } = engineModules(candidate.directory)('@rawdesk/command-runtime/update-ports');
  const retained = [];
  for (const directory of history) retained.push(await verifiedBuild(instanceRoot, directory));
  const installedBuild = retained[0].manifest.build;
  const active = retained[0].manifest;
  assert.equal(active.sourceRepository, active.sourceRepository.toLowerCase());
  // Both a checkout and the updater's pre-signing staging directory need a
  // fixture writer identity distinct from the installed versions.
  const artifactDigest = createHash('sha256').update(readFileSync(join(candidate.directory, 'apps/engine/target/src/main.js')))
    .update(readFileSync(join(candidate.directory, 'apps/engine/target/src/execution/dispatch.js'))).digest('hex');
  const candidateManifest = signedManifest ?? { build: { buildId: artifactDigest, artifactDigest }, sourceCommit: artifactDigest,
    sourceTree: artifactDigest, platform: process.platform, arch: process.arch, engineVersion, sourceRepository: active.sourceRepository };
  assert.equal(candidateManifest.sourceRepository, active.sourceRepository);
  const databaseCopy = realpathSync(resolve(values['database-copy']));
  const before = new DatabaseSync(databaseCopy, { readOnly: true });
  let command, prepared, priorFacts, updateId, originalVersion, cut;
  try {
    command = legacyMail(before);
    const { deviceId, companyId, instanceId } = command.target;
    const live = new DatabaseSync(join(instanceRoot, layout.companyDatabase(companyId)), { readOnly: true });
    try {
      const row = live.prepare('SELECT device_id, instance_id, company_id FROM company_state').get();
      assert.deepEqual([row.device_id, row.instance_id, row.company_id], [deviceId, instanceId, companyId]);
    } finally { live.close(); }
    const envelope = join(dirname(databaseCopy), 'baseline.json');
    if (existsSync(envelope)) {
      const signed = JSON.parse(readFileSync(envelope, 'utf8'));
      updateId = signed.manifest.updateId;
      const { verifyBaseline } = engineModules(retained[0].directory)('@rawdesk/sqlite-store/backup/verify');
      await verifyBaseline(instanceRoot, command.target, updateId, signed);
      if (databaseCopy !== join(instanceRoot, updatePorts.baselinePaths(updateId).database)) {
        const digest = createHash('sha256');
        for await (const bytes of createReadStream(databaseCopy)) digest.update(bytes);
        assert.equal(digest.digest('hex'), signed.manifest.databaseDigest, 'Database copy differs from its signed baseline');
      }
    } else { updateId = randomUUID(); }
    cut = before.prepare('SELECT commit_sequence FROM company_state').get().commit_sequence;
    priorFacts = preservedFacts(before, cut);
    originalVersion = before.prepare('PRAGMA user_version').get().user_version;
    prepared = await copyCompany(before, join(temp, 'candidate'), companyId);
  } finally { before.close(); }
  const writerEpoch = join(candidateDirectory ?? root, 'packages/sqlite-store/target/src/writer-epoch.js');
  const { openRuntimeDatabase, rehearseMigration } = await import(pathToFileURL(writerEpoch));
  const db = openRuntimeDatabase({ path: prepared.path, company: command.target });
  try {
    const { after: versions } = rehearseMigration(db);
    assert.ok(engineVersion >= versions.minimumEngineVersion);
    assert.deepEqual(preservedFacts(db, cut), priorFacts);
    const [receipt] = runWriter(candidate, prepared, [command], installedBuild);
    const sample = addFormatSample(db);
    const peer = Number(versions.schemaVersion) >= 14 ? addPeerAnchor(db, command.target) : undefined;
    assert.deepEqual(verifyFormatSample(db, sample), versions);

    const checked = [];
    for (const [index, { directory, manifest }] of retained.entries()) {
      assert.ok(manifest.engineVersion >= versions.minimumEngineVersion, 'Retained engine is below the database minimum');
      const copy = await copyCompany(db, join(temp, 'rollback-' + index), command.target.companyId);
      const reply = legacyMail(db);
      // Replaying the original command forces the retained reader through its own receipt
      // decoder. Its new command writes mail, per-role delivery and wakeup in the same DB.
      const [replayed, written] = runWriter(installed(directory), copy, [command, reply], installedBuild);
      assert.deepEqual(replayed, receipt);
      assert.ok(written.commitSequence > sample.event.commitSequence);
      readBack(candidate, copy, reply, written);
      const after = new DatabaseSync(copy.path, { readOnly: true });
      try {
        checkUnknown(after, sample, engineModules(directory)('@rawdesk/command-runtime/update-ports'));
        assert.deepEqual(verifyFormatSample(after, sample), versions);
        if (peer) verifyPeerAnchor(after, peer, engineModules(directory)('@rawdesk/command-runtime/update-ports'));
        assert.deepEqual(preservedFacts(after, cut), priorFacts);
      } finally { after.close(); }
      const { deviceId, instanceId } = command.target;
      const office = await checkOffice(join(temp, 'office-' + index), { deviceId, instanceId },
        candidate, candidateManifest, retained[index], active, updateId);
      checked.push({ build: runtimeBuildId(manifest.build), originalCompany: command.target.companyId,
        originalReply: reply.params.messageId, office });
    }
    return { checked, updateId, cut, originalVersion, ...versions, previousPostings: priorFacts['budget.posting'].count,
      consumedApprovals: priorFacts['approvals.consumption'].count };
  } finally { db.close(); }
}

async function verifyRetainedPointer(temp) {
  assert.deepEqual(await retainedBuilds(temp, [], defaultRollbackWindow, true), []);
  const build = { buildId: 'first', artifactDigest: 'a'.repeat(64) };
  const first = join(realpathSync(temp), layout.versionDirectory(build.buildId, build.artifactDigest));
  mkdirSync(first, { recursive: true });
  if (process.platform === 'win32') {
    const { nativeProgram } = createRequire(new URL('../apps/supervisor/package.json', import.meta.url))('@rawdesk/process-platform/process-identity');
    mkdirSync(join(first, 'bin'));
    copyFileSync(nativeProgram(), nativeProgram(first));
  }
  await selectDirectory(temp, build);
  assert.deepEqual(await retainedBuilds(temp, [], defaultRollbackWindow, false), [first]);
  await assert.rejects(() => retainedBuilds(temp, [], defaultRollbackWindow, true));
}

const temp = mkdtempSync(join(tmpdir(), 'rawdesk-compat-'));
try {
  if (stage3Only || formatOnly) {
    await verifyRetainedPointer(temp);
    const stage3 = verifyStage3Fixture(temp, join(root, 'packages/sqlite-store/migrations'),
      engineRequire('@rawdesk/sqlite-store/company-db'), updatePorts);
    console.log(JSON.stringify({ check: 'stage-3-fixtures', ...stage3 }));
  }
  if (formatOnly) {
    execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck',
      '--allowImportingTsExtensions', '--module', 'NodeNext', '--target', 'ES2024',
      join(fixtureDirectory, 'previous-reader.ts'), join(fixtureDirectory, 'current-reader.ts')], { stdio: 'inherit' });
    const versions = verifyReaders(temp, join(root, 'packages/sqlite-store/migrations'), updatePorts);
    const office = await verifyOfficeFixture(root, join(temp, 'office'));
    console.log(JSON.stringify({ check: 'format-fixtures', ...versions, initialHistory: 0, firstUpgradeHistory: 1, office }));
  } else if (!stage3Only) {
    const instance = realpathSync(values['instance-root']);
    const history = await retainedBuilds(instance, values.retained ?? [], Number(values.window ?? defaultRollbackWindow), values['first-install']);
    const candidateDirectory = values.candidate && realpathSync(values.candidate);
    assert.ok(!history.includes(candidateDirectory), 'Candidate and retained builds must be distinct');
    const signed = candidateDirectory && lstatSync(join(candidateDirectory, buildManifestFile), { throwIfNoEntry: false })
      ? await verifiedBuild(instance, candidateDirectory, join(temp, 'signed-candidate')) : undefined;
    const result = history.length
      ? await checkBuilds(temp, instance, history, signed?.directory ?? candidateDirectory, signed?.manifest) : { checked: [] };
    console.log(JSON.stringify({ check: 'retained-builds', ...result }));
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
