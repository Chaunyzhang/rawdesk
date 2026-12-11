// React 专属的代码规则：hooks 用法、页面层不写死内联样式、特例必须写理由。
// 分层方向、跨模块引用、代码里写死的颜色由通用核心的 code-audit.mjs 检查（npm run lint:code，读 ui-layers.json），任何技术栈都一样。
// 只查新界面 src/ui 和它的检查套件；主进程、preload、旧渲染层 src/renderer 不归这套规则，只守“新旧界面互不引用”一条。
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import globals from 'globals';

const uiFiles = ['src/ui/**/*.{ts,tsx}', 'ui-tests/**/*.ts', '*.{js,mjs,ts}'];
const pageLayers = ['src/ui/app/**', 'src/ui/pages/**', 'src/ui/features/**'];
const scoped = (configs) => configs.map((config) => ({ ...config, files: uiFiles }));
const uiImports = [
  {
    group: ['**/renderer/**', '**/main/**', '**/src/main.js', '../../main.js', '../../../main.js', '@rawdesk/*', '!@rawdesk/contracts', '!@rawdesk/contracts/**'],
    message: '新界面不引用旧渲染层和主进程，也不引用 contracts 以外的包；类型取自 @rawdesk/contracts',
  },
  {
    group: ['**/preload/*.js', '**/preload.js'],
    allowTypeImports: true,
    message: 'preload 只能 import type；运行时数据经 window 上的 preload 接口拿',
  },
];

const noExtensions = { group: ['**/extensions/*', '**/extensions/*/**'], message: '基础版不引用扩展；扩展由 app/extensions.ts 在挂载前自动装上' };

export default tseslint.config(
  { ignores: ['target', 'node_modules', 'scripts', 'src/ui/shared/ui/generated', 'test-results', 'playwright-report', 'electron.vite.config.ts'] },
  ...scoped([js.configs.recommended, ...tseslint.configs.recommended, comments.recommended]),
  {
    files: ['src/ui/**/*.{ts,tsx}', 'ui-tests/**/*.ts'],
    languageOptions: { globals: globals.browser },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // 特例必须写理由：eslint-disable-next-line 规则名 -- 理由
      '@eslint-community/eslint-comments/require-description': ['error', { ignore: [] }],
    },
  },
  {
    files: ['*.{js,mjs,ts}'],
    languageOptions: { globals: globals.node },
  },
  {
    // 新界面只经 preload 的 Window 声明和 @rawdesk/contracts 拿数据，不引用旧渲染层、主进程和 preload 的实现（PROJECT_STRUCTURE Atom-8）
    // 基础版不引用扩展（src/ui/extensions，开源仓里没有）：扩展只经 app/extensions.ts 在挂载前自动装上
    files: ['src/ui/**/*.{ts,tsx}'],
    ignores: ['src/ui/extensions/**'],
    rules: { 'no-restricted-imports': ['error', { patterns: [...uiImports, noExtensions] }] },
  },
  {
    // 扩展是独立的一整套界面：只用 shared 和数据层 features/desk（经它的 index）。不引用基础版 app、pages 由 code-audit 的分层方向管
    // （ui-layers.json 里 extensions 在 pages 下面），这里不按路径名拦，免得扩展自己的同名文件夹被误拦
    files: ['src/ui/extensions/**/*.{ts,tsx}'],
    rules: { 'no-restricted-imports': ['error', { patterns: uiImports }] },
  },
  {
    // 反方向：旧渲染层不引用新界面
    files: ['src/renderer/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['**/ui/**'], message: '旧渲染层不引用新界面 src/ui' }] }],
    },
  },
  {
    files: pageLayers,
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          // 只拦写死的值；按数据算出来的宽度、颜色、CSS 变量可以内联
          selector: "JSXAttribute[name.name='style'] > JSXExpressionContainer > ObjectExpression > Property > Literal.value",
          message: '页面层内联样式不能写死数值，视觉来自 shared/ui 的原语，动态值才内联（COMP-2）',
        },
      ],
    },
  },
);
