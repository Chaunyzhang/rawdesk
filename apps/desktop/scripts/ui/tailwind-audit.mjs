#!/usr/bin/env node
// Tailwind 写法检查：class 里的视觉数值必须来自项目 token，和 Stylelint 管 .css 是同一条规则（VIS-1）。
// 拦三类：
//   1. 写死的任意值：text-[#f00]、p-[13px]、rounded-[7px]、shadow-[0_2px_4px_...]、[color:red]
//      （bg-[var(--color-x)]、bg-(--color-x) 这种引用 token 的可以；w-[...]、grid-cols-[...] 等布局值不管）
//   2. Tailwind 默认色板：bg-blue-500、text-gray-700、border-white ……
//   3. 不在 token 里的默认档位：text-sm、rounded-lg、shadow-md、font-bold、leading-6 ……
//      （读 tokens.tailwind.css 里的名字；没有这个文件时只查 1、2）
// 不依赖 Tailwind 本身，Vue / Svelte / JSX / HTML 都按文本扫描。
//
// 用法：node tailwind-audit.mjs <目录...> [--theme src/shared/ui/generated/tokens.tailwind.css] [--json]
// 装了 kit 时由 npm run lint:tw 调用（走基线，只拦新增）。退出码：0 没问题，1 有问题，2 用法错误。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTS = new Set(['.html', '.htm', '.jsx', '.tsx', '.js', '.ts', '.vue', '.svelte', '.astro', '.mdx']);
const SKIP = new Set(['node_modules', 'dist', 'build', '.git', 'generated', 'coverage', '.svelte-kit', '.nuxt', '.next']);

// 视觉属性的前缀：它们的值必须来自 token
const VISUAL =
  'text|bg|border(?:-[xytrblse])?|outline|ring(?:-offset)?|divide(?:-[xy])?|fill|stroke|from|via|to|decoration|accent|caret|placeholder|' +
  'rounded(?:-(?:[trblse]|tl|tr|bl|br|ss|se|es|ee|s|e))?|shadow|drop-shadow|font|leading|tracking|' +
  'p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|opacity';
const ARBITRARY = new RegExp(`(?<![\\w-])(?:[\\w-]+:)*!?-?(${VISUAL})-\\[([^\\]\\s'"\`]+)\\]`, 'g');
const ARB_PROP = /(?<![\w-])(?:[\w-]+:)*!?\[((?:color|background(?:-color)?|border(?:-[a-z]+)?|box-shadow|font-[a-z]+|padding(?:-[a-z]+)?|margin(?:-[a-z]+)?|gap|border-radius|line-height|letter-spacing)):([^\]\s'"`]+)\]/g;
const COLOR_PREFIX = 'bg|text|border(?:-[xytrblse])?|outline|ring(?:-offset)?|divide|fill|stroke|from|via|to|decoration|accent|caret|placeholder|shadow';
const PALETTE = new RegExp(
  `(?<![\\w-])(?:[\\w-]+:)*!?(${COLOR_PREFIX})-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe)-(?:50|[1-9]00|950)|black|white)(?:\\/\\d+)?(?![\\w-])`,
  'g',
);
// 默认档位：名字 → 属于哪个 token 命名空间
const SCALES = [
  ['text', 'text', /^(xs|sm|base|lg|[2-9]?xl)$/],
  ['rounded', 'radius', /^(xs|sm|md|lg|[2-4]?xl)$/],
  ['shadow', 'shadow', /^(2xs|xs|sm|md|lg|2?xl|inner)$/],
  ['font', 'font-weight', /^(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/],
  ['leading', 'leading', /^(none|tight|snug|normal|relaxed|loose|\d+)$/],
];
const SCALE = new RegExp(`(?<![\\w-])(?:[\\w-]+:)*!?(text|rounded(?:-[trblse]{1,2})?|shadow|font|leading)-([\\w.]+)(?![\\w-])`, 'g');

const usesToken = (v) => /^var\(--[\w-]+\)$/.test(v) || /^--[\w-]+$/.test(v);

/** 从 tokens.tailwind.css 读出各命名空间里有哪些名字 */
function readTheme(path) {
  if (!path || !existsSync(path)) return null;
  const names = {};
  for (const [, ns, name] of readFileSync(path, 'utf8').matchAll(/--(color|text|radius|shadow|font-weight|leading|font)-([\w-]+)\s*:/g)) {
    (names[ns] ??= new Set()).add(name);
  }
  return names;
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (EXTS.has(extname(name))) yield p;
  }
}

export function auditTailwind(paths, themePath = 'src/shared/ui/generated/tokens.tailwind.css') {
  const theme = readTheme(themePath);
  const problems = [];
  const files = paths.flatMap((p) => (statSync(p).isDirectory() ? [...walk(p)] : [p]));
  for (const file of files) {
    const rel = relative(process.cwd(), file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const add = (rule, cls, text) => problems.push({ key: `${rel} :: ${rule}`, where: `${rel}:${i + 1}`, text: `${cls}  ${text}` });
      for (const m of line.matchAll(ARBITRARY)) {
        if (!usesToken(m[2])) add('arbitrary-value', m[0], '写死的数值，改用 token 类名或 [var(--...)]（VIS-1）');
      }
      for (const m of line.matchAll(ARB_PROP)) {
        if (!usesToken(m[2])) add('arbitrary-value', m[0], '写死的数值，改用 token（VIS-1）');
      }
      for (const m of line.matchAll(PALETTE)) add('default-palette', m[0], 'Tailwind 默认色板，改用项目 token 颜色（VIS-1）');
      if (!theme) return;
      for (const m of line.matchAll(SCALE)) {
        const prefix = m[1].startsWith('rounded') ? 'rounded' : m[1];
        const [, ns, scale] = SCALES.find(([p]) => p === prefix);
        const name = m[2];
        if (!scale.test(name)) continue; // 不是默认档位（例如 text-center、font-mono、rounded-full）
        if (prefix === 'text' && theme.color?.has(name)) continue;
        if (theme[ns]?.has(name)) continue;
        add('default-scale', m[0], `Tailwind 默认档位，项目 token 里没有“${name}”这一档（VIS-1）`);
      }
    });
  }
  return problems;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const ti = args.indexOf('--theme');
  const themePath = ti >= 0 ? args[ti + 1] : undefined;
  const paths = args.filter((a, i) => !a.startsWith('--') && !(ti >= 0 && i === ti + 1));
  if (!paths.length) {
    console.error('用法：node tailwind-audit.mjs <目录...> [--theme tokens.tailwind.css] [--json]');
    process.exit(2);
  }
  const problems = auditTailwind(paths, themePath);
  if (json) console.log(JSON.stringify(problems, null, 2));
  else {
    for (const p of problems) console.log(`${p.where}  ${p.text}`);
    console.log(`[tailwind] ${problems.length} 处`);
  }
  process.exit(problems.length ? 1 : 0);
}
