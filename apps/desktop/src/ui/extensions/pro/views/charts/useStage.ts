import { useEffect, useRef } from 'react';
import type { Stage } from './stage.js';

/**
 * 画布不在换页那一帧建：先让新的一页（DOM）画出来，下一帧起一帧建一块
 * （老板 2026-12-07：“切到统计页卡一下”——五块画布挤在换页那一帧里建、量字、读颜色、画第一帧，那一帧约 100ms，量过）。
 * 页面本来就是从透明淡进来的，条形本来就是从地面长起来的，晚一两帧看不出来。
 */
const queue: (() => void)[] = [];
let pumping = false;
const pump = () => {
  queue.shift()?.();
  if (queue.length) requestAnimationFrame(pump);
  else pumping = false;
};
function later(f: () => void): () => void {
  queue.push(f);
  if (!pumping) {
    pumping = true;
    // 换页时 effect 在点击的那个任务里跑，这一帧的 rAF 还没到：隔一帧再开始
    requestAnimationFrame(() => requestAnimationFrame(pump));
  }
  return () => {
    const i = queue.indexOf(f);
    if (i >= 0) queue.splice(i, 1);
  };
}

/** 在一个 div 上挂一块画布（只建一次）；调用方给的数据变了就用 feed 喂进去，不重建 */
export function useStage<S extends Stage>(make: (el: HTMLDivElement) => S, feed: (s: S) => void, deps: unknown[]) {
  const host = useRef<HTMLDivElement>(null);
  const st = useRef<S | null>(null);
  const feedRef = useRef(feed);
  useEffect(() => {
    feedRef.current = feed;
  });
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let s: S | null = null;
    const cancel = later(() => {
      s = make(el);
      st.current = s;
      feedRef.current(s);
    });
    return () => {
      cancel();
      s?.dispose();
      st.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 画布只建一次，数据走 feed
  }, []);
  useEffect(() => {
    if (st.current) feedRef.current(st.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在调用方给的数据变了时喂
  }, deps);
  return host;
}
