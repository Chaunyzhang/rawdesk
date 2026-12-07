// Run one deliberately broken group in its own Vitest process. The parent
// checks the exit code and every numbered diagnostic.
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVitest } from 'vitest/node';
import { checkFieldResults, fieldSpecification, recordCases } from '../../test-field-regressions.mjs';

const root = process.argv[2];
const rows = JSON.parse(readFileSync(join(root, 'rows.json'), 'utf8'));
const portable = path => relative(root, path).split(sep).join('/');
const cases = {};
for (const { b } of rows) (cases[b.path] ??= []).push(b);
const ctx = await createVitest('test', { root, run: true, watch: false, maxWorkers: 1,
  include: rows.map(row => row.b.path), setupFiles: [fileURLToPath(new URL('../../../fixtures/field-regressions/assertion-count.mjs', import.meta.url))],
  provide: { fieldRoot: root, fieldCases: cases },
});
try {
  await ctx.init();
  const specs = (await ctx.globTestSpecifications()).map(spec => {
    const path = portable(spec.moduleId);
    return fieldSpecification(spec, path, cases[path]);
  });
  const run = await ctx.runTestSpecifications(specs);
  const results = new Map();
  for (const mod of run.testModules) recordCases(results, portable(mod.moduleId), mod);
  checkFieldResults(rows, results);
} finally { await ctx.close(); }
