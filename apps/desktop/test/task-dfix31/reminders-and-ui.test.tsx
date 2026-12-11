import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { SystemMessage } from '@rawdesk/contracts/owner';
import { worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { LiveDesk } from '../../src/ui/features/desk/live.js';
import { errorText } from '../../src/ui/features/desk/ops.js';
import { chatView, globalReminders, inboxItems, inboxView, sidebarView, type CardView } from '../../src/ui/features/desk/view.js';
import { DecisionCard, kindIcon } from '../../src/ui/pages/DecisionCard.js';
import { GlobalReminders, RoleReminders } from '../../src/ui/pages/Reminders.js';

const base = worlds.typical;
const roleId = base.chat.roleId;
const leader = base.organization.worlds[0]!.roles.find((r) => r.address.roleId !== roleId)!;

const sysMsg = (more: Partial<SystemMessage> & Pick<SystemMessage, 'itemId' | 'kind' | 'category' | 'body'>): SystemMessage => ({
  details: {},
  scope: 'world',
  worldId: base.organization.worlds[0]!.world.worldId,
  createdAtMs: 1,
  updatedAtMs: 2,
  ...more,
});

it('isolates system messages from inbox/sidebar, routes budget.alert and role-less runtime.buildFailed to GlobalReminders, and renders without empty role prefix', () => {
  const missingRole = sysMsg({
    itemId: 'sys-acc',
    kind: 'execution.accountMissing',
    category: 'reminder',
    state: 'active',
    body: 'RAW 还没连上 Agent，暂时不能开始工作。',
    sourceRole: { ...leader.address, roleId },
  });
  const budget80 = sysMsg({
    itemId: 'sys-budget-80',
    kind: 'budget.alert',
    category: 'notification',
    body: '世界预算已用到 80%。',
  });
  const budget100 = sysMsg({
    itemId: 'sys-budget-100',
    kind: 'budget.alert',
    category: 'reminder',
    state: 'active',
    body: '预算已用满，新的活已暂停。',
  });
  const buildFailed = sysMsg({
    itemId: 'sys-build-fail',
    kind: 'runtime.buildFailed',
    category: 'error',
    body: 'RawDesk 新版本没能构建成功，当前版本继续运行。',
  });

  const w: World = {
    ...base,
    inbox: { ...base.inbox, items: [] },
    systemMessages: [missingRole, budget80, budget100, buildFailed],
  };

  // 必须改 #4：系统消息全部不进“找老板的事”和侧栏角标
  expect(inboxItems(w)).toEqual([]);
  expect(inboxView(w).pending).toEqual([]);
  expect(sidebarView(w).inbox).toBe(0);

  // 岗位级 execution.* 进对话横幅
  expect(chatView(w).reminders.map((r) => r.id)).toEqual(['sys-acc']);

  // budget.alert（80% 与 100%）与无 sourceRole 的 runtime.buildFailed 全部进全局提醒
  const globals = globalReminders(w);
  expect(globals.map((r) => r.id)).toEqual(['sys-budget-80', 'sys-budget-100', 'sys-build-fail']);
  expect(globals.every((r) => r.role === undefined)).toBe(true);

  // GlobalReminders 渲染：标题不拼空前缀 “ · ”，且正确映射预算提醒与构建失败
  const html = renderToStaticMarkup(<GlobalReminders reminders={globals} />);
  expect(html).toContain('预算提醒');
  expect(html).toContain('世界预算已用到 80%');
  expect(html).toContain('预算已用满，新的活已暂停');
  expect(html).toContain('构建失败');
  expect(html).toContain('RawDesk 新版本没能构建成功，当前版本继续运行');
  expect(html).not.toContain(' · 预算提醒');
  expect(html).not.toContain(' · 构建失败');
  // runtime.buildFailed 有独立图标映射，不是默认铃铛
  expect(kindIcon('runtime.buildFailed')).toBe(kindIcon('runtime.failed'));
});

it('keeps execution.formPending in inboxItems, sidebar, and chat cards while filtering SystemMessageKind enum (ruling #1)', () => {
  const worldId = base.organization.worlds[0]!.world.worldId;
  const formPending = {
    itemId: 'form-1',
    sourceId: 'src-form-1',
    kind: 'execution.formPending' as const,
    body: '请填写发布环境配置表',
    status: 'open' as const,
    sourceRole: { ...leader.address, roleId },
    conversationId: `owner/${roleId}`,
    scope: 'world' as const,
    visibility: 'owner' as const,
    worldId,
  };
  const decision = {
    itemId: 'dec-1',
    sourceId: 'src-dec-1',
    kind: 'decision' as const,
    body: '选择发布时间',
    status: 'open' as const,
    sourceRole: { ...leader.address, roleId },
    conversationId: `owner/${roleId}`,
    scope: 'world' as const,
    visibility: 'owner' as const,
    worldId,
  };
  const leakedSystem = {
    itemId: 'sys-leak-1',
    sourceId: 'src-sys-1',
    kind: 'execution.accountMissing' as const,
    body: '未连接 Agent',
    status: 'open' as const,
    sourceRole: { ...leader.address, roleId },
    conversationId: `owner/${roleId}`,
    scope: 'world' as const,
    visibility: 'owner' as const,
    worldId,
  };

  const w: World = {
    ...base,
    inbox: { ...base.inbox, items: [formPending, decision, leakedSystem] as World['inbox']['items'] },
    systemMessages: [],
  };

  // execution.formPending 必须留在“找老板的事”、侧栏角标与对话卡里，且可回答；真正的 SystemMessageKind 被滤除
  expect(inboxItems(w).map((i) => i.itemId)).toEqual(['form-1', 'dec-1']);
  expect(inboxView(w).pending.map((c) => [c.id, c.answerable])).toEqual([
    ['form-1', true],
    ['dec-1', true],
  ]);
  expect(sidebarView(w).inbox).toBe(2);
  expect(chatView(w).asks.map((c) => c.id)).toEqual(['form-1', 'dec-1']);
});

it('renders the owner answer on resolved non-approval DecisionCard (must-fix #8)', () => {
  const answered: CardView = {
    id: 'q-1',
    roleId,
    status: 'resolved',
    from: 'Leader',
    kind: 'decision',
    report: '新报价单按哪种折扣算？',
    options: ['九折', '立减 10%'],
    answer: '立减 10%',
    answerable: true,
  };
  const html = renderToStaticMarkup(<DecisionCard card={answered} />);
  expect(html).toContain('已处理');
  expect(html).toContain('立减 10%');
});

it('replaces user-visible 公司 with 世界 and 账号 with Agent (suggestion #9)', () => {
  // fixtures 默认世界名不再叫“一人公司”
  expect(sidebarView(worlds.typical).company).toBe('我的世界');
  // ops 错误提示不说“账号”
  expect(errorText({ code: 'ACCOUNT_LOGIN_REQUIRED', retry: 'loginAgain', location: 'desktop.agents', correlationId: 'c' })).toBe(
    'Agent 需重新登录（desktop.agents）',
  );
  // Reminders 额度用完按钮说“换 Agent”，不说“换账号”
  const remHtml = renderToStaticMarkup(
    <RoleReminders reminders={[{ id: 'r1', kind: 'execution.ACCOUNT_QUOTA_EXHAUSTED', roleId, role: 'RAW', body: '额度用完', stamp: 'r1@1' }]} />,
  );
  expect(remHtml).toContain('换 Agent');
  expect(remHtml).not.toContain('换账号');
  // LiveDesk 预置系统消息隔离在 systemMessages 且不说“账号”
  const live = new LiveDesk();
  expect(inboxItems(live.world).every((i) => !i.kind.startsWith('execution.') && !i.kind.startsWith('budget.'))).toBe(true);
  expect((live.world.systemMessages ?? []).map((m) => m.body).join('\n')).not.toContain('账号');
});

it('keeps open-source desktop comments and UI-DESIGN-SPEC free of Pro, closed-repo paths, /tmp paths, and extensions/ (suggestion #8)', () => {
  const desktopRoot = join(import.meta.dirname, '../..');
  // 只查基础版自己的文件。产品仓在 src/ui/extensions/ 放 Pro，那里不归基础版管；开源仓不许出现这个目录由推送检查拦。
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'generated' || entry.name === 'target' || entry.name === 'node_modules') continue;
      if (entry.isDirectory() && join(dir, entry.name) === join(desktopRoot, 'src/ui/extensions')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.(ts|tsx|css|json|md)$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  const files = [...walk(join(desktopRoot, 'src')), ...walk(join(desktopRoot, 'tokens')), join(desktopRoot, 'UI-DESIGN-SPEC.md')];
  const offending: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (/(?<![A-Za-z])Pro(?![A-Za-z])|\/tmp\/|views\/chat|rawdesk-desktop|extensions\/pro/i.test(line) && !/SF Pro/.test(line)) {
        offending.push(`${file}:${idx + 1}`);
      }
    });
  }
  expect(offending).toEqual([]);
});
