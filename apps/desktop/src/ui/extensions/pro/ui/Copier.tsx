import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { IconButton } from './controls.js';

/** 复制原文（Agent 回复、决策卡的汇报都是 Markdown 原文）：点了图标换成对勾 1.5 秒；系统不让写剪贴板时不变（和 CSS 版同一套行为） */
export function Copier({ text, label = '复制', round = false, className }: { text: string; label?: string; round?: boolean; className?: string | undefined }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  const look = round ? { round, className: className ?? '' } : className ? { className } : {};
  return (
    <IconButton
      icon={done ? Check : Copy}
      label={done ? '已复制' : label}
      data-done={done || undefined}
      {...look}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => setDone(true),
          () => undefined,
        )
      }
    />
  );
}
