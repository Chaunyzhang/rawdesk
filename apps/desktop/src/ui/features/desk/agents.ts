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

export const effortName = (v: string | undefined) => efforts.find((e) => e.value === (v ?? ''))?.label ?? v ?? '默认';

/** 每家 Agent 的常用模型（命令行的模型别名）；没列的那家只能在岗位设置里手填 */
export const modelsOf: Record<string, readonly string[]> = {
  claude: ['sonnet', 'opus', 'haiku'],
  codex: [],
  agy: [],
};
