#!/usr/bin/env node
// 包体预算：首屏必须下载的 JS / CSS（入口 + 它的全部静态依赖），以及任何单个异步块的 gzip 体积。
// 只用 Node 自带模块。读取 Vite 的 dist/.vite/manifest.json（vite.config 里 build.manifest: true）；
// 有 sourcemap 时（build.sourcemap: 'hidden'）列出每个块里打进了哪些第三方库，方便发现“这个页面根本不用的库”。
// 用法：node bundle-budget.mjs [dist目录] [ui-budgets.json]   退出码 0 = 预算内，1 = 超预算，2 = 用法错误
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = process.argv[2] ?? 'dist';
const budgetFile = process.argv[3] ?? 'ui-budgets.json';
const manifestPath = join(dist, '.vite', 'manifest.json');
if (!existsSync(manifestPath)) {
  console.error(`找不到 ${manifestPath}：先构建，并在 vite.config 里开启 build.manifest`);
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const { performance: perf = {}, exceptions = [] } = JSON.parse(readFileSync(budgetFile, 'utf8'));

const problems = [];
for (const e of exceptions) if (!e.reason) problems.push(`例外 ${e.where} / ${e.metric} 没写 reason`);
const limit = (metric, where) => exceptions.find((e) => e.metric === metric && e.where === where)?.max ?? perf[metric];
const kb = (file) => gzipSync(readFileSync(join(dist, file))).length / 1024;
const fmt = (n) => `${n.toFixed(1)} KB`;
const packages = (file) => {
  const map = join(dist, `${file}.map`);
  if (!existsSync(map)) return [];
  const names = new Set();
  for (const src of JSON.parse(readFileSync(map, 'utf8')).sources ?? []) {
    const m = src.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
};

// 首屏：入口及其静态 import 链，动态 import 不算
const seen = new Set();
const initialJs = new Set();
const initialCss = new Set();
const visit = (key) => {
  if (seen.has(key) || !manifest[key]) return;
  seen.add(key);
  const chunk = manifest[key];
  initialJs.add(chunk.file);
  for (const f of chunk.css ?? []) initialCss.add(f);
  for (const k of chunk.imports ?? []) visit(k);
};
for (const [key, chunk] of Object.entries(manifest)) if (chunk.isEntry) visit(key);

const sum = (files) => [...files].reduce((s, f) => s + kb(f), 0);
const js = sum(initialJs);
const css = sum(initialCss);
console.log(`[bundle] 首屏 JS ${fmt(js)} / 预算 ${perf.initial_js_kb_gz} KB（${initialJs.size} 个文件）`);
console.log(`[bundle] 首屏 CSS ${fmt(css)} / 预算 ${perf.initial_css_kb_gz} KB`);
if (js > limit('initial_js_kb_gz', 'initial')) problems.push(`首屏 JS ${fmt(js)} 超过 ${limit('initial_js_kb_gz', 'initial')} KB：把路由、重型库改成按需加载（PERF-2）`);
if (css > limit('initial_css_kb_gz', 'initial')) problems.push(`首屏 CSS ${fmt(css)} 超过 ${limit('initial_css_kb_gz', 'initial')} KB`);

// 每个 JS 块
const chunks = new Map();
for (const [key, c] of Object.entries(manifest)) if (c.file.endsWith('.js')) chunks.set(c.file, c.name ?? key);
const rows = [...chunks].map(([file, name]) => ({ file, name, size: kb(file), initial: initialJs.has(file) }));
rows.sort((a, b) => b.size - a.size);
for (const r of rows.slice(0, 8)) {
  const libs = packages(r.file);
  console.log(`  ${fmt(r.size).padStart(10)}  ${r.initial ? '首屏' : '按需'}  ${r.name}${libs.length ? `   库：${libs.join(', ')}` : ''}`);
}
for (const r of rows) {
  const max = limit('chunk_kb_gz', r.name);
  if (r.size > max) problems.push(`单个块 ${r.name} ${fmt(r.size)} 超过 ${max} KB：拆分或按需引入（PERF-2）`);
}

for (const p of problems) console.log(`✖ ${p}`);
console.log(problems.length ? `[bundle] ${problems.length} 项超预算` : '[bundle] 预算内');
process.exit(problems.length ? 1 : 0);
