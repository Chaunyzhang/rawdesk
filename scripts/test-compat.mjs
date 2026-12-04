import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildTypeScript, root } from './build.mjs';

// --fixtures runs the format proof. The updater passes the real instance root,
// its current company DB copy and older retained directories, newest first.
// The candidate defaults to the just-compiled checkout, before signing/installation.
const { values } = parseArgs({ options: {
  'instance-root': { type: 'string' }, 'database-copy': { type: 'string' },
  candidate: { type: 'string' }, retained: { type: 'string', multiple: true },
  window: { type: 'string' }, 'first-install': { type: 'boolean' }, fixtures: { type: 'boolean' },
} });
const formatOnly = values.fixtures;
if (formatOnly && Object.keys(values).length !== 1) throw new Error('--fixtures takes no instance or build inputs');
if (!formatOnly && !values['instance-root']) {
  throw new Error('Supply --instance-root with --database-copy for an upgrade or --first-install for a new instance. Use --fixtures for the local format proof.');
}

buildTypeScript(['packages/command-runtime']);
const require = createRequire(import.meta.url);
const engineRequire = createRequire(new URL('../apps/engine/package.json', import.meta.url));
const updatePorts = await import(pathToFileURL(engineRequire.resolve('@rawdesk/command-runtime/update-ports')));
const { defaultRollbackWindow, buildManifestFile, runtimeBuildId } = updatePorts;
const { macOSLayout } = await import('@rawdesk/contracts/base');
const { getValidator } = await import('@rawdesk/contracts/update/validate');
const { addFormatSample, verifyFormatSample, verifyReaders } = await import('../fixtures/upgrades/format.mjs');
const fixtureDirectory = fileURLToPath(new URL('../fixtures/upgrades/', import.meta.url));

function retainedBuilds(instance, older, limit, firstInstall) {
  assert.ok(Number.isSafeInteger(limit) && limit >= 1, 'The rollback window must include at least the active build');
  const current = join(realpathSync(instance), macOSLayout.instanceFiles.current);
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
  for (const path of [current, ...older]) {
    const directory = realpathSync(path);
    assert.equal(dirname(directory), versions, 'Retained build belongs to a different instance');
    retained.add(directory);
    if (retained.size === limit) break;
  }
  return [...retained];
}

function installed(directory) {
  return { node: join(directory, macOSLayout.versionFiles.node),
    entry: join(directory, macOSLayout.versionFiles.binaries, 'engine.js'), presets: join(directory, 'presets') };
}

function runWriter(build, database, commands, installedBuild) {
  const output = execFileSync(build.node, [join(fixtureDirectory, 'probe-writer.mjs'), build.entry, build.presets],
    { input: JSON.stringify({ ...database, commands, installedBuild }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  return JSON.parse(output);
}

async function copyCompany(source, instanceRoot, companyId) {
  const path = macOSLayout.companyDatabase(instanceRoot, companyId);
  mkdirSync(dirname(path), { recursive: true });
  await backup(source, path);
  return { instanceRoot, path };
}

function mail(db) {
  const row = db.prepare(`SELECT s.device_id, s.instance_id, s.company_id,
    json_extract(o.value_json, '$.roleIds[0]') AS role_id, json_extract(b.value_json, '$.workspace') AS workspace
    FROM company_state s JOIN current_rows o ON o.domain = 'organization.company' AND o.id = s.company_id
    JOIN current_rows b ON b.domain = 'organization.business' AND b.id = json_extract(o.value_json, '$.businessId')`).get();
  assert.ok(row?.role_id && row.workspace, 'The current database copy must contain an initialized company and role');
  const target = { deviceId: row.device_id, instanceId: row.instance_id, companyId: row.company_id };
  return { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.send', target, params: {
    messageId: randomUUID(), conversationId: 'owner/' + row.role_id, body: 'RawDesk compatibility check',
    workspace: JSON.parse(row.workspace), recipients: [{ ...target, roleId: row.role_id }],
  } };
}

async function checkBuilds(temp, instanceRoot, history) {
  assert.ok(values['database-copy'], 'An upgrade requires --database-copy');
  const candidateDirectory = values.candidate && realpathSync(values.candidate);
  assert.ok(!history.includes(candidateDirectory), 'Candidate and retained builds must be distinct');
  const candidate = candidateDirectory ? installed(candidateDirectory) : {
    node: process.execPath, entry: join(root, 'apps/engine/target/src/main.js'), presets: join(root, 'presets'),
  };
  const retained = history.map(directory => {
    const signed = JSON.parse(readFileSync(join(directory, buildManifestFile), 'utf8'));
    assert.ok(getValidator('#/definitions/SignedBuild')(signed), 'Invalid retained build manifest in ' + directory);
    assert.equal(runtimeBuildId(signed.manifest.build), basename(directory));
    return { directory, manifest: signed.manifest };
  });
  const installedBuild = retained[0].manifest.build;
  const before = new DatabaseSync(resolve(values['database-copy']), { readOnly: true });
  let command, prepared;
  try {
    command = mail(before);
    const { companyId, instanceId } = command.target;
    const live = new DatabaseSync(macOSLayout.companyDatabase(instanceRoot, companyId), { readOnly: true });
    try {
      assert.equal(live.prepare('SELECT instance_id FROM company_state').get()?.instance_id, instanceId,
        'Database and retained builds belong to different instances');
    } finally { live.close(); }
    prepared = await copyCompany(before, join(temp, 'candidate'), companyId);
  } finally { before.close(); }
  const writerEpoch = join(candidateDirectory ?? root, 'packages/sqlite-store/target/src/writer-epoch.js');
  const { openRuntimeDatabase, rehearseMigration } = await import(pathToFileURL(writerEpoch));
  const db = openRuntimeDatabase({ path: prepared.path, company: command.target });
  try {
    const { after: versions } = rehearseMigration(db);
    const [receipt] = runWriter(candidate, prepared, [command], installedBuild);
    const sample = addFormatSample(db);
    assert.deepEqual(verifyFormatSample(db, sample), versions);
    const reply = mail(db);

    const checked = [];
    for (const [index, { directory, manifest }] of retained.entries()) {
      assert.ok(manifest.engineVersion >= versions.minimumEngineVersion, 'Retained engine is below the database minimum');
      const copy = await copyCompany(db, join(temp, 'rollback-' + index), command.target.companyId);
      // Replaying the original command forces the retained reader through its own receipt
      // decoder. Its new command writes mail, per-role delivery and wakeup in the same DB.
      const [replayed, written] = runWriter(installed(directory), copy, [command, reply], installedBuild);
      assert.deepEqual(replayed, receipt);
      assert.ok(written.commitSequence > sample.event.commitSequence);
      const after = new DatabaseSync(copy.path, { readOnly: true });
      try { assert.deepEqual(verifyFormatSample(after, sample), versions); } finally { after.close(); }
      const [readBack] = runWriter(candidate, copy, [reply], installedBuild);
      assert.deepEqual(readBack, written);
      checked.push(basename(directory));
    }
    return { checked, ...versions };
  } finally { db.close(); }
}

const temp = mkdtempSync(join(tmpdir(), 'rawdesk-compat-'));
try {
  if (formatOnly) {
    execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck',
      '--allowImportingTsExtensions', '--module', 'NodeNext', '--target', 'ES2024',
      join(fixtureDirectory, 'previous-reader.ts'), join(fixtureDirectory, 'current-reader.ts')], { stdio: 'inherit' });
    const versions = verifyReaders(temp, join(root, 'packages/sqlite-store/migrations'), updatePorts);
    assert.deepEqual(retainedBuilds(temp, [], defaultRollbackWindow, true), []);
    const first = join(realpathSync(temp), 'versions', 'first');
    mkdirSync(first, { recursive: true });
    symlinkSync(first, join(temp, macOSLayout.instanceFiles.current));
    assert.deepEqual(retainedBuilds(temp, [], defaultRollbackWindow, false), [first]);
    assert.throws(() => retainedBuilds(temp, [], defaultRollbackWindow, true));
    console.log(JSON.stringify({ check: 'format-fixtures', ...versions, initialHistory: 0, firstUpgradeHistory: 1 }));
  } else {
    const instance = realpathSync(values['instance-root']);
    const history = retainedBuilds(instance, values.retained ?? [], Number(values.window ?? defaultRollbackWindow), values['first-install']);
    const result = history.length ? await checkBuilds(temp, instance, history) : { checked: [] };
    console.log(JSON.stringify({ check: 'retained-builds', ...result }));
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
