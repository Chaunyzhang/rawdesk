import { useEffect, useRef, useState } from 'react';
import type { OrgView } from '../../../../features/desk/index.js';
import { start, stop, type Tick } from '../../core/loop.js';
import { GlSurface, type Frame } from '../../core/surface.js';
import { onReducedMotionChange, reducedMotion } from '../../theme/motion.js';
import { COLS, CORE, TILT, dotsOf, fragment, HALF, MAX_SATS, planetOf, satPos, STEP, type Flat, type PlanetModel, type V3 } from './globe.js';
import { StatusMark } from '../../ui/parts.js';
import { statusLabel } from './status.js';
import { arrival } from './arrival.js';
import { angle, apply, applyT, disposeDots, drawDots, linkDots, norm3, readLook, rotation, still as rest, tones, uploadDots, type Dots, type IntroScene } from './dots.js';
import { FLOOR } from './scene.js';
import { wheelZoom } from './sim.js';
import { approach, DIVE, type DivePoint } from '../../shell/dive.js';
import styles from './Org.module.css';

/** 架构底板此刻的镜头：底板上的点在屏幕上是 (x + 24k·z, y + 24k·z) */
export interface Grid {
  x: number;
  y: number;
  z: number;
}

const ease = (x: number) => x * x * (3 - 2 * x);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const out = (x: number) => 1 - Math.pow(1 - clamp01(x), 3);
/** 接场时星球带着这么快的自转冲过来，再慢慢收住（弧度 / 秒） */
const ARRIVE_SPIN = 1.4;
/** 潜进内核推到底时整颗星球放大几倍：陀螺环扫出画面 */
const DIVE_FAR = 22;
/** 推到底时镜头离内核多远（球半径算 1）：已经穿过正面的球壳，在核跟前 */
const DIVE_NEAR = 0.55;

/** 接场各段此刻的样子（星球页从开场手里接过来；老板 2026-12-07：进入 raw 页要有同样的质感来承接） */
interface Arrive {
  dots: IntroScene;
  /** 扫描显影（0 都暗、1 都亮）：组织名字跟着扫描线弹出来 */
  lit: number;
  /** 临时 Worker 从地表升空入轨（0 贴在地表看不见、1 在轨道上） */
  sats: number;
  /** 底下名字和人数浮上来 */
  caption: number;
}
const atRest: Arrive = { dots: rest, lit: 1, sats: 1, caption: 1 };

/**
 * 接场的时间线（t 秒，整段 dur 秒）：迎面冲来（越近越慢，像刹车）→ 六成处落定，冲击波 → 扫描线把组织显影出来，大陆浮起又落回 →
 * Worker 升空入轨、底下名字浮上来。透视在后四成里慢慢放平，落定后和平时的正投影一模一样。
 */
function arriveAt(t: number, dur: number): Arrive {
  const near = (k: number) => 1 - Math.pow(1 - clamp01(k), 4);
  const x = t / dur;
  const relax = ease(clamp01((x - 0.6) / 0.4));
  return {
    dots: {
      ...rest,
      arrive: near(x),
      arrivePrev: near((t - 0.05) / dur),
      persp: relax >= 1 ? 0 : 4.5 / (1 - 0.98 * relax),
      wave: x >= 0.58 ? t - 0.58 * dur : -1,
      lift: 0.03 * (1 - ease(clamp01((t - 1.1 * dur) / (0.3 * dur)))),
    },
    lit: out((t - 0.66 * dur) / (0.45 * dur)),
    sats: out((t - 0.9 * dur) / (0.4 * dur)),
    caption: ease(clamp01((t - 0.85 * dur) / (0.35 * dur))),
  };
}

/** 点星球进架构：点中哪块组织（世界直属那块是 null；点在空处没有这一项）、哪盏灯（岗位），和球心此刻在视口哪儿——架构把那块组织的框对到这里，摊平后正好接上 */
export interface Entry {
  land?: string | null;
  role?: string;
  at: { x: number; y: number };
}

/**
 * 星球视图：一张 WebGL 画布，底下一层画大气、灯的光晕和卫星，上面一层是点；再上面一层 DOM 放大陆名字和指到的人名。
 * 星球和架构是同一张点阵的 3D 和平铺（老板 2026-12-06）：flat 为真时经纬网像地图一样摊开，摊平后每个点正好落在架构底板的点上（grid 给底板镜头）；
 * 摊平了告诉页面（onFlat），页面把这一层淡掉露出底下的架构。切回来时页面先把这一层盖上（还是平的），再卷回星球。
 * 慢慢自转，拖着能转（松手带一点惯性）；指到一块大陆它亮一档、出名字。
 * 点哪转到哪（老板 2026-12-08）：点一块大陆，球把它转到正面、边转边放大，摊平后落在架构里那个业务框上；点星球上的空处，把点的那一点转到正面，进整个架构。
 * 球心是 CEO 的内核（老板 2026-12-07：星球中间留给他，点击直接进去）：不管星球怎么转都在正中，点它进他的对话。
 */
export function Planet({ view, flat, grid, onEnter, onOpen, onFlat, inset, top }: { view: OrgView; flat: boolean; grid: () => Grid | null; onEnter: (to: Entry | null) => void; onOpen: (roleId: string, at: DivePoint | null) => void; onFlat: (flat: boolean) => void; inset: number; top: number }) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const caption = useRef<HTMLDivElement>(null);
  const coreName = useRef<HTMLSpanElement>(null);
  const labels = useRef<(HTMLSpanElement | null)[]>([]);
  const [shape, setShape] = useState(() => planetOf(view));
  const model = useRef<PlanetModel>(shape);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const props = useRef({ onEnter, onOpen, onFlat, grid });
  const target = useRef(flat);
  const kicker = useRef<(() => void) | null>(null);
  useEffect(() => {
    props.current = { onEnter, onOpen, onFlat, grid };
  }, [onEnter, onOpen, onFlat, grid]);
  useEffect(() => {
    target.current = flat;
    kicker.current?.();
  }, [flat]);

  // 数据层每次给新对象：内容真变了才换
  const next = planetOf(view);
  if (JSON.stringify(next) !== JSON.stringify(shape)) setShape(next);
  useEffect(() => {
    model.current = shape;
  }, [shape]);

  useEffect(() => {
    const el = canvas.current;
    const box = host.current;
    if (!el || !box) return;
    // 正中对着内核（CEO），组织围在四周
    let yaw = 0;
    let tilt = TILT;
    let spin = 0; // 拖完的惯性（弧度 / 秒）
    let t = 0;
    let shown = 0; // 进场：从 0 淡到 1
    let hover = -1; // 指到哪块大陆；-2 是球心的内核
    let drag: { x: number; y: number; moved: number; last: number } | null = null;
    let look = readLook('planet');
    let running = false;
    // 缩放（老板 2026-12-07：缩放嵌进点阵和星球的过渡）：zoom 是球的放大倍数；放大到球面上的点距和架构底板一样（flatZoom），球面就摊平成底板。
    // 摊开的进度 p 只由 zoom 算出来：点「架构」、点大陆、滚轮放大，走的是同一条路。
    let zoom = 1;
    let p = 0;
    let flatIs = target.current; // 页面现在要的是平铺还是星球
    let tween: { from: number; to: number; t: number; dur: number } | null = null;
    let wait = 0; // 卷回去之前等页面把这一层盖上
    let snapAt = 0; // 滚轮停下多久以后决定是摊平还是退回
    let goal: number | null = null; // 滚轮要缩到多少：zoom 每帧跟过去一点，手感顺
    let dots: Dots | null = null;
    let layout: Flat | null = null;
    let dirty = true;
    // 接场：开场放着时先藏着（hold），开场散开时开始（arr.t 是交接开始了几秒，和开场用同一个钟）；冲击波散完才算完
    let hold = false;
    let arr: { t: number; dur: number } | null = null;
    let fx = atRest;
    // 潜进内核（点球心进 CEO 的对话，见 shell/dive.ts）：推进了几秒；< 0 没在潜。镜头真的往内核飞过去：整颗星球越来越大、透视越来越深，
    // 正面的球壳从身边掠过，核和陀螺环迎面胀大。diveScale 是此刻放大了几倍
    let diveT = -1;
    let diveScale = 1;
    // 盒子的宽高：跟着画布底座的 ResizeObserver 走（见下面 onChange），每帧不读 clientWidth——rAF 里一读就逼浏览器当场排版，
    // 切到这页那一下约 30ms（老板 2026-12-07：“切换……卡一下”，量过）。底座报尺寸之前用到了才读一次
    let bw = 0;
    let bh = 0;
    const size = () => {
      if (bw <= 0) [bw, bh] = [box.clientWidth, box.clientHeight];
      return { W: bw, H: bh };
    };
    // 真的画上了没有：程序还在编时（见 core/program.ts）进场的淡入先不走
    let drawn = false;

    /** 平时球在哪：侧栏和页头让开之后的那块地方的正中 */
    const seat = () => {
      const { W, H } = size();
      const w = W - inset;
      const h = H - top;
      return { x: inset + w / 2, y: top + h * 0.47, r: base() };
    };
    /** 内核此刻在哪（盒子里的坐标）：接场时沿着交接的路从开场的位置挪到 seat，和开场那张画布上的内核走同一条路 */
    const corePath = () => {
      const s = seat();
      if (!arr) return s;
      const rc = box.getBoundingClientRect();
      const c = arrival.core({ x: rc.left + s.x, y: rc.top + s.y, r: s.r });
      return { x: c.x - rc.left, y: c.y - rc.top, r: c.r };
    };
    /** 球壳：围着内核；接场时从远处迎上来包住它 */
    const ball = () => {
      const c = corePath();
      return { x: c.x, y: c.y, r: base() * zoom * diveScale };
    };
    /** 没放大时的球半径：占满让开之后那块地方的大半，有压迫感 */
    const base = () => {
      const { W, H } = size();
      return Math.min((W - inset) * 0.3, (H - top) * 0.37);
    };
    /** 放大到多少倍时球面上的点距和底板一样：从这里起就是平铺 */
    const flatZoom = () => {
      const g = props.current.grid();
      const step = FLOOR.step * (g?.z ?? 1);
      return Math.max(1.4, Math.min(8, step / (base() * STEP)));
    };
    /** 放大到摊平那一档的四成（对数）才开始摊开：之前只是球变大 */
    const progress = () => {
      const lt = Math.log(flatZoom());
      const ls = lt * 0.4;
      return Math.max(0, Math.min(1, (Math.log(zoom) - ls) / (lt - ls)));
    };
    const zoomTo = (to: number, dur: number) => {
      tween = reducedMotion() || Math.abs(Math.log(to / zoom)) < 1e-3 ? null : { from: zoom, to, t: 0, dur };
      if (!tween) zoom = to;
    };
    // 点哪转到哪：把点中的那一点（一块大陆就是它的中心）转到正面。和放大一起走，但转完之前不开始摊开——摊开那张平面图以正面那一点为中心
    let turn: { y0: number; t0: number; y1: number; t1: number; t: number; dur: number } | null = null;
    const turnTo = (q: V3) => {
      spin = 0;
      const y1 = Math.atan2(-q[0], q[2]);
      const t1 = Math.atan2(q[1], Math.hypot(q[0], q[2]));
      const far = angle(applyT(rotation(yaw, tilt), [0, 0, 1]), q);
      if (reducedMotion() || far < 0.01) {
        yaw = y1;
        tilt = t1;
        return;
      }
      // 走近路：自转角取差在 ±π 以内；离正面越远转得越久
      turn = { y0: yaw, t0: tilt, y1: yaw + Math.atan2(Math.sin(y1 - yaw), Math.cos(y1 - yaw)), t1, t: 0, dur: 0.3 + (0.35 * far) / Math.PI };
    };
    /** 放大要走多久才能让“开始摊开”（对数四成那一档）落在转完之后：缓动是 smoothstep，反过来解出走到那一档的时刻 */
    const lead = (to: number) => {
      if (!turn) return 0;
      const k = (Math.log(to) * 0.4 - Math.log(zoom)) / (Math.log(to) - Math.log(zoom));
      if (!(k > 0)) return 0;
      const x = 0.5 - Math.sin(Math.asin(1 - 2 * Math.min(1, k)) / 3);
      return ((turn.dur - turn.t) * 1.05) / x;
    };

    /** 摊平后点落在哪：正对屏幕的那一列、那一行放到离球心最近的底板点上，往外一格一格排 */
    const plan = (): Flat => {
      const b = ball();
      const g = props.current.grid();
      const step = FLOOR.step * (g?.z ?? 1);
      const gx = g?.x ?? 0;
      const gy = g?.y ?? 0;
      const front = applyT(rotation(yaw, tilt), [0, 0, 1]);
      const lon = Math.atan2(front[0], front[2]);
      const lat = Math.asin(Math.max(-1, Math.min(1, front[1])));
      return {
        x: gx + Math.round((b.x - gx) / step) * step,
        y: gy + Math.round((b.y - gy) / step) * step,
        step,
        col: ((Math.round(lon / STEP) % COLS) + COLS) % COLS,
        row: Math.max(-HALF, Math.min(HALF, Math.round(lat / STEP))),
        width: size().W,
        height: size().H,
        cx: b.x,
        cy: b.y,
        fill: step > 7,
      };
    };

    const surface = GlSurface.create(el, box, fragment, () => {
      const hs = surface?.hostSize;
      if (hs && hs.width > 0) [bw, bh] = [hs.width, hs.height];
      look = readLook('planet');
      dirty = true;
      // 摊平停住以后这一层已经淡掉、底下是架构：尺寸、主题变了先记着，切回星球时再画。
      // 不然右边详情滑出来那一会儿它也每帧按新尺寸重新分配像素（主线程等 GPU，量过）
      if (flatIs && p === 1 && !tween && wait <= 0) return;
      kick();
    });
    if (!surface) return;


    const paint = () => {
      const m = model.current;
      const rot = rotation(yaw, tilt);
      const b = ball();
      const round = 1 - ease(Math.min(1, p / 0.55));
      // 潜进内核时大气、卫星、名字先淡掉，只剩点往身边掠过、核迎面胀大
      const gone = diveT < 0 ? 1 : 1 - ease(clamp01(diveT / DIVE / 0.3));
      surface.draw(
        (f) => {
          const { gl, uniform: u } = f;
          gl.uniform2f(u('uSize'), f.width, f.height);
          gl.uniform2f(u('uScale'), f.scaleX, f.scaleY);
          gl.uniform1f(u('uT'), t);
          gl.uniform1f(u('uRound'), round * shown * fx.sats * gone);
          gl.uniform4fv(
            u('uSat'),
            new Float32Array(
              Array.from({ length: MAX_SATS }, (_, i) => {
                const s = m.sats[i];
                if (!s) return [0, 0, 0, 0];
                let v = apply(rot, satPos(s, t));
                // 升空：从地表沿着径向升到轨道上
                if (fx.sats < 1) {
                  const l = Math.hypot(v[0], v[1], v[2]) || 1;
                  const k = (1 + (l - 1) * fx.sats) / l;
                  v = [v[0] * k, v[1] * k, v[2] * k];
                }
                const behind = v[2] < 0 && v[0] * v[0] + v[1] * v[1] < 1;
                return [b.x + v[0] * b.r, b.y - v[1] * b.r, behind ? 0 : 1, s.tone];
              }).flat(),
            ),
          );
          gl.uniform1i(u('uSats'), m.sats.length);
          for (const [k, c] of tones(look)) gl.uniform3f(u(k), c[0], c[1], c[2]);
        },
        (f: Frame) => {
          const { gl } = f;
          if (!dots || dots.generation !== f.generation) {
            dots = linkDots(gl, f.generation);
            dirty = true;
          }
          if (!dots) return;
          if (!layout || (dirty && p > 0)) {
            layout = plan();
            uploadDots(dots, dotsOf(layout));
            dirty = false;
          }
          if (drawDots(f, dots, { ball: b, rot, t, hover: p > 0 || hover < 0 ? -1 : hover, coreHover: p === 0 && hover === -2, shown, flat: p, floor: (look.dark ? FLOOR.dark : FLOOR.light) * ease(Math.max(0, Math.min(1, (layout.step - 7) / 6))), model: m, look, lit: fx.lit, ...(arr ? { intro: fx.dots, coreBall: corePath() } : diveT >= 0 ? { intro: fx.dots } : {}) })) drawn = true;
        },
      );
      // 大陆名字：挂在大陆北边沿上（不压住灯），转到背面、摊开时淡掉；接场时扫描线扫过才弹出来（先放大一点再回落）
      const scan = 1.3 - 3.2 * fx.lit;
      m.lands.forEach((L, i) => {
        const span = labels.current[i];
        if (!span) return;
        const up: V3 = [L.dir[0] * Math.cos(L.r), L.dir[1] * Math.cos(L.r) + Math.sin(L.r), L.dir[2] * Math.cos(L.r)];
        const v = apply(rot, norm3(up));
        const face = Math.max(0, Math.min(1, (v[2] - 0.15) / 0.35));
        const seen = clamp01((v[1] - scan - 0.1) / 0.25);
        const pop = seen < 1 ? ` scale(${(0.85 + 0.15 * seen + 0.2 * Math.sin(Math.PI * seen)).toFixed(3)})` : '';
        span.style.transform = `translate(${b.x + v[0] * b.r}px, ${b.y - v[1] * b.r}px) translate(-50%, -100%)${pop}`;
        span.style.opacity = String(face * shown * round * seen * gone * (hover === i ? 1 : 0.78));
      });
      // 内核的名字挂在内核正下方；扫描线扫过球心才出来
      if (coreName.current) {
        const seen = clamp01((-scan - 0.1) / 0.25);
        const cb = arr ? corePath() : b;
        coreName.current.style.transform = `translate(${cb.x}px, ${cb.y + CORE * cb.r + 2}px) translate(-50%, 0)${seen < 1 ? ` scale(${(0.85 + 0.15 * seen + 0.2 * Math.sin(Math.PI * seen)).toFixed(3)})` : ''}`;
        coreName.current.style.opacity = String(shown * round * seen * gone * (hover === -2 ? 1 : 0.85));
      }
      // 名字和人数在球下面：一放大球就盖过来，先淡掉；接场时最后从下面浮上来、由虚到实
      if (caption.current) {
        const c = caption.current;
        c.style.opacity = String(round * gone * Math.max(0, Math.min(1, (1.25 - zoom) / 0.25)) * (hold ? 0 : fx.caption));
        c.style.translate = fx.caption < 1 ? `0 ${((1 - fx.caption) * 14).toFixed(2)}px` : '';
        c.style.filter = fx.caption < 1 ? `blur(${((1 - fx.caption) * 6).toFixed(2)}px)` : '';
      }
    };

    const tick: Tick = (dt) => {
      const still = reducedMotion();
      // 开场还在放：星球页先藏着，等交接
      if (hold) {
        shown = 0;
        paint();
        running = false;
        return false;
      }
      if (arr) {
        arr.t = Math.max(arr.t, arrival.since());
        fx = arriveAt(arr.t, arr.dur);
        shown = 1;
        if (arr.t >= arr.dur * 0.58 + 1.4) {
          arr = null;
          fx = atRest;
        }
      }
      if (diveT >= 0) {
        diveT += dt;
        const x = diveT / DIVE;
        diveScale = approach(x, DIVE_FAR);
        // 镜头离内核的距离和放大倍数成反比（真的在往前飞）；透视在头三成里从正投影慢慢加深，起步不跳一下
        const ramp = ease(clamp01(x / 0.3));
        fx = { dots: { ...rest, persp: (DIVE_NEAR * DIVE_FAR) / diveScale / (1 - 0.98 * (1 - ramp)) }, lit: 1, sats: 1, caption: 1 };
      }
      if (drawn) shown = Math.min(1, shown + dt / 0.6);
      // 接场时用交接的钟：内核的自转、陀螺环和开场那张画布一模一样
      if (arr) t = arrival.clock();
      else if (!still) t += dt;
      if (turn) {
        turn.t = Math.min(turn.dur, turn.t + dt);
        const k = ease(turn.t / turn.dur);
        yaw = turn.y0 + (turn.y1 - turn.y0) * k;
        tilt = turn.t0 + (turn.t1 - turn.t0) * k;
        if (turn.t >= turn.dur) turn = null;
      }
      const zt = flatZoom();
      // 页面要平铺：放大到摊平那一档；要星球：先等这一层盖上（还是平的），再按此刻的底板镜头缩回去
      if (target.current !== flatIs) {
        flatIs = target.current;
        snapAt = 0;
        goal = null;
        if (flatIs) zoomTo(zt, Math.max(1.2 * Math.max(0.35, 1 - progress()), lead(zt)));
        else {
          dirty = true;
          zoom = zt;
          wait = 0.2;
          tween = null;
          props.current.onFlat(false);
        }
      }
      if (wait > 0) {
        wait -= dt;
        if (wait <= 0) zoomTo(1, 1.1);
      } else if (goal !== null && !flatIs) {
        zoom = Math.exp(Math.log(zoom) + (Math.log(goal) - Math.log(zoom)) * (1 - Math.exp(-dt * 12)));
        if (Math.abs(Math.log(goal / zoom)) < 2e-3) {
          zoom = goal;
          if (goal >= zt) props.current.onEnter(null);
          goal = null;
        }
      } else if (tween) {
        tween.t = Math.min(tween.dur, tween.t + dt);
        const k = ease(tween.t / tween.dur);
        zoom = Math.exp(Math.log(tween.from) + (Math.log(tween.to) - Math.log(tween.from)) * k);
        if (tween.t >= tween.dur) tween = null;
      }
      if (flatIs && !tween && zoom !== zt) zoom = zt;
      // 滚轮停下时卡在半摊开：过半就摊平进架构，不到一半退回成球
      if (snapAt > 0 && !flatIs && goal === null) {
        snapAt -= dt;
        if (snapAt <= 0) {
          const q = progress();
          if (q > 0.5) props.current.onEnter(null);
          else if (q > 0) zoomTo(Math.exp(Math.log(zt) * 0.4), 0.5);
        }
      }
      const was = p;
      p = progress();
      if (p === 0) dirty = true; // 还是球：下次开始摊开时按那时的朝向和底板镜头重排
      if (flatIs && p === 1 && (was < 1 || !tween) && wait <= 0) props.current.onFlat(true);
      if (!drag && !turn && p === 0) {
        yaw += (still ? 0 : 0.05) * dt + spin * dt;
        spin *= Math.exp(-dt * 2.2);
      }
      paint();
      // 平铺停住以后不再画（页面已经把这一层淡掉，底下是架构）
      const settled = !tween && !turn && goal === null && wait <= 0 && snapAt <= 0 && (!flatIs || p === 1);
      running = (p === 0 && !still) || !settled || shown < 1 || Math.abs(spin) > 1e-3 || !!arr || diveT >= 0;
      return running;
    };
    function kick() {
      if (running || !surface?.ready) return;
      running = true;
      start(tick);
    }
    kicker.current = kick;

    // 开场动画交接：开场放着时藏着；开场散开时接住，星球带着自转迎面冲过来（先往回拨一点，收住时正好停在平时的朝向）
    const follow = () => {
      const cue = arrival.take();
      hold = cue.kind === 'hold';
      if (cue.kind === 'start' && !reducedMotion()) {
        arr = { t: Math.max(0, arrival.since()), dur: cue.dur };
        t = arrival.clock();
        fx = arriveAt(arr.t, arr.dur);
        spin = ARRIVE_SPIN;
        yaw -= ARRIVE_SPIN / 2.2;
      }
      kick();
    };
    follow();
    const offArrival = arrival.subscribe(follow);
    // 告诉开场星球在哪（视口坐标）：散开时内核往这里挪
    const offSeat = arrival.seat(() => {
      const rc = box.getBoundingClientRect();
      const s = seat();
      return { x: rc.left + s.x, y: rc.top + s.y, r: s.r };
    });

    /** 指针下面是星球上的哪一点；不在星球上返回 null */
    const pick = (cx: number, cy: number): V3 | null => {
      if (p > 0) return null;
      const r = box.getBoundingClientRect();
      const b = ball();
      const x = (cx - r.left - b.x) / b.r;
      const y = -(cy - r.top - b.y) / b.r;
      const r2 = x * x + y * y;
      if (r2 >= 1) return null;
      return applyT(rotation(yaw, tilt), [x, y, Math.sqrt(1 - r2)]);
    };
    const landAt = (q: V3 | null) => (q ? model.current.lands.findIndex((L) => angle(q, L.dir) < L.r * 0.95) : -1);
    /** 指针在不在球心的内核上（内核永远在屏幕上球的正中，不跟着转） */
    const onCore = (cx: number, cy: number) => {
      if (p > 0 || !model.current.core) return false;
      const r = box.getBoundingClientRect();
      const b = ball();
      return Math.hypot(cx - r.left - b.x, cy - r.top - b.y) < CORE * b.r * 1.2;
    };

    const onMove = (e: PointerEvent) => {
      if (diveT >= 0 || turn) return;
      if (drag) {
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        drag.moved += Math.abs(dx) + Math.abs(dy);
        yaw += dx * 0.006;
        // 俯仰拖到 ±0.9 为止；点了靠近两极的大陆转过去、再回到星球时可能超出，那就只许往回拖，不跳
        tilt = Math.max(Math.min(-0.9, tilt), Math.min(Math.max(0.9, tilt), tilt + dy * 0.006));
        const now = performance.now();
        spin = (dx * 0.006) / Math.max(0.008, (now - drag.last) / 1000);
        drag.x = e.clientX;
        drag.y = e.clientY;
        drag.last = now;
        kick();
        return;
      }
      const core = onCore(e.clientX, e.clientY);
      const q = pick(e.clientX, e.clientY);
      const next = core ? -2 : landAt(q);
      if (next !== hover) {
        hover = next;
        kick();
        paint();
      }
      box.style.cursor = q || core ? 'pointer' : '';
      // 指到一盏灯：出那个人的名字（内核自己挂着名字）
      const m = model.current;
      const light = q && !core ? m.lights.find((L) => angle(q, L.dir) < 0.035) : undefined;
      const r = box.getBoundingClientRect();
      setTip(light ? { x: e.clientX - r.left, y: e.clientY - r.top, text: light.name } : null);
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || p > 0 || diveT >= 0 || turn) return;
      drag = { x: e.clientX, y: e.clientY, moved: 0, last: performance.now() };
      spin = 0;
      box.setPointerCapture(e.pointerId);
    };
    const onUp = (e: PointerEvent) => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      box.releasePointerCapture(e.pointerId);
      if (moved > 4) return;
      const core = model.current.core;
      if (core && onCore(e.clientX, e.clientY)) {
        setTip(null);
        // 潜进去：镜头往内核推，页面同时换到他的对话，对话从内核那一点长出来（减少动态时直接换）
        let at: DivePoint | null = null;
        if (!reducedMotion()) {
          const b = ball();
          const rc = box.getBoundingClientRect();
          at = { x: rc.left + b.x, y: rc.top + b.y };
          diveT = 0;
          spin = 0;
          arr = null; // 接场还没放完就点了：不接了，直接潜
          box.style.cursor = '';
          kick();
        } else hover = -1;
        props.current.onOpen(core.id, at);
        return;
      }
      const q = pick(e.clientX, e.clientY);
      if (!q) return;
      // 点中哪块大陆、哪盏灯：大陆转它的中心到正面，空处转点的那一点
      const m = model.current;
      const land = m.lands[landAt(q)];
      const light = land ? m.lights.find((L) => angle(q, L.dir) < 0.035) : undefined;
      hover = -1;
      setTip(null);
      box.style.cursor = '';
      turnTo(land ? land.dir : q);
      const b = ball();
      const rc = box.getBoundingClientRect();
      props.current.onEnter({ ...(land && { land: land.id }), ...(light && { role: light.id }), at: { x: rc.left + b.x, y: rc.top + b.y } });
      kick();
    };
    // 滚轮 / 触控板捏合缩放：放大到底就摊平进架构
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (flatIs || wait > 0 || diveT >= 0 || turn) return;
      const zt = flatZoom();
      tween = null;
      goal = Math.max(0.6, Math.min(zt, (goal ?? zoom) * wheelZoom(e)));
      snapAt = goal >= zt ? 0 : 0.3;
      hover = -1;
      setTip(null);
      kick();
    };
    const onLeave = () => {
      // 潜进去时新的一页盖上来，指针算离开了：内核别在半路暗一档
      if (diveT >= 0) return;
      if (hover !== -1) {
        hover = -1;
        paint();
      }
      setTip(null);
    };
    box.addEventListener('pointermove', onMove);
    box.addEventListener('pointerdown', onDown);
    box.addEventListener('pointerup', onUp);
    box.addEventListener('pointerleave', onLeave);
    box.addEventListener('wheel', onWheel, { passive: false });
    const offReduced = onReducedMotionChange(kick);
    kick();
    return () => {
      stop(tick);
      kicker.current = null;
      box.removeEventListener('pointermove', onMove);
      box.removeEventListener('pointerdown', onDown);
      box.removeEventListener('pointerup', onUp);
      box.removeEventListener('pointerleave', onLeave);
      box.removeEventListener('wheel', onWheel);
      offReduced();
      offArrival();
      offSeat();
      if (dots) disposeDots(dots);
      surface.dispose();
    };
  }, [inset, top]);

  // 岗位数连上球心的 CEO
  const core = shape.core;
  const people = shape.lights.length + (core ? 1 : 0);
  const running = shape.lights.filter((l) => l.tone === 1).length + (core?.tone === 1 ? 1 : 0);
  const waiting = shape.lights.filter((l) => l.tone === 2).length + (core?.tone === 2 ? 1 : 0);
  return (
    <div ref={host} className={styles['planet']} role="img" aria-label={`${shape.name}：${shape.lands.length} 块组织、${people} 个岗位`}>
      <canvas ref={canvas} className={styles['planetCanvas']} aria-hidden />
      {shape.lands.map((L, i) => (
        <span key={L.id ?? 'world'} ref={(e) => void (labels.current[i] = e)} className={styles['landName']}>
          {L.id === null ? '直属' : L.name}
          <small>{L.people} 个岗位</small>
        </span>
      ))}
      {core && (
        <span ref={coreName} className={styles['coreName']}>
          {core.name}
        </span>
      )}
      {tip && (
        <span className={styles['planetTip']} style={{ transform: `translate(${tip.x + 12}px, ${tip.y + 12}px)` }}>
          {tip.text}
        </span>
      )}
      <div ref={caption} className={styles['planetCaption']} style={{ left: `calc(${inset}px + (100% - ${inset}px) / 2)` }}>
        <h2>{shape.name}</h2>
        <span>
          {shape.lands.length} 块组织 · {people} 个岗位
          {shape.sats.length > 0 && ` · ${shape.sats.length} 个临时 Worker`}
          {/* 状态不写字：图形 + 个数 */}
          {running > 0 && (
            <span className={styles['tally']} role="img" aria-label={`${running} 个${statusLabel.running}`}>
              <StatusMark status="running" />
              {running}
            </span>
          )}
          {waiting > 0 && (
            <span className={styles['tally']} role="img" aria-label={`${waiting} 个${statusLabel.waiting}`}>
              <StatusMark status="waiting" />
              {waiting}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
