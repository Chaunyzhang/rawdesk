import { Bot } from 'lucide-react';
import { Icon } from './Icon.js';
import styles from './AgentLogo.module.css';

/**
 * 一家 Agent 的图标（Claude Code / Codex / Antigravity），岗位的头像、设置里服务商行的图标。
 * src 是本机装的那家 App 的图标；没装 App（只装了命令行）时用通用的机器人图标。
 * avatar：岗位自己设的头像（organization.readAvatar），有就放它，不放 Agent 图标。
 * size：sm 和行里的线条图标同大（侧栏），lg 是设置里一行一家时用的大图标。
 */
export function AgentLogo({ harness, src, avatar, size = 'sm' }: { harness: string; src?: string | undefined; avatar?: string | undefined; size?: 'sm' | 'lg' }) {
  if (avatar) return <img className={`${styles['logo']} ${styles[size]} ${styles['photo']}`} src={avatar} alt={harness} />;
  if (src) return <img className={`${styles['logo']} ${styles[size]}`} src={src} alt={harness} />;
  return size === 'lg' ? (
    <span className={`${styles['logo']} ${styles['lg']} ${styles['blank']}`}>
      <Icon icon={Bot} size="md" />
    </span>
  ) : (
    <Icon icon={Bot} />
  );
}
