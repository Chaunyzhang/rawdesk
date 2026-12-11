// 设计数值的唯一来源是 tokens/*.json（W3C Design Tokens 格式）。
// 本脚本把它们生成 CSS 变量，代码里只允许用 var(--...) 引用，不准手写数值。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import StyleDictionary from 'style-dictionary';

const modes = [
  ['light', ':root'],
  ['dark', ':root[data-theme="dark"]'],
];
const sources = {
  light: ['tokens/base.json', 'tokens/color.light.json'],
  dark: ['tokens/color.dark.json'],
};

for (const [mode, selector] of modes) {
  const sd = new StyleDictionary({
    source: sources[mode],
    log: { verbosity: 'silent' },
    platforms: {
      css: {
        transforms: ['name/kebab'],
        buildPath: 'src/ui/shared/ui/generated/',
        files: [{ destination: `tokens.${mode}.css`, format: 'css/variables', options: { selector } }],
      },
    },
  });
  await sd.buildAllPlatforms();
}
console.log(`tokens: generated src/ui/shared/ui/generated/tokens.{${modes.map(([m]) => m).join(',')}}.css`);

// 主题色（设置 › 外观）：tokens/accent.json 里蓝以外的每种颜色一套浅色、一套深色，合成一个 tokens.accent.css。
// 挂在 <html data-accent> 上；深色那套的选择器多一个 data-theme，优先级更高，压过浅色那套和默认的深色蓝。
const accents = JSON.parse(readFileSync('tokens/accent.json', 'utf8'));
const blocks = [];
for (const [accent, sets] of Object.entries(accents)) {
  if (accent.startsWith('$')) continue;
  for (const [mode, selector] of [
    ['light', `:root[data-accent="${accent}"]`],
    ['dark', `:root[data-theme="dark"][data-accent="${accent}"]`],
  ]) {
    const sd = new StyleDictionary({
      tokens: sets[mode],
      log: { verbosity: 'silent' },
      platforms: { css: { transforms: ['name/kebab'], files: [{ destination: 'accent.css', format: 'css/variables', options: { selector, fileHeader: () => [] } }] } },
    });
    const [file] = await sd.formatPlatform('css');
    blocks.push(String(file.output).replace(/^\/\*\*[\s\S]*?\*\/\s*/, '').trim());
  }
}
// 文字大小、少动效（tokens/prefs.json）：每组带自己的选择器，接在主题色后面
const prefs = JSON.parse(readFileSync('tokens/prefs.json', 'utf8'));
for (const [name, group] of Object.entries(prefs)) {
  if (name.startsWith('$')) continue;
  // 组里 $ 开头的是说明（$selector、$description），不是 token
  const selector = group.$selector;
  const tokens = Object.fromEntries(Object.entries(group).filter(([key]) => !key.startsWith('$')));
  const sd = new StyleDictionary({
    tokens,
    log: { verbosity: 'silent' },
    platforms: { css: { transforms: ['name/kebab'], files: [{ destination: 'prefs.css', format: 'css/variables', options: { selector, fileHeader: () => [] } }] } },
  });
  const [file] = await sd.formatPlatform('css');
  blocks.push(String(file.output).replace(/^\/\*\*[\s\S]*?\*\/\s*/, '').trim());
}

// 设置 › 外观里的色块：每种主题色画它自己的颜色（不随当前主题色变）；蓝取 color.light / color.dark 里的默认值
const swatch = (mode) => {
  const blue = JSON.parse(readFileSync(`tokens/color.${mode}.json`, 'utf8')).color.accent.default.$value;
  const rows = [['blue', blue], ...Object.entries(accents).filter(([k]) => !k.startsWith('$')).map(([k, v]) => [k, v[mode].color.accent.default.$value])];
  return rows.map(([k, v]) => `  --color-swatch-${k}: ${v};`).join('\n');
};
blocks.unshift(`:root {\n${swatch('light')}\n}`, `:root[data-theme="dark"] {\n${swatch('dark')}\n}`);
writeFileSync('src/ui/shared/ui/generated/tokens.accent.css', `/**\n * Do not edit directly, this file was auto-generated.\n */\n\n${blocks.join('\n\n')}\n`);
console.log('tokens: generated src/ui/shared/ui/generated/tokens.accent.css');

// 项目用 Tailwind（v4）时，再生成 tokens.tailwind.css：把 token 接成 Tailwind 类名（bg-surface-1、text-body、rounded-panel……），
// 并关掉 Tailwind 默认色板和默认档位，类名只剩项目 token。在 Tailwind 入口 CSS 里 @import 它。
const pkg = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : {};
if ({ ...pkg.dependencies, ...pkg.devDependencies }.tailwindcss) {
  const names = [...readFileSync('src/ui/shared/ui/generated/tokens.light.css', 'utf8').matchAll(/--([\w-]+):/g)].map((m) => m[1]);
  const map = [
    [/^color-(.+)/, 'color-$1'],
    [/^font-size-(.+)/, 'text-$1'],
    [/^font-family-(.+)/, 'font-$1'],
    [/^font-weight-(.+)/, 'font-weight-$1'],
    [/^font-line-(.+)/, 'leading-$1'],
    [/^radius-(.+)/, 'radius-$1'],
    [/^shadow-(.+)/, 'shadow-$1'],
  ];
  const lines = names.flatMap((n) => {
    const hit = map.find(([re]) => re.test(n));
    return hit ? [`  --${n.replace(hit[0], hit[1])}: var(--${n});`] : [];
  });
  writeFileSync(
    'src/ui/shared/ui/generated/tokens.tailwind.css',
    `/* 自动生成，不要手改。tokens → Tailwind v4 主题；间距沿用 Tailwind 的 4px 栅格（和 space token 一致） */
@theme inline {
  --color-*: initial;
  --text-*: initial;
  --font-*: initial;
  --font-weight-*: initial;
  --leading-*: initial;
  --radius-*: initial;
  --shadow-*: initial;
${lines.join('\n')}
}
`,
  );
  console.log('tokens: generated src/ui/shared/ui/generated/tokens.tailwind.css');
}
