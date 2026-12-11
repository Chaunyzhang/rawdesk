import type { AgentStatus, OrgView } from '../../../../features/desk/index.js';

/**
 * 星球视图的布局和着色器（老板 2026-12-06：公司改叫“世界”，一台电脑就是一个星球；先看视觉）。
 * 公司没起名时星球叫 RawDesk（老板 2026-12-07：“world 改成 rawdesk”）。
 * 星球和架构是同一张点阵的 3D 和平铺（老板 2026-12-06）：球面上的点是一张经纬网，切到架构时像地图一样摊开，摊平后正好落在架构底板的点上。
 * 点是半透明的，背面的点透过来看得见。
 * 星球 = 这台电脑上的世界。大陆 = 一块组织：世界直属（CEO 这类）一块、每个组织一块，人多大陆大；
 * 灯 = 岗位：干活的亮、等你的琥珀色在呼吸、空闲的暗着；卫星 = 临时 Worker，绕着星球转。
 * 只用真实数据，不加装饰性的东西。
 */

export type V3 = [number, number, number];

export interface Land {
  /** 组织 ID；世界直属那块是 null */
  id: string | null;
  name: string;
  dir: V3;
  /** 角半径（弧度） */
  r: number;
  people: number;
  running: number;
  waiting: number;
}

export interface Light {
  id: string;
  name: string;
  dir: V3;
  /** 0 空闲 / 1 干活 / 2 等你 / 3 出错 */
  tone: number;
  land: number;
}

export interface Sat {
  id: string;
  name: string;
  tone: number;
  /** 轨道：倾角、起始相位、角速度、离地高度（星球半径的倍数） */
  incl: number;
  node: number;
  phase: number;
  speed: number;
  alt: number;
}

/** 星球的内核：CEO（老板 2026-12-07：CEO 改名 R.A.W，星球正中留给他，点了直接进他的对话） */
export interface Core {
  id: string;
  name: string;
  status: AgentStatus;
  tone: number;
}

export interface PlanetModel {
  name: string;
  /** 公司直属的头一个岗位（CEO）住在球心；没有就是空 */
  core: Core | null;
  lands: Land[];
  lights: Light[];
  sats: Sat[];
}

export const MAX_LANDS = 24;
export const MAX_LIGHTS = 96;
export const MAX_SATS = 16;

/** 岗位状态 → 色调：0 空闲 / 1 干活 / 2 等你 / 3 出错 */
export const toneOf = (s: AgentStatus) => (s === 'running' ? 1 : s === 'waiting' || s === 'blocked' ? 2 : s === 'attention' ? 3 : 0);

const norm = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

/** 经纬度（度）→ 星球上的方向：y 朝北极 */
const at = (lat: number, lon: number): V3 => {
  const a = (lat * Math.PI) / 180;
  const b = (lon * Math.PI) / 180;
  return [Math.cos(a) * Math.sin(b), Math.sin(a), Math.cos(a) * Math.cos(b)];
};

/** 从 c 点沿方位角 bearing（0 朝东、π/2 朝北）走 d 弧度，落在球面上哪儿 */
function around(c: V3, bearing: number, d: number): V3 {
  const east = norm(Math.abs(c[1]) > 0.999 ? [1, 0, 0] : [c[2], 0, -c[0]]);
  const north: V3 = [c[1] * east[2] - c[2] * east[1], c[2] * east[0] - c[0] * east[2], c[0] * east[1] - c[1] * east[0]];
  const t: V3 = [east[0] * Math.cos(bearing) + north[0] * Math.sin(bearing), east[1] * Math.cos(bearing) + north[1] * Math.sin(bearing), east[2] * Math.cos(bearing) + north[2] * Math.sin(bearing)];
  return norm([c[0] * Math.cos(d) + t[0] * Math.sin(d), c[1] * Math.cos(d) + t[1] * Math.sin(d), c[2] * Math.cos(d) + t[2] * Math.sin(d)]);
}

/** 在 c 点附近的切平面上偏一点：dx 往东、dy 往北（弧度） */
function offset(c: V3, dx: number, dy: number): V3 {
  const east = norm([c[2], 0, -c[0]]);
  const north: V3 = [c[1] * east[2] - c[2] * east[1], c[2] * east[0] - c[0] * east[2], c[0] * east[1] - c[1] * east[0]];
  return norm([c[0] + east[0] * dx + north[0] * dy, c[1] + east[1] * dx + north[1] * dy, c[2] + east[2] * dx + north[2] * dy]);
}

/** 同一个 ID 每次落在同一处（换数据时大陆不乱跳） */
function seed(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

/** 住在球心的那个岗位（R.A.W）：公司直属的头一个负责人；星球和侧栏的入口用同一条规则 */
export const coreRole = <T extends { depth: number }>(top: readonly T[]): T | undefined => top.find((r) => r.depth === 0) ?? top[0];

export function planetOf(view: OrgView): PlanetModel {
  // CEO 不占大陆，住在球心；公司直属的其余岗位还是一块“直属”
  const boss = coreRole(view.top);
  const core: Core | null = boss ? { id: boss.id, name: boss.name, status: boss.status, tone: toneOf(boss.status) } : null;
  const groups = [{ id: null as string | null, name: view.company ?? 'RawDesk', roles: view.top.filter((r) => r !== boss) }, ...view.orgs.map((b) => ({ id: b.id, name: b.name ?? '未命名组织', roles: b.roles }))]
    .filter((g) => g.roles.length > 0 || g.id !== null)
    .slice(0, MAX_LANDS);
  // 正面中间留给内核（RAW）；组织围着它按黄金角螺线往外排（一圈一圈往外，几十块也排得下，越早建的越靠前，直属在最里圈）。
  // 星球带着 TILT 的俯角，不转的时候正对镜头的是北纬 TILT 那一点
  const front = core ? at((TILT * 180) / Math.PI, 0) : at(6, 0);
  const lands: Land[] = groups.map((g, i) => {
    const people = g.roles.length;
    const bearing = i * 2.39996 + 0.9 + (seed(g.id ?? '') - 0.5) * 0.3;
    const dir = !core && i === 0 ? front : around(front, bearing, (core ? 0.42 + 0.34 * Math.sqrt(i) : 0.4 * Math.sqrt(i)) + (seed(`${g.id}d`) - 0.5) * 0.06);
    return {
      id: g.id,
      name: g.name,
      dir,
      // 占地小：一块组织站一小片，几十块也放得下；人多大一点
      r: Math.min(0.28, 0.1 + 0.035 * Math.sqrt(people)),
      people,
      running: g.roles.filter((r) => r.status === 'running').length,
      waiting: g.roles.filter((r) => toneOf(r.status) === 2).length,
    };
  });
  const lights: Light[] = [];
  groups.forEach((g, li) => {
    const land = lands[li];
    if (!land) return;
    const k = g.roles.length;
    g.roles.forEach((r, j) => {
      // 黄金角螺线：人多也匀开，负责人在中间
      const a = j * 2.39996 + seed(r.id) * 0.6;
      const d = land.r * 0.62 * Math.sqrt((j + 0.15) / Math.max(1, k));
      if (lights.length < MAX_LIGHTS) lights.push({ id: r.id, name: r.name, dir: offset(land.dir, Math.cos(a) * d, Math.sin(a) * d), tone: toneOf(r.status), land: li });
    });
  });
  const sats: Sat[] = view.workers.slice(0, MAX_SATS).map((w, i) => ({
    id: w.id,
    name: w.name,
    tone: toneOf(w.status),
    incl: 0.35 + 0.9 * seed(`${w.id}i`),
    node: seed(`${w.id}n`) * Math.PI * 2,
    phase: seed(w.id) * Math.PI * 2,
    speed: 0.32 + 0.22 * seed(`${w.id}s`),
    alt: 1.22 + 0.07 * (i % 3),
  }));
  return { name: view.company ?? 'RawDesk', core, lands, lights, sats };
}

/** 卫星此刻在“星球空间”里的位置（轨道不跟着星球自转） */
export function satPos(s: Sat, t: number): V3 {
  const a = s.phase + t * s.speed;
  const x = Math.cos(a);
  const z = Math.sin(a);
  // 轨道面先绕 x 轴倾斜，再绕 y 轴转到升交点
  const y = z * Math.sin(s.incl);
  const z2 = z * Math.cos(s.incl);
  const cn = Math.cos(s.node);
  const sn = Math.sin(s.node);
  return [(x * cn + z2 * sn) * s.alt, y * s.alt, (-x * sn + z2 * cn) * s.alt];
}


/* ------------------------------------------------------------------ 点阵 */

/** 经纬网：经度 COLS 格、纬度 ±HALF 行，格距相同——摊平就是一张方格地图 */
export const COLS = 192;
export const HALF = 47;
export const STEP = (Math.PI * 2) / COLS;
/** 每个点：经度、纬度、摊平后的屏幕 xy、在球面上露不露（1 露 / 0 球面上省掉 / -1 只在平铺里有）、摊开的先后（0 先） */
export const DOT_STRIDE = 6;
/** 星球的俯角（弧度）：看到一点北半球 */
export const TILT = 0.32;
/** 内核：半径（星球半径的几分之几）和点数 */
/**
 * 内核（RAW）的尺寸，都按星球半径算（老板 2026-12-07：“处于内核的感觉差了些，站的位置和形态也太大太普通了”）：
 * 核是一小团很密的点，外面套三道陀螺环；CORE 是整个内核看上去多大（名字挂在它下面、指针在它里面算指到）。
 * 星球里还有一层很淡的地幔，核到每块组织各拉一条点线。
 */
export const NUC = 0.045;
export const RINGS = [0.078, 0.104, 0.13] as const;
export const CORE = 0.14;
const MANTLE = 0.55;
const NUC_DOTS = 90;
const MANTLE_DOTS = 640;
const SPOKE_DOTS = 22;

export interface Flat {
  /** 摊平后经纬网中心落在哪个底板点上（CSS px） */
  x: number;
  y: number;
  /** 底板点距（CSS px） */
  step: number;
  /** 对着屏幕中心的那一列、那一行 */
  col: number;
  row: number;
  /** 画布大小、星球中心：铺满整页的补点、摊开先后按它算 */
  width: number;
  height: number;
  cx: number;
  cy: number;
  /** 底板点几乎看不见时（缩得很小）不补点 */
  fill: boolean;
}

const fib = (n: number, i: number) => [(i * 2.39996) % (Math.PI * 2), Math.asin(1 - (2 * (i + 0.5)) / n)] as const;

/** 内核的核和陀螺环（aKeep 2 核、3 陀螺环：经度位放环上的角度、纬度位放第几道）；density 是点数的倍数（侧栏的小图标点少一点，免得糊成一团） */
function pushCore(out: number[], cx: number, cy: number, density: number): void {
  const n = Math.round(NUC_DOTS * density);
  for (let i = 0; i < n; i++) out.push(...fib(n, i), cx, cy, 2, 0);
  RINGS.forEach((rr, k) => {
    const m = Math.round(rr * 420 * density);
    for (let i = 0; i < m; i++) out.push((i / m) * Math.PI * 2, k, cx, cy, 3, 0);
  });
}

/** 只有核和陀螺环的点：侧栏 R.A.W 入口的图标用（CoreMark.tsx），和星球正中那颗同一套着色器 */
export function coreDotsOf(density = 1): Float32Array {
  const out: number[] = [];
  pushCore(out, 0, 0, density);
  return new Float32Array(out);
}

/** 点的数据：经纬网上每个点 + 平铺时经纬网盖不到的地方补上的底板点 */
export function dotsOf(f: Flat): Float32Array {
  const out: number[] = [];
  const far = 0.75 * Math.max(f.width, f.height);
  const delay = (x: number, y: number) => Math.min(1, Math.hypot(x - f.cx, y - f.cy) / far);
  for (let j = -HALF; j <= HALF; j++) {
    const lat = j * STEP;
    const c = Math.cos(lat);
    for (let i = 0; i < COLS; i++) {
      // 越靠两极一圈越短：按 cos(纬度) 隔几个留一个，球面上点才匀
      // 每行错开一点起点，免得留下的点在同一条经线上排成一道缝
      const ph = (j * 0.618034) % 1;
      const keep = Math.floor(i * c + ph) !== Math.floor((i - 1) * c + ph) ? 1 : 0;
      let k = (((i - f.col) % COLS) + COLS) % COLS;
      if (k >= COLS / 2) k -= COLS;
      const x = f.x + k * f.step;
      const y = f.y - (j - f.row) * f.step;
      out.push(i * STEP, lat, x, y, keep, delay(x, y));
    }
  }
  // 内核（RAW），aKeep 分种类：2 核、3 陀螺环、4 地幔、5 连线（经度位放第几块组织、纬度位放走到哪）。
  // 摊平时都缩回中心淡掉
  pushCore(out, f.cx, f.cy, 1);
  for (let i = 0; i < MANTLE_DOTS; i++) out.push(...fib(MANTLE_DOTS, i), f.cx, f.cy, 4, 0);
  for (let l = 0; l < MAX_LANDS; l++) for (let i = 0; i < SPOKE_DOTS; i++) out.push(l, (i + 0.5) / SPOKE_DOTS, f.cx, f.cy, 5, 0);
  if (f.fill && f.step > 2) {
    const k0 = Math.floor(-f.x / f.step) - 1;
    const k1 = Math.ceil((f.width - f.x) / f.step) + 1;
    const r0 = Math.floor(-f.y / f.step) - 1;
    const r1 = Math.ceil((f.height - f.y) / f.step) + 1;
    for (let r = r0; r <= r1; r++) {
      const j = f.row - r;
      for (let k = k0; k <= k1; k++) {
        if (k >= -COLS / 2 && k < COLS / 2 && j >= -HALF && j <= HALF) continue;
        const x = f.x + k * f.step;
        const y = f.y + r * f.step;
        out.push(0, 0, x, y, -1, delay(x, y));
      }
    }
  }
  return new Float32Array(out);
}

const shared = `
uniform float uT;
uniform vec3 uWork, uWait, uErr, uIdle;
vec3 toneColor(float k) {
  return k < 0.5 ? uIdle : k < 1.5 ? uWork : k < 2.5 ? uWait : uErr;
}
// 干活的灯微微闪；等你的慢慢呼吸；空闲的不动
float pulse(float k, float i) {
  if (k > 0.5 && k < 1.5) return 0.8 + 0.2 * sin(uT * 7.0 + i * 3.1) * sin(uT * 2.3 + i);
  if (k > 1.5) return 0.55 + 0.45 * (0.5 + 0.5 * sin(uT * 2.2 + i));
  return 1.0;
}`;

/** 全屏一层：只画卫星（临时 Worker），一颗实心的点，不带光晕（老板 2026-12-06：不要光晕，纯靠全息点阵）。摊平时淡掉 */
export const fragment = `#version 300 es
precision highp float;
uniform vec2 uSize;      // 画布，CSS px
uniform vec2 uScale;
uniform float uRound;    // 球的样子还剩多少（摊平时到 0）
uniform vec4 uSat[${MAX_SATS}];      // 屏幕 xy、是否被星球挡住、色调
uniform int uSats;
out vec4 o;
${shared}

void main() {
  vec2 p = vec2(gl_FragCoord.x / uScale.x, uSize.y - gl_FragCoord.y / uScale.y);
  float px = 1.0 / uScale.x;
  vec3 col = vec3(0.0);
  float a = 0.0;
  for (int i = 0; i < ${MAX_SATS}; i++) {
    if (i >= uSats) break;
    vec4 S = uSat[i];
    float d = length(p - S.xy);
    float k = (1.0 - smoothstep(2.0 - px, 2.0 + px, d)) * mix(0.35, 1.0, S.z) * pulse(S.w, float(i) + 20.0);
    col += toneColor(S.w) * k;
    a += k;
  }
  a = min(a, 1.0);
  o = vec4(min(col, vec3(a)), a) * uRound;
}`;

/** 点：在球面上和摊平后的位置之间插值；样子也从“星球上的点”过渡到“架构底板的点” */
export const dotVertex = `#version 300 es
precision highp float;
in vec2 aLL;
in vec2 aFlat;
in float aKeep;
in float aDelay;
uniform vec2 uSize;
uniform float uDpr;
uniform vec3 uBall;
uniform mat3 uView;      // 视图 → 星球（GL 里存的是转置）；q * uView 是星球 → 视图
uniform float uHover, uIn, uFlat, uFloor;
uniform float uLit;      // 扫描显影：一道扫描线从上往下扫，扫过的大陆、岗位亮起来（1 = 都亮）
// 启动动画（星球视图传中性值：gather 1、persp 0、wave -1、fly 0、drift 0、lift 0）
uniform float uGather, uGatherPrev;  // 汇聚：点从远处那团云里旋进来，落到球面上（1 = 都落定）；Prev 是一小会儿之前的值，用来拉出拖尾
uniform float uFly, uFlyPrev;        // 散开：镜头往前穿过星球，点炸开、从身边掠过（0 没动）
uniform float uDrift, uDriftPrev;    // 开场：整团云从远处朝镜头涌来（< 0 还在远处）
uniform float uArrive, uArrivePrev;  // 接场：星球页的星球从正前方远处迎面冲过来（0 还在远处、1 到位）
uniform float uPersp;                // 镜头离球心多远（球半径算 1）；0 = 正投影
uniform float uWave;                 // 落定后过了几秒，冲击波从正面一圈圈扫过球面；< 0 没有
uniform float uScatter, uSwirl, uLift; // 云有多大、旋几圈、大陆显影时浮起多高
uniform vec4 uCore;      // 内核（RAW）：色调、指到没有（1 指到）、有没有内核、呼吸（0 平、1 吸满；只有侧栏 R.A.W 的图标传）
// 核和陀螺环是开场到星球页的锚（老板 2026-12-07：“以 raw 核心为锚点，不能让他硬切，可以移动”）：
// 不跟着球壳汇聚、炸开、迎上来，只按 uCoreBall 画（正投影）；交接时两张画布按同一个位置、大小、时钟画，看不出切换
uniform vec3 uCoreBall;  // 内核画在哪：中心（CSS px）和按多大的球算尺寸；平时就是 uBall
uniform float uCoreOn;   // 核和陀螺环亮了多少（开场里一开始就点火）
uniform float uCoreTint; // 核染上他的状态色多少（开场里扫描线扫过球心才染）
uniform float uDotScale; // 点的大小倍数（侧栏的小图标点小一点）；平时 1
uniform vec3 uSun;
uniform vec4 uLand[${MAX_LANDS}];
uniform vec2 uLandFlow[${MAX_LANDS}]; // 这块组织有没有人在干活、有没有人等你：连线上的光往外走 / 往里走
uniform int uLands;
uniform vec4 uLight[${MAX_LIGHTS}];
uniform int uLights;
uniform vec3 uGround, uInk;
out vec4 vC;
out float vR;
out float vSize;
out vec3 vStreak;
${shared}

float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float fbm(vec3 p) {
  float v = 0.0, a = 0.5;
  for (int k = 0; k < 4; k++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= 0.5; }
  return v;
}

// —— 启动动画 ——
// 远处那团云里的位置（视图空间，球半径算 1，镜头在 z = uPersp 往 -z 看）：撒满整个画面，近大远小
vec3 cloud(vec4 h, float drift) {
  float z = mix(-13.0, uPersp - 0.8, pow(h.x, 0.8)) * uScatter;
  float spread = 3.8 * uScatter * max(uPersp - z, 0.5) / max(uPersp, 1.0);
  float a = h.z * 6.28318;
  return vec3(vec2(cos(a), sin(a)) * spread * sqrt(h.y), z + drift);
}
// 落到球面上的进度：起飞有先有后，但差不多同一刻落定（落定那一下才有冲击感）；越近越快
float landed(vec4 h, float gather) {
  float st = h.w * 0.45, en = 0.9 + h.y * 0.1;
  float x = clamp((gather - st) / (en - st), 0.0, 1.0);
  return x * x;
}
// 一颗点此刻在哪：从云里旋着收进球面；散开时整颗星球炸开，镜头往前冲；接场时整颗星球从远处一团散点迎上来、收拢
vec3 placed(vec3 P, vec4 h, float gather, float fly, float drift, float arrive) {
  float g = landed(h, gather);
  vec3 m = mix(cloud(h, drift), P, g);
  float w = uSwirl * (1.0 - g) * (1.0 - g);
  float cw = cos(w), sw = sin(w);
  m.xy = vec2(cw * m.x - sw * m.y, sw * m.x + cw * m.y);
  m *= 1.0 + fly * fly * 3.0 * (0.3 + h.z);
  m.z += fly * (uPersp + 1.5);
  float far = 1.0 - arrive;
  m *= 1.0 + far * 1.5 * (0.3 + h.z);
  m.z -= far * 60.0;
  return m;
}
// 投影到屏幕：xy 是 CSS px，z 是近大远小的倍数（球心那么远是 1；≤ 0 在镜头后面）
vec3 project(vec3 P) {
  float k = 1.0;
  if (uPersp > 0.0) {
    float dz = uPersp - P.z;
    k = dz > 0.15 ? uPersp / dz : -1.0;
  }
  return vec3(uBall.xy + vec2(P.x, -P.y) * uBall.z * max(k, 0.0), k);
}

void main() {
  // 摊开：中间的点先走，外圈的跟上
  float f = clamp(uFlat * 1.6 - aDelay * 0.6, 0.0, 1.0);
  f = f * f * (3.0 - 2.0 * f);

  vec3 q = vec3(cos(aLL.y) * sin(aLL.x), sin(aLL.y), cos(aLL.y) * cos(aLL.x));
  vec3 v = q * uView;
  vec4 h = vec4(hash(q * 17.3), hash(q * 31.7 + 1.3), hash(q * 7.1 + 5.2), hash(q * 53.9 + 2.7));

  // 扫描显影：扫描线 s 从上往下，dy > 0 是已经扫过的
  float s = 1.3 - 3.2 * uLit;
  float dy = v.y - s;
  float shown = smoothstep(0.0, 0.12, dy);

  float a, r;
  vec3 c, P;
  bool core = aKeep > 1.5;
  bool anchor = core && aKeep < 3.5;
  if (core) {
    // 内核（RAW）：核、三道陀螺环、地幔、到各组织的连线。核和环一点火就在（锚）；地幔和连线等扫描线扫过球心才亮，连线从核往外射到各块组织
    float on = smoothstep(0.0, 0.12, -s) * uCore.z;
    float hov = 1.0 + 0.4 * uCore.y;
    vec3 tone = mix(uInk, uCore.x < 0.5 ? uInk : mix(toneColor(uCore.x), vec3(1.0), 0.1), uCoreTint);
    // 点火：核从一点胀开，环从里往外撑开；球壳落定那一下核一闪
    float ig = uCoreOn;
    float swell = mix(0.25, 1.0, ig * ig * (3.0 - 2.0 * ig));
    float flash = uWave >= 0.0 ? exp(-uWave * 5.0) : 0.0;
    if (aKeep < 2.5) {
      // 核：一小团很密的点，自己转（在视图里转，不跟着球壳的朝向：交接时两边一模一样），按他的状态上色、呼吸
      float sp = -uT * 0.8;
      vec3 cv = vec3(cos(sp) * q.x + sin(sp) * q.z, q.y, cos(sp) * q.z - sin(sp) * q.x);
      cv = vec3(cv.x, cos(${TILT.toFixed(2)}) * cv.y - sin(${TILT.toFixed(2)}) * cv.z, sin(${TILT.toFixed(2)}) * cv.y + cos(${TILT.toFixed(2)}) * cv.z);
      float cf = smoothstep(-0.4, 0.5, cv.z);
      // 呼吸：吸气时核胀大、点变大变亮
      float br = uCore.w;
      a = min(1.0, mix(0.5, 1.0, cf) * mix(1.0, pulse(uCore.x, 7.0), uCoreTint) * hov * (1.0 + flash) * (1.0 + 0.35 * br)) * ig;
      r = (mix(0.75, 1.05, cf) + 0.2 * uCore.y + 0.9 * flash) * (1.0 + 0.25 * br);
      c = mix(tone, uInk, 0.6 * flash);
      P = cv * ${NUC.toFixed(3)} * swell * (1.0 + 0.5 * flash) * (1.0 + 0.32 * br);
    } else if (aKeep < 3.5) {
      // 陀螺环：三道点环交叉套着核（翻转轴转开 60° 一道，像原子的符号）。整道环绕自己的一条直径翻转，三道速度不同、相邻反着翻，
      // 一会儿正对着是一个圆、一会儿侧过去成一条线，像陀螺仪（老板 2026-12-07：“不要只是光在轨道里转，而是把整个轨道进行旋转”）；
      // 整组再慢慢进动。点钉在环上不流。前半圈亮、后半圈暗。侧栏 R.A.W 入口的图标（CoreMark.tsx）用同一套算法，呼吸时环跟着微微撑开
      float k = aLL.y;
      float dir = mod(k, 2.0) < 0.5 ? 1.0 : -1.0;
      vec3 p = vec3(cos(aLL.x), sin(aLL.x), 0.0) * (${RINGS[0].toFixed(3)} + ${(RINGS[1] - RINGS[0]).toFixed(3)} * k) * mix(0.35, 1.0, swell) * (1.0 + 0.25 * flash) * (1.0 + 0.08 * uCore.w);
      // 时钟在 1.6 秒（CoreMark 静止时停的姿势）时三道都斜 1.2，正好是原子符号的样子
      float tx = 1.2 + (uT - 1.6) * (0.8 + 0.2 * k) * dir, tz = k * 1.047 + uT * 0.25;
      p = vec3(p.x, cos(tx) * p.y - sin(tx) * p.z, sin(tx) * p.y + cos(tx) * p.z);
      p = vec3(cos(tz) * p.x - sin(tz) * p.y, sin(tz) * p.x + cos(tz) * p.y, p.z);
      float cf = smoothstep(-0.13, 0.13, p.z);
      a = min(1.0, mix(0.12, 0.7, cf) * hov * (1.0 + 1.5 * flash) * (1.0 + 0.3 * uCore.w)) * ig * smoothstep(0.15 * k, 0.15 * k + 0.5, ig);
      r = mix(0.55, 0.85, cf);
      c = mix(uInk, tone, 0.35);
      P = p;
    } else if (aKeep < 4.5) {
      // 地幔：星球里面很淡的一层，和外壳反着慢转；转起来两层错开，看得出核在里面
      float sp = uT * 0.1;
      vec3 cv = vec3(cos(sp) * q.x + sin(sp) * q.z, q.y, cos(sp) * q.z - sin(sp) * q.x) * uView;
      a = mix(0.04, 0.16, smoothstep(-0.3, 0.5, cv.z)) * on;
      r = 0.7;
      c = uGround;
      P = cv * ${MANTLE.toFixed(2)};
    } else {
      // 连线：核到每块组织一条点线（立体的，背面的淡）；运行中的组织有光从核往外走（派活），有人等你的光往核里走
      int li = min(int(aLL.x + 0.5), ${MAX_LANDS - 1});
      float u = aLL.y;
      vec4 L = uLand[li];
      vec2 fl = uLandFlow[li];
      vec3 cv = (L.xyz * mix(${(NUC * 1.5).toFixed(3)}, 0.97, u)) * uView;
      float grow = clamp((-s - 0.12) / 0.5, 0.0, 1.0);
      float po = fl.x > 0.5 ? exp(-pow((u - fract(uT * 0.45 + float(li) * 0.37)) / 0.05, 2.0)) : 0.0;
      float pin = fl.y > 0.5 ? exp(-pow((u - 1.0 + fract(uT * 0.35 + float(li) * 0.53)) / 0.05, 2.0)) : 0.0;
      float lit = max(po, pin) + (grow < 1.0 ? exp(-pow((u - grow) / 0.04, 2.0)) : 0.0);
      a = (0.34 + 0.66 * min(1.0, lit)) * mix(0.35, 1.0, smoothstep(-0.8, 0.8, cv.z)) * step(u, grow) * (float(li) < float(uLands) ? 1.0 : 0.0) * on;
      r = 0.8 + 0.6 * min(1.0, lit);
      c = mix(uGround, pin > po ? toneColor(2.0) : po > 0.0 ? toneColor(1.0) : uInk, min(1.0, lit * 1.5));
      P = cv;
    }
  } else {
    // 球面上的样子：大陆上的点亮、海上的点很淡；背面的点透过来，更淡更小
    float land = 0.0, hover = 0.0;
    for (int i = 0; i < ${MAX_LANDS}; i++) {
      if (i >= uLands) break;
      vec4 L = uLand[i];
      float d = acos(clamp(dot(q, L.xyz), -1.0, 1.0));
      if (d > L.w * 1.3) continue;
      float edge = L.w * (0.8 + 0.55 * (fbm(q * 3.0 + float(i) * 7.3) - 0.5));
      float m = step(d, edge);
      land = max(land, m);
      if (float(i) == uHover) hover = max(hover, m);
    }
    land *= shown;
    hover *= shown;
    float front = smoothstep(-0.15, 0.2, v.z);
    float day = smoothstep(-0.3, 0.5, dot(v, uSun));
    a = mix(mix(0.12, 0.34, front), mix(0.32, 0.95, front) * mix(0.75, 1.0, day), land) * (1.0 + 0.35 * hover);
    r = mix(mix(0.95, 1.25, front), mix(1.15, 1.7, front), land);
    c = uGround;

    // 灯（岗位）附近的点染成灯的颜色、亮起来、大一点；扫描线过去一点才亮（等你的再晚一点），亮的那一下鼓一鼓
    for (int i = 0; i < ${MAX_LIGHTS}; i++) {
      if (i >= uLights) break;
      vec4 L = uLight[i];
      float strong = L.w < 0.5 ? 0.45 : 1.0;
      float late = L.w > 1.5 && L.w < 2.5 ? 0.25 : 0.0;
      float near = exp(-pow(acos(clamp(dot(q, L.xyz), -1.0, 1.0)) / 0.045, 2.0)) * strong * pulse(L.w, float(i)) * smoothstep(0.12, 0.3, dy - late);
      c = mix(c, mix(toneColor(L.w), vec3(1.0), 0.15), min(1.0, near * 1.4));
      a = mix(a, mix(0.5, 1.0, front), near);
      r += near * 0.8 * (1.0 + 1.6 * exp(-pow((dy - late - 0.4) / 0.15, 2.0)));
    }
    // 内核在球心：正面挡在内核前面的那片球壳越往中间越淡，像一扇往里看的窗
    a *= 1.0 - 0.8 * uCoreOn * front * (1.0 - smoothstep(${(CORE * 0.7).toFixed(3)}, ${(CORE * 2.4).toFixed(3)}, length(v.xy)));
    // 全息：一道很淡的扫描带从上往下慢慢扫过，经过的点亮一点
    float scan = exp(-pow((v.y - (1.2 - mod(uT * 0.18, 2.4))) / 0.07, 2.0));
    a = min(1.0, a * (1.0 + 0.9 * scan));
    // 显影的那道扫描线：很亮、很窄
    float band = exp(-pow(dy / 0.035, 2.0));
    a += (1.0 - a) * 0.75 * band * mix(0.35, 1.0, front);
    r += 0.7 * band;
    c = mix(c, uInk, 0.6 * band);
    // 冲击波：落定那一刻整颗星球一闪，然后一道窄环从正面中心扫到背面（后面跟一道弱一点的余波），经过的点鼓起来、发白
    float bump = 0.0, flash = 0.0;
    if (uWave >= 0.0) {
      float ang = acos(clamp(v.z, -1.0, 1.0));
      bump = exp(-pow((ang - uWave * 2.3) / 0.1, 2.0)) * exp(-uWave * 1.2) + 0.45 * exp(-pow((ang - (uWave - 0.18) * 2.3) / 0.08, 2.0)) * step(0.18, uWave) * exp(-uWave * 1.6);
      flash = exp(-uWave * 9.0);
    }
    a += (1.0 - a) * min(1.0, bump + 0.6 * flash);
    r += 1.6 * bump + 0.5 * flash;
    c = mix(c, uInk, min(1.0, 0.8 * bump + 0.5 * flash));
    // 大陆显影时浮起来：扫描线刚过的那一溜冒得最高，再落回去
    float lift = uLift * land * (1.0 + 1.4 * exp(-pow((dy - 0.22) / 0.14, 2.0)));
    P = v * (1.0 + lift + 0.16 * bump);
  }

  // 还在飞的点：白一点、亮一点、闪（锚不飞）
  float g = anchor ? 1.0 : landed(h, uGather);
  a = mix(mix(0.25, 0.85, h.x) * (0.7 + 0.3 * sin(uT * 2.3 + h.z * 40.0)), a, g);
  r = mix(1.0, r, g);
  c = mix(mix(uGround, uInk, 0.5), c, g);
  a *= (core ? 1.0 : max(aKeep, 0.0)) * uIn;

  // 锚（核和陀螺环）只按 uCoreBall 正投影，不汇聚、不炸开、不迎上来、不拉尾巴
  vec3 cur = anchor ? vec3(uCoreBall.xy + vec2(P.x, -P.y) * uCoreBall.z, 1.0) : project(placed(P, h, uGather, uFly, uDrift, uArrive));
  vec3 prev = anchor ? cur : project(placed(P, h, uGatherPrev, uFlyPrev, uDriftPrev, uArrivePrev));
  float k = cur.z;
  if (k <= 0.0) a = 0.0;
  // 贴着镜头的：像焦外的点，又大又淡；远处的淡
  a *= 1.0 - 0.85 * smoothstep(1.8, 5.0, k);
  r *= clamp(k, 0.4, 3.2);

  // 平铺：和架构底板的点一模一样
  bool fill = aKeep < -0.5;
  vec2 pos = fill ? aFlat : mix(cur.xy, aFlat, f);
  vC = vec4(mix(c, uInk, f), core ? a * (1.0 - f) : mix(a, uFloor, f));
  vR = (core ? r : mix(r, 1.25, f)) * uDotScale;
  // 拖尾：从上一小会儿的位置拉到现在（设备像素）；点精灵的中心挪到拖尾中间
  vec2 tail = (prev.xy - cur.xy) * uDpr;
  float len = prev.z > 0.0 && k > 0.0 && !fill ? min(length(tail), 34.0 * uDpr) * (1.0 - f) : 0.0;
  if (len < 0.5) len = 0.0;
  vec2 dir = len > 0.0 ? normalize(tail) : vec2(0.0);
  vStreak = vec3(dir, len);
  // 接场时星球整颗迎面冲来，拖尾挤成一团：按运动模糊的道理，拖得越长越淡
  if (uArrive < 1.0) vC.a /= 1.0 + len / (16.0 * uDpr);
  vSize = (vR + 1.0) * 2.0 * uDpr + len;
  if (vC.a < 0.003) {
    gl_PointSize = 0.0;
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  pos += dir * len * 0.5 / uDpr;
  gl_PointSize = vSize;
  gl_Position = vec4(pos.x / uSize.x * 2.0 - 1.0, 1.0 - pos.y / uSize.y * 2.0, 0.0, 1.0);
}`;

export const dotFragment = `#version 300 es
precision highp float;
in vec4 vC;
in float vR;
in float vSize;
in vec3 vStreak;
uniform float uDpr;
out vec4 o;
void main() {
  // 一颗圆点；有拖尾时是一根头亮尾淡的短线（头在拖尾的一端）
  vec2 p = (gl_PointCoord - 0.5) * vSize;
  float len = vStreak.z;
  vec2 head = -vStreak.xy * len * 0.5;
  float s = clamp(dot(p - head, vStreak.xy), 0.0, len);
  float d = length(p - head - vStreak.xy * s);
  float cov = 1.0 - smoothstep((vR - 0.4) * uDpr, (vR + 0.4) * uDpr, d);
  float a = vC.a * cov * (1.0 - 0.8 * s / max(len, 1.0));
  o = vec4(vC.rgb * a, a);
}`;

