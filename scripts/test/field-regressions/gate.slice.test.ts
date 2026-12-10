import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('reports deleted paths, renamed cases, failing assertions, zero selections, skips and empty bodies', () => {
  const root = mkdtempSync(join(tmpdir(), 'field-gate-'));
  try {
    symlinkSync(resolve(import.meta.dirname, '../../../node_modules'), join(root, 'node_modules'), 'junction');
    mkdirSync(join(root, 'nested'));
    const path = 'nested/sample.test.ts';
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
