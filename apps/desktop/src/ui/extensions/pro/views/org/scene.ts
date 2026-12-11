/**
 * 架构图的画面（照 UI 实验 arch/sceneGl.ts 重写）：一张 WebGL2 画布垫在最底下，画所有“画出来”的东西；
 * DOM 只剩文字、标志和控件。位置、缩放、透明度、聚焦变暗、光照每帧读 sim.ts 的弹簧，和 DOM 文字层严丝合缝。
 * 颜色全部从 Pro 的主题变量读（深浅两套），主题一换就重读。
 *
 * 从下往上：
 *   1. 地面 + 玻璃业务框   一次全屏着色：世界坐标 24px 一格的点阵。心跳波从 CEO 扩散把点往外推（是震动，不变亮）；
 *      只有真有光的地方照亮地面（线上的脉冲头、被照亮的卡片）；点空地 / 放下卡片泛起涟漪；指针附近的点略放大。
 *      玻璃框在同一个着色器里：框里的点阵磨砂、靠边被折射，边缘是菲涅尔渐变（顶边受光最亮），不是描边。
 *   2. 连线                 沿贝塞尔采样的三角形带（派 Worker 的线是虚线），两端的接口点。
 *   3. 卡片表面             有向距离场的连续圆角胶囊；悬停 / 选中只提亮表面；被光照到时从入口向里散开。
 *   4. 心跳脉冲             头亮尾暗的一段光，走过的光纤留余晖；全图同出同停。
 *   5. 状态图形             卡片右端：干活转圈 / 等你呼吸（4.8s）/ 空闲空心 / 待核对感叹号 / 暂停两竖；状态变化时弹出新图形。
 * 减少动态：时间停住，只剩静止的画面，只在有变化时重画。
 */
import { K, sp, step, type Spring } from '../../core/spring.js';
import { start, stop, Order } from '../../core/loop.js';
import { cornerExponent, cornerGlsl } from '../../core/corner.js';
import { build, status } from '../../core/program.js';
import { onReducedMotionChange, reducedMotion } from '../../theme/motion.js';
import { color, type Rgba } from '../../theme/tokens.js';
import type { AgentStatus } from '../../../../features/desk/index.js';
import { emerge, head, passedAt, TAIL, WAKE_TAU, type Curve, type OrgSim } from './sim.js';

const CODE: Record<AgentStatus, number> = { running: 0, waiting: 1, idle: 2, blocked: 5, attention: 3, paused: 4 };
const MAX_FRAMES = 12;
const MAX_RIPPLES = 8;
const MAX_LIGHTS = 48;

/** 主题里画布要用的颜色（0..1） */
interface Palette {
  dark: number;
  bg: Rgba;
  dot: Rgba;
  glow: Rgba;
  peak: Rgba;
  card: Rgba;
  seat: Rgba;
  tint: Rgba;
  ink: Rgba;
  work: Rgba;
  attn: Rgba;
  err: Rgba;
  mute: Rgba;
}
function palette(): Palette {
  const dark = document.documentElement.dataset['theme'] === 'dark' ? 1 : 0;
  return {
    dark,
    bg: color('--p-canvas'),
    dot: color('--p-ink'),
    glow: color(dark ? '--p-v1' : '--p-v2'),
    peak: dark ? [0.94, 0.97, 1, 1] : color('--p-v1'),
    card: color('--p-card'),
    seat: color(dark ? '--p-raised' : '--p-card'),
    tint: dark ? color('--p-well') : [1, 1, 1, 1],
    ink: color('--p-ink'),
    work: color('--p-v2'),
    attn: color('--p-attn'),
    err: color('--p-err'),
    mute: color('--p-mute'),
  };
}

/** 底板的点阵：间距（世界坐标）、浅色 / 深色下点的浓度。星球摊平成架构时按这个对齐（Planet.tsx） */
export const FLOOR = { step: 24, light: 0.11, dark: 0.17 } as const;

const FULL_VS = `#version 300 es
in vec2 q;
void main() { gl_Position = vec4(q, 0.0, 1.0); }`;

const FLOOR_FS = (n: number) => `#version 300 es
precision highp float;
uniform vec2 res;
uniform vec3 cam;
uniform float dpr, t, beat, dark;
uniform vec2 orch;
uniform int nl; uniform vec4 lt[${MAX_LIGHTS}];
uniform vec3 ptr;
uniform int nr; uniform vec4 rip[${MAX_RIPPLES}];
uniform int nf; uniform vec4 fr[${MAX_FRAMES}];
uniform vec4 fs[${MAX_FRAMES}];
uniform vec3 BG, DOT, GLOW, TINT, INK;
out vec4 o;
const float S = ${FLOOR.step.toFixed(1)};
${cornerGlsl}
float sdB(vec2 p, vec2 b, float r) { return sdBox(p, b, r, ${n.toFixed(1)}); }

float ring(vec2 w, vec2 c, float age, float speed, float width, float decay) {
  if (age < 0.0) return 0.0;
  float d = length(w - c) - age * speed;
  return exp(-d * d / (width * width)) * exp(-age * decay);
}

vec2 floorAt(vec2 w, float soft) {
  float zp = cam.z;
  vec2 push = vec2(0.0); float lift = 0.0, blue = 0.0;
  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    if (i >= nr) break;
    vec4 r = rip[i];
    float a = ring(w, r.xy, t - r.z, 620.0, 70.0, 1.3) * r.w;
    vec2 dir = w - r.xy; float L = length(dir); if (L > 0.0) dir /= L;
    push += dir * a * 10.0; lift += a * .5;
  }
  float hb = ring(w, orch, t - beat, 480.0, 140.0, 0.5);
  vec2 dir0 = w - orch; float L0 = length(dir0); if (L0 > 0.0) push += dir0 / L0 * hb * 7.0;
  float wash = 0.0;
  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (i >= nl) break;
    vec4 L = lt[i];
    vec2 dd = w - L.xy; float r2 = dot(dd, dd), R2 = L.z * L.z;
    if (r2 > R2 * 5.0) continue;
    float e = L.w * exp(-r2 / R2);
    lift += e * .9; blue += e; wash += e;
    float r = sqrt(r2); if (r > 0.0) push += dd / r * e * 3.0;
  }
  float lens = ptr.z * exp(-dot(w - ptr.xy, w - ptr.xy) / (110.0 * 110.0));
  lift += lens * .35;
  vec2 q = w - push;
  vec2 c = floor(q / S + .5) * S;
  float dpx = length(q - c) * zp;
  float rad = (1.25 + .55 * lens + .6 * min(lift, 1.0)) * dpr + soft * 2.2 * zp;
  float edge = dpr * .8 + soft * 7.0 * zp;
  float m = 1.0 - smoothstep(rad - edge * .5, rad + edge * .5, dpx);
  float fade = smoothstep(7.0, 13.0, S * zp / dpr);
  float base = mix(${FLOOR.light.toFixed(2)}, ${FLOOR.dark.toFixed(2)}, dark);
  float k = m * fade * (base + .55 * min(lift, 1.2)) * (1.0 - soft * .78);
  k += soft * fade * .05 * min(lift, 1.2);
  k += .028 * min(wash, 1.2);
  return vec2(k, clamp(blue, 0.0, 1.0));
}

vec3 shadeFloor(vec2 w, float soft) {
  vec2 f = floorAt(w, soft);
  return mix(BG, mix(DOT, GLOW, f.y * .8), clamp(f.x, 0.0, 1.0));
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  vec2 w = (px - cam.xy) / cam.z;
  vec3 col = shadeFloor(w, 0.0);
  for (int i = 0; i < ${MAX_FRAMES}; i++) {
    if (i >= nf) break;
    vec4 R = fr[i], P = fs[i];
    float a = P.y;
    if (a < .01) continue;
    vec2 h = R.zw * .5, c = R.xy + h;
    float sdS = sdB(w - c - vec2(0.0, 4.0), h, P.x);
    col *= 1.0 - (1.0 - smoothstep(-8.0, 14.0, sdS)) * mix(.05, .12, dark) * a;
    float sd = sdB(w - c, h, P.x);
    float cov = clamp(.5 - sd * cam.z, 0.0, 1.0);
    if (cov <= 0.0) continue;
    vec2 e2 = vec2(1.0, 0.0);
    vec2 n = normalize(vec2(sdB(w + e2 - c, h, P.x) - sdB(w - e2 - c, h, P.x), sdB(w + e2.yx - c, h, P.x) - sdB(w - e2.yx - c, h, P.x)) + 1e-5);
    float in_ = clamp(-sd * cam.z / (2.5 * dpr), 0.0, 1.0);
    float fres = pow(1.0 - in_, 1.6);
    vec3 through = shadeFloor(w + n * fres * 3.0, .28);
    vec3 g = TINT + (through - BG) * .92;
    float key = clamp(-n.y, 0.0, 1.0);
    float rim = fres * (.05 + .10 * key) * (P.z > .5 ? 1.5 : 1.0);
    // 深色：边缘受光变亮；浅色：边缘是一道淡淡的暗线，顶边更淡（光从上面来）
    g = mix(g, vec3(1.0), rim * dark);
    g = mix(g, INK, fres * (.07 - .04 * key) * (1.0 - dark) * (P.z > .5 ? 1.6 : 1.0));
    if (P.z > 1.5) g = mix(g, GLOW, fres * .45);
    g = mix(g, GLOW, P.w * (.05 + .16 * fres));
    col = mix(col, g, cov * a);
  }
  o = vec4(col, 1.0);
}`;

const RIB_VS = `#version 300 es
in vec2 pos; in float across; in float along; in float hw; in vec4 rgba; in float dash; in float f;
uniform vec2 res;
out float vAcross; out float vAlong; out float vHw; out vec4 vC; out float vDash; out float vF;
void main() {
  vAcross = across; vAlong = along; vHw = hw; vC = rgba; vDash = dash; vF = f;
  gl_Position = vec4(pos / res * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0);
}`;
const RIB_FS = `#version 300 es
precision highp float;
in float vAcross; in float vAlong; in float vHw; in vec4 vC; in float vDash; in float vF;
uniform float dpr; uniform int pulse; uniform vec3 GLOW, PEAK;
out vec4 o;
void main() {
  float d = abs(vAcross);
  float cov = clamp(vHw + .5 - d, 0.0, 1.0);
  if (vDash > .5) { float u = mod(vAlong, 7.0 * dpr); cov *= 1.0 - smoothstep(3.0 * dpr, 3.0 * dpr + 1.0, u); }
  if (pulse == 1) {
    float core = 1.0 - .45 * smoothstep(0.0, vHw, d);
    float k = min(1.0, pow(vF, 1.5) * cov * core * vC.a * 1.35);
    vec3 c = mix(GLOW, PEAK, smoothstep(.7, 1.0, vF));
    o = vec4(c * k, k);
  } else {
    float k = cov * vC.a * vF;
    o = vec4(vC.rgb * k, k);
  }
}`;
const RIB_STRIDE = 12;

const DOT_VS = `#version 300 es
in vec2 pos; in vec2 uv; in float r; in vec4 rgba;
uniform vec2 res;
out vec2 vUv; out float vR; out vec4 vC;
void main() { vUv = uv; vR = r; vC = rgba; gl_Position = vec4(pos / res * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0); }`;
const DOT_FS = `#version 300 es
precision highp float;
in vec2 vUv; in float vR; in vec4 vC;
out vec4 o;
void main() { float d = length(vUv) * (vR + 1.0); float k = clamp(vR + .5 - d, 0.0, 1.0) * vC.a; o = vec4(vC.rgb * k, k); }`;
const DOT_STRIDE = 9;

const CHIP_VS = `#version 300 es
in vec2 q;
uniform vec2 res; uniform vec4 rect;
uniform float sw, pad;
out vec2 vP;
void main() {
  vec2 p = rect.xy + (q * .5 + .5) * rect.zw + q * (pad + sw);
  vP = p;
  gl_Position = vec4(p / res * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0);
}`;
const CHIP_FS = (n: number) => `#version 300 es
precision highp float;
in vec2 vP;
uniform vec4 rect; uniform vec3 tone; uniform float a, hov, sel, lit, sw, dpr, dark; uniform vec2 entry;
uniform vec3 GLOW, INK;
out vec4 o;
${cornerGlsl}
void main() {
  vec2 h = rect.zw * .5, c = rect.xy + h;
  float r = h.y;
  float sd = sdBox(vP - c, h, r, ${n.toFixed(1)});
  float cov = clamp(.5 - sd, 0.0, 1.0);
  float de = distance(vP, entry);
  float band = 0.0;
  if (sw > .05) {
    float covO = clamp(.5 - (sd - sw), 0.0, 1.0);
    float f = 1.0 - clamp(sd / sw, 0.0, 1.0);
    band = covO * (1.0 - cov) * f * (.5 + .5 * exp(-de / (rect.z * .5))) * a;
  }
  if (cov <= 0.0) {
    // 外面：光推出去的那一圈 + 一道很淡的落影（光从正上方来，影子往下）
    float k = band * min(1.0, lit * 1.3) * .85;
    float sh = exp(-max(sdBox(vP - c - vec2(0.0, 2.0 * dpr), h, r, ${n.toFixed(1)}), 0.0) / (5.0 * dpr)) * mix(.07, .22, dark) * a * (1.0 - k);
    if (k + sh < .002) discard;
    o = vec4(GLOW * k, k + sh);
    return;
  }
  float in_ = clamp(-sd / r, 0.0, 1.0);
  vec3 col = mix(tone, INK, .035 * hov + .07 * sel);
  float scatter = exp(-pow(de / (rect.z * .55), 2.0)) * .6 + .25;
  float catch_ = pow(1.0 - in_, 2.0) * exp(-de / (rect.w * 1.4));
  col = mix(col, GLOW, clamp(lit * (scatter * .42 + catch_ * .6), 0.0, 1.0) * mix(.7, 1.0, dark));
  // 一圈发丝边：浅色是暗的，深色几乎看不见；选中时是蓝的
  float rimL = 1.0 - smoothstep(0.0, 1.2 * dpr, -sd);
  col = mix(col, mix(INK, GLOW, sel), rimL * mix(mix(.10, .04, dark), .7, sel));
  float k = cov * a;
  o = vec4(col * k, k);
}`;

const ICON_VS = `#version 300 es
in vec2 q;
uniform vec2 res; uniform vec2 c; uniform float r;
out vec2 uv;
void main() {
  vec2 p = c + q * r * 1.35;
  uv = q * 1.35;
  gl_Position = vec4(p / res * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0);
}`;
const ICON_FS = `#version 300 es
precision highp float;
in vec2 uv;
uniform float r, t, a, p; uniform int s0, s1;
uniform vec3 WORK, ATTN, ERR, MUTE;
out vec4 o;
const float TAU = 6.2831853;
float cov(float d, float px) { return clamp(.5 - d / px, 0.0, 1.0); }
vec4 shape(int s, vec2 q, float px) {
  float l = length(q);
  if (s == 0) {
    float ring = abs(l - .74) - .13;
    float ang = atan(q.y, q.x);
    float hd = mod(t * TAU / 1.3, TAU);
    float k = mod(hd - ang, TAU) / TAU;
    return vec4(WORK, 1.0) * cov(ring, px) * mix(.22, 1.0, smoothstep(.42, 0.0, k));
  }
  if (s == 1) {
    float b = .5 - .5 * cos(t * TAU / 4.8);
    float d = cov(l - .46, px);
    float halo = cov(abs(l - (.72 + .16 * b)) - .07, px) * mix(.12, .5, b);
    return vec4(ATTN, 1.0) * max(d, halo);
  }
  if (s == 2) return vec4(MUTE, 1.0) * cov(abs(l - .56) - .1, px) * .9;
  if (s == 5) return vec4(WORK, 1.0) * cov(l - .46, px) * .5;
  if (s == 4) {
    float bars = min(max(abs(q.x + .26) - .11, abs(q.y) - .5), max(abs(q.x - .26) - .11, abs(q.y) - .5));
    return vec4(MUTE, 1.0) * cov(bars, px);
  }
  float disc = cov(l - .8, px);
  vec2 b = q - vec2(0.0, -.12);
  float bar = max(abs(b.x) - .09, abs(b.y) - .26);
  float pt = length(q - vec2(0.0, .38)) - .1;
  return vec4(ERR, 1.0) * disc * (1.0 - cov(min(bar, pt), px));
}
void main() {
  float px = 1.0 / r;
  float pc = clamp(p, 0.0, 1.0);
  vec4 c = vec4(0.0);
  if (pc < 1.0) { float k = 1.0 - .45 * pc; c += shape(s0, uv / k, px / k) * (1.0 - pc); }
  float g = max(p, .02);
  c += shape(s1, uv / g, px / g) * pc;
  o = c * a;
}`;

type Icon = { cur: AgentStatus; prev: AgentStatus; p: Spring };
type Prog = { p: WebGLProgram; u: (name: string) => WebGLUniformLocation | null };
const SEG = 20;
/** 业务框标题行的高（和 Org.module.css 的 .frameHead 一样，世界坐标） */
const FRAME_HEAD = 46;

export class OrgScene {
  private gl: WebGL2RenderingContext | null;
  private floor: Prog | null = null;
  private rib: Prog | null = null;
  private dots: Prog | null = null;
  private chip: Prog | null = null;
  private icon: Prog | null = null;
  private vaoQuad: WebGLVertexArrayObject | null = null;
  private vaoFull: WebGLVertexArrayObject | null = null;
  private vaoRib: WebGLVertexArrayObject | null = null;
  private vaoDot: WebGLVertexArrayObject | null = null;
  private ribBuf: WebGLBuffer | null = null;
  private dotBuf: WebGLBuffer | null = null;
  private rv = new Float32Array(RIB_STRIDE * 6 * SEG * 260);
  private dv = new Float32Array(DOT_STRIDE * 6 * 400);
  private icons = new Map<string, Icon>();
  private last = 0;
  private t = 0;
  private ro: ResizeObserver;
  private dpr = 1;
  /** 画布的像素按多大的舞台分配的（CSS px） */
  private alloc: [number, number] = [0, 0];
  private dirty = true;
  /** 有程序编失败了：不再画 */
  private broken = false;
  private pal: Palette = palette();
  private portCount = 0;
  private undo: (() => void)[] = [];
  /** 画出了第一帧（没有 WebGL2 时一直是 false，页面退回纯 DOM 的样子） */
  ready = false;

  constructor(
    private sim: OrgSim,
    private canvas: HTMLCanvasElement,
    stage: HTMLElement,
  ) {
    this.gl = canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: false, antialias: false });
    // 画布的像素只在舞台变大、像素密度变了、或者小了一大截时重新分配；右边详情滑出来舞台变窄时留着原来那么大（画布的 CSS 尺寸跟着像素定死、贴左上角，多出来的被舞台裁掉）。
    // 每分配一次，WebGL 都要在主线程上等 GPU 回话（量过一次 8–20ms），详情滑出来那 0.3 秒每帧都要分配，帧帧掉。
    // 分配完当场重画一帧：分配会把画面清空（不透明的画布清成黑的），这时已经排完版、还没出图，这一帧出的就是新的
    this.ro = new ResizeObserver(() => {
      const dpr = Math.min(2, devicePixelRatio || 1);
      const cw = stage.clientWidth;
      const ch = stage.clientHeight;
      const [aw, ah] = this.alloc;
      if (dpr === this.dpr && cw <= aw && ch <= ah && cw > aw * 0.6 && ch > ah * 0.6) return;
      this.dpr = dpr;
      this.alloc = [cw, ch];
      canvas.style.width = `${cw}px`;
      canvas.style.height = `${ch}px`;
      [canvas.width, canvas.height] = [Math.round(cw * dpr), Math.round(ch * dpr)];
      if (this.draw(0, reducedMotion())) this.dirty = false;
      this.invalidate();
    });
    this.ro.observe(stage);
    if (!this.gl) return;
    const gl = this.gl;
    // 交出去编译就往下走，不等编完（见 core/program.ts）；五个都编好了才开始画，在那之前页面是纯 DOM 的样子。属性位置按名字顺序定死
    const link = (vs: string, fs: string, attribs: readonly string[]): Prog | null => {
      const p = build(gl, vs, fs, attribs, 'org');
      if (!p) return null;
      const cache = new Map<string, WebGLUniformLocation | null>();
      return {
        p,
        u: (n) => {
          if (!cache.has(n)) cache.set(n, gl.getUniformLocation(p, n));
          return cache.get(n) ?? null;
        },
      };
    };
    const n = cornerExponent();
    const ribIn = ['pos', 'across', 'along', 'hw', 'rgba', 'dash', 'f'];
    const dotIn = ['pos', 'uv', 'r', 'rgba'];
    this.floor = link(FULL_VS, FLOOR_FS(n), ['q']);
    this.rib = link(RIB_VS, RIB_FS, ribIn);
    this.dots = link(DOT_VS, DOT_FS, dotIn);
    this.chip = link(CHIP_VS, CHIP_FS(n), ['q']);
    this.icon = link(ICON_VS, ICON_FS, ['q']);
    if (!this.floor || !this.rib || !this.dots || !this.chip || !this.icon) return;
    const attrib = (names: string[], name: string, size: number, stride: number, off: number) => {
      const l = names.indexOf(name);
      gl.enableVertexAttribArray(l);
      gl.vertexAttribPointer(l, size, gl.FLOAT, false, stride * 4, off * 4);
    };
    this.vaoFull = gl.createVertexArray();
    gl.bindVertexArray(this.vaoFull);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vaoQuad = gl.createVertexArray();
    gl.bindVertexArray(this.vaoQuad);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vaoRib = gl.createVertexArray();
    gl.bindVertexArray(this.vaoRib);
    this.ribBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ribBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.rv.byteLength, gl.DYNAMIC_DRAW);
    attrib(ribIn, 'pos', 2, RIB_STRIDE, 0);
    attrib(ribIn, 'across', 1, RIB_STRIDE, 2);
    attrib(ribIn, 'along', 1, RIB_STRIDE, 3);
    attrib(ribIn, 'hw', 1, RIB_STRIDE, 4);
    attrib(ribIn, 'rgba', 4, RIB_STRIDE, 5);
    attrib(ribIn, 'dash', 1, RIB_STRIDE, 9);
    attrib(ribIn, 'f', 1, RIB_STRIDE, 10);
    this.vaoDot = gl.createVertexArray();
    gl.bindVertexArray(this.vaoDot);
    this.dotBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dotBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.dv.byteLength, gl.DYNAMIC_DRAW);
    attrib(dotIn, 'pos', 2, DOT_STRIDE, 0);
    attrib(dotIn, 'uv', 2, DOT_STRIDE, 2);
    attrib(dotIn, 'r', 1, DOT_STRIDE, 4);
    attrib(dotIn, 'rgba', 4, DOT_STRIDE, 5);
    gl.bindVertexArray(null);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    sim.onRender = this.invalidate;
    this.undo.push(onReducedMotionChange(() => {
      sim.wake();
      this.invalidate();
    }));
    // 主题换了：重读颜色
    const mo = new MutationObserver(() => {
      this.pal = palette();
      this.invalidate();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.undo.push(() => mo.disconnect());
    this.invalidate();
  }

  invalidate = (): void => {
    this.dirty = true;
    if (this.gl && this.floor && !this.broken) start(this.frame, Order.draw);
  };

  destroy(): void {
    stop(this.frame);
    if (this.sim.onRender === this.invalidate) this.sim.onRender = null;
    this.undo.forEach((f) => f());
    this.undo = [];
    this.ro.disconnect();
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }

  /**
   * 在共享帧循环里排在物理后面。全动态：每帧画（心跳、地面、脉冲）；减少动态：只在有变化的那一帧画，然后退出循环。
   */
  private frame = (_dt: number, now: number): boolean => {
    const dt = Math.min(0.05, this.last ? (now - this.last) / 1000 : 0);
    this.last = now;
    const calm = reducedMotion();
    if (!calm) {
      this.dirty = false;
      this.t += dt;
      this.draw(dt, false);
      return !this.broken;
    }
    if (!this.dirty) {
      this.last = 0;
      return false;
    }
    // 程序还在编：这一帧没画，留着 dirty 下一帧再来
    this.dirty = !this.draw(dt, true);
    return !this.broken;
  };

  private sx(x: number): number {
    return (this.sim.cam.x.x + x * this.sim.cam.z.x) * this.dpr;
  }
  private sy(y: number): number {
    return (this.sim.cam.y.x + y * this.sim.cam.z.x) * this.dpr;
  }

  /** 五个程序都编好了没有；有一个编失败就一直不画（页面保持纯 DOM 的样子） */
  private linked(): boolean {
    const gl = this.gl;
    if (!gl || this.broken) return false;
    let ok = true;
    for (const P of [this.floor, this.rib, this.dots, this.chip, this.icon]) {
      const s = P ? status(gl, P.p) : 'failed';
      if (s === 'failed') {
        this.broken = true;
        return false;
      }
      if (s === 'pending') ok = false;
    }
    return ok;
  }

  /** 画一帧；程序还没编好时不画，返回 false */
  private draw(dt: number, calm: boolean): boolean {
    const gl = this.gl;
    if (!gl || !this.floor || !this.linked()) return false;
    const W = this.canvas.width;
    const H = this.canvas.height;
    gl.viewport(0, 0, W, H);
    this.drawFloor(W, H, calm);
    this.drawLines(W, H);
    this.drawChips(W, H);
    if (!calm) this.drawPulses(W, H);
    this.drawIcons(W, H, dt, calm);
    if (!this.ready) {
      this.ready = true;
      this.canvas.parentElement?.setAttribute('data-material', 'webgl');
    }
    return true;
  }

  private rgb(gl: WebGL2RenderingContext, P: Prog, name: string, c: Rgba): void {
    gl.uniform3f(P.u(name), c[0], c[1], c[2]);
  }

  /* 1 ---------------------------------------------------------------- */
  private drawFloor(W: number, H: number, calm: boolean): void {
    const gl = this.gl;
    const F = this.floor;
    if (!gl || !F) return;
    const v = this.sim;
    const pal = this.pal;
    gl.disable(gl.BLEND);
    gl.useProgram(F.p);
    gl.bindVertexArray(this.vaoFull);
    gl.uniform2f(F.u('res'), W, H);
    gl.uniform3f(F.u('cam'), v.cam.x.x * this.dpr, v.cam.y.x * this.dpr, v.cam.z.x * this.dpr);
    gl.uniform1f(F.u('dpr'), this.dpr);
    gl.uniform1f(F.u('t'), v.t);
    gl.uniform1f(F.u('dark'), pal.dark);
    gl.uniform1f(F.u('beat'), calm ? -99 : v.beatAt);
    for (const [k, c] of [['BG', pal.bg], ['DOT', pal.dot], ['GLOW', pal.glow], ['TINT', pal.tint], ['INK', pal.ink]] as const) this.rgb(gl, F, k, c);
    const o = v.nodes.get(v.heart());
    gl.uniform2f(F.u('orch'), o ? o.x.x + o.w.x / 2 : 0, o ? o.y.x + o.h.x / 2 : 0);
    const lights = calm ? [] : this.lights();
    gl.uniform1i(F.u('nl'), lights.length / 4);
    if (lights.length) gl.uniform4fv(F.u('lt'), lights);
    gl.uniform3f(F.u('ptr'), v.pointer?.x ?? 0, v.pointer?.y ?? 0, v.pointer && !calm ? 1 : 0);
    const rips = calm ? [] : v.ripples.slice(-MAX_RIPPLES);
    gl.uniform1i(F.u('nr'), rips.length);
    if (rips.length) gl.uniform4fv(F.u('rip'), rips.flatMap((r) => [r.x, r.y, r.t, r.k]));
    const frames: number[] = [];
    const states: number[] = [];
    for (const g of v.graph.groups) {
      if (frames.length >= MAX_FRAMES * 4) break;
      const n = v.nodes.get(g.id);
      if (!n || n.wait > 0) continue;
      const a = Math.max(0, Math.min(1, n.o.x)) * (1 - 0.45 * n.d.x);
      frames.push(n.x.x, n.y.x, n.w.x, n.h.x);
      const st = v.sel === g.id || n.el?.hasAttribute('data-moving') ? 2 : n.el?.hasAttribute('data-hot') ? 1 : 0;
      states.push(21.7, a, st, n.lit);
    }
    gl.uniform1i(F.u('nf'), frames.length / 4);
    if (frames.length) {
      gl.uniform4fv(F.u('fr'), frames);
      gl.uniform4fv(F.u('fs'), states);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND);
  }

  /** 此刻世界里所有的光源（x, y, 半径, 强度）：线上的脉冲头和被照亮的卡片 */
  private lights(): number[] {
    const v = this.sim;
    const out: [number, number, number, number][] = [];
    for (const p of v.pulses) {
      const hd = head(p, v.t);
      if (hd <= 0 || hd >= 1 + TAIL) continue;
      const q = v.curve(p.l);
      if (!q) continue;
      const left = hd > 1 ? (1 + TAIL - hd) / TAIL : 1;
      const k = p.k * emerge(p, v.t) * left * Math.max(0, Math.min(1, q.o)) * (1 - 0.65 * q.d);
      if (k < 0.02) continue;
      const s = Math.min(1, hd);
      const at = p.rev ? 1 - s : s;
      const u = 1 - at;
      const x = u * u * u * q.p0.x + 3 * u * u * at * q.c1.x + 3 * u * at * at * q.c2.x + at * at * at * q.p3.x;
      const y = u * u * u * q.p0.y + 3 * u * u * at * q.c1.y + 3 * u * at * at * q.c2.y + at * at * at * q.p3.y;
      out.push([x, y, 46, k * 0.8]);
    }
    for (const n of v.nodes.values()) {
      if (n.lit < 0.02 || n.id.startsWith('g:') || n.wait > 0) continue;
      out.push([n.x.x + n.w.x / 2, n.y.x + n.h.x / 2, n.w.x * 0.45 + 18, n.lit * 0.55]);
    }
    out.sort((a, b) => b[3] - a[3]);
    return out.slice(0, MAX_LIGHTS).flat();
  }

  /* 2 ---------------------------------------------------------------- */
  private bz(q: Curve, t: number, out: { x: number; y: number }) {
    const u = 1 - t;
    out.x = this.sx(u * u * u * q.p0.x + 3 * u * u * t * q.c1.x + 3 * u * t * t * q.c2.x + t * t * t * q.p3.x);
    out.y = this.sy(u * u * u * q.p0.y + 3 * u * u * t * q.c1.y + 3 * u * t * t * q.c2.y + t * t * t * q.p3.y);
    return out;
  }

  /**
   * 业务框标题那一条（框顶往下 FRAME_HEAD，屏幕坐标）：一根线一头在框里、一头在框外（比如 CEO → 业务里的 Leader）时，
   * 它会从框顶穿过标题字。线和走过的光在这一条里隐去，不压“未命名业务 3 个岗位”这些字（老板 2026-12-06）。
   */
  private headBands(a: string, b: string): { x0: number; x1: number; y0: number; y1: number }[] {
    const v = this.sim;
    const ga = v.groupOf(a);
    const gb = v.groupOf(b);
    if (ga === gb) return [];
    const out: { x0: number; x1: number; y0: number; y1: number }[] = [];
    for (const g of [ga, gb]) {
      const r = g && v.rect(g);
      if (r) out.push({ x0: this.sx(r.x), x1: this.sx(r.x + r.w), y0: this.sy(r.y), y1: this.sy(r.y + FRAME_HEAD) });
    }
    return out;
  }

  /** 在标题那一条里的采样点份额记 0，其余照 f */
  private masked(q: Curve, rev: boolean, bands: { x0: number; x1: number; y0: number; y1: number }[], f: (s: number) => number): (s: number) => number {
    if (!bands.length) return f;
    const p = { x: 0, y: 0 };
    return (s) => {
      this.bz(q, rev ? 1 - s : s, p);
      return bands.some((b) => p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1) ? 0 : f(s);
    };
  }

  /** 沿 q 从 a0 到 a1 的一条带子写进顶点数组；f(s) 给每个采样点的脉冲份额 */
  private ribbon(V: Float32Array, n: number, q: Curve, a0: number, a1: number, rev: boolean, hw: number, rgba: readonly number[], dash: number, f: (s: number) => number): number {
    const xs: number[] = [];
    const ys: number[] = [];
    const fs: number[] = [];
    const al: number[] = [];
    const p = { x: 0, y: 0 };
    let len = 0;
    for (let i = 0; i <= SEG; i++) {
      const s = a0 + (a1 - a0) * (i / SEG);
      this.bz(q, rev ? 1 - s : s, p);
      if (i) len += Math.hypot(p.x - (xs[i - 1] ?? 0), p.y - (ys[i - 1] ?? 0));
      xs.push(p.x);
      ys.push(p.y);
      fs.push(f(s));
      al.push(len);
    }
    const w = hw + 1;
    const put = (x: number, y: number, c: number, k: number) => {
      V[n++] = x;
      V[n++] = y;
      V[n++] = c;
      V[n++] = al[k] ?? 0;
      V[n++] = hw;
      V[n++] = rgba[0] ?? 0;
      V[n++] = rgba[1] ?? 0;
      V[n++] = rgba[2] ?? 0;
      V[n++] = rgba[3] ?? 0;
      V[n++] = dash;
      V[n++] = fs[k] ?? 0;
      V[n++] = 0;
    };
    for (let i = 0; i < SEG; i++) {
      const x0 = xs[i] ?? 0;
      const y0 = ys[i] ?? 0;
      const x1 = xs[i + 1] ?? 0;
      const y1 = ys[i + 1] ?? 0;
      const L = Math.hypot(x1 - x0, y1 - y0) || 1;
      const nx = (-(y1 - y0) / L) * w;
      const ny = ((x1 - x0) / L) * w;
      put(x0 + nx, y0 + ny, w, i);
      put(x0 - nx, y0 - ny, -w, i);
      put(x1 + nx, y1 + ny, w, i + 1);
      put(x1 + nx, y1 + ny, w, i + 1);
      put(x0 - nx, y0 - ny, -w, i);
      put(x1 - nx, y1 - ny, -w, i + 1);
    }
    return n;
  }

  private drawLines(W: number, H: number): void {
    const gl = this.gl;
    const R = this.rib;
    if (!gl || !R) return;
    const v = this.sim;
    const d = this.dpr;
    const pal = this.pal;
    const V = this.rv;
    const D = this.dv;
    let n = 0;
    let m = 0;
    const hot = v.hotSet();
    const disc = (x: number, y: number, r: number, c: readonly number[]) => {
      if (m + DOT_STRIDE * 6 > D.length) return;
      const rr = r + 1;
      for (const [ux, uy] of [[-1, -1], [1, -1], [-1, 1], [-1, 1], [1, -1], [1, 1]] as const) {
        D[m++] = x + ux * rr;
        D[m++] = y + uy * rr;
        D[m++] = ux;
        D[m++] = uy;
        D[m++] = r;
        D[m++] = c[0] ?? 0;
        D[m++] = c[1] ?? 0;
        D[m++] = c[2] ?? 0;
        D[m++] = c[3] ?? 0;
      }
    };
    for (const pass of [0, 1])
      for (const l of v.lines) {
        const isHot = !!hot?.has(l.key);
        if ((pass === 1) !== isHot) continue;
        const q = v.curve(l);
        if (!q || q.o < 0.02 || n + RIB_STRIDE * 6 * SEG * 2 > V.length) continue;
        const fade = q.o * (1 - 0.7 * q.d);
        const base = (l.kind === 'worker' ? 0.15 : 0.2) * (pal.dark ? 0.9 : 1.1);
        const c = isHot ? pal.glow : pal.ink;
        const a = (isHot ? 0.85 : base) * fade;
        const hw = (isHot ? 0.75 : l.kind === 'worker' ? 0.5 : 0.58) * d;
        const rgba = [c[0], c[1], c[2], a];
        n = this.ribbon(V, n, q, 0, 1, false, hw, rgba, l.kind === 'worker' ? 1 : 0, this.masked(q, false, this.headBands(l.a, l.b), () => 1));
        disc(this.sx(q.p0.x), this.sy(q.p0.y), (isHot ? 2.2 : 1.8) * d, rgba);
        disc(this.sx(q.p3.x), this.sy(q.p3.y), (isHot ? 2.2 : 1.8) * d, rgba);
      }
    if (n) {
      gl.useProgram(R.p);
      gl.bindVertexArray(this.vaoRib);
      gl.uniform2f(R.u('res'), W, H);
      gl.uniform1f(R.u('dpr'), d);
      gl.uniform1i(R.u('pulse'), 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ribBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, V, 0, n);
      gl.drawArrays(gl.TRIANGLES, 0, n / RIB_STRIDE);
    }
    this.portCount = m;
  }

  /* 3 ---------------------------------------------------------------- */
  private drawChips(W: number, H: number): void {
    const gl = this.gl;
    const C = this.chip;
    if (!gl || !C) return;
    const v = this.sim;
    const d = this.dpr;
    const z = v.cam.z.x;
    const pal = this.pal;
    gl.useProgram(C.p);
    gl.bindVertexArray(this.vaoQuad);
    gl.uniform2f(C.u('res'), W, H);
    gl.uniform1f(C.u('dpr'), d);
    gl.uniform1f(C.u('dark'), pal.dark);
    gl.uniform1f(C.u('pad'), 10 * d);
    this.rgb(gl, C, 'GLOW', pal.glow);
    this.rgb(gl, C, 'INK', pal.ink);
    const order = [...v.nodes.values()].filter((n) => !n.id.startsWith('g:'));
    const top = v.dragged ? v.nodes.get(v.dragged) : undefined;
    if (top) {
      order.splice(order.indexOf(top), 1);
      order.push(top);
    }
    const inGroup = new Set(v.graph.nodes.filter((n) => n.group >= 0).map((n) => n.id));
    for (const n of order) {
      if (n.wait > 0 || n.w.x < 20) continue;
      const a = Math.max(0, Math.min(1, n.o.x)) * (1 - 0.62 * n.d.x);
      if (a < 0.02) continue;
      const s = n.s.x;
      const cx = n.x.x + n.w.x / 2;
      const cy = n.y.x + n.h.x / 2;
      const w = n.w.x * s;
      const h = n.h.x * s;
      const x0 = this.sx(cx - w / 2);
      const y0 = this.sy(cy - h / 2);
      const ww = w * z * d;
      const hh = h * z * d;
      if (x0 > W || y0 > H || x0 + ww < 0 || y0 + hh < 0) continue;
      const tone = inGroup.has(n.id) ? pal.seat : pal.card;
      gl.uniform4f(C.u('rect'), x0, y0, ww, hh);
      this.rgb(gl, C, 'tone', tone);
      gl.uniform1f(C.u('a'), a);
      gl.uniform1f(C.u('hov'), v.hover === n.id ? 1 : 0);
      gl.uniform1f(C.u('sel'), v.sel === n.id ? 1 : 0);
      gl.uniform1f(C.u('lit'), n.lit);
      gl.uniform2f(C.u('entry'), x0 + n.lx * ww, y0 + n.ly * hh);
      gl.uniform1f(C.u('sw'), Math.max(0, n.sw.x) * z * d);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    if (this.portCount && this.dots) {
      gl.useProgram(this.dots.p);
      gl.bindVertexArray(this.vaoDot);
      gl.uniform2f(this.dots.u('res'), W, H);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dotBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.dv, 0, this.portCount);
      gl.drawArrays(gl.TRIANGLES, 0, this.portCount / DOT_STRIDE);
    }
  }

  /* 4 ---------------------------------------------------------------- */
  private drawPulses(W: number, H: number): void {
    const gl = this.gl;
    const R = this.rib;
    const v = this.sim;
    if (!gl || !R || !v.pulses.length) return;
    const d = this.dpr;
    const V = this.rv;
    let n = 0;
    for (const p of v.pulses) {
      if (n + RIB_STRIDE * 6 * SEG > V.length) break;
      const hd = head(p, v.t);
      if (hd <= 0) continue;
      const q = v.curve(p.l);
      if (!q) continue;
      const al = p.k * emerge(p, v.t) * Math.max(0, Math.min(1, q.o)) * (1 - 0.65 * q.d);
      const a1 = Math.min(1, hd);
      if (al < 0.01 || a1 < 1e-3) continue;
      const t = v.t;
      n = this.ribbon(
        V,
        n,
        q,
        0,
        a1,
        p.rev,
        1.25 * d,
        [1, 1, 1, al],
        0,
        this.masked(q, p.rev, this.headBands(p.l.a, p.l.b), (s) => {
          const body = Math.max(0, 1 - (hd - s) / TAIL);
          const wake = 0.46 * Math.exp(-Math.max(0, t - passedAt(p, s)) / WAKE_TAU);
          return Math.max(body, wake);
        }),
      );
    }
    if (!n) return;
    gl.useProgram(R.p);
    gl.bindVertexArray(this.vaoRib);
    gl.uniform2f(R.u('res'), W, H);
    gl.uniform1f(R.u('dpr'), d);
    gl.uniform1i(R.u('pulse'), 1);
    this.rgb(gl, R, 'GLOW', this.pal.glow);
    this.rgb(gl, R, 'PEAK', this.pal.peak);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ribBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, V, 0, n);
    gl.drawArrays(gl.TRIANGLES, 0, n / RIB_STRIDE);
  }

  /* 5 ---------------------------------------------------------------- */
  private drawIcons(W: number, H: number, dt: number, calm: boolean): void {
    const gl = this.gl;
    const I = this.icon;
    if (!gl || !I) return;
    const v = this.sim;
    const dpr = this.dpr;
    gl.useProgram(I.p);
    gl.bindVertexArray(this.vaoQuad);
    gl.uniform2f(I.u('res'), W, H);
    gl.uniform1f(I.u('t'), calm ? 0.35 : this.t);
    this.rgb(gl, I, 'WORK', this.pal.work);
    this.rgb(gl, I, 'ATTN', this.pal.attn);
    this.rgb(gl, I, 'ERR', this.pal.err);
    this.rgb(gl, I, 'MUTE', this.pal.mute);
    const z = v.cam.z.x;
    const top = v.dragged ? v.nodes.get(v.dragged) : undefined;
    for (const g of v.graph.nodes) {
      if (g.kind === 'boss') continue;
      const n = v.nodes.get(g.id);
      if (!n || n.wait > 0) continue;
      let ic = this.icons.get(g.id);
      if (!ic) {
        ic = { cur: g.status, prev: g.status, p: sp(1) };
        this.icons.set(g.id, ic);
      }
      if (ic.cur !== g.status) {
        ic.prev = ic.cur;
        ic.cur = g.status;
        ic.p.x = 0;
        ic.p.v = 0;
        ic.p.to = 1;
      }
      if (calm) ic.p.x = 1;
      else for (let h = dt; h > 0; h -= 1 / 240) step(ic.p, Math.min(h, 1 / 240), K.jelly, 1e-3);
      const a = Math.max(0, Math.min(1, n.o.x)) * (1 - 0.62 * n.d.x);
      if (a < 0.02) continue;
      const R = 6;
      const wx = n.x.x + n.w.x - 12 - R;
      const wy = n.y.x + n.h.x / 2;
      if (top && top !== n && wx > top.x.x && wx < top.x.x + top.w.x && wy > top.y.x && wy < top.y.x + top.h.x) continue;
      const s = n.s.x;
      const cx = n.x.x + n.w.x / 2;
      const cy = n.y.x + n.h.x / 2;
      const x = this.sx(cx + (wx - cx) * s);
      const y = this.sy(cy + (wy - cy) * s);
      const r = Math.max(2.5, R * z * s) * dpr;
      if (x < -r * 2 || y < -r * 2 || x > W + r * 2 || y > H + r * 2) continue;
      gl.uniform2f(I.u('c'), x, y);
      gl.uniform1f(I.u('r'), r);
      gl.uniform1f(I.u('a'), a);
      gl.uniform1f(I.u('p'), ic.p.x);
      gl.uniform1i(I.u('s0'), CODE[ic.prev]);
      gl.uniform1i(I.u('s1'), CODE[ic.cur]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.bindVertexArray(null);
  }
}
