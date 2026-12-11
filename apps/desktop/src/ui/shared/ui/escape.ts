import { useEffect, useRef } from 'react';

/** 开着的浮层，按打开顺序排；最后一个在最上面 */
const layers: (() => void)[] = [];

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing) return;
  const top = layers.at(-1);
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  top();
}

/**
 * Esc 只关最上面一层（菜单 › 小弹窗 › 设置弹窗 › 抽屉）：每层开着时登记一下，按一次 Esc 只叫最后登记的那层，底下的不跟着关。
 * 输入法正在拼字时的 Esc 不算。
 */
export function useEscape(onEscape: () => void): void {
  const handler = useRef(onEscape);
  useEffect(() => {
    handler.current = onEscape;
  });
  useEffect(() => {
    const call = () => handler.current();
    if (!layers.length) addEventListener('keydown', onKey, true);
    layers.push(call);
    return () => {
      layers.splice(layers.lastIndexOf(call), 1);
      if (!layers.length) removeEventListener('keydown', onKey, true);
    };
  }, []);
}
