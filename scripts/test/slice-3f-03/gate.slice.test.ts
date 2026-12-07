import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { performanceScript, runPerformance } from '../../test-field-regressions.mjs';

it('reports deleted paths, renamed cases, failing assertions, zero selections, skips and empty bodies', () => {
  const root = mkdtempSync(join(tmpdir(), 'field-gate-'));
  try {
    symlinkSync(resolve(import.meta.dirname, '../../../node_modules'), join(root, 'node_modules'), 'junction');
    const path = 'sample.test.ts';
    const broken = `import { describe, it, expect } from 'vitest';
      it('renamed', () => expect(1).toBe(1));
      it('wrong', () => expect(1).toBe(2));
      it.skip('skipped', () => expect(1).toBe(1));
      it('empty', () => {});
      describe('suite', () => it('positive', () => expect(1).toBe(1)));`;
    const rows = [
      ['U04a', 'deleted.test.ts', 'deleted'], ['U05', path, 'original'], ['U07a', path, 'wrong'],
      ['U08', 'other.test.ts', 'zero selection'], ['U09', path, 'skipped'], ['U10', path, 'empty'],
      ['U11', path, 'suite > positive'],
    ].map(([id, path, name]) => ({ id, b: { path, name } }));
    writeFileSync(join(root, 'rows.json'), JSON.stringify(rows));
    const probe = () => spawnSync(process.execPath, [join(import.meta.dirname, 'field-probe.mjs'), root], { encoding: 'utf8' });
    const passing = (names: string[]) => "import {it, expect} from 'vitest';\n" +
      names.map(name => 'it(' + JSON.stringify(name) + ', () => expect(1).toBe(1));').join('\n');
    writeFileSync(join(root, 'deleted.test.ts'), passing(['deleted']));
    writeFileSync(join(root, 'other.test.ts'), passing(['zero selection', 'unrelated']));
    writeFileSync(join(root, path), passing(['original', 'wrong', 'skipped', 'empty']) +
      "\nimport {describe} from 'vitest'; describe('suite', () => it('positive', () => expect(1).toBe(1)));");
    const before = probe();
    expect(before.status, before.stdout + before.stderr).toBe(0);

    rmSync(join(root, 'deleted.test.ts'));
    writeFileSync(join(root, path), broken);
    writeFileSync(join(root, 'other.test.ts'), passing(['unrelated']));
    const child = probe();
    const output = child.stdout + child.stderr;
    expect(child.status, output).toBe(1);
    for (const [id, expected] of [['U04a', '选中 0'], ['U05', '选中 0'], ['U07a', 'failed'],
      ['U08', '选中 0'], ['U09', 'skipped'], ['U10', '零断言'], ['U11', 'passed']]) {
      const line = output.match(new RegExp('\\b' + id + ' [^\\n]* · ' + expected));
      expect(line, output).toBeTruthy();
      console.log(line![0]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('passes the frozen arguments to a stand-in and preserves review, failure and missing evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'performance-gate-'));
  try {
    const script = join(root, performanceScript);
    mkdirSync(join(root, 'scripts'));
    const artifact = join(root, 'candidate');
    const reference = join(root, 'healthy');
    mkdirSync(artifact);
    mkdirSync(reference);
    const options = { mode: 'quick', revision: 'candidate', artifact, output: join(root, 'missing.json') };
    expect(() => runPerformance(root, options)).toThrow(/U03\/U14/);
    writeFileSync(script, `import { parseArgs } from 'node:util';
      import { writeFileSync } from 'node:fs';
      import { basename } from 'node:path';
      const { values: v } = parseArgs({ options: Object.fromEntries(
        ['mode','revision','artifact','output','reference'].map(key => [key,{type:'string'}])) });
      if (basename(v.artifact) !== 'candidate' || (v.mode === 'confirm' ? basename(v.reference) !== 'healthy' : v.reference)) process.exit(1);
      const batch = { coldMs: ['review', 'over'].includes(v.revision) ? 381 : 234, hotMs: Array(v.mode === 'quick' ? 5 : 20).fill(90),
        eventsComplete: true, p50Ms: 90, p99Ms: 90, maxMs: 90 };
      const evidence = { batches: Array(v.mode === 'quick' ? 1 : 3).fill(batch), artifactDigest: 'a'.repeat(64) };
      const code = { review: 2, over: 1, uncalibrated: 2 }[v.revision] ?? 0;
      if (v.revision !== 'missing') writeFileSync(v.output, JSON.stringify({ ...evidence, mode: v.mode,
        revision: v.revision === 'stale' ? 'old' : v.revision, platform: process.platform, machine: 'sample',
        reference: v.reference && { ...evidence, revision: 'healthy', batches: Array(3).fill({ ...batch, coldMs: v.revision === 'uncalibrated' ? 381 : 200 }) }, durationMs: 7, status: ['passed','failed','pending'][code] }));
      process.exitCode = code;`);
    for (const [mode, revision, code] of [['quick', 'pass', 0], ['quick', 'review', 2], ['confirm', 'over', 1], ['confirm', 'uncalibrated', 2], ['slice', 'slice', 0]] as const) {
      expect(runPerformance(root, { ...options, mode, revision, reference, output: join(root, revision + '.json') })).toBe(code);
    }
    for (const revision of ['missing', 'stale']) {
      expect(() => runPerformance(root, { ...options, revision, output: join(root, revision + '.json') })).toThrow(/U03\/U14/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
