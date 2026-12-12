import { useEffect, useId, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';

/**
 * 侧栏的玻璃（老板 2026-12-07：“它该透多少就透多少”“没有厚度了，没有折射的那种感觉，也没有散射的感觉”“再加点儿雾面，然后加厚度”）。
 * 浏览器原生的背景滤镜，取的是页面真实的画面（星球、架构图的点和线都在里面），再接一段 SVG 滤镜把它变成一块有厚度的磨砂玻璃：
 *   - 雾面：画面先糊 SOFT（1px），再叠 HAZE 那么多打散的光（HAZE_BLUR 散开），亮的东西周围有一圈雾。不再糊得更狠：
 *     点只有 1～2px，糊 1.5px 对比度只剩 20%、3px 剩 6%（量过）；现在侧栏下面的点还剩约 28%（侧栏外 = 100%）；
 *   - 厚度、折射：右边 BEVEL 宽的一条斜面像厚玻璃的边，把里面靠边那一条放大、拉到外沿（越靠外沿挪得越多，最多 PULL；PULL < BEVEL / 2，不会折叠）。
 *     侧栏贴着窗口左边、从顶到底以后（老板 2026-12-11），上、左、下三边就是窗口边，那里不再做斜面，只剩和主区相接的右边；
 *     斜面上越靠外沿越雾（多 EDGE_HAZE），像斜着看厚玻璃；中间不弯。只能往里取样：背景滤镜取不到面板外面，越界的地方浏览器按镜像补，会冒出倒影；
 *   - 不做色散（红、蓝比绿多弯一点的彩边）：背景滤镜每帧都要重算，色散要三次位移、三次取通道、两次相加，铺满整块面板，
 *     侧栏后面有东西在动时（星球在转、统计页入场）真窗口掉约四分之一的帧；去掉后不掉（老板 2026-12-07：“切到统计页、架构页卡一下”，量过）。
 *     彩边只有 1～2px，侧栏后面又多是平的底色，截图对比看不出差别；只算四条边也试过，滤镜步数翻四倍，掉得更多；
 *   - 饱和度略提，透过来的颜色更润一点。
 * 面板尺寸变了重算一次位移图（一张面板大小的小图），平时不花任何帧。
 * 位移图 R、G 是取样往哪挪，A 是这一处雾多少（中间 HAZE，斜面上更多）。
 * 不画细线、不打光（老板 2026-12-04：所有框只靠底色）。只有 Chromium 认 backdrop-filter 里的 SVG 滤镜；认不了时退成一层透明的底色。
 */

const SOFT = 1; // 雾面：画面先糊多少，CSS px
const HAZE = 0.3; // 雾面：多少光被打散
const HAZE_BLUR = 10; // 打散的光散开多远，CSS px
const BEVEL = 30; // 斜面宽，CSS px
const PULL = 14; // 斜面最外沿把底下的东西挪多远，CSS px
const EDGE_HAZE = 0.5; // 斜面最外沿再多打散多少
const SATURATE = 1.4;
/** 位移图的量程：编码时 0.5 ± 偏移 / RANGE */
const RANGE = 2 * PULL + 2;

/** 位移图：R、G 是取样往哪挪（0.5 = 不挪），只在右边斜面那一条有值；A 是雾多少 */
function displacementMap(w: number, h: number): string {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) return '';
  const img = g.createImageData(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      d[i] = d[i + 1] = 128;
      d[i + 2] = 0;
      d[i + 3] = Math.round(HAZE * 255);
      // 离右边多远：斜面上 t 从 0（外沿）到 1（斜面里沿）
      const t = Math.min(1, (w - x - 0.5) / BEVEL);
      if (t >= 1) continue;
      const bend = (1 - t) * (1 - t);
      // 法线朝右；往里（往左）取样：外沿显示的是里面那一条，放大开来
      d[i] = Math.round(128 - ((bend * PULL) / RANGE) * 255);
      d[i + 3] = Math.round((HAZE + EDGE_HAZE * bend) * 255);
    }
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}

/** 给侧栏面板用：返回要挂在面板上的样式（--p-sb-glass）和要放进面板里的 SVG 滤镜 */
export function useSidebarGlass(panel: RefObject<HTMLElement | null>): { style: CSSProperties; filter: ReactNode } {
  const id = `p-sb-glass-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const [map, setMap] = useState<{ w: number; h: number; href: string } | null>(null);

  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    let frame = 0;
    let last = '';
    const build = () => {
      frame = 0;
      const w = Math.round(el.offsetWidth);
      const h = Math.round(el.offsetHeight);
      const key = `${w}x${h}`;
      if (w < 2 || h < 2 || key === last) return;
      last = key;
      setMap({ w, h, href: displacementMap(w, h) });
    };
    const ro = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(build);
    });
    ro.observe(el);
    build();
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [panel]);

  if (!map) return { style: {}, filter: null };
  const { w, h, href } = map;
  return {
    style: { '--p-sb-glass': `url(#${id})` } as CSSProperties,
    filter: (
      <svg width="0" height="0" aria-hidden style={{ position: 'absolute' }}>
        <filter id={id} x="0" y="0" width={w} height={h} filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
          <feImage href={href} x="0" y="0" width={w} height={h} preserveAspectRatio="none" result="map" />
          <feGaussianBlur in="SourceGraphic" stdDeviation={SOFT} edgeMode="duplicate" result="soft" />
          <feDisplacementMap in="soft" in2="map" scale={RANGE} xChannelSelector="R" yChannelSelector="G" result="lens" />
          {/* 散射取原画面模糊，不取折射后的：对折射结果再模糊，Chromium 每帧多花约 3.5ms（量过） */}
          <feGaussianBlur in="SourceGraphic" stdDeviation={HAZE_BLUR} edgeMode="duplicate" result="haze" />
          {/* 按位移图的 A 把雾叠上去：雾 × A + 清楚的 × (1 − A) */}
          <feComposite in="haze" in2="map" operator="in" result="hazeW" />
          <feComposite in="hazeW" in2="lens" operator="over" result="glass" />
          <feColorMatrix in="glass" type="saturate" values={String(SATURATE)} />
        </filter>
      </svg>
    ),
  };
}
