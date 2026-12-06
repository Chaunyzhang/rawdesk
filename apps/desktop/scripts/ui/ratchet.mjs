#!/usr/bin/env node
// 基线（只降不升）：已有项目接入时旧问题可能成百上千，一次修不完。
// 先把现状记成基线，之后只拦“新增”的问题；旧问题每修掉一些，基线跟着收紧，不许回涨。
//
// 用法（装 kit 后由 package.json 调用）：
//   node scripts/ui/ratchet.mjs css "src/**/*.css"     Stylelint，按“文件 + 规则”计数
//   node scripts/ui/ratchet.mjs js .                   ESLint，按“文件 + 规则”计数
//   node scripts/ui/ratchet.mjs inventory src          组件查重，按“重复组”计数
//   node scripts/ui/ratchet.mjs code src               分层方向 / 跨模块 / 绕过入口 / 代码里写死的颜色（任何 JS 栈），按“文件 + 规则”计数
//   node scripts/ui/ratchet.mjs native .               原生代码（Swift / Kotlin / Dart）里写死的颜色、字号、圆角、间距、阴影
//   node scripts/ui/ratchet.mjs tailwind src           Tailwind class 里的写死数值 / 默认色板 / 默认档位，按“文件 + 规则”计数
//   node scripts/ui/ratchet.mjs record [--reset]       记录 / 收紧全部基线（npm run ui:baseline）
// 基线文件在 ui-baseline/，要提交。没有基线文件时等于严格模式：有一个问题就失败。
// record 只允许变少；确需整体重记（例如换了规则）用 --reset，并在 Spec §7 写理由。
// CI 里（环境变量 CI 存在）基线没跟着收紧也会失败，提醒把修掉的部分记下来。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

const DIR = 'ui-baseline';
const mode = process.env.UI_BASELINE; // record | reset | undefined
const [kind, ...rest] = process.argv.slice(2);

/** 和基线比：worse = 变多或新出现的键，better = 变少的键 */
function ratchet(name, current) {
  const file = `${DIR}/${name}.json`;
  const base = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const worse = Object.entries(current).filter(([k, v]) => v > (base?.[k] ?? 0)).map(([k, v]) => [k, base?.[k] ?? 0, v]);
  const better = Object.entries(base ?? {}).filter(([k, b]) => (current[k] ?? 0) < b).map(([k, b]) => [k, b, current[k] ?? 0]);
  const total = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
  if (mode === 'reset' || (mode === 'record' && worse.length === 0) || (mode === 'record' && !base)) {
    mkdirSync(DIR, { recursive: true });
    const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(file, JSON.stringify(sorted, null, 2) + '\n');
    console.log(`[baseline] ${name}: 记下 ${total(current)} 项（${file}）`);
    return true;
  }
  if (worse.length) {
    console.log(`[${name}] 新增问题（基线 → 现在）：`);
    for (const [k, b, v] of worse) console.log(`  ${k}: ${b} → ${v}`);
    if (mode === 'record') console.log('  基线只降不升。先修掉新增的；确需整体重记用 npm run ui:baseline -- --reset，并在 Spec §7 写理由。');
    return false;
  }
  if (base && better.length) {
    console.log(`[${name}] 比基线少了 ${total(base) - total(current)} 项，运行 npm run ui:baseline 收紧并提交 ${file}`);
    if (process.env.CI) return false;
  }
  console.log(`[${name}] 没有新增${base ? `；基线里还剩 ${total(current)} 项旧问题（${file}）` : ''}`);
  return true;
}

/** 按“文件 :: 规则”计数，同时保留明细，失败时打印对应的那几条 */
function tally(problems) {
  const counts = {};
  for (const p of problems) counts[p.key] = (counts[p.key] ?? 0) + 1;
  return counts;
}

function report(name, problems) {
  const ok = ratchet(name, tally(problems));
  if (!ok && mode !== 'record') {
    const file = `${DIR}/${name}.json`;
    const base = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const counts = tally(problems);
    const shown = problems.filter((p) => counts[p.key] > (base[p.key] ?? 0)).slice(0, 60);
    if (shown.length) console.log('相关明细：');
    for (const p of shown) console.log(`  ${p.where}  ${p.text}`);
  }
  return ok;
}

async function css(globs) {
  const { default: stylelint } = await import('stylelint');
  const { results } = await stylelint.lint({ files: globs.length ? globs : ['src/**/*.css'], allowEmptyInput: true });
  const problems = results.flatMap((r) => {
    const file = relative(process.cwd(), r.source ?? '');
    return r.warnings
      .filter((w) => w.severity === 'error')
      .map((w) => ({ key: `${file} :: ${w.rule}`, where: `${file}:${w.line}`, text: w.text }));
  });
  return report('css', problems);
}

async function js(paths) {
  const { ESLint } = await import('eslint');
  const results = await new ESLint().lintFiles(paths.length ? paths : ['.']);
  const problems = results.flatMap((r) => {
    const file = relative(process.cwd(), r.filePath);
    return r.messages
      .filter((m) => m.severity === 2)
      .map((m) => ({ key: `${file} :: ${m.ruleId ?? 'parse'}`, where: `${file}:${m.line}`, text: m.message }));
  });
  return report('js', problems);
}

function inventory(paths) {
  const r = spawnSync('python3', ['-I', 'scripts/ui/component-inventory.py', ...(paths.length ? paths : ['src']), '--json'], {
    encoding: 'utf8',
  });
  if (r.status !== 0 && !r.stdout) {
    console.error(r.stderr);
    return false;
  }
  const data = JSON.parse(r.stdout);
  const problems = [
    ...Object.entries(data.duplicate_groups).flatMap(([group, defs]) =>
      defs.map((d) => ({ key: `重复 ${group}`, where: `${d.file}:${d.line}`, text: d.name })),
    ),
    ...data.version_markers.map((d) => ({ key: `版本后缀 ${d.name}`, where: `${d.file}:${d.line}`, text: d.name })),
  ];
  return report('inventory', problems);
}

async function code(paths) {
  const { auditCode } = await import('./code-audit.mjs');
  return report('code', auditCode(paths.length ? paths : ['src']));
}

async function native(paths) {
  const { auditNative } = await import('./native-audit.mjs');
  return report('native', auditNative(paths.length ? paths : ['.']));
}

async function tailwind(paths) {
  const { auditTailwind } = await import('./tailwind-audit.mjs');
  return report('tailwind', auditTailwind(paths.length ? paths : ['src']));
}

function record() {
  const env = { ...process.env, UI_BASELINE: rest.includes('--reset') ? 'reset' : 'record' };
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const steps = [
    ['run', 'lint:css', '--if-present'],
    ['run', 'lint:js', '--if-present'],
    ['run', 'lint:code', '--if-present'],
    ['run', 'lint:native', '--if-present'],
    ['run', 'lint:tw', '--if-present'],
    ['run', 'inventory'],
  ];
  if (existsSync('playwright.config.ts')) steps.push(['exec', '--', 'playwright', 'test', '--project=ui', '--grep', '视觉文法审计']);
  let ok = true;
  for (const args of steps) ok = spawnSync(npm, ['--silent', ...args], { env, stdio: 'inherit' }).status === 0 && ok;
  console.log(ok ? '[baseline] 已记录，提交 ui-baseline/。' : '[baseline] 有部分没记上，见上面的输出。');
  return ok;
}

const run = { css, js, code, native, inventory, tailwind, record }[kind];
if (!run) {
  console.error('用法：ratchet.mjs css|js|code|native|inventory|tailwind <路径...> | record [--reset]');
  process.exit(2);
}
process.exit((await run(rest)) ? 0 : 1);
