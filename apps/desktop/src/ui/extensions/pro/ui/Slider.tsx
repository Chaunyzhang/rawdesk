import { lazy, Suspense, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import styles from './control.module.css';

const Wave = lazy(() => import('../gl/EffortCanvas.js'));

/** 第一档的中心离左头多远（槽内边 2 + 滑块半径 14，和 gl/EffortCanvas 一致） */
const EDGE = 16;

/**
 * 思考强度滑钮（老板 2026-12-07：“思考强度做成滑钮，带 webgl 的效果”“我要有炫酷特效能匹配思考强度那种”）：一条 32 高的胶囊槽，几档；现在这档的名字写在槽的正上方、居中（老板 2026-12-08：“把思考强度文字放居中正上方吧”）。
 * 槽和下拉一样宽、一样高（老板 2026-12-08：“又没对齐，怎么视觉对齐一下”），滑块走满整条槽；档名一行 20 高、离槽 4，表单里这一行的名字对着槽的中线（不是对着整块）。
 * 拖着走（按档吸附：滑块只停在档上，手指过了两档中间就跳到下一档）、点轨道上任何地方跳过去、松手落在那一档；← → ↑ ↓ 一档一档走，Home / End 到两头。读屏是一个 slider，值读档名。
 * 画法交给 WebGL（gl/EffortCanvas：凹槽里从左端到滑块填满一段发光的填充，里面的光和光纤往滑块流，档位越高越亮越急）；没有 WebGL2 时用这里的 CSS 画槽、填充、刻度和滑块。
 * 高 32，和分段、下拉同一档；宽度铺满父级给的那一格。
 */
export function Slider<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  const count = options.length;
  const current = Math.max(0, options.findIndex(([v]) => v === value));
  // 拖着时手指在轨道上的位置（0…1）；松手后在父级把值改过来之前，先停在落下的那一档
  const [drag, setDrag] = useState<number | null>(null);
  const [landed, setLanded] = useState<{ from: T; at: number }>();
  const index = landed && landed.from === value ? landed.at : current;
  const nearest = (t: number) => Math.round(t * (count - 1));
  const shown = drag === null ? index : nearest(drag);
  // 拖着时按档吸附：滑块不跟着手指连续走，而是被拉到离手指最近的那一档（WebGL 版用弹簧拉过去，不过冲、不晃）
  const snapped = drag === null ? null : count > 1 ? nearest(drag) / (count - 1) : 0;
  const fraction = snapped ?? (count > 1 ? index / (count - 1) : 0);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const span = Math.max(1, r.width - EDGE * 2);
    return Math.min(1, Math.max(0, (e.clientX - r.left - EDGE) / span));
  };
  const pick = (i: number) => {
    const next = Math.min(count - 1, Math.max(0, i));
    const v = options[next]?.[0];
    if (v === undefined) return;
    setLanded({ from: value, at: next });
    if (v !== value) onChange(v);
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: count - 1 };
    const to = moves[e.key];
    if (to === undefined) return;
    e.preventDefault();
    pick(to);
  };
  return (
    <div className={styles['slider']}>
      <output className={styles['sliderValue']} aria-hidden>
        {options[shown]?.[1]}
      </output>
      <div
        className={styles['sliderTrack']}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={shown}
        aria-valuetext={options[shown]?.[1]}
        data-dragging={drag !== null || undefined}
        style={{ '--p-slider-t': fraction } as CSSProperties}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          e.currentTarget.focus();
          setDrag(at(e));
        }}
        onPointerMove={(e) => drag !== null && setDrag(at(e))}
        onPointerUp={(e) => {
          if (drag === null) return;
          setDrag(null);
          pick(nearest(at(e)));
        }}
        onPointerCancel={() => setDrag(null)}
        onKeyDown={keys}
      >
        <span className={styles['sliderCss']} aria-hidden>
          <span className={styles['sliderRail']} />
          <span className={styles['sliderFill']} />
          {options.map(([v], i) => (
            <i key={v} className={styles['sliderStop']} style={{ '--p-slider-i': count > 1 ? i / (count - 1) : 0 } as CSSProperties} data-on={i <= shown || undefined} />
          ))}
          <span className={styles['sliderKnob']} />
        </span>
        <Suspense fallback={null}>
          <Wave count={count} index={index} drag={snapped} />
        </Suspense>
      </div>
    </div>
  );
}
