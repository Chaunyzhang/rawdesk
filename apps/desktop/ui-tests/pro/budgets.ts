// Pro 的预算例外：全局预算仍是 ui-budgets.json，这里只登记 Pro 画面（pro:<画面>）多出来的例外，规则一样必须写 reason。
import { limit } from '../budgets';
import file from './budgets.json' with { type: 'json' };

type Exception = { where: string; metric: string; max: number; reason: string };
const exceptions = file.exceptions as Exception[];
for (const e of exceptions) {
  if (!e.reason?.trim()) throw new Error(`pro/budgets.json 的例外 ${e.where} / ${e.metric} 没写 reason：例外必须写清为什么（COMP-7）`);
}

export const proLimit = (metric: string, where: string): number =>
  exceptions.find((e) => e.metric === metric && e.where === where)?.max ?? limit(metric, where);
