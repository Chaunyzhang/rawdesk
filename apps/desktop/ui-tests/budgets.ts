// 预算只有一处：项目根目录的 ui-budgets.json（Spec 的 Manifest 指向它）。
import file from '../ui-budgets.json' with { type: 'json' };

type Exception = { where: string; metric: string; max: number; reason: string };
const { budgets, performance } = file as { budgets: Record<string, number>; performance: Record<string, number> };
const exceptions = (file.exceptions ?? []) as Exception[];
for (const e of exceptions) {
  if (!e.reason?.trim()) throw new Error(`ui-budgets.json 的例外 ${e.where} / ${e.metric} 没写 reason：例外必须写清为什么（COMP-7）`);
}

/** 某个画面（或包体块）的上限：有登记的例外用例外，否则用全局预算。 */
export const limit = (metric: string, where: string): number => {
  const value = exceptions.find((e) => e.metric === metric && e.where === where)?.max ?? performance[metric];
  if (value === undefined) throw new Error(`ui-budgets.json 的 performance 里没有 ${metric}`);
  return value;
};

export const cpuSlowdown = performance.cpu_slowdown ?? 1;

/** style-grammar-audit.js 用的驼峰参数 */
export const grammarBudgets = {
  maxDistinctRadius: budgets.max_distinct_non_pill_radius,
  maxBorderStyles: budgets.max_border_styles,
  maxShadowLevels: budgets.max_shadow_levels,
  maxSurfaceLevels: budgets.max_surface_levels,
  maxFontSizes: budgets.max_font_sizes,
  maxSelectionGrammars: budgets.max_selection_grammars,
};
