import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { it } from 'vitest';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { baselinePaths, buildPublicKeyFile } from '@rawdesk/command-runtime/update-ports';
import type { BaselineManifest, SignedBaseline } from '@rawdesk/contracts/update';
import { applyBaselineMutation, baselineManifestFile, prepareBaseline, retentionRef,
  type BaselinePreparation } from '@rawdesk/sqlite-store/backup/snapshot';
import { verifyBaseline } from '@rawdesk/sqlite-store/backup/verify';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { caller, world, letter } from '../task-2/letter.js';

// Use the engine's installed artifact store, as in production wiring.
const engine = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { pinReferences } = engine('@rawdesk/artifact-store/pin-references') as {
  pinReferences(...args: [...Parameters<BaselinePreparation['pinReferences']>, Record<'asset' | 'configuration' | 'segment', string>]):
    ReturnType<BaselinePreparation['pinReferences']>;
};
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('rejects incomplete baselines and reuses the first verified publication after later writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rawdesk-baseline-'));
  const database = { world, path: join(root, 'live.sqlite') };
  const db = openWorldDatabase(database);
  const writer = worldTransactions(db, world);
  let command = 0;
  function commit<R extends Record<string, unknown>>(run: (tx: WriteTransaction) => R): R {
    const request = letter(++command);
    const receipt = writer.commit<R>(request, caller, tx => ({ status: 'applied', commandId: request.commandId,
      commitSequence: tx.commitSequence, result: run(tx) }));
    assert.equal(receipt.status, 'applied');
    return receipt.result;
  }
  function put(domain: string, id: string, value: Record<string, unknown>) {
    commit(tx => {
      tx.apply({ rows: [{ ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } }] });
      return {};
    });
  }
  function getRow(domain: string, id: string) {
    const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return row && JSON.parse(String(row.value_json));
  }

  try {
    const source = join(root, 'sources');
    await mkdir(source);
    const preset = new URL('../../../../presets/default/', import.meta.url);
    const files = new Map<string, Buffer>([
      ['report', Buffer.from('delivery')], ['sealed.zst', zstdCompressSync(Buffer.from('sealed segment bytes'))],
      ['preset', await readFile(new URL('world.json', preset))], ['leader', await readFile(new URL('roles/leader.json', preset))],
      ['settings', Buffer.from('managed role configuration v1')], ['account', Buffer.from('managed account options v2')],
    ]);
    for (const [name, bytes] of files) await writeFile(join(source, name), bytes);
    const holder = { deviceId: world.deviceId, instanceId: world.instanceId };
    const report = files.get('report')!;
    put('artifacts.version', JSON.stringify([holder.deviceId, holder.instanceId, 'report', 1]), {
      ref: { holder, artifactId: 'report', version: 1, digest: sha256(report) }, contentRef: 'report',
      byteLength: report.length, assignmentId: 'a', worktreeId: 'wt', commit: '1'.repeat(40), tests: [],
    });
    const streamKey = ['launch', 'tree', 1, 'rawOutput'];
    const segment = files.get('sealed.zst')!;
    put('artifacts.rawSegment', JSON.stringify([...streamKey, 1]), { scope: 'node', worldId: world.worldId, scopeId: 'b', attemptId: 'r1',
      tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 }, stream: 'rawOutput', first: 1, last: 1,
      file: 'sealed.zst', bytes: segment.length, sha256: sha256(segment) });
    put('artifacts.archivePosition', JSON.stringify(streamKey), {
      position: { stream: 'rawOutput', consumer: 'archive', contiguousThrough: 1, gaps: [] }, pending: [],
    });
    const role = { ...world, roleId: 'leader' };
    put('occupancy.current', 'leader', { role, execution: holder, sessionId: 'session',
      accountRef: 'profile', accountConfigVersion: '2', settingsVersion: '1' });
    put('organization.world', world.worldId, { world, presetId: 'default', presetVersion: 1 });
    put('organization.role', 'leader', { address: role, key: 'leader', presetId: 'default', presetVersion: 1 });

    const updateId = 'update-27';
    put('runtime.updateTicket', 'consumed', { updateId, world, consumption: { consumptionId: 'consumed' } });
    const directory = join(root, baselinePaths(updateId).directory);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    assert.ok(x && y);
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
    await writeFile(join(root, buildPublicKeyFile), point);
    function signed(manifest: BaselineManifest): SignedBaseline {
      const content = Buffer.from(canonicalOwnerJSON(manifest));
      return { manifest, proof: { manifestDigest: sha256(content), publicKeyRef: 'sha256:' + sha256(point),
        signature: sign('sha256', content, privateKey).toString('base64') } };
    }

    const faults = [
      ['missing', /ENOENT/], ['omit', /different baseline manifest/], ['cut', /differs from the snapshot/],
    ] as const;
    let fault: typeof faults[number][0] | undefined;
    let signCalls = 0;
    const options: BaselinePreparation = {
      database, instanceRoot: root, engineLaunchId: 'engine-27',
      write: async mutation => commit(tx => applyBaselineMutation(tx, mutation)),
      configurationFile: async config => {
        assert.equal(config.version, config.kind === 'account' ? '2' : '1');
        const file = config.roleKey ?? config.kind;
        return { file, digest: sha256(files.get(file)!) };
      },
      pinReferences: (list, destination) => {
        assert.equal(getRow(retentionRef.domain, retentionRef.id).job.updateId, updateId);
        return pinReferences(list, destination, { asset: source, segment: source, configuration: source });
      },
      updater: { signBaseline: async manifest => {
        signCalls++;
        assert.deepEqual(manifest.references.map(ref => ref.kind).sort(),
          ['asset', 'configuration', 'configuration', 'configuration', 'configuration', 'segment']);
        if (fault === 'missing') await unlink(join(directory, manifest.references[0]!.ref));
        if (fault === 'omit') return signed({ ...manifest, references: manifest.references.slice(1) });
        if (fault === 'cut') {
          const copy = new DatabaseSync(join(directory, 'world.sqlite'));
          try { copy.exec('UPDATE world_state SET commit_sequence=commit_sequence+1'); }
          finally { copy.close(); }
        }
        return signed(manifest);
      } },
    };

    for (const [mode, error] of faults) {
      fault = mode;
      await assert.rejects(prepareBaseline(options, updateId), error);
      assert.equal(getRow('runtime.baseline', updateId), undefined);
      assert.deepEqual(getRow(retentionRef.domain, retentionRef.id), {});
      await assert.rejects(stat(directory), { code: 'ENOENT' });
    }

    fault = undefined;
    const first = await prepareBaseline(options, updateId);
    assert.equal(first.state, 'published');
    const envelope: SignedBaseline = JSON.parse(await readFile(join(directory, baselineManifestFile), 'utf8'));
    assert.deepEqual(envelope, first.baseline);
    assert.deepEqual(getRow('runtime.baseline', updateId), envelope);
    const { manifest } = envelope;
    const copy = new DatabaseSync(join(directory, 'world.sqlite'), { readOnly: true });
    try {
      assert.equal(copy.prepare('PRAGMA journal_mode').get()?.journal_mode, 'delete');
      assert.equal(watermark(copy), manifest.commitSequence);
    } finally { copy.close(); }
    assert.deepEqual((await readdir(directory)).sort(), [baselineManifestFile, 'world.sqlite', 'files'].sort());
    await assert.rejects(verifyBaseline(root, world, updateId, signed({ ...manifest,
      references: manifest.references.slice(1) })), /differs from the snapshot/);
    await assert.rejects(verifyBaseline(root, world, updateId, signed({ ...manifest,
      commitSequence: manifest.commitSequence + 1 })), /differs from the snapshot/);

    await rm(source, { recursive: true });
    put('proof', 'later', { text: 'new write' });
    assert.ok(watermark(db) > manifest.commitSequence);
    assert.deepEqual(await prepareBaseline(options, updateId), first);
    assert.equal(signCalls, 4);
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='runtime.baseline'").get()?.n, 1);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
