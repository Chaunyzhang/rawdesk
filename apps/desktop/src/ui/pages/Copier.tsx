import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { IconButton } from '../shared/ui/index.js';

/** 复制原文（Agent 回复、决策卡的汇报都是 Markdown 原文）：点了图标换成对勾 1.5 秒；系统不让写剪贴板时不变 */
export function Copier({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <IconButton
      icon={done ? Check : Copy}
      label={done ? '已复制' : label}
      size="sm"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => setDone(true),
          () => undefined,
        )
      }
    />
  );
}
