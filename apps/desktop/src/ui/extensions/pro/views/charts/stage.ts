/**
 * 用量图的物理层（照 UI 实验 stats/physics/engine.ts 重写）：每根条、每段环都是挂在弹簧上的有质量的东西。
 * 数据到了它“长”过去（略冲过头再回来）；指针靠近它被吸过来；按下去被压扁，松手回弹、带着邻居一起晃。
 * 弹簧、参数（K）和帧循环来自 core/；减少动态时弹簧直接落到目标。不做立体：没有高光、阴影、倾斜。
 */
import { K, sp, step, substeps } from '../../core/spring.js';
import { start, stop, Order, type Tick } from '../../core/loop.js';
import { proRoot } from '../../theme/tokens.js';

export type Pt = { x: number; y: number };

export abstract class Stage {
  readonly canvas = document.createElement('canvas');
  readonly ctx: CanvasRenderingContext2D;
  w = 0;
  h = 0;
  dpr = 1;
  /** 指针（画布内 CSS px）；在外面时是 null */
  p: Pt | null = null;
  down = false;
  private ro: ResizeObserver;
  private undo: (() => void)[] = [];
  private tick: Tick = (dt) => {
    const moving = this.update(dt);
    this.render();
    return moving;
  };

  constructor(readonly host: HTMLElement) {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 2d');
    this.ctx = ctx;
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;touch-action:none';
    host.appendChild(this.canvas);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    const c = this.canvas;
    const on = <E extends keyof HTMLElementEventMap>(name: E, f: (e: HTMLElementEventMap[E]) => void) => {
      c.addEventListener(name, f);
      this.undo.push(() => c.removeEventListener(name, f));
    };
    on('pointermove', (e) => {
      this.p = this.local(e);
      this.move();
      this.wake();
    });
    on('pointerleave', () => {
      this.p = null;
      if (this.down) {
        this.down = false;
        this.release(false);
      }
      this.move();
      this.wake();
    });
    on('pointerdown', (e) => {
      if (e.button) return;
      this.p = this.local(e);
      this.down = true;
      this.press();
      this.wake();
    });
    const up = () => {
      if (!this.down) return;
      this.down = false;
      this.release(true);
      this.wake();
    };
    on('pointerup', up);
    on('pointercancel', up);
    // 主题换了：颜色重读、重画
    const mo = new MutationObserver(() => this.render());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.undo.push(() => mo.disconnect());
  }

  private local(e: PointerEvent): Pt {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  /** 画布上的点 → 视口坐标（提示框用） */
  screen(x: number, y: number): Pt {
    const r = this.canvas.getBoundingClientRect();
    return { x: r.left + x, y: r.top + y };
  }

  private resize(): void {
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const dpr = Math.min(3, devicePixelRatio || 1);
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.layout();
    this.render();
  }

  render(): void {
    const { ctx, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (this.w > 0 && this.h > 0) this.paint(ctx);
  }
  wake(): void {
    start(this.tick, Order.draw);
  }
  dispose(): void {
    this.ro.disconnect();
    this.undo.forEach((f) => f());
    stop(this.tick);
    this.canvas.remove();
    tip.hide(this);
  }

  abstract layout(): void;
  abstract paint(ctx: CanvasRenderingContext2D): void;
  abstract update(dt: number): boolean;
  move(): void {}
  press(): void {}
  /** clicked = 在画布里松手（不是拖出去） */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 子类按需要用
  release(clicked: boolean): void {}
}

/* ---------------------------------------------------------------- 提示框：只有一个，弹簧滑到指着的那根条上 */

class Tip {
  private el: HTMLDivElement | null = null;
  private html = '';
  private owner: unknown = null;
  private x = sp();
  private y = sp();
  private o = sp();
  private tick: Tick = (dt) => {
    const moving = substeps(dt, (h) => {
      const a = step(this.x, h, K.touch, 0.05);
      const b = step(this.y, h, K.touch, 0.05);
      const c = step(this.o, h, K.touch, 0.01);
      return a || b || c;
    });
    if (this.el) {
      this.el.style.transform = `translate3d(${this.x.x.toFixed(1)}px, ${this.y.x.toFixed(1)}px, 0)`;
      this.el.style.opacity = String(Math.max(0, Math.min(1, this.o.x)));
    }
    return moving;
  };

  show(owner: unknown, html: string, anchor: Pt, className: string): void {
    const root = proRoot();
    if (!this.el || this.el.parentElement !== root) {
      this.el?.remove();
      this.el = document.createElement('div');
      this.el.setAttribute('role', 'tooltip');
      root.appendChild(this.el);
    }
    const el = this.el;
    el.className = className;
    if (html !== this.html) {
      el.innerHTML = html;
      this.html = html;
    }
    this.owner = owner;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    this.x.to = Math.min(innerWidth - w - 8, Math.max(8, anchor.x - w / 2));
    this.y.to = anchor.y - h - 12 < 8 ? anchor.y + 16 : anchor.y - h - 12;
    if (this.o.x < 0.05) {
      this.x.snap(this.x.to);
      this.y.snap(this.y.to);
    }
    this.o.to = 1;
    start(this.tick, Order.draw);
  }
  hide(owner?: unknown): void {
    if (owner && owner !== this.owner) return;
    this.o.to = 0;
    start(this.tick, Order.draw);
  }
}
export const tip = new Tip();

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** 提示框里的几种行；样式类名由图表传进来（CSS Modules） */
export const tipHtml = {
  head: (cls: string, s: string) => `<div class="${cls}">${esc(s)}</div>`,
  row: (cls: string, label: string, value: string, color?: string) => `<div class="${cls}"><span>${color ? `<i style="background:${color}"></i>` : ''}${esc(label)}</span><b>${esc(value)}</b></div>`,
  quiet: (cls: string, s: string) => `<div class="${cls}">${esc(s)}</div>`,
};
