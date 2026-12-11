/**
 * 少动效：设置 › 外观 › 动效（跟随系统 / 少一些 / 正常）。外观那边按选择和系统设置在 <html> 上挂 data-motion="reduce"，Pro 只认这一个属性，
 * 所以选“正常”时系统的少动效也压得住。要求少动效时 Pro 的效果停在静态的样子：不流动、不脉冲、弹簧直接到位。
 */

const read = (): boolean => document.documentElement.dataset['motion'] === 'reduce';

/**
 * 记下来，属性变了才重读：弹簧每个子步都要问一次，统计页一帧几千次，每次都去读 <html> 的属性，
 * 切到统计页那一下光这里就占了约 40ms（量过）
 */
let memo: boolean | undefined;
export const reducedMotion = (): boolean => {
  if (memo === undefined) {
    memo = read();
    new MutationObserver(() => {
      memo = read();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  }
  return memo;
};

/** 少动效开关变化时回调；返回取消函数。回调里读 reducedMotion() 已经是新值 */
export function onReducedMotionChange(f: () => void): () => void {
  const observer = new MutationObserver(() => {
    memo = read();
    f();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  return () => observer.disconnect();
}
