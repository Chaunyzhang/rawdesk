#!/usr/bin/env node
// 代码结构检查，任何 JS 系技术栈都适用（React、Vue、Svelte、纯 JS / TS），不依赖 ESLint 和框架：
//   layer-direction   依赖方向反了：下层引用上层（例如 shared 引用 features）（ARCH-2）
//   cross-module      同层不同模块互相引用（例如一个 feature 引用另一个 feature）（ARCH-2）
//   public-api        跨模块绕过入口，直接引用别人的内部文件（应经它的 index）（ARCH-2）
//   hardcoded-color   代码里写死的颜色：'#1C1C1B'、'rgb(0,0,0)'、0x22aa88（Canvas、图表配置、CSS-in-JS 对象里常见）（VIS-1）
// 分层写在项目根目录 ui-layers.json；没有这个文件时只查颜色。
// 确需例外：在那一行或上一行写 ui-exception: <ID> <原因>（COMP-7）。
//
// 用法：node code-audit.mjs <目录...> [--layers ui-layers.json] [--json]
// 装了 kit 时由 npm run lint:code 调用（走基线，只拦新增）。退出码：0 没问题，1 有问题，2 用法错误。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte']);
const SKIP = new Set(['node_modules', 'dist', 'build', '.git', 'generated', 'coverage', '.svelte-kit', '.nuxt', '.next', '__screenshots__']);
const IMPORT = /(?:\bimport\s[^'"`;]*?from\s*|\bimport\s*\(?\s*|\bexport\s[^'"`;]*?from\s*|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;
const COLOR = /(['"`])(#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgb|hsl)a?\([^'"`)]*\))\1|(?<![\w.])0x[0-9a-fA-F]{6}(?![\w])/g;

const toPosix = (p) => p.split(sep).join('/');
const stripExt = (p) => p.replace(/\.(m?[jt]sx?|cjs|vue|svelte)$/, '');

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (EXTS.has(extname(name)) && !/\.(test|spec|stories)\.[jt]sx?$/.test(name)) yield p;
  }
}

/** ui-layers.json → [{ layer, index, root, isFile, publicApi, crossImport }] */
function loadModules(path) {
  if (!path || !existsSync(path)) return null;
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  const modules = [];
  cfg.layers.forEach((layer, index) => {
    for (const pattern of layer.modules) {
      const roots = pattern.endsWith('/*')
        ? existsSync(pattern.slice(0, -2))
          ? readdirSync(pattern.slice(0, -2)).map((n) => posix.join(pattern.slice(0, -2), n))
          : []
        : existsSync(pattern)
          ? [pattern]
          : [];
      for (const root of roots) {
        const isFile = statSync(root).isFile();
        if (isFile && !EXTS.has(extname(root))) continue;
        modules.push({
          layer: layer.name,
          index,
          root: isFile ? stripExt(root) : root,
          isFile,
          publicApi: layer.publicApi !== false,
          crossImport: layer.crossImport === true,
        });
      }
    }
  });
  // 更具体的模块优先（src/shared/ui 先于 src/shared）
  modules.sort((a, b) => b.root.length - a.root.length);
  return { modules, aliases: cfg.aliases ?? { '@/': 'src/' } };
}

const moduleOf = (modules, p) => {
  const bare = stripExt(p);
  return modules.find((m) => bare === m.root || p.startsWith(m.root + '/'));
};

export function auditCode(paths, layersPath = 'ui-layers.json') {
  const cfg = loadModules(layersPath);
  const problems = [];
  const files = paths.flatMap((p) => (statSync(p).isDirectory() ? [...walk(p)] : [p]));
  for (const file of files) {
    const rel = toPosix(relative(process.cwd(), file));
    const lines = readFileSync(file, 'utf8').split('\n');
    const sfc = /\.(vue|svelte)$/.test(file);
    let inScript = !sfc;
    const add = (rule, i, msg) => {
      if (/ui-exception:/.test(lines[i]) || (i > 0 && /ui-exception:/.test(lines[i - 1]))) return;
      problems.push({ key: `${rel} :: ${rule}`, where: `${rel}:${i + 1}`, text: msg });
    };
    const from = cfg && moduleOf(cfg.modules, rel);

    lines.forEach((line, i) => {
      if (sfc) {
        if (/<script[\s>]/.test(line)) inScript = true;
        if (/<\/script>/.test(line)) {
          inScript = false;
          return;
        }
      }
      if (!inScript) return;
      const code = line.trim();
      if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;

      if (!/href|location\.hash/.test(line)) {
        for (const m of line.matchAll(COLOR)) add('hardcoded-color', i, `${m[2] ?? m[0]}  颜色不能写死，从 token 读：Canvas / 图表用 getComputedStyle 读 CSS 变量（VIS-1）`);
      }

      if (!from) return;
      for (const m of line.matchAll(IMPORT)) {
        const spec = m[2];
        const alias = Object.keys(cfg.aliases).find((a) => spec.startsWith(a));
        let target;
        if (spec.startsWith('.')) target = posix.normalize(posix.join(posix.dirname(rel), spec));
        else if (alias) target = posix.normalize(cfg.aliases[alias] + spec.slice(alias.length));
        else continue; // 第三方包
        const to = moduleOf(cfg.modules, target);
        if (!to || to === from) continue;
        if (to.index < from.index) {
          add('layer-direction', i, `${spec}  ${from.layer} 不能引用上层 ${to.layer}：依赖只能从上往下（ARCH-2）`);
        } else if (to.index === from.index && !to.crossImport) {
          add('cross-module', i, `${spec}  ${from.root} 不能引用同层的 ${to.root}：共用的东西下沉到下层（ARCH-2）`);
        } else if (to.publicApi && !to.isFile) {
          const inner = target.slice(to.root.length).replace(/^\//, '');
          if (inner && !/^index(\.(m?[jt]sx?))?$/.test(inner)) {
            add('public-api', i, `${spec}  跨模块只能经 ${to.root}/index 引用，不能直接引用内部文件（ARCH-2）`);
          }
        }
      }
    });
  }
  return problems;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const li = args.indexOf('--layers');
  const paths = args.filter((a, i) => !a.startsWith('--') && !(li >= 0 && i === li + 1));
  if (!paths.length) {
    console.error('用法：node code-audit.mjs <目录...> [--layers ui-layers.json] [--json]');
    process.exit(2);
  }
  const problems = auditCode(paths, li >= 0 ? args[li + 1] : undefined);
  if (json) console.log(JSON.stringify(problems, null, 2));
  else {
    for (const p of problems) console.log(`${p.where}  ${p.text}`);
    console.log(`[code] ${problems.length} 处`);
  }
  process.exit(problems.length ? 1 : 0);
}
