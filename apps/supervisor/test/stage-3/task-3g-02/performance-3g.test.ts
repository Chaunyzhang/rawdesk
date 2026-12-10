import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const PERF_3G_DIR = join(REPO_ROOT, 'scripts/performance/3g');

async function importPerfModule(name: string) {
  return import(/* @vite-ignore */ pathToFileURL(join(PERF_3G_DIR, name)).href);
}

describe('performance harness artifact identity and query-plan instrumentation', () => {
  it('verifies candidate identity via full SHA equality and build-manifest tampering rejection', async () => {
    const lib = await importPerfModule('lib.mjs');
    const { host } = await import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'scripts/test-3f-performance.mjs')).href);
    const { artifactDigest } = await import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'apps/supervisor/target/src/runtime/artifact-digest.js')).href);

    const before = await lib.identifyArtifact(REPO_ROOT);
    expect(before.resolvedRevision).toMatch(/^[0-9a-f]{40}$/);

    const exact = await lib.identifyArtifact(REPO_ROOT, { expectedRevision: before.resolvedRevision });
    expect(exact.revisionMatch).toBe(true);

    // Reject short prefixes, symbolic refs, and wrong full SHAs
    await expect(lib.identifyArtifact(REPO_ROOT, { expectedRevision: before.resolvedRevision.slice(0, 7) })).rejects.toThrow(lib.ArtifactIdentityError);
    await expect(lib.identifyArtifact(REPO_ROOT, { expectedRevision: 'HEAD' })).rejects.toThrow(lib.ArtifactIdentityError);
    await expect(lib.identifyArtifact(REPO_ROOT, { expectedRevision: '0'.repeat(40) })).rejects.toThrow(lib.ArtifactIdentityError);

    // Packaged candidate using build-manifest.json
    const tempPkg = mkdtempSync(join(tmpdir(), 'rd-3g-pkg-'));
    try {
      const proxyName = `rawdesk-tree-proxy${process.platform === 'win32' ? '.exe' : ''}`;
      mkdirSync(join(tempPkg, 'bin'), { recursive: true });
      writeFileSync(join(tempPkg, 'bin/engine.js'), 'export const v = 1;\n');
      writeFileSync(join(tempPkg, 'bin/driver-host.js'), 'export const d = 1;\n');
      writeFileSync(join(tempPkg, 'bin', proxyName), '#!/bin/sh\nexit 0\n');
      chmodSync(join(tempPkg, 'bin', proxyName), 0o755);

      const digestFormat = { artifactDigestFormat: 'portable-v2', executablePaths: [`bin/${proxyName}`] };
      const digest = await artifactDigest(tempPkg, digestFormat);
      const fakeSha = 'a'.repeat(40);
      writeFileSync(join(tempPkg, 'build-manifest.json'), JSON.stringify({
        manifest: {
          sourceCommit: fakeSha,
          platform: host.platform,
          arch: host.arch,
          ...digestFormat,
          build: { artifactDigest: digest },
        },
      }));

      const pkgBefore = await lib.identifyArtifact(tempPkg, { expectedRevision: fakeSha });
      expect(pkgBefore.artifactDigest).toBe(digest);

      // Mutate bin/engine.js without updating build-manifest.json -> immediate rejection
      writeFileSync(join(tempPkg, 'bin/engine.js'), 'export const v = 2;\n');
      await expect(lib.identifyArtifact(tempPkg, { expectedRevision: fakeSha })).rejects.toThrow(lib.ArtifactIdentityError);

      // Assert digest drift detection helper
      expect(() =>
        lib.assertSameArtifactIdentity(pkgBefore, { ...pkgBefore, artifactDigest: 'b'.repeat(64) }),
      ).toThrow(lib.ArtifactTamperedError);
    } finally {
      rmSync(tempPkg, { recursive: true, force: true });
    }
  });

  it('collects bound-parameter EXPLAIN plans, maps aliases dynamically, excludes virtual tables, and exposes fullIndexScans', async () => {
    const lib = await importPerfModule('lib.mjs');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE current_rows (domain TEXT NOT NULL, id TEXT NOT NULL, commit_sequence INTEGER NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (domain, id));
        CREATE TABLE events (event_id TEXT PRIMARY KEY, commit_sequence INTEGER NOT NULL, event_json TEXT NOT NULL);
        CREATE INDEX idx_partial_domain ON current_rows(id) WHERE domain = 'hot';
        CREATE INDEX idx_events_seq ON events(commit_sequence);
      `);
      db.prepare("INSERT INTO current_rows VALUES ('hot', 'a', 1, '{\"tags\":[\"x\",\"y\"]}'), ('cold', 'b', 2, '{\"tags\":[]}'), ('cold', 'c', 3, '{\"tags\":[]}')").run();
      db.prepare("INSERT INTO events VALUES ('e1', 1, '{}'), ('e2', 2, '{}')").run();

      const qs = lib.instrumentQueryStats(db);

      // 1. Partial index WHERE domain=? ONLY uses SEARCH USING INDEX when bound to 'hot' on first execution
      const stmtPartial = db.prepare('SELECT id FROM current_rows WHERE domain=? AND id=?');
      expect(stmtPartial.get('hot', 'a')).toMatchObject({ id: 'a' });

      // 2. Aliased table full scan + json_each virtual table -> maps 'm' -> 'current_rows', excludes json_each 'r'
      const stmtAliasVirtual = db.prepare('SELECT m.id, r.value FROM current_rows m JOIN json_each(m.value_json, \'$.tags\') r WHERE m.commit_sequence > ?');
      expect(stmtAliasVirtual.all(0)).toHaveLength(2);

      // 3. Full index scan via covering index -> reported in fullIndexScans / hasFullIndexScan
      const stmtFullIdx = db.prepare('SELECT commit_sequence FROM events ORDER BY commit_sequence');
      const iterated = [...stmtFullIdx.iterate()];
      expect(iterated).toHaveLength(2);

      const snap = qs.snapshot();
      expect(snap.queryCalls).toBe(3);
      expect(snap.rowsReturned).toBe(5);
      // Table scan on aliased 'm' maps back to 'current_rows' (cardinality 3) and json_each virtual table 'r' is excluded
      expect(snap.fullScanTables).toEqual(['current_rows']);
      expect(snap.estimatedFullScanRowsVisited).toBe(3);
      expect(snap.hasFullIndexScan).toBe(true);
      expect(snap.fullIndexScanTables).toEqual(['events']);
      expect(snap.tableCounts).toMatchObject({ current_rows: 3, events: 2 });

      const partialEntry = snap.queries.find((q: any) => q.sqlPreview.includes('domain=? AND id=?'));
      expect(partialEntry.hasFullTableScan).toBe(false);
      const aliasEntry = snap.queries.find((q: any) => q.sqlPreview.includes('json_each'));
      expect(aliasEntry.virtualTableScans.length).toBeGreaterThan(0);
      expect(aliasEntry.fullTableScans).toEqual([expect.objectContaining({ table: 'current_rows', alias: 'm' })]);
      const idxEntry = snap.queries.find((q: any) => q.sqlPreview.includes('FROM events'));
      expect(idxEntry.hasFullIndexScan).toBe(true);
      expect(idxEntry.fullIndexScans[0].table).toBe('events');
      qs.restore();
    } finally {
      db.close();
    }
  });
});
