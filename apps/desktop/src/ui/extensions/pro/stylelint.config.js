// Pro 自己的样式规则（stylelint 按文件就近找配置，这里的规则管 extensions/pro 下的 CSS，基础版的规则不套到 Pro 上）。
// Pro 是另一套设计系统：颜色只能用 Pro 自己的变量 var(--p-*)（深浅两套都从主题来）；几何（间距、圆角、字号、阴影的组合）照 UI 实验的数值手写，记在 PRO-SPEC。
// 隔离：不许引用基础版的任何变量（只认 --p- 开头的），切回 CSS 版时什么都不串。
export default {
  extends: ['stylelint-config-recommended'],
  plugins: ['stylelint-declaration-strict-value'],
  rules: {
    // CSS Modules 的 :global
    'selector-pseudo-class-no-unknown': [true, { ignorePseudoClasses: ['global'] }],
    // 状态叠加（:hover 之后的 :disabled 等）按出现顺序写更好读
    'no-descending-specificity': null,
    'declaration-property-value-disallowed-list': [
      { transition: ['/\\ball\\b/'], 'transition-property': ['all'], '/.*/': ['/var\\(--(?!p-)/'] },
      { message: (prop) => `"${prop}"：Pro 只用自己的变量 var(--p-*)，过渡写明属性，不用 all` },
    ],
    'custom-property-pattern': ['^p-', { message: (name) => `Pro 的变量要以 --p- 开头（${name}）` }],
    'scale-unlimited/declaration-strict-value': [
      ['/color$/', 'background', 'fill', 'stroke', 'font-family'],
      {
        ignoreValues: ['transparent', 'inherit', 'currentColor', 'none', 'auto', '0', 'initial', 'unset', '50%', '999px', '/^inset 0 [-0-9]+px 0 var\\(--p-/', '/^0 0 0 [0-9]+px var\\(--p-/'],
        disableFix: true,
        message: '"${property}" 要用 Pro 的变量 var(--p-*)，不能手写 "${value}"',
      },
    ],
  },
  overrides: [
    // 主题文件本身就是定义变量的地方
    { files: ['**/theme/theme.css'], rules: { 'scale-unlimited/declaration-strict-value': null, 'no-duplicate-selectors': null } },
  ],
};
