/** 引擎带的驱动（driverId）：岗位用哪家 Agent */
export const harnesses = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'agy', label: 'Antigravity' },
] as const;

export const harnessName = (id: string) => harnesses.find((h) => h.value === id)?.label ?? id;

/** 思考强度（NamedConfiguration.reasoningEffort）；空 = 跟 Agent 默认 */
export const efforts = [
  { value: '', label: '默认' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
] as const;

/** 思考强度的叫法：Agent 报上来的档位（low … max）都有中文名 */
const effortLabels: Record<string, string> = { '': '默认', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };

export const effortName = (v: string | undefined) => effortLabels[v ?? ''] ?? v ?? '默认';

/** 某个模型能选的思考强度：默认 + Agent 报的档位；没报（问不到模型表）时用通用的四档 */
export function effortsOf(levels: readonly string[] | undefined): readonly { value: string; label: string }[] {
  return levels ? [{ value: '', label: '默认' }, ...levels.map((value) => ({ value, label: effortName(value) }))] : efforts;
}

/** 岗位存的模型（精确型号，或者老的别名 sonnet / opus）对上 Agent 报的哪一个 */
export function findModel<M extends { id: string; aliases: readonly string[] }>(models: readonly M[] | undefined, saved: string | undefined): M | undefined {
  return saved ? models?.find((m) => m.id === saved || m.aliases.includes(saved)) : undefined;
}

/** 每家 Agent 的常用模型（命令行的模型别名）：问不到 Agent 的模型表时的退路（shared/api 的 useAgentModels 才是精确型号）；没列的那家手填 */
export const modelsOf: Record<string, readonly string[]> = {
  claude: ['sonnet', 'opus', 'haiku'],
  codex: [],
  agy: [],
};
