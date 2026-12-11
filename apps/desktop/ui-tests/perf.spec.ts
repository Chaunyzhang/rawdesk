// 运行时性能：每个画面测一遍（测法见 perf.ts）。
// 预算在 ui-budgets.json；某个画面确需常驻动画时，在 exceptions 里登记 max 和 reason（不写 reason 会直接报错）。
import { limit } from './budgets';
import { perfTest } from './perf';
import { screens, themes, url } from './screens';

for (const screen of screens) perfTest(screen, url(screen, themes[0]), limit);
