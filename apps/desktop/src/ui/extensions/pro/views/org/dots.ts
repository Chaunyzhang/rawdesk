import { build, drop } from '../../core/program.js';
import type { Frame } from '../../core/surface.js';
import { color, type Rgba } from '../../theme/tokens.js';
import { DOT_STRIDE, dotFragment, dotVertex, MAX_LANDS, MAX_LIGHTS, type PlanetModel, type V3 } from './globe.js';

/**
 * 点阵星球的画法：星球视图（Planet.tsx）和启动动画（Intro.tsx）共用。
 * 经纬网上的点用自己的顶点着色器画，叠在 GlSurface 的全屏一层上面。
 */

export type M3 = [number, number, number, number, number, number, number, number, number];

/** 星球 → 视图的旋转：先绕 y 轴自转（yaw），再绕 x 轴俯仰（tilt）；行优先 */
export function rotation(yaw: number, tilt: number): M3 {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cx = Math.cos(tilt), sx = Math.sin(tilt);
  // Rx(tilt) · Ry(yaw)
  return [cy, 0, sy, sx * sy, cx, -sx * cy, -cx * sy, sx, cx * cy];
}
export const apply = (m: M3, v: V3): V3 => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
export const applyT = (m: M3, v: V3): V3 => [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]];
export const norm3 = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
export const angle = (a: V3, b: V3) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));

/** 太阳在左上前方：右边三分之一是夜，灯在那边最显眼 */
export const SUN = norm3([-0.62, 0.42, 0.66]);

/** 点的颜色。星球视图跟着主题；启动动画是黑场，深浅主题都用同一套 */
export interface Look {
  dark: boolean;
  ground: Rgba;
  ink: Rgba;
  work: Rgba;
  wait: Rgba;
  err: Rgba;
  idle: Rgba;
}
export function readLook(kind: 'planet' | 'intro'): Look {
  if (kind === 'intro')
    return { dark: true, ground: color('--p-intro-dot'), ink: color('--p-intro-ink'), work: color('--p-intro-work'), wait: color('--p-intro-wait'), err: color('--p-err'), idle: color('--p-intro-idle') };
  return {
    dark: document.documentElement.dataset['theme'] === 'dark',
    ground: color('--p-planet-land'),
    ink: color('--p-ink'),
    work: color('--p-planet-work'),
    wait: color('--p-attn'),
    err: color('--p-err'),
    idle: color('--p-planet-idle'),
  };
}
/** 岗位状态的颜色（两个程序都要） */
export const tones = (look: Look) =>
  [
    ['uWork', look.work],
    ['uWait', look.wait],
    ['uErr', look.err],
    ['uIdle', look.idle],
  ] as const;

/** 点那一层的程序 */
export interface Dots {
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  count: number;
  generation: number;
  uniforms: Map<string, WebGLUniformLocation | null>;
}
/** 交出去编译就返回（不等编完，见 core/program.ts）；画的时候编好了才画。属性位置按顺序定死 */
const ATTRIBS = [
  ['aLL', 2, 0],
  ['aFlat', 2, 2],
  ['aKeep', 1, 4],
  ['aDelay', 1, 5],
] as const;
export function linkDots(gl: WebGL2RenderingContext, generation: number): Dots | null {
  const program = build(gl, dotVertex, dotFragment, ATTRIBS.map(([name]) => name), 'planet');
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  if (!program || !vao || !buffer) return null;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  ATTRIBS.forEach(([, size, offset], loc) => {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, DOT_STRIDE * 4, offset * 4);
  });
  gl.bindVertexArray(null);
  return { gl, program, vao, buffer, count: 0, generation, uniforms: new Map() };
}

export function uploadDots(d: Dots, data: Float32Array): void {
  const { gl } = d;
  gl.bindBuffer(gl.ARRAY_BUFFER, d.buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
  d.count = data.length / DOT_STRIDE;
}

export function disposeDots(d: Dots): void {
  drop(d.gl, d.program);
  d.gl.deleteBuffer(d.buffer);
  d.gl.deleteVertexArray(d.vao);
}

export interface DotScene {
  ball: { x: number; y: number; r: number };
  rot: M3;
  t: number;
  hover: number;
  /** 整体淡入 */
  shown: number;
  /** 摊平进度（0 球、1 平铺） */
  flat: number;
  /** 平铺时底板点的浓度 */
  floor: number;
  model: PlanetModel;
  look: Look;
  /** 扫描显影：扫描线从上往下扫，扫过的组织、岗位亮起来（0 都暗、1 都亮） */
  lit: number;
  /** 指到内核（CEO）了：内核亮一档 */
  coreHover?: boolean;
  /** 启动动画和星球页接场才有；平时不传，就是静止的正投影 */
  intro?: IntroScene;
  /** 内核（核和陀螺环）画在哪、按多大的球算尺寸；不传就跟着 ball。开场到星球页交接时内核沿着自己的路挪过去 */
  coreBall?: { x: number; y: number; r: number };
  /** 核和陀螺环亮了多少；不传就是有内核才亮 */
  coreOn?: number;
  /** 核染上状态色多少；不传是 1 */
  coreTint?: number;
  /** 点的大小倍数；不传是 1 */
  dotScale?: number;
  /** 内核呼吸：0 平、1 吸满（侧栏 R.A.W 的图标按状态传）；不传是 0 */
  coreBreath?: number;
}

/** 启动动画的几段：开场（云从远处涌来）→ 汇聚（旋进球面）→ 冲击波 → 散开（镜头穿过去）。Prev 是一小会儿之前的值，用来拉拖尾 */
export interface IntroScene {
  gather: number;
  gatherPrev: number;
  fly: number;
  flyPrev: number;
  drift: number;
  driftPrev: number;
  /** 接场：星球从正前方远处迎上来（0 还在远处、1 到位） */
  arrive: number;
  arrivePrev: number;
  /** 镜头离球心多远（球半径算 1） */
  persp: number;
  /** 落定后过了几秒；< 0 还没落定 */
  wave: number;
  /** 云有多大（1 撒满画面） */
  scatter: number;
  /** 汇聚时旋几弧度 */
  swirl: number;
  /** 大陆显影时浮起多高（球半径的几分之几） */
  lift: number;
}
export const still: IntroScene = { gather: 1, gatherPrev: 1, fly: 0, flyPrev: 0, drift: 0, driftPrev: 0, arrive: 1, arrivePrev: 1, persp: 0, wave: -1, scatter: 1, swirl: 0, lift: 0 };

/** 画这一层点；程序还没编好时不画，返回 false（编好了画布会回调重画） */
export function drawDots(f: Frame, d: Dots, s: DotScene): boolean {
  const { gl } = f;
  if (!f.linked(d.program)) return false;
  const u = (name: string) => {
    if (!d.uniforms.has(name)) d.uniforms.set(name, gl.getUniformLocation(d.program, name));
    return d.uniforms.get(name) ?? null;
  };
  const m = s.model;
  gl.useProgram(d.program);
  gl.bindVertexArray(d.vao);
  gl.uniform2f(u('uSize'), f.width, f.height);
  gl.uniform1f(u('uDpr'), f.scaleX);
  gl.uniform3f(u('uBall'), s.ball.x, s.ball.y, s.ball.r);
  // 着色器要“视图 → 星球”：旋转矩阵的转置；GL 是列优先，行优先的数组不转置传进去正好就是转置
  gl.uniformMatrix3fv(u('uView'), false, s.rot);
  gl.uniform1f(u('uT'), s.t);
  gl.uniform1f(u('uHover'), s.hover);
  gl.uniform1f(u('uIn'), s.shown);
  gl.uniform1f(u('uFlat'), s.flat);
  gl.uniform1f(u('uFloor'), s.floor);
  gl.uniform1f(u('uLit'), s.lit);
  const i = s.intro ?? still;
  gl.uniform1f(u('uGather'), i.gather);
  gl.uniform1f(u('uGatherPrev'), i.gatherPrev);
  gl.uniform1f(u('uFly'), i.fly);
  gl.uniform1f(u('uFlyPrev'), i.flyPrev);
  gl.uniform1f(u('uDrift'), i.drift);
  gl.uniform1f(u('uDriftPrev'), i.driftPrev);
  gl.uniform1f(u('uArrive'), i.arrive);
  gl.uniform1f(u('uArrivePrev'), i.arrivePrev);
  gl.uniform1f(u('uPersp'), i.persp);
  gl.uniform1f(u('uWave'), i.wave);
  gl.uniform1f(u('uScatter'), i.scatter);
  gl.uniform1f(u('uSwirl'), i.swirl);
  gl.uniform1f(u('uLift'), i.lift);
  gl.uniform3f(u('uSun'), ...SUN);
  gl.uniform4f(u('uCore'), m.core?.tone ?? 0, s.coreHover ? 1 : 0, m.core ? 1 : 0, s.coreBreath ?? 0);
  const cb = s.coreBall ?? s.ball;
  gl.uniform3f(u('uCoreBall'), cb.x, cb.y, cb.r);
  gl.uniform1f(u('uCoreOn'), s.coreOn ?? (m.core ? 1 : 0));
  gl.uniform1f(u('uCoreTint'), s.coreTint ?? 1);
  gl.uniform1f(u('uDotScale'), s.dotScale ?? 1);
  gl.uniform4fv(u('uLand'), new Float32Array(Array.from({ length: MAX_LANDS }, (_, i) => { const L = m.lands[i]; return L ? [...L.dir, L.r] : [0, 0, 0, 0]; }).flat()));
  gl.uniform1i(u('uLands'), m.lands.length);
  gl.uniform2fv(u('uLandFlow'), new Float32Array(Array.from({ length: MAX_LANDS }, (_, i) => { const L = m.lands[i]; return L ? [L.running > 0 ? 1 : 0, L.waiting > 0 ? 1 : 0] : [0, 0]; }).flat()));
  gl.uniform4fv(u('uLight'), new Float32Array(Array.from({ length: MAX_LIGHTS }, (_, i) => { const L = m.lights[i]; return L ? [...L.dir, L.tone] : [0, 0, 0, 0]; }).flat()));
  gl.uniform1i(u('uLights'), m.lights.length);
  gl.uniform3f(u('uGround'), s.look.ground[0], s.look.ground[1], s.look.ground[2]);
  gl.uniform3f(u('uInk'), s.look.ink[0], s.look.ink[1], s.look.ink[2]);
  for (const [k, c] of tones(s.look)) gl.uniform3f(u(k), c[0], c[1], c[2]);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawArrays(gl.POINTS, 0, d.count);
  gl.disable(gl.BLEND);
  gl.bindVertexArray(null);
  return true;
}
