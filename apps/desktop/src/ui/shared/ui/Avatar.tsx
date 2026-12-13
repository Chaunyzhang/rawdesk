import { User, type LucideIcon } from 'lucide-react';
import { Icon } from './Icon.js';
import { HarnessLogo, harnessOf } from './logos.js';
import corner from './corner.module.css';
import styles from './Avatar.module.css';

/**
 * 身份标：老板 / Agent。不用首字母头像（老板在 UI 实验里否了）。
 * Agent：harness 认得出（Claude Code、Codex、OpenCode）就是白底小方块里那一家的标志，认不出是黑方块里一枚白标记（老板 2026-12-04）。
 * badge：右下角压一枚圆形小角标（收件箱里标事情种类，照抄 Linear 收件箱）。
 */
export function Avatar({
  kind = 'agent',
  size = 'sm',
  harness,
  photo,
  badge,
}: {
  kind?: 'owner' | 'agent';
  size?: 'sm' | 'md';
  /** 岗位设置里选中那套配置的 harness 原名 */
  harness?: string | undefined;
  /** 岗位自己设的头像（data URL）：有就放它，不放 Agent 标志 */
  photo?: string | undefined;
  badge?: LucideIcon | undefined;
}) {
  const logo = kind === 'agent' && !photo ? harnessOf(harness) : undefined;
  const look = photo ? 'photo' : logo ? 'tile' : kind;
  return (
    <span className={[styles['avatar'], styles[look], styles[size], kind === 'agent' && corner['continuous']].filter(Boolean).join(' ')} aria-hidden="true">
      {kind === 'owner' && <Icon icon={User} />}
      {photo && <img className={styles['image']} src={photo} alt="" />}
      {logo && <HarnessLogo harness={logo} />}
      {badge && (
        <span className={styles['badge']}>
          <Icon icon={badge} size="xs" />
        </span>
      )}
    </span>
  );
}
