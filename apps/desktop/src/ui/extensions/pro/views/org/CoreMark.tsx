import { useEffect, useRef } from 'react';
import type { AgentStatus } from '../../../../features/desk/index.js';
import { Order, start, stop, type Tick } from '../../core/loop.js';
import { GlSurface } from '../../core/surface.js';
import { onReducedMotionChange, reducedMotion } from '../../theme/motion.js';
import { rgba } from '../../theme/tokens.js';
import { disposeDots, drawDots, linkDots, readLook, rotation, uploadDots, type Dots } from './dots.js';
import { coreDotsOf, RINGS, toneOf } from './globe.js';

/**
 * R.A.W 的内核缩小版，给侧栏顶上 R.A.W 的入口用（老板 2026-12-07：“在左边栏也有这么个内核给 raw 用”“我想让他是一个在顶部的动态核心作为入口”
 * “动态图标是 WebGL 画的吗，质感差了点”）。
 * 用星球的点阵着色器画（WebGL，和星球正中那颗是同一段着色器、同一组点）：一小团密点（核）自己转，外面三道斜环交叉（点沿环流，整组慢慢进动），
 * 前半圈亮、后半圈暗，按他的状态上色。小图标点少一点、小一点，免得糊成一团。
 * 状态不写字，全靠它怎么动、什么颜色（老板 2026-12-07：“这个 row 的状态完全就可以不写汉字”“通过一个动画的形式去表现它”）：
 *   在干活 = 蓝、三道环翻得快、核一闪一闪；等你 = 琥珀色、慢翻；待核对 = 红、慢翻；在等别人 = 琥珀色、更慢；
 *   空闲 = 跟着行里的字色、很慢地翻；暂停 = 停住不动（侧栏那边再把它调淡）。
 * 再加一层呼吸（老板 2026-12-07：“效果不够明显，你可以加一些那种呼吸感”）：整颗内核 4.8 秒一吸一呼（和全应用唯一的呼吸周期一样），
 *   吸气时核胀大变亮、环微微撑开；有事的（干活、等你、待核对）吸得深，空闲吸得浅，暂停不呼吸。呼吸按真实时间走，不跟着转速变。
 * 颜色和核的闪是星球着色器按状态画的，这里管转多快、呼吸多深。
 * live：空闲时也慢慢漂着（侧栏顶上那颗）；不是 live 时只在干活时转。平时 30 帧，指到时再快一档、满帧；减少动态效果时不动。
 */

/** 全屏那一层什么都不画：只要上面那层点 */
const blank = `#version 300 es
precision mediump float;
out vec4 o;
void main() { o = vec4(0.0); }`;

/** 静止时停在哪个姿势（秒）：三道环都斜着、翻转轴错开 60°，看得出是陀螺（globe.ts 的陀螺环按这个时刻对齐） */
const POSE = 1.6;
/** 各状态转多快（1 = 星球上的速度） */
const PACE: Record<AgentStatus, number> = { running: 1.6, waiting: 0.5, attention: 0.5, blocked: 0.35, idle: 0.3, paused: 0 };
/** 各状态呼吸多深（1 = 吸满） */
const DEPTH: Record<AgentStatus, number> = { running: 1, waiting: 1, attention: 1, blocked: 0.7, idle: 0.45, paused: 0 };
/** 一吸一呼多少秒：和全应用的呼吸同一个周期（theme.css 的 --p-breath） */
const BREATH = 4.8;
const DENSITY = 0.7;
const DOT = 0.8;

export function CoreMark({ status, hot, current, live: alive = false, className }: { status: AgentStatus; hot: boolean; current: boolean; live?: boolean; className?: string | undefined }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const live = useRef({ status, hot, alive, kick: () => undefined as void });
  useEffect(() => {
    live.current.status = status;
    live.current.hot = hot;
    live.current.alive = alive;
    live.current.kick();
  }, [status, hot, current, alive]);

  useEffect(() => {
    const el = ref.current;
    const host = el?.parentElement;
    if (!el || !host) return;
    let dots: Dots | null = null;
    let look = readLook('planet');
    let t = POSE;
    let speed = 0;
    let depth = 0; // 现在呼吸多深：换状态时慢慢变过去
    let clock = 0; // 呼吸按真实时间走
    let settle = 0; // 状态、主题、悬停刚变：多画几帧，跟上行里颜色的过渡
    let since = 1; // 离上次画过了多久：平时 30 帧
    let running = false;
    const rot = rotation(0, 0);

    const surface = GlSurface.create(el, host, blank, () => {
      look = readLook('planet');
      kick();
    });
    if (!surface) return;

    const draw = () => {
      const { status: st, hot: h } = live.current;
      surface.draw(
        () => undefined,
        (f) => {
          if (!dots || dots.generation !== f.generation) {
            dots = linkDots(f.gl, f.generation);
            if (dots) uploadDots(dots, coreDotsOf(DENSITY));
          }
          if (!dots) return;
          // 一个星球半径多少 CSS px：最外一道环刚好贴着图标边
          const r = f.width / 2 / (RINGS[2] * 1.12);
          drawDots(f, dots, {
            ball: { x: f.width / 2, y: f.height / 2, r },
            rot,
            t,
            hover: -1,
            coreHover: h,
            shown: 1,
            flat: 0,
            floor: 0,
            model: { name: '', core: { id: '', name: '', status: st, tone: toneOf(st) }, lands: [], lights: [], sats: [] },
            look: { ...look, ink: rgba(getComputedStyle(el).color) },
            lit: 1,
            coreOn: 1,
            coreTint: 1,
            dotScale: DOT,
            coreBreath: depth * (0.5 - 0.5 * Math.cos((clock / BREATH) * Math.PI * 2)),
          });
        },
      );
    };

    const tick: Tick = (dt) => {
      const { status: st, hot: h, alive: a } = live.current;
      const still = reducedMotion();
      // 按状态转；暂停就停住，指到也不转；其余指到时再快一档
      const base = a || st === 'running' ? PACE[st] : 0;
      const target = still || st === 'paused' ? 0 : base + (h ? 1 : 0);
      speed += (target - speed) * (1 - Math.exp(-dt * 4));
      if (Math.abs(speed - target) < 2e-3) speed = target;
      t += dt * speed;
      const deep = still ? 0 : DEPTH[st];
      depth += (deep - depth) * (1 - Math.exp(-dt * 2));
      if (Math.abs(depth - deep) < 2e-3) depth = deep;
      clock = depth > 0 ? clock + dt : 0;
      settle = Math.max(0, settle - dt);
      since += dt;
      if (h || settle > 0 || Math.abs(speed - target) > 0.01 || Math.abs(depth - deep) > 0.01 || since >= 1 / 30 - 1e-3) {
        since = 0;
        draw();
      }
      running = speed > 0 || target > 0 || depth > 0 || deep > 0 || settle > 0;
      return running;
    };
    const kick = () => {
      settle = 0.3;
      if (running) return;
      running = true;
      start(tick, Order.draw);
    };
    live.current.kick = kick;
    kick();
    const offReduced = onReducedMotionChange(kick);
    const self = live.current;
    return () => {
      stop(tick);
      offReduced();
      self.kick = () => undefined;
      if (dots) disposeDots(dots);
      surface.dispose();
    };
  }, []);

  return <canvas ref={ref} className={className} aria-hidden />;
}
