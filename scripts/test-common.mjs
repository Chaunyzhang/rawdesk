import { existsSync, globSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { dispatchSlice, performanceScript } from './test-field-regressions.mjs';

export const commonTests = [
  'apps/engine/test/stage-3/task-i18/relay.test.ts',
  'apps/engine/test/s1view/round-history.test.ts',
  'apps/engine/test/stage-2/task-4/world-evidence.test.ts',
  'apps/engine/test/stage-2/task-11/provider-requests.test.ts',
  'apps/engine/test/stage-3/task-h03/contracts-cli-and-packaging.test.ts',
  'apps/engine/test/task-18/intervene.test.ts',
  'packages/command-runtime/test/stage-2/task-32/accounts.test.ts',
  'packages/domains/privacy/test/task-10/injection.test.ts',
  'packages/driver-agy/test/stage-2/task-10/acp.test.ts',
  'packages/driver-claude/test/stage-2/task-8/control.test.ts',
  'packages/driver-codex/test/stage-2/task-9/codex.test.ts',
  'packages/search-views/test/stage-2/task-29/role-activity.test.ts',
  'packages/sqlite-store/test/task-2/fault-replay.test.ts',
];

export const commonChecks = [
  ['pnpm', ['gen:contracts', '--check']],
  ['pnpm', ['exec', 'depcruise', '--config', '.dependency-cruiser.mjs', '.']],
  [process.execPath, ['--test', 'scripts/dependency-boundaries.test.mjs']],
];

const proxy = 'apps/tree-proxy';
// Process-spawning test files that do not follow the *.slice.test.ts suffix.
export const mailboxSliceTest = 'apps/supervisor/test/stage-2/task-wire/mailbox.test.ts';
// These inputs are exercised by the gate and its own proofs. Build and
// packaging scripts remain shared inputs to the workspace projects.
const gateScripts = new Set(['scripts/test.mjs', 'scripts/test-common.mjs', 'scripts/test-field-regressions.mjs', performanceScript]);

export const isStageTest = path => /\.stage\.(?:test|spec)\.tsx?$/.test(path);
export const isProcessSliceTest = path => /\.slice\.(?:test|spec)\.tsx?$/.test(path) || path === dispatchSlice || path === mailboxSliceTest;
export const isRootBuildConfig = path =>
  /^(?:package\.json|pnpm-(?:lock|workspace)\.yaml|tsconfig[^/]*\.json|vitest\.(?:config|workspace)\.[^/]+|scripts\/build\.mjs)$/.test(path);
export const isDocFile = path => path.startsWith('docs/') || /^[^/]+\.md$/i.test(path);

export function isWorkspaceTestFile(path, projectDirs) {
  if (!/\.(?:test|spec)\.tsx?$/.test(path)) return false;
  return path.startsWith('scripts/test/') || projectDirs.some(dir => path.startsWith(dir + '/test/'));
}

export function isPureLogicTest(path, projectDirs) {
  return isWorkspaceTestFile(path, projectDirs) && !isStageTest(path) && !isProcessSliceTest(path);
}

// Package exports point to compiled artifacts under target/. Map those paths back
// to their authored sources so modified src/ files match tests importing by package name.
function mapTargetToSource(root, rel) {
  const match = rel.match(/^((?:apps|packages(?:\/domains)?|plugins)\/[^/]+)\/target\/(.+)$/);
  if (!match) return rel;
  const [, pkgDir, inner] = match;
  const stem = inner.replace(/\.(?:d\.ts|js|mjs|cjs)$/, '');
  for (const ext of ['.ts', '.tsx', '.mts', '.mjs', '.cjs', '.js']) {
    const candidate = pkgDir + '/' + stem + ext;
    if (existsSync(join(root, candidate))) return candidate;
  }
  return /\.(?:json|sql)$/.test(inner) ? pkgDir + '/' + inner : pkgDir + '/' + stem + '.ts';
}

function resolveWildcardMap(map, key) {
  const exact = map[key];
  if (exact !== undefined) return { entry: exact, rest: '' };
  for (const [pattern, entry] of Object.entries(map)) {
    const star = pattern.indexOf('*');
    if (star < 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
      return { entry, rest: key.slice(prefix.length, key.length - suffix.length) };
    }
  }
}

function collectExportTargets(entry, rest, baseDir, root) {
  const raw = typeof entry === 'string' ? [entry]
    : entry && typeof entry === 'object' ? [entry.default, entry.import, entry.node, entry.types].filter(v => typeof v === 'string') : [];
  return [...new Set(raw.map(item => mapTargetToSource(root, posix.normalize(posix.join(baseDir, item.replaceAll('*', rest))))))];
}

const ignoredCallMethods = new Set(['endsWith', 'startsWith', 'includes', 'indexOf', 'lastIndexOf', 'match',
  'replace', 'replaceAll', 'split', 'toBe', 'toEqual', 'toMatchObject', 'toContain', 'toMatch', 'toThrow']);
const repoPathPattern = /^(?:@rawdesk\/[^\s]+|(?:apps|packages|plugins|scripts)\/[^\s]+\.(?:ts|tsx|mts|mjs|cjs|js|json|sql))$/;

function extractRuntimeSpecifiers(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  const specs = new Set();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (stmt.importClause?.isTypeOnly) continue;
      if (!stmt.importClause?.name && stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings) &&
          stmt.importClause.namedBindings.elements.length > 0 && stmt.importClause.namedBindings.elements.every(el => el.isTypeOnly)) continue;
      if (ts.isStringLiteral(stmt.moduleSpecifier)) specs.add(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && !stmt.isTypeOnly) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause) &&
          stmt.exportClause.elements.length > 0 && stmt.exportClause.elements.every(el => el.isTypeOnly)) continue;
      if (ts.isStringLiteral(stmt.moduleSpecifier)) specs.add(stmt.moduleSpecifier.text);
    }
  }
  const visit = node => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const arg = node.arguments[0];
      const method = ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined;
      if (expr.kind === ts.SyntaxKind.ImportKeyword && arg && ts.isStringLiteralLike(arg)) {
        specs.add(arg.text);
      } else if (method === 'map' && ts.isPropertyAccessExpression(expr) && ts.isArrayLiteralExpression(expr.expression)) {
        for (const el of expr.expression.elements) {
          if (ts.isStringLiteralLike(el) && repoPathPattern.test(el.text)) specs.add(el.text);
        }
      } else if (!method || !ignoredCallMethods.has(method)) {
        for (const a of node.arguments) {
          if (ts.isStringLiteralLike(a) && repoPathPattern.test(a.text)) specs.add(a.text);
        }
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.length >= 2) {
      const [first, second] = node.arguments;
      if (ts.isStringLiteralLike(first) && ts.isPropertyAccessExpression(second) && second.name.text === 'url' &&
          ts.isMetaProperty(second.expression) && second.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
        specs.add(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function createSpecifierResolver(root, workspace) {
  const byName = new Map();
  const byDir = [];
  for (const project of workspace) {
    const manifest = JSON.parse(readFileSync(join(root, project.dir, 'package.json'), 'utf8'));
    const entry = { dir: project.dir, manifest };
    if (project.name) byName.set(project.name, entry);
    byDir.push(entry);
  }
  byDir.sort((a, b) => b.dir.length - a.dir.length);

  function resolveRelative(fromFile, spec) {
    const candidate = mapTargetToSource(root, posix.normalize(posix.join(posix.dirname(fromFile), spec)));
    if (existsSync(join(root, candidate)) && !candidate.endsWith('/')) {
      const bare = candidate;
      if (/\.(?:ts|tsx|mts|mjs|cjs|js|json|sql)$/.test(bare)) return [bare];
    }
    const stem = candidate.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.mjs', '.cjs', '.js']) {
      if (existsSync(join(root, stem + ext))) return [stem + ext];
    }
    for (const indexFile of ['index.ts', 'index.tsx', 'index.js']) {
      const indexed = posix.join(stem, indexFile);
      if (existsSync(join(root, indexed))) return [indexed];
    }
    if (candidate.endsWith('/')) return [];
    if (/\.(?:tsx?|json|sql)$/.test(candidate)) return [candidate];
    return [stem.replace(/\.(?:mts|mjs|cjs)$/, '') + '.ts'];
  }

  return function resolveSpec(fromFile, spec) {
    if (spec.startsWith('./') || spec.startsWith('../')) return resolveRelative(fromFile, spec);
    if (spec.startsWith('@rawdesk/')) {
      const parts = spec.split('/');
      const pkg = byName.get(parts.slice(0, 2).join('/'));
      if (!pkg) return [];
      const subpath = parts.slice(2).join('/');
      if (pkg.manifest.exports && typeof pkg.manifest.exports === 'object') {
        const matched = resolveWildcardMap(pkg.manifest.exports, subpath ? './' + subpath : '.');
        if (matched) return collectExportTargets(matched.entry, matched.rest, pkg.dir, root);
      }
      if (!subpath && typeof pkg.manifest.main === 'string') {
        return [mapTargetToSource(root, posix.normalize(posix.join(pkg.dir, pkg.manifest.main)))];
      }
      return [];
    }
    if (spec.startsWith('#')) {
      const owner = byDir.find(p => fromFile.startsWith(p.dir + '/'));
      if (!owner?.manifest.imports) return [];
      const matched = resolveWildcardMap(owner.manifest.imports, spec);
      return matched ? collectExportTargets(matched.entry, matched.rest, owner.dir, root) : [];
    }
    if (/^(?:apps|packages|plugins|scripts)\//.test(spec)) {
      return [mapTargetToSource(root, posix.normalize(spec))];
    }
    return [];
  };
}

/** Build reverse runtime dependency graph (`target -> Set<importers>`) across workspace sources, tests and scripts. */
export function buildReverseImportGraph(root, workspace) {
  const resolveSpec = createSpecifierResolver(root, workspace);
  const codeFiles = globSync(['{apps,packages,plugins,scripts}/**/*.{ts,tsx,mts,mjs,cjs,js}'], {
    cwd: root,
    exclude: ['**/node_modules/**', '**/target/**', '**/.git/**', 'fixtures/field-regressions/**', '**/generated/rust/**'],
  }).map(p => p.split('\\').join('/'));

  const reverse = new Map();
  const addEdge = (importer, target) => {
    let set = reverse.get(target);
    if (!set) reverse.set(target, set = new Set());
    set.add(importer);
  };

  for (const file of codeFiles) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const spec of extractRuntimeSpecifiers(file, source)) {
      for (const target of resolveSpec(file, spec)) addEdge(file, target);
    }
  }
  // world-db.ts resolves migrations/world.sql dynamically via findPackageJSON.
  if (existsSync(join(root, 'packages/sqlite-store/migrations/world.sql')) &&
      existsSync(join(root, 'packages/sqlite-store/src/world-db.ts'))) {
    addEdge('packages/sqlite-store/src/world-db.ts', 'packages/sqlite-store/migrations/world.sql');
  }
  return { reverse, codeFiles };
}

/** Collect all pure-logic test files in workspace projects and scripts/test. */
export function allPureLogicTests(root, projectDirs) {
  const files = globSync(['{apps,packages,plugins,scripts}/**/test/**/*.{test,spec}.{ts,tsx}'], {
    cwd: root,
    exclude: ['**/node_modules/**', '**/target/**'],
  }).map(p => p.split('\\').join('/'));
  return files.filter(file => isPureLogicTest(file, projectDirs)).sort();
}

export function selectProjects(files, workspace) {
  const reasons = new Map();
  const add = (dir, why) => {
    if (!reasons.has(dir)) reasons.set(dir, new Set());
    reasons.get(dir).add(why);
  };

  for (const file of files) {
    if (file.startsWith('fixtures/field-regressions/') || gateScripts.has(file) ||
      file.startsWith('scripts/test/stage-3/task-3f-03/') || file.startsWith('scripts/test/slice-3f-03/')) continue;
    const project = workspace.filter(p => file.startsWith(p.dir + '/')).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (project) add(project.dir, 'changed');
    else if (file.startsWith(proxy + '/')) add(proxy, 'changed');
    else if (file.startsWith('plugins/template-company/') && workspace.some(p => p.dir === 'plugins/template-runner')) {
      add('plugins/template-runner', 'changed ' + file);
    }
    else if (/^(package\.json|pnpm-(lock|workspace)\.yaml|tsconfig[^/]*\.json)$/.test(file) ||
      file.startsWith('scripts/') || file.startsWith('fixtures/')) {
      for (const { dir } of workspace) add(dir, 'shared project input ' + file);
      add(proxy, 'shared project input ' + file);
    }
  }

  // Some tests start a process or load another package without a workspace dependency.
  const processConsumers = new Map([
    ['apps/engine', ['apps/supervisor', 'apps/cli']],
    ['apps/driver-host', ['apps/supervisor', 'apps/cli', 'apps/engine']],
    [proxy, ['apps/supervisor', 'apps/cli']],
    ['apps/cli', ['apps/engine']],
  ]);
  for (const dir of reasons.keys()) {
    const source = workspace.find(p => p.dir === dir);
    if (source) {
      for (const project of workspace) {
        if (project.dependencies[source.name]?.startsWith('workspace:')) add(project.dir, 'depends on ' + dir);
      }
    }
    if (dir === 'packages/contracts') add(proxy, 'depends on ' + dir);
    for (const consumer of processConsumers.get(dir) ?? []) add(consumer, 'starts ' + dir);
    if (dir === 'packages/sqlite-store') add('packages/command-runtime', 'tests load ' + dir);
  }
  return reasons;
}
