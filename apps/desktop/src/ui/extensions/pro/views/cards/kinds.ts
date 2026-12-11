import { Bell, ClipboardList, FileWarning, Gauge, GitMerge, KeyRound, MessageCircleQuestion, Paperclip, Scale, ShieldQuestionMark, TriangleAlert, Wallet, type LucideIcon } from 'lucide-react';
import type { CardView } from '../../../../features/desk/index.js';
import { plainText } from '../../ui/Markdown.js';

/** 事情种类：标准状态名（UI workflow：界面用简短标准的产品用语，不写大白话）、图标。清单照契约 InboxItem.kind；清单外的写“待查看” */
const table: Record<string, { name: string; icon: LucideIcon }> = {
  approval: { name: '待批准', icon: GitMerge },
  material: { name: '需要材料', icon: Paperclip },
  decision: { name: '待决策', icon: Scale },
  question: { name: '提问', icon: MessageCircleQuestion },
  'budget.alert': { name: '预算提醒', icon: Wallet },
  'execution.ACCOUNT_LOGIN_REQUIRED': { name: '登录已失效', icon: KeyRound },
  'execution.accountMissing': { name: '未连接 Agent', icon: KeyRound },
  'execution.ACCOUNT_QUOTA_EXHAUSTED': { name: '额度已用完', icon: Gauge },
  'execution.VENDOR_ERROR': { name: '模型服务错误', icon: TriangleAlert },
  'execution.formPending': { name: '待填写表单', icon: ClipboardList },
  'execution.permissionPending': { name: '请求权限', icon: ShieldQuestionMark },
  'execution.invalidReport': { name: '汇报格式错误', icon: FileWarning },
  'runtime.failed': { name: '运行错误', icon: TriangleAlert },
};
const unknown = { name: '待查看', icon: Bell };

export const kindOf = (kind: string) => table[kind] ?? unknown;

/** 谁 · 什么事，例如“网站 Leader · 需要材料” */
export const askOf = (card: CardView) => `${card.business ? `${card.business} ${card.from}` : card.from} · ${kindOf(card.kind).name}`;

/** 这件事是什么，一句话：批准类写要批准的对象，其他类取正文第一句 */
export function subjectOf(card: CardView): string {
  const a = card.approval;
  if (a) {
    if (a.pullRequest === undefined) return `批准 ${a.operation}`;
    const repo = a.repository?.split('/').at(-1) ?? '';
    return `批准合并 ${repo} #${a.pullRequest}${a.targetBranch ? ` 到 ${a.targetBranch}` : ''}`;
  }
  // 取正文第一段的第一句：后面的代码块、列表留在汇报里（请求权限卡第一段是“请求执行 Bash”，命令在下面的代码块）
  const first = card.report.split(/\n\s*\n/).find((p) => p.trim()) ?? card.report;
  const text = plainText(first);
  return text.split(/[。！？!?]/).find((p) => p.trim())?.trim() ?? text;
}

/** 多久前来的 */
export function timeOf(card: CardView): string | undefined {
  if (!card.at) return undefined;
  const { ms, now } = card.at;
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  const days = Math.floor(minutes / (24 * 60));
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export const left = (minutes: number) => (minutes >= 60 ? `剩余 ${Math.round(minutes / 60)} 小时` : `剩余 ${minutes} 分钟`);

export const outcomes = {
  approved: '已批准',
  rejected: '已驳回',
  expired: '已过期',
  targetChanged: '目标已变更',
  requestClosed: '已撤回',
} as const;

export const results = { confirmed: '已生效', notApplied: '未生效', unknown: '状态未知' } as const;

export const targetOf = (a: NonNullable<CardView['approval']>) =>
  a.pullRequest !== undefined ? `${a.repository ?? ''} #${a.pullRequest} → ${a.targetBranch ?? ''}` : a.operation;
