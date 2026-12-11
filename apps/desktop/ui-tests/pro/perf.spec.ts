// Pro 的运行时性能：有效果的那几屏在 Pro 模式下再测一遍，预算例外登记在 pro/budgets.json（where 写 pro:<画面>）。
import { themes, url } from '../screens';
import { perfTest } from '../perf';
import { proLimit } from './budgets';
import { choosePro, proScreens } from './screens';

for (const screen of proScreens) perfTest(`pro:${screen}`, url(screen, themes[0]), proLimit, { before: choosePro });
