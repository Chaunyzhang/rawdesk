/// <reference types="node" />
// 运行态检查的基线（只降不升），和 scripts/ui/ratchet.mjs 同一套规则：
// 没有基线文件 = 严格；npm run ui:baseline 记录 / 收紧；--reset 整体重记（Spec §7 写理由）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function ratchet(name: string, current: Record<string, number>): { worse: string[]; note: string } {
  const file = `ui-baseline/${name}.json`;
  const base: Record<string, number> | null = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const mode = process.env.UI_BASELINE;
  const worse = Object.entries(current)
    .filter(([k, v]) => v > (base?.[k] ?? 0))
    .map(([k, v]) => `${k}: ${base?.[k] ?? 0} → ${v}`);
  if (mode === 'reset' || (mode === 'record' && (!base || worse.length === 0))) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
    return { worse: [], note: `已记基线 ${file}` };
  }
  const stale = !!base && Object.entries(base).some(([k, b]) => (current[k] ?? 0) < b);
  if (stale && process.env.CI) worse.push(`比基线少了，运行 npm run ui:baseline 收紧并提交 ${file}`);
  return { worse, note: base ? `基线 ${file}${stale ? '（可以收紧）' : ''}` : '' };
}

/** 视觉文法审计的一条违规 → [键, 数值]，例如 "runtime-radius-budget: 7 (2,4,...) > max 4" → ["runtime-radius-budget", 7] */
export const grammarEntry = (v: string): [string, number] => {
  const [key, rest = ''] = v.split(/:\s*/, 2);
  return [key ?? v, Number(rest.match(/\d+(\.\d+)?/)?.[0] ?? 1)];
};
