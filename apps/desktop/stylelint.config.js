// 样式规则：颜色、字号、圆角、阴影、间距必须引用 token 变量；页面层只准写布局。
// 检查范围：.css 文件；Vue / Svelte 组件里的 <style> 和 style 属性（装了 postcss-html 时自动开启）；
// styled-components / emotion 的 styled`...`、css`...` 模板（装了 postcss-styled-syntax 时自动开启）。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const installed = (name) => {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
};
const tokenOnly = [
  '/color$/',
  'background',
  'fill',
  'stroke',
  'box-shadow',
  'border-radius',
  'font-size',
  'font-family',
  'font-weight',
  '/^(gap|row-gap|column-gap)$/',
  '/^padding/',
  '/^margin/',
];

export default {
  extends: ['stylelint-config-recommended'],
  plugins: ['stylelint-declaration-strict-value'],
  ignoreFiles: ['src/ui/shared/ui/generated/**', 'target/**'],
  rules: {
    // Tailwind v4 的指令（@theme、@apply……）不算未知
    'at-rule-no-unknown': [
      true,
      { ignoreAtRules: ['theme', 'apply', 'utility', 'variant', 'custom-variant', 'reference', 'source', 'plugin', 'config', 'tailwind'] },
    ],
    // Svelte 的 :global、Vue 的 :deep / :slotted
    'selector-pseudo-class-no-unknown': [true, { ignorePseudoClasses: ['global', 'deep', 'slotted'] }],
    'declaration-property-value-disallowed-list': [
      { transition: ['/\\ball\\b/'], 'transition-property': ['all'] },
      { message: (prop) => `"${prop}" 不能用 all，写明要过渡的属性（VIS-7）` },
    ],
    'scale-unlimited/declaration-strict-value': [
      tokenOnly,
      {
        // 后三个是 CSS-in-JS 的插值片段（\${...}、=>）：运行时才算出来，静态判断不了，交给 lint:code 和截图
        ignoreValues: ['transparent', 'inherit', 'currentColor', 'none', 'auto', '0', '0 auto', 'initial', 'unset', '/\\$\\{/', '/^=>$/', '/\\}$/'],
        disableFix: true,
        message: '"${property}" 必须用 token 变量 var(--...)，不能手写 "${value}"（VIS-1）',
      },
    ],
  },
  overrides: [
    ...(installed('postcss-html') ? [{ files: ['**/*.{vue,svelte,html}'], customSyntax: 'postcss-html' }] : []),
    // 没有样式模板的 JS 文件解析出来是空的，不算问题
    ...(installed('postcss-styled-syntax')
      ? [{ files: ['**/*.{js,jsx,ts,tsx}'], customSyntax: 'postcss-styled-syntax', rules: { 'no-empty-source': null } }]
      : []),
    {
      // 页面层（app / pages / features）只准写布局，视觉五件套和字体都来自原语
      files: ['src/ui/{app,pages,features}/**/*.{css,vue,svelte,js,jsx,ts,tsx}'],
      rules: {
        'property-disallowed-list': [
          [
            '/^background/',
            '/^border/',
            'box-shadow',
            '/^outline/',
            'color',
            '/^font/',
            'opacity',
            'filter',
            'backdrop-filter',
          ],
          { message: (p) => `页面层不能写 "${p}"，请用 shared/ui 原语的变体（COMP-2）` },
        ],
      },
    },
  ],
};
