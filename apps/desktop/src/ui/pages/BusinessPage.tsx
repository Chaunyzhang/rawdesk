import type { ReactNode } from 'react';
import { BriefcaseBusiness } from 'lucide-react';
import { AgentLogo, Button, EmptyState, StatusDot, Text } from '../shared/ui/index.js';
import { useActions, type BusinessSettingsView, type SidebarView } from '../features/desk/index.js';
import { useAgentIcons } from '../shared/api/index.js';
import { BusinessName } from './BusinessSettingsDialog.js';
import { Block, Entry, Line, spent } from './SettingsDialog.js';
import { Shell } from './Shell.js';
import settings from './SettingsDialog.module.css';
import styles from './BusinessPage.module.css';

/** 侧栏只标这两种（等你、在干活），成员行照侧栏 */
const marked = (status: string): status is 'waiting' | 'running' => status === 'waiting' || status === 'running';

/** 成员一行：行首是用的那家 Agent，下面一行写“负责人”“上级 X”或“临时 Worker · X 派出”；右边“对话”进那个人的对话 */
function Member({ id, name, line, status, harness, avatar }: { id: string; name: string; line: string; status: string; harness?: string | undefined; avatar?: string | undefined }) {
  const act = useActions();
  const icons = useAgentIcons();
  return (
    <Entry
      end={
        <>
          {marked(status) && <StatusDot status={status} />}
          <Button size="sm" aria-label={`和${name}对话`} onClick={() => act?.open(id)}>
            对话
          </Button>
        </>
      }
    >
      {/* 没连 Agent 的不画厂商图标，留同宽的空位对齐名字（同业务设置的成员行） */}
      {harness || avatar ? <AgentLogo harness={harness ?? name} avatar={avatar} src={icons[harness as keyof typeof icons]} /> : <span className={settings['iconSlot']} aria-hidden="true" />}
      <span className={settings['who']}>
        <Text tone="primary" truncate>{name}</Text>
        {line && <Text role="caption" tone="tertiary" truncate>{line}</Text>}
      </span>
    </Entry>
  );
}

/**
 * 业务页（老板 2026-12-08：点业务进业务页，不再直接进 Leader 的对话；返回首页时主区也换成业务页，侧栏和主区对得上）。
 * 页头：业务名 + “业务设置…”。下面：名称（就地改）、工作目录（默认的那个，“管理…”开业务设置 › 工作目录）、预算（只显示，“调整…”去世界设置 › 用量）、成员。
 * 数据是 businessSettingsView。
 */
export function BusinessPage({ sidebar, view, modal }: { sidebar: SidebarView; view: BusinessSettingsView; modal?: ReactNode }) {
  const act = useActions();
  // 层名（业务、部门……）由模板给（view.kindLabel），界面不写死
  const name = view.name || `未命名${view.kindLabel}`;
  const root = view.roots.find((r) => r.preferred) ?? view.roots[0];
  const { roles, workers } = view.members;
  return (
    <Shell
      sidebar={sidebar}
      current="business"
      {...(modal ? { modal } : {})}
      title={<Text role="heading">{view.missing ? view.kindLabel : name}</Text>}
      {...(view.missing ? {} : { actions: <Button size="sm" onClick={() => act?.business({ id: view.id, section: 'basics' })}>{`${view.kindLabel}设置…`}</Button> })}
    >
      <div className={styles['scroll']}>
        {view.missing ? (
          <EmptyState icon={BriefcaseBusiness} title={`这个${view.kindLabel}已归档或不存在`} />
        ) : (
          <div className={styles['column']}>
            <BusinessName key={`${view.id}:${view.name}`} view={view} />
            <Block title="工作目录">
              <Line name="默认目录" line={root ? root.path : '暂无目录'} end={<Button size="sm" onClick={() => act?.business({ id: view.id, section: 'folders' })}>管理…</Button>} />
            </Block>
            <Block title="预算">
              <Line name={`本${view.kindLabel}`} line={view.budget ? spent(view.budget) : (view.errors.budget ?? '暂无记录')} end={<Button size="sm" onClick={() => act?.company('usage')}>调整…</Button>} />
            </Block>
            <Block title="成员">
              {roles.length || workers.length ? (
                <>
                  {roles.map((r) => (
                    <Member key={r.id} {...r} line={[r.leader && '负责人', r.supervisor && `上级 ${r.supervisor.name}`].filter(Boolean).join(' · ')} />
                  ))}
                  {workers.map((x) => (
                    <Member key={x.id} {...x} line={`临时 Worker · ${x.parent.name} 派出`} />
                  ))}
                </>
              ) : (
                <Entry>
                  <Text role="secondary" tone="tertiary">暂无成员</Text>
                </Entry>
              )}
            </Block>
          </div>
        )}
      </div>
    </Shell>
  );
}
