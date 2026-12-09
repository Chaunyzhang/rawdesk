import { Banner, Button, markdownText } from '../shared/ui/index.js';
import { closeReminder, useActions, useOpenReminders, type ReminderView } from '../features/desk/index.js';
import { kindIcon } from './DecisionCard.js';
import styles from './Reminders.module.css';

/**
 * 系统提醒的说法（老板 2026-12-06：简短的标准产品用语）：标题是现在的状态，后果灰一档，有能做的一步才给按钮。
 * 按钮都开这个岗位的岗位设置 › Agent 与模型。清单外的：标题取引擎原文第一句。
 */
const texts: Record<string, { title: string; detail?: string; action?: string }> = {
  'execution.accountMissing': { title: '未指定 Agent', detail: '无法开始工作', action: '设置' },
  'execution.ACCOUNT_LOGIN_REQUIRED': { title: '登录已失效', detail: '需在 Agent 命令行中重新登录' },
  'execution.ACCOUNT_QUOTA_EXHAUSTED': { title: '额度已用完', detail: '已停止派活', action: '换 Agent' },
  'execution.VENDOR_ERROR': { title: '模型服务出错' },
  'execution.formPending': { title: '有表单待填写' },
  'execution.invalidReport': { title: '汇报格式错误' },
  'budget.alert': { title: '预算提醒' },
  'runtime.failed': { title: '运行出错' },
  'runtime.buildFailed': { title: '构建失败' },
};

const firstSentence = (body: string) => {
  const text = markdownText(body);
  return text.split(/[。！？!?\n]/).find((p) => p.trim())?.trim() ?? text;
};

/** 模型服务出错、预算提醒、构建失败的详情用引擎原文第一句 */
function textOf(r: ReminderView): { title: string; detail?: string; action?: string } {
  const t = texts[r.kind];
  if (!t) return { title: firstSentence(r.body) };
  if (r.kind === 'execution.VENDOR_ERROR' || r.kind === 'budget.alert' || r.kind === 'runtime.buildFailed') {
    const detail = firstSentence(r.body);
    return detail ? { ...t, detail } : t;
  }
  return t;
}

/** 岗位对话页顶上的横幅：和消息列同宽，贴着窗口上沿，不随消息滚走；消息流里不再放这张卡 */
export function RoleReminders({ reminders }: { reminders: ReminderView[] }) {
  const act = useActions();
  const open = useOpenReminders(reminders);
  if (!open.length) return null;
  return (
    <div className={styles['banners']}>
      {open.map((r) => {
        const t = textOf(r);
        return (
          <Banner
            key={r.id}
            icon={kindIcon(r.kind)}
            title={t.title}
            detail={t.detail}
            {...(t.action
              ? {
                  action: (
                    <Button size="sm" onClick={() => act?.roleSettings('agent')}>
                      {t.action}
                    </Button>
                  ),
                }
              : {})}
            onClose={() => closeReminder(r.stamp)}
          />
        );
      })}
    </div>
  );
}

/** 全局提醒：窗口右下角叠卡，宽同停靠栏，不自己消失；对话页上抬到输入框上面。有来源岗位时标题前写“岗位名 · ” */
export function GlobalReminders({ reminders, lift }: { reminders: ReminderView[]; lift?: boolean }) {
  const open = useOpenReminders(reminders);
  if (!open.length) return null;
  return (
    <div className={lift ? `${styles['stack']} ${styles['lift']}` : styles['stack']} data-ui-frame="reminders">
      {open.map((r) => {
        const t = textOf(r);
        return <Banner key={r.id} card icon={kindIcon(r.kind)} title={r.role ? `${r.role} · ${t.title}` : t.title} detail={t.detail} onClose={() => closeReminder(r.stamp)} />;
      })}
    </div>
  );
}
