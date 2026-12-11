import { useState } from 'react';

/**
 * 提交前查缺项（IX-7：不静默置灰提交按钮）。
 * 第一次点提交前不报错；点了有缺项就把各栏的错显示出来、光标进第一个缺项；改对了提示随即消失（错是按当前填的值现算的）。
 * 用法：`const check = useSubmit()`；栏上 `error={check.show(名字没填 ? '要填名字' : undefined)}`；按钮 `onClick={() => check.submit([错…], 真正提交)}`。
 */
export function useSubmit() {
  const [tried, setTried] = useState(false);
  return {
    show: (error: string | undefined) => (tried ? error : undefined),
    /** 有缺项：标出来、返回 false；没有：跑 run、返回 true */
    submit(errors: (string | undefined)[], run: () => void): boolean {
      if (errors.some(Boolean)) {
        setTried(true);
        requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-invalid] :is(input, select, textarea)')?.focus());
        return false;
      }
      run();
      return true;
    },
  };
}
