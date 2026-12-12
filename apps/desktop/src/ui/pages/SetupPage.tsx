import { Globe, CircleAlert, LoaderCircle } from 'lucide-react';
import { Button, EmptyState, Surface } from '../shared/ui/index.js';
import styles from './SetupPage.module.css';

/**
 * 接真引擎时还没进到世界：读取中 / 还没有世界（选一个工作目录，引擎按默认预设在那里建世界）/ 读不到引擎。
 * 只在 Electron 里出现；浏览器预览接的是模拟引擎，直接有世界。
 */
export function SetupPage({ phase, onChoose }: { phase: 'loading' | 'setup' | 'error'; error?: string; onChoose: () => void }) {
  return (
    <Surface variant="canvas" className={styles['page']}>
      {/* 没有系统标题栏：顶上一条拖得动窗口 */}
      <div className={styles['band']} data-drag="" />
      {phase === 'loading' && <EmptyState icon={LoaderCircle} title="正在连接引擎…" />}
      {phase === 'setup' && (
        <EmptyState
          icon={Globe}
          title="暂无世界"
          action={<Button variant="primary" onClick={onChoose}>创建世界…</Button>}
        />
      )}
      {phase === 'error' && <EmptyState icon={CircleAlert} title="无法连接引擎：后台服务未运行或实例不匹配" />}
    </Surface>
  );
}
