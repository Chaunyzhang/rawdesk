/** 去掉引擎约束提示里尚未定稿的【待产品定】占位前缀 */
export function cleanHint(hint: string | undefined): string | undefined {
  const trimmed = hint?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^【待产品定】/, '').trim() || trimmed;
}

/** 从拒绝的命令错误对象里提取并清理引擎附带的 hint（供主进程各通道共用） */
export function carriedHint(reason: unknown): string | undefined {
  const raw = (reason as { hint?: unknown } | undefined)?.hint;
  return typeof raw === 'string' ? cleanHint(raw) : undefined;
}
