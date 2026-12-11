import { useEffect, useRef } from 'react';
import { AMBIENT_FPS, ambientMoves, forgetAmbientColors, paintAmbient } from '../core/ambient.js';
import { onReducedMotionChange } from '../theme/motion.js';
import styles from './Shell.module.css';

/** 柔光本来就是糊的：按四分之一分辨率画，再由浏览器放大，看不出差别，画起来几乎不花时间 */
const SCALE = 0.25;

/** 纸面颗粒：一张 160 CSS 像素见方的灰噪声（按屏幕像素密度生成，颗粒是一个物理像素那么细），生成一次，之后只是平铺 */
const GRAIN = 160;
let grainUrl: string | undefined;
function grain(): string {
  if (grainUrl) return grainUrl;
  const n = Math.round(GRAIN * Math.min(2, devicePixelRatio || 1));
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const g = c.getContext('2d');
  if (!g) return '';
  const img = g.createImageData(n, n);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 128 + (Math.random() - 0.5) * 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  grainUrl = `url(${c.toDataURL('image/png')})`;
  return grainUrl;
}

/**
 * 窗口最底下的壁纸画布。柔光慢慢飘：自己按 AMBIENT_FPS 的节拍定时，到点在下一帧画一次，
 * 两拍之间窗口一帧都不跑（不进全应用的帧循环，免得把它拖成每秒 60 帧）。窗口没焦点、藏起来时不画；
 * 系统开了“减弱动态效果”就只画一次。窗口大小、深浅主题变了立刻重画。
 */
export function Ambient() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    let timer = 0;
    let frame = 0;
    const draw = (now: number) => {
      const w = Math.max(1, Math.round(innerWidth * SCALE));
      const h = Math.max(1, Math.round(innerHeight * SCALE));
      if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
      ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
      paintAmbient(ctx, { x: 0, y: 0, w: innerWidth, h: innerHeight }, now);
    };
    const beat = () => {
      timer = window.setTimeout(() => {
        frame = requestAnimationFrame((now) => {
          if (!document.hidden) draw(now);
          beat();
        });
      }, 1000 / AMBIENT_FPS);
    };
    const halt = () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
    // 窗口在前台（有焦点）才飘：切到别的应用时停在原地，一帧不跑
    const run = () => {
      halt();
      draw(performance.now());
      if (ambientMoves() && document.hasFocus()) beat();
    };
    run();
    const theme = new MutationObserver(() => {
      forgetAmbientColors();
      draw(performance.now());
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const unwatch = onReducedMotionChange(run);
    const onResize = () => draw(performance.now());
    addEventListener('resize', onResize);
    addEventListener('focus', run);
    addEventListener('blur', halt);
    return () => {
      halt();
      removeEventListener('focus', run);
      removeEventListener('blur', halt);
      theme.disconnect();
      unwatch();
      removeEventListener('resize', onResize);
    };
  }, []);
  return (
    <>
      <canvas ref={ref} className={styles['ambient']} aria-hidden />
      <div className={styles['grain']} style={{ backgroundImage: grain(), backgroundSize: `${GRAIN}px` }} aria-hidden />
    </>
  );
}
