import type { OpenReminder, ReminderView, RoleSection } from '../../../../features/desk/index.js';
import { plainText } from '../../ui/Markdown.js';

/**
 * 系统提醒的文案（标准产品用语，UI workflow IX-1、LAY-5：标题是状态，下一行是后果，有能做的一步才给按钮）。
 * 哪些算提醒、带岗位的还是全局的、本机“关上”了哪些、一样的并成一条，都在数据层（features/desk 的 reminders），两套界面同一份。
 * 分情况的（ReminderView.variant）键是“种类:情况”，和基础版一样。
 */
type Copy = { title: string; detail?: string; fix?: { label: string; section: RoleSection } };

const copy: Record<string, Copy> = {
  'execution.accountMissing': { title: '未连接 Agent', detail: '无法开始工作', fix: { label: '连接…', section: 'agent' } },
  'execution.ACCOUNT_LOGIN_REQUIRED': { title: '登录已失效', detail: '请在 Agent 命令行中重新登录' },
  'execution.ACCOUNT_QUOTA_EXHAUSTED': { title: '额度已用完', detail: '已暂停', fix: { label: '更换账号…', section: 'agent' } },
  'execution.VENDOR_ERROR': { title: '模型服务错误' },
  'execution.formPending': { title: '待填写表单' },
  'execution.invalidReport:unsent': { title: '发送失败', detail: '已放回队列，会自动重试' },
  'execution.invalidReport:held': { title: '发送失败', detail: '已停止重试，发条消息会再试一次' },
  'execution.invalidReport:format': { title: '汇报格式错误', detail: '这一轮的结果未能记录' },
  'execution.invalidReport:unconfirmed': { title: '结果未记录', detail: '需要核对这一轮' },
  'runtime.failed': { title: '运行错误' },
};

/** 标题、后果、能做的一步。没登记的种类：标题取引擎原文第一句；登记了但没写后果的，后果用原文第一句 */
export function noticeOf(r: ReminderView): Copy {
  const known = copy[r.variant ? `${r.kind}:${r.variant}` : r.kind];
  const text = plainText(r.body).trim();
  const first = text.split(/[。！？!?\n]/).find((p) => p.trim())?.trim() ?? text;
  if (!known) return { title: first || '系统提醒' };
  return known.detail || !first || first === known.title ? known : { ...known, detail: first };
}

/** 一样的几条并成一条（数据层 useOpenReminders）：后果后面写“共 N 次” */
export const detailOf = (r: OpenReminder, detail?: string): string | undefined =>
  [detail, r.count > 1 ? `共 ${r.count} 次` : undefined].filter(Boolean).join(' · ') || undefined;
