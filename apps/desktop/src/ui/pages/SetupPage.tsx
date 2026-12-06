import { Building2, CircleAlert, LoaderCircle } from 'lucide-react';
import { Button, EmptyState, Surface } from '../shared/ui/index.js';
import styles from './SetupPage.module.css';

/**
 * 接真引擎时还没进到公司：读取中 / 还没有公司（选一个工作目录，引擎按默认预设在那里建公司）/ 读不到引擎。
 * 只在 Electron 里出现；浏览器预览接的是模拟引擎，直接有公司。
 */
export function SetupPage({ phase, onChoose }: { phase: 'loading' | 'setup' | 'error'; error?: string; onChoose: () => void }) {
  return (
    <Surface variant="canvas" className={styles['page']}>
      {phase === 'loading' && <EmptyState icon={LoaderCircle} title="正在连引擎…" />}
      {phase === 'setup' && (
        <EmptyState
          icon={Building2}
          title="还没有公司。选一个工作目录，RawDesk 按默认的组织在那里建公司"
          action={<Button variant="primary" onClick={onChoose}>选工作目录</Button>}
        />
      )}
      {phase === 'error' && <EmptyState icon={CircleAlert} title="连不上引擎：后台服务没在跑，或者实例不对" />}
    </Surface>
  );
}
