import { useEffect, useRef } from 'react';
import type { OrgView } from '../../../../features/desk/index.js';
import { start, stop, type Tick } from '../../core/loop.js';
import { GlSurface } from '../../core/surface.js';
import { reducedMotion } from '../../theme/motion.js';
import { arrival } from '../org/arrival.js';
import { disposeDots, drawDots, linkDots, readLook, rotation, tones, uploadDots, type Dots } from '../org/dots.js';
import { dotsOf, fragment, planetOf, TILT, type PlanetModel } from '../org/globe.js';
import styles from './Intro.module.css';

/**
 * 启动动画（老板 2026-12-07：要有电影开场的感觉，氛围感、仪式感；“开始、完整、散开都不够炫”；“不需要电影的比例，直接全屏”）。
 * 全程以 R.A.W 的内核为锚（老板 2026-12-07：“以 raw 核心为锚点，不能让他硬切，可以移动”）：
 * 开场：黑场里先点亮内核，一团点从远处朝镜头涌来（像跃迁出来），减速后悬在空中 →
 * 汇聚：整团点围着内核旋成漩涡收进来，拖着尾巴，差不多同一刻落定成一颗星球 →
 * 完整：落定那一下内核一闪、冲击波从它那里扫到背面、星球一震、转速慢下来；扫描线从上往下把组织、岗位显影出来（大陆浮起、岗位亮起，
 * 扫过内核时内核染上他的状态色、连线射向各组织）；片名一个字一个字从虚到实 →
 * 散开：镜头往前穿过星球，球壳炸开、拖着尾巴从身边掠过；内核不炸，沿着交接的路平滑挪到星球页的位置，星球页的球壳从远处迎上来包住它。
 * 等引擎的那一两秒藏在汇聚后面：连不上就一直慢慢转。
 * 只在启动（重启应用）时放一次（约 6 秒）；刷新窗口、切界面都不放（老板 2026-12-07：“不重启我觉得没必要有开场动画，快的不需要了”）。
 * 系统减少动态效果时只淡入。按任意键、点一下就跳过（直接散开）。
 */
export type IntroMode = 'full' | 'fade';

const KEY = 'rawdesk.pro.intro';
let decided: IntroMode | 'done' | null = null;

/** 这次要不要放：这个窗口第一次加载才放（sessionStorage 跟着窗口走：刷新还在，重启应用就没了）；切界面回来也不再放 */
export function introOnce(): IntroMode | 'done' {
  if (decided) return decided;
  let seen = false;
  try {
    seen = sessionStorage.getItem(KEY) === '1';
    sessionStorage.setItem(KEY, '1');
  } catch {
    // 存不了就当刚启动
  }
  decided = seen ? 'done' : reducedMotion() ? 'fade' : 'full';
  return decided;
}
export function introPlayed(): void {
  decided = 'done';
}

const clamp01 = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x);
const ease = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const out = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - Math.pow(1 - x, 3));
const span = (t: number, a: number, d: number) => (t - a) / d;

/** 节奏（秒）和样子 */
const T = { yaw: -0.5, igniteAt: 0.15, igniteDur: 0.9, drift: 7, driftRate: 2.4, gatherAt: 0.8, gatherDur: 1.8, litAfter: 0.3, litDur: 1.1, hold: 1.6, fly: 1.4, scatter: 1, swirl: 5.5, lift: 0.035, spin: 2.6 } as const;
/** 星球页接场多长（秒）：球壳在六成处落定，正好赶上内核挪到位（MOVE） */
const ARRIVE = 2;
/** 镜头离球心多远（球半径算 1）：近一点透视才狠 */
const PERSP = 4.5;
/** 拖尾的“快门”：拿多久之前的位置拉尾巴 */
const SHUTTER = 0.05;

type Phase = 'loading' | 'setup' | 'ready' | 'error';

export function Intro({ mode, phase, view, onOpen, onDone }: { mode: IntroMode; phase: Phase; view: OrgView | null; onOpen: () => void; onDone: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const title = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const rule = useRef<HTMLElement>(null);
  const sub = useRef<HTMLParagraphElement>(null);
  const model = useRef<PlanetModel | null>(null);
  const state = useRef({ phase, onOpen, onDone });
  useEffect(() => {
    state.current = { phase, onOpen, onDone };
    model.current = view ? planetOf(view) : null;
  }, [phase, view, onOpen, onDone]);

  const name = (view ? planetOf(view).name : '') || 'RawDesk';

  useEffect(() => {
    const box = host.current;
    const el = canvas.current;
    const sc = screen.current;
    if (!box || !el || !sc) return;
    const full = mode === 'full';
    const look = readLook(full ? 'intro' : 'planet');
    let t = 0;
    let ready = -1; // 引擎有结果（进了世界 / 没世界 / 连不上）的时刻
    let curtain = -1; // 开始散开的时刻
    let curtainDur: number = T.fly;
    let opened = false;
    let handed = false; // 交接开始了：内核沿着交接的路走，时钟换成两边共用的那个
    let coreGone = -1; // 引擎有结果了却没有内核（没有 RAW）：内核从这一刻淡掉
    let finished = false;
    let dots: Dots | null = null;
    let laid = false;
    let subText = '';

    // 全屏：星球在正中偏上一点，下面留出片名一整块（名字、细线、小字）
    const geom = () => {
      const W = box.clientWidth;
      const H = box.clientHeight;
      return { W, H, x: W / 2, y: H * 0.44, r: Math.min(W * 0.21, H * 0.3) };
    };

    const surface = mode === 'fade' ? null : GlSurface.create(el, box, fragment, () => (laid = false));
    // 散开时把镜头交给星球页：它从正前方远处迎上来接住（星球页在后面先藏着）
    if (mode !== 'fade') arrival.expect();

    const skip = () => {
      if (curtain < 0 || curtain > t) {
        curtain = t;
        curtainDur = 0.6;
      }
    };

    // 各段在 s 时刻的值（拖尾要算“一小会儿之前”）
    const lockT = T.gatherAt + T.gatherDur;
    const gatherAt = (s: number) => clamp01(span(s, T.gatherAt, T.gatherDur));
    const driftAt = (s: number) => -T.drift * Math.exp(-Math.max(0, s) * T.driftRate);
    const flyAt = (s: number) => (curtain < 0 ? 0 : Math.pow(clamp01(span(s, curtain, curtainDur)), 1.8));

    const tick: Tick = (frame) => {
      // 交接开始后用两边共用的钟：内核的自转、陀螺环在两张画布上一模一样
      t = handed ? arrival.clock() : t + Math.min(frame, 1 / 20);
      const { phase: ph } = state.current;
      if (ph !== 'loading' && ready < 0) ready = t;
      const g = geom();
      const m: PlanetModel = model.current ?? { name: 'RawDesk', core: null, lands: [], lights: [], sats: [] };
      if (ph !== 'loading' && !m.core && coreGone < 0) coreGone = t;

      // 时间线：落定之后、引擎有结果了才显影；显影完停一会儿（片名）再散开
      const litAt = ready < 0 ? -1 : Math.max(lockT + T.litAfter, ready);
      const hasWorld = ph === 'ready' && m.lands.length > 0;
      if (curtain < 0 && ready >= 0) {
        if (mode === 'fade') curtain = t;
        else if (!hasWorld) curtain = Math.max(t, lockT + 0.3);
        else curtain = litAt + T.litDur + T.hold - 0.4;
      }
      const lit = litAt < 0 ? 0 : out(span(t, litAt, T.litDur));
      const open = curtain < 0 ? 0 : clamp01(span(t, curtain, curtainDur));
      const fly = flyAt(t);

      // 汇聚时转得飞快，落定后慢下来；落定那一下星球一震，之后镜头慢慢推近一点
      // 转角直接按时间算（不累加）：快转的那一段正好在显影前收住，组织停在正面
      const w = t - lockT;
      const spun = w >= 0 ? Math.exp(-2 * w) : 1 - 2 * w;
      const yaw = T.yaw + 0.14 * t - (T.spin / 2) * spun;
      const punch = w > 0 ? 1 + 0.07 * Math.exp(-4 * w) * Math.sin(12 * w) : 1;
      const r = g.r * punch * (1 + 0.04 * out(w / 3));
      const wave = t - (lockT - 0.06);

      // 一开始散开就交接：内核从这里出发，星球页的球壳从远处迎上来包住它
      const rc = box.getBoundingClientRect();
      if (curtain >= 0 && t >= curtain && !opened) {
        opened = true;
        handed = mode === 'full' && arrival.go(ARRIVE, { x: rc.left + g.x, y: rc.top + g.y, r }, t);
        state.current.onOpen();
      }
      // 内核在哪：交接前在星球正中；交接后沿着交接的路挪到星球页的位置（两张画布走的是同一条路）
      const seat = handed ? arrival.where() : null;
      const cp = seat ? arrival.core(seat) : null;
      const coreBall = cp ? { x: cp.x - rc.left, y: cp.y - rc.top, r: cp.r } : { x: g.x, y: g.y, r };
      // 内核一开场就点火；扫描线扫过球心时染上他的状态色（和着色器里扫描线的算法一样）
      const coreOn = out(span(t, T.igniteAt, T.igniteDur)) * (coreGone < 0 ? 1 : 1 - ease(span(t, coreGone, 0.6)));
      const coreTint = ease(clamp01(-(1.3 - 3.2 * lit) / 0.12));

      if (surface) {
        if (!dots || !laid) {
          surface.draw(
            () => undefined,
            (f) => {
              if (!dots || dots.generation !== f.generation) dots = linkDots(f.gl, f.generation);
              if (dots) uploadDots(dots, dotsOf({ x: 0, y: 0, step: 24, col: 0, row: 0, width: g.W, height: g.H, cx: g.x, cy: g.y, fill: false }));
            },
          );
          laid = !!dots;
        }
        const rot = rotation(yaw, TILT);
        const before = t - SHUTTER;
        surface.draw(
          (f) => {
            const { gl, uniform: u } = f;
            gl.uniform2f(u('uSize'), f.width, f.height);
            gl.uniform2f(u('uScale'), f.scaleX, f.scaleY);
            gl.uniform1f(u('uT'), t);
            gl.uniform1f(u('uRound'), 1);
            gl.uniform1i(u('uSats'), 0);
            for (const [k, c] of tones(look)) gl.uniform3f(u(k), c[0], c[1], c[2]);
          },
          (f) => {
            if (!dots) return;
            drawDots(f, dots, {
              ball: { x: g.x, y: g.y, r },
              rot,
              t,
              hover: -1,
              shown: ease(t / 0.35),
              flat: 0,
              floor: 0,
              model: m,
              look,
              lit,
              coreBall,
              coreOn,
              coreTint,
              intro: {
                gather: gatherAt(t),
                gatherPrev: gatherAt(before),
                fly,
                flyPrev: flyAt(before),
                drift: driftAt(t),
                driftPrev: driftAt(before),
                arrive: 1,
                arrivePrev: 1,
                persp: PERSP,
                wave: wave < 0 ? -1 : wave,
                scatter: T.scatter,
                swirl: T.swirl,
                lift: T.lift,
              },
            });
          },
        );
      }

      // 片名：一个字一个字从虚到实（字距从宽收拢）；下面一道线从中间拉开；小字里的数一路数上去。散开时整块迎着镜头冲过去
      if (title.current && heading.current) {
        const at = litAt < 0 || !full || !hasWorld ? Infinity : litAt + 0.45;
        const tb = title.current;
        tb.style.top = `${g.y + g.r * 1.06 + 36}px`;
        tb.style.opacity = at === Infinity ? '0' : String(1 - ease(open * 2.2));
        tb.style.transform = `scale(${1 + 1.5 * fly})`;
        tb.style.filter = open > 0 ? `blur(${(open * 10).toFixed(2)}px)` : '';
        tb.style.setProperty('--p-intro-track', `${0.8 - 0.5 * out(span(t, at, 2.2))}em`);
        const chars = heading.current.children;
        for (let i = 0; i < chars.length; i++) {
          const k = out(span(t, at + i * 0.07, 0.9));
          const c = chars[i] as HTMLElement;
          c.style.opacity = String(k);
          c.style.filter = k < 1 ? `blur(${((1 - k) * 12).toFixed(2)}px)` : '';
          c.style.transform = k < 1 ? `translateY(${((1 - k) * 0.35).toFixed(3)}em) scale(${(1 + (1 - k) * 0.25).toFixed(3)})` : '';
        }
        if (rule.current) rule.current.style.transform = `scaleX(${out(span(t, at + 0.35, 1.0))})`;
        if (sub.current) {
          const k = out(span(t, at + 0.6, 1.0));
          sub.current.style.opacity = String(0.55 * ease(span(t, at + 0.6, 0.6)));
          // 岗位数连上球心的 CEO
          const people = m.lights.length + (m.core ? 1 : 0);
          const waiting = m.lights.filter((l) => l.tone === 2).length + (m.core?.tone === 2 ? 1 : 0);
          const text = at === Infinity ? '' : [`${Math.round(m.lands.length * k)} 块组织`, `${Math.round(people * k)} 个岗位`, ...(waiting ? [`${Math.round(waiting * k)} 待处理`] : [])].join(' · ');
          if (text !== subText) sub.current.textContent = subText = text;
        }
      }
      // 散开：黑场等球壳炸开一会儿再淡掉，露出星球页迎上来的球壳；内核两边都画着，淡的时候位置一样，看不出换
      sc.style.opacity = String(1 - ease(span(open, 0.35, 0.6)));

      if (curtain >= 0 && t >= curtain + curtainDur && !finished) {
        finished = true;
        state.current.onDone();
        return false;
      }
      return true;
    };

    addEventListener('keydown', skip);
    box.addEventListener('pointerdown', skip);
    start(tick);
    return () => {
      stop(tick);
      removeEventListener('keydown', skip);
      box.removeEventListener('pointerdown', skip);
      arrival.release();
      if (dots) disposeDots(dots);
      surface?.dispose();
    };
  }, [mode]);

  return (
    <div ref={host} className={styles['intro']} data-mode={mode} aria-hidden>
      <div ref={screen} className={styles['screen']}>
        <canvas ref={canvas} className={styles['canvas']} />
        <div ref={title} className={styles['title']}>
          <h1 ref={heading}>
            {Array.from(name).map((c, i) => (
              <span key={i}>{c}</span>
            ))}
          </h1>
          <i ref={rule} className={styles['rule']} />
          <p ref={sub} />
        </div>
      </div>
    </div>
  );
}
