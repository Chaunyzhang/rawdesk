import { Bell, Check, Inbox, Plus, Search, Send, ShieldAlert, Trash2 } from 'lucide-react';
import {
  Avatar, Button, Count, EmptyState, Field, Icon, IconButton, ListRow, SectionLabel, Segmented, StatusDot, Surface, Swatches, Tag, Text, TextArea,
  type AgentStatus, type TextRole, type TextTone,
} from '../shared/ui/index.js';
import styles from './Gallery.module.css';

const roles: TextRole[] = ['page', 'title', 'reading', 'body', 'secondary', 'caption'];
const tones: TextTone[] = ['primary', 'secondary', 'tertiary', 'disabled', 'accent', 'warning', 'danger'];
const statuses: AgentStatus[] = ['attention', 'waiting', 'running', 'paused', 'blocked', 'idle'];

/** 原语画廊：shared/ui 的每个原语和每种状态。截图和视觉文法审计都看这里。 */
export function Gallery() {
  return (
    <Surface variant="canvas" as="main" className={styles['gallery']} frame="gallery">
      <section className={styles['section']}>
        <SectionLabel>字阶</SectionLabel>
        {roles.map((role) => (
          <Text key={role} role={role}>{role} 字阶示例 Aa 123</Text>
        ))}
        <div className={styles['row']}>
          {tones.map((tone) => (
            <Text key={tone} tone={tone}>{tone}</Text>
          ))}
        </div>
      </section>

      <section className={styles['section']}>
        <SectionLabel>按钮</SectionLabel>
        <div className={styles['row']}>
          <Button variant="primary" icon={Send}>主按钮</Button>
          <Button variant="secondary">次按钮</Button>
          <Button variant="ghost">文字按钮</Button>
          <Button variant="danger" icon={Trash2}>危险</Button>
          <Button variant="secondary" disabled>不可用</Button>
        </div>
        <div className={styles['row']}>
          <Button size="sm">小</Button>
          <Button size="md">中</Button>
          <Button size="lg">大</Button>
          <IconButton icon={Plus} label="新建" size="sm" />
          <IconButton icon={Search} label="搜索" />
          <IconButton icon={Bell} label="提醒" variant="secondary" size="lg" />
        </div>
        <div className={styles['row']}>
          <Segmented label="示例" options={[{ value: 'a', label: '待处理' }, { value: 'b', label: '已处理' }]} value="a" />
          <Swatches label="示例色块" options={[{ value: 'blue', label: '蓝', color: 'var(--color-swatch-blue)' }, { value: 'green', label: '绿', color: 'var(--color-swatch-green)' }]} value="blue" />
        </div>
      </section>

      <section className={styles['section']}>
        <SectionLabel>状态与标记</SectionLabel>
        <div className={styles['row']}>
          {statuses.map((status) => (
            <span key={status} className={styles['row']}>
              <StatusDot status={status} />
              <Text role="secondary" tone="secondary">{status}</Text>
            </span>
          ))}
        </div>
        <div className={styles['row']}>
          <Count value={3} />
          <Count value={7} attention />
          <Count value={128} attention />
          <Tag>普通</Tag>
          <Tag tone="warning" icon={ShieldAlert}>不可逆</Tag>
          <Tag tone="danger">失败</Tag>
          <Avatar />
          <Avatar kind="owner" size="md" />
          <Icon icon={Check} />
          <Icon icon={Check} size="md" />
        </div>
      </section>

      <section className={styles['section']}>
        <SectionLabel>列表行</SectionLabel>
        <div className={styles['list']}>
          <ListRow leading={<Icon icon={Inbox} />} current trailing={<Count value={3} attention />}>
            <Text tone="primary">当前页</Text>
          </ListRow>
          <ListRow leading={<StatusDot status="waiting" />} selected trailing={<Count value={1} attention />}>
            <Text tone="primary">选中的岗位</Text>
          </ListRow>
          <ListRow leading={<StatusDot status="running" />}>
            <Text tone="primary">普通行</Text>
          </ListRow>
        </div>
      </section>

      <section className={styles['section']}>
        <SectionLabel>容器</SectionLabel>
        <div className={styles['grid']}>
          {(['panel', 'recessed', 'input', 'overlay', 'glass'] as const).map((variant) => (
            // 每个容器单独包一层：陈列不同层级是本意，不算同级混用边界
            <div key={variant}>
              <Surface variant={variant} className={styles['box']}><Text>{variant}</Text></Surface>
            </div>
          ))}
        </div>
      </section>

      <section className={styles['section']}>
        <SectionLabel>输入框与空态</SectionLabel>
        <Field>
          <TextArea label="示例输入" placeholder="说点什么" />
          <div className={styles['row']}>
            <span className={styles['grow']} />
            <IconButton icon={Send} label="发送" variant="secondary" size="sm" />
          </div>
        </Field>
        <EmptyState icon={Inbox} title="空态示例" action={<Button size="sm">一个动作</Button>} />
      </section>
    </Surface>
  );
}
