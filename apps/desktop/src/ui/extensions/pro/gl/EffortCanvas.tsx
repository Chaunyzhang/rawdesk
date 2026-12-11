import { useEffect, useRef } from 'react';
import { start, stop, type Tick } from '../core/loop.js';
import { K, sp, step, substeps } from '../core/spring.js';
import { GlSurface } from '../core/surface.js';
import { onReducedMotionChange, reducedMotion } from '../theme/motion.js';
import { color, type Rgba } from '../theme/tokens.js';
import styles from './fx.module.css';

/**
 * 思考强度滑钮的 WebGL 画法：发光的填充 + 光纤（老板 2026-12-07：“我要有炫酷特效能匹配思考强度那种”“不要光环那套”“轨道……做成槽”；
 * 光纤、声纹、点阵三款并排看过后选了光纤，又说“更炫有点”“还不够炫”“人家的就不僵硬……很饱满”“源头……要符合槽的形状”“收尾不要和起来”“主题色跟着改吗”）。
 *   槽：32 高的胶囊凹槽，和下拉同宽同高同底色（--p-seg-track）；顶边一圈内阴影压出深度，底边一道细亮边；每档一个 3.5 的点（槽里灰，填充里白）。
 *   填充：贴齐槽（32 高），从槽左头到滑块把选中的那段整个填满，右端圆头和滑块同心（滑块嵌在里面，四周 2），槽的内阴影和底边亮边也压在它上面；
 *     第一档（默认）时淡掉。像一根发光的导光管：颜色完全跟主题色，
 *     跟着强度从低档色走到最浓的那档（深色主题 --p-v3 → --p-v2，浅色主题 --p-v2 → --p-v1；深色的 v1 太浅、白滑块会看不见）；左边深、越近滑块越亮，上亮下暗；里面两层柔光往滑块流。
 *   光纤在填充里平行铺过去，一直平行着插进滑块的圆边（不收拢）：源头顺着填充左头的圆弧排开（和它同心、往里 4px），终点是每根纤的高度碰到滑块圆边的地方。
 *     纤本身不画（老板 2026-12-07：“光线太实了，线好像一直在并不是拖尾感”），光走到哪才看得见哪：一颗颗流星，光头是圆的白热亮点，
 *     后面拖一段有限长的尾巴，越往后越细越淡、平滑地淡到没有；尾巴最长到两束之间距离的七成，两束之间总留一段暗的；每一束的长短、亮度略有出入。
 *     光头外一团顺着纤拉长的辉光，尾巴外贴一层很窄的光鞘、跟着尾巴一起淡掉。
 *   强度就是热度（滑块在第一档到最后一档之间的位置）：中间一根纤总在，过 0.12 亮起上下两根，过 0.45 再亮最外两根；
 *     光越来越快（40 → 380 px/s）、越来越密（每根 1.4s → 0.24s 一束），低档偶尔漏一束；尾巴变长（14 → 64px）、光头变大、辉光变宽变亮，里面的柔光更亮更急。
 *   滑块：28 的白圆钮嵌在槽里（四周 2），上亮下暗、接触阴影（只在槽里）、一圈细暗边；按住往下压一点。
 *     光到滑块时左沿亮一下、那根纤插进去的地方闪一个亮点（滑块本身不胀）；光进来的左半边被填充的颜色照亮；热度越高常亮得越多。
 *     高档（过 0.45 起渐强）每一束撞进来都从插进去的地方往左后方溅三颗火花，越飞越慢，0.42 秒灭。
 *   拖动按档吸附（ui/Slider 把手指位置换成最近一档）：滑块被弹簧拉到那一档，快、不过冲、不晃（K.snap，老板 2026-12-07：“太弹了”）；松手、点、键盘走档也一样；
 *     换档（松手、键盘、拖着跳一档）时所有亮着的纤同时打一束快光（420 px/s），到滑块时左沿闪一下、每根溅五颗火花。
 * 辉光都不出槽。看得见就一直流（老板 2026-12-08：“这个动画老是停……我都开着呢也不算可以节省的场景”）：滑钮在屏幕上（IntersectionObserver）、窗口没藏起来就流，
 *   滚出视野、窗口最小化或藏到后面、菜单或弹窗关了才停（停时 1.2 秒慢慢停住，定格的那一帧照样看得出强度；loop.ts 不空转）。第一档（默认）填充是空的、没有光可流，不跑帧。
 * 换主题色、深浅立刻跟着换。减少动态：不流动、不打光，直接到位。没有 WebGL2 时宿主保持 CSS 画法（ui/Slider.tsx）。
 */

/** 画布比宿主左右各多出多少（CSS px）：滑块的阴影不被裁 */
const OUT = 6;
/** 滑块半径；第一档、最后一档的中心离两头 EDGE（槽内边 2 + 半径，和 ui/Slider.tsx 一致） */
const KNOB = 14;
const EDGE = 16;
/** 流动停下来要多久（秒）；换档那束快光走完要多久 */
const EASE_OUT = 1.2;
const BURST = 1.6;

const fragment = `#version 300 es
precision highp float;
uniform vec2 uSize;     // 画布，CSS px
uniform vec2 uScale;    // 像素 / CSS px
uniform vec4 uGroove;   // 槽左右两端 x、中线 y、半高
uniform vec2 uTravel;   // 第一档、最后一档的中心 x
uniform float uStops;   // 档数
uniform vec3 uKnob;     // 滑块中心 xy、半径（按住时略小）
uniform float uE;       // 强度 0…1
uniform float uT;       // 时间（只在活跃时走）
uniform float uBurst;   // 换档后过了几秒（没换过是大数）
uniform vec4 uTrackC, uKnobC, uMute;
uniform vec4 uLit;      // 低档的填充：主题色（深色主题用深一档 --p-v3，浅色主题 --p-v2）
uniform vec4 uHi;       // 高档的填充：主题色最浓的那档（深色主题 --p-v2，浅色主题 --p-v1）
uniform vec3 uDepth;    // 槽顶内阴影、槽底亮边、滑块阴影的浓度
uniform float uGlow;    // 辉光的浓度
out vec4 o;

const float BURST_V = 420.0;
const float SPARK_LIFE = 0.42;

float box(vec2 p, vec2 c, vec2 h) {
  float r = min(h.x, h.y);
  vec2 q = abs(p - c) - h + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
vec4 pm(vec4 c) { return vec4(c.rgb * c.a, c.a); }
vec4 over(vec4 top, vec4 bottom) { return top + bottom * (1.0 - top.a); }
float cover(float d, float aa) { return clamp(0.5 - d / aa, 0.0, 1.0); }
float hash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
float hash2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(float x) {
  float i = floor(x), f = fract(x);
  return mix(hash(i), hash(i + 1.0), f * f * (3.0 - 2.0 * f));
}
float noise2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2(i), hash2(i + vec2(1.0, 0.0)), f.x), mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { return noise2(p) * 0.6 + noise2(p * 2.1 + 3.7) * 0.3 + noise2(p * 4.3 + 9.1) * 0.1; }

// 一根纤上 x 处：上一束光的头过去了多久、下一束光的头还要多久到（秒）、上一束是第几束；那一束没发就是大数
vec3 pulse(float x, float xs, float v, float P, float ph, float keep, float lane) {
  float u = uT - ph - (x - xs) / v;
  float k = floor(u / P);
  float d = u - k * P;
  return vec3(hash2(vec2(k, lane)) < keep ? d : 99.0, hash2(vec2(k + 1.0, lane)) < keep ? P - d : 99.0, k);
}

// 光撞进滑块溅出的一颗火花：从入口往左后方、上下散开，越飞越慢，SPARK_LIFE 秒灭
float spark(vec2 p, vec2 at, float age, float seed, float aa) {
  if (age < 0.0 || age > SPARK_LIFE) return 0.0;
  float a = 3.14159 + (hash(seed) - 0.5) * 2.5;
  float s = mix(45.0, 150.0, hash(seed + 1.7));
  float travel = s * age * (1.0 - 0.5 * age / SPARK_LIFE);
  vec2 q = at + vec2(cos(a), sin(a)) * travel;
  float life = 1.0 - age / SPARK_LIFE;
  return cover(length(p - q) - mix(0.45, 0.95, life), aa) * life * life;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x / uScale.x, uSize.y - gl_FragCoord.y / uScale.y);
  float aa = 1.0 / uScale.x;
  float e = clamp(uE, 0.0, 1.0);
  float heat = smoothstep(0.3, 1.0, e);
  float x0 = uGroove.x, x1 = uGroove.y, cy = uGroove.z, gh = uGroove.w;
  float kx = uKnob.x, kr0 = uKnob.z;
  float entry = kx - kr0 + 1.0;

  // 槽：底色 + 顶边内阴影（往里 2px 左右淡掉）+ 底边一道细亮边
  float dg = box(p, vec2((x0 + x1) * 0.5, cy), vec2((x1 - x0) * 0.5, gh));
  float groove = cover(dg, aa);
  float inside = max(-dg, 0.0);
  float up = clamp((cy - p.y) / gh, -1.0, 1.0);
  vec4 c = pm(uTrackC);
  c = over(vec4(0.0, 0.0, 0.0, uDepth.x * exp(-inside / 2.2) * smoothstep(-0.3, 0.9, up)), c);
  c = over(vec4(vec3(uDepth.y), uDepth.y) * exp(-inside / 0.9) * smoothstep(0.3, -0.9, up), c);
  c *= groove;

  // 刻度：每档一个点（槽里灰点；被填充盖住的那几个在下面画成白点）
  float n = max(uStops - 1.0, 1.0);
  float gap = (uTravel.y - uTravel.x) / n;
  vec2 dc = vec2(uTravel.x + clamp(floor((p.x - uTravel.x) / gap + 0.5), 0.0, n) * gap, cy);
  float dotA = cover(length(p - dc) - 1.75, aa);
  c = over(pm(uMute) * dotA * groove, c);

  // 填充：贴齐槽（32 高，和下拉一样高），从槽左头到滑块，右端的圆头和滑块同心（滑块嵌在填充的圆头里，四周 2），把选中的那段整个填满；
  // 在第一档（默认）时淡掉，不在滑块外留一圈颜色。
  // 颜色完全跟主题色：跟着强度从低档色走到最浓的那档（深色主题 v3 → v2，浅色主题 v2 → v1；深色的 v1 太浅、白滑块会看不见）；左边深、越近滑块越亮；上亮下暗；里面的光往滑块流
  float fl = x0;
  float fr = kx + gh;
  float df = box(p, vec2((fl + fr) * 0.5, cy), vec2(max((fr - fl) * 0.5, gh), gh));
  float fill = cover(df, aa) * smoothstep(0.0, 0.06, e);
  vec3 base = mix(uLit.rgb, uHi.rgb, smoothstep(0.0, 1.0, e));
  vec3 light = mix(base, vec3(1.0), 0.7);
  float g = clamp((p.x - fl) / max(entry - fl, 1.0), 0.0, 1.0);
  float fy = clamp((p.y - cy) / gh, -1.0, 1.0);
  vec3 body = mix(base * 0.58, base * 0.92, pow(g, 0.85));
  body *= mix(1.06, 0.88, fy * 0.5 + 0.5);
  float sp = mix(0.5, 3.6, e);
  float f1 = fbm(vec2(p.x * 0.045 - uT * sp, p.y * 0.17 + uT * 0.2));
  float f2 = fbm(vec2(p.x * 0.12 - uT * sp * 1.6 + 7.0, p.y * 0.32 - uT * 0.3));
  float inner = smoothstep(0.42, 0.9, f1) * 0.55 + smoothstep(0.55, 0.95, f2) * 0.35;
  body = mix(body, vec3(1.0), inner * mix(0.14, 0.38, e) * mix(0.45, 1.0, g));
  vec4 f4 = vec4(body, 1.0);
  f4 = over(vec4(0.42) * dotA, f4);

  // 光纤：在填充里平行铺过去，一直平行着插进滑块的圆边（不收拢）；源头顺着填充左端的圆弧排开（和它同心、往里 4px），不是一条竖线
  float v = mix(40.0, 380.0, e);
  float P = mix(1.4, 0.24, e);
  float keep = mix(0.8, 1.0, smoothstep(0.0, 0.5, e));
  float sparkOn = smoothstep(0.45, 0.85, e);
  float arrive = 0.0;
  float sparks = 0.0;
  float glints = 0.0;
  for (int j = 0; j < 5; j++) {
    float lane = float(j) - 2.0;
    float live = lane == 0.0 ? 1.0 : abs(lane) < 1.5 ? smoothstep(0.12, 0.35, e) : smoothstep(0.45, 0.75, e);
    if (live <= 0.0) continue;
    float off = lane * 4.5;
    float xsj = fl + gh - sqrt(max((gh - 4.0) * (gh - 4.0) - off * off, 0.0));
    // 终点：这根纤的高度碰到滑块圆边的地方（往里伸 1px，被滑块盖住）
    float xej = kx - sqrt(max(kr0 * kr0 - off * off, 0.0)) + 1.0;
    float ly = cy + off;
    float dist = abs(p.y - ly);
    float Pj = P * (1.0 + 0.23 * abs(lane) + 0.07 * lane);
    float ph = hash(lane + 5.0) * 7.0;
    float on = smoothstep(xej + 2.0, xej - 1.0, p.x) * smoothstep(xsj - 0.5, xsj + 4.0, p.x) * live;
    // 彗星（纤本身不画，光走到哪才看得见哪）：光头亮、稍粗，尾巴是有限长的一段，越往后越细越淡、平滑地淡到没有；
    // 尾巴最长到两束之间距离的七成，两束之间总留一段暗的，不会连成一根常亮的线。每一束的长短、亮度略有出入
    vec3 pl = pulse(p.x, xsj, v, Pj, ph, keep, lane);
    float bp = pl.x * v;
    float ap = pl.y * v;
    float rnd = hash2(vec2(pl.z, lane + 13.0));
    float L = min(mix(14.0, 64.0, e), 0.7 * Pj * v) * mix(0.65, 1.15, rnd);
    float s = clamp(bp / L, 0.0, 1.0);
    float trail = pow(1.0 - s, 2.6) * mix(0.55, 0.9, rnd);
    // 换档那束快光：同样的有限长尾巴
    float db = uBurst - (p.x - xsj) / BURST_V - abs(lane) * 0.02;
    float bb = db * BURST_V;
    float sbb = clamp(bb / 56.0, 0.0, 1.0);
    float btrail = db >= 0.0 ? pow(1.0 - sbb, 2.6) * 0.9 : 0.0;
    float tr = max(trail, btrail);
    float head = max(exp(-bp / 2.5) * mix(0.6, 1.0, rnd), db >= 0.0 ? exp(-bb / 2.5) : 0.0);
    // 辉光：光头外一团顺着纤拉长的光（前后都软）；尾巴外贴一层很窄的光鞘，跟着尾巴一起淡掉
    float hx = min(min(bp, ap), abs(db) * BURST_V);
    float blob = exp(-length(vec2(hx * 0.35, dist)) / mix(2.0, 4.0, heat)) * mix(0.3, 0.55, heat) * mix(0.6, 1.0, rnd);
    float sheath = (exp(-dist / 1.4) * 0.35 * tr + blob) * uGlow * on;
    f4 = over(pm(vec4(light, min(sheath, 1.0))), f4);
    // 线芯：尾巴从光头往后越来越细、边是软的；光头是一颗圆的亮点（不是平切的头）
    float width = mix(0.2, mix(0.55, 0.75, heat), 1.0 - s);
    float core = 1.0 - smoothstep(width - 0.45, width + 0.65, dist);
    f4 = over(pm(vec4(light, tr * on)) * core, f4);
    float bead = (1.0 - smoothstep(mix(0.7, 1.0, heat) - 0.5, mix(0.7, 1.0, heat) + 0.7, length(vec2(hx, dist)))) * max(mix(0.6, 1.0, rnd) * step(hx, bp + 0.01), db >= 0.0 || abs(db) * BURST_V < 2.0 ? 1.0 : 0.0);
    f4 = over(vec4(bead * on), f4);

    // 到达滑块：多亮；高档时每一束撞进来溅三颗火花，换档那束溅五颗
    vec3 pk = pulse(xej, xsj, v, Pj, ph, keep, lane);
    float dbk = uBurst - (xej - xsj) / BURST_V - abs(lane) * 0.02;
    float hit = max(exp(-pk.x / 0.3), dbk >= 0.0 ? exp(-dbk / 0.3) : 0.0) * live;
    arrive = max(arrive, hit);
    vec2 port = vec2(xej - 0.8, ly);
    glints = max(glints, hit * cover(length(p - port) - mix(1.0, 1.4, heat), aa));
    if (sparkOn * live > 0.0) {
      for (int k = 0; k < 3; k++) {
        sparks = max(sparks, spark(p, port, pk.x, pk.z * 7.13 + lane * 3.7 + float(k) * 1.31, aa) * sparkOn * live);
      }
    }
    if (dbk >= 0.0 && dbk < SPARK_LIFE) {
      for (int k = 0; k < 5; k++) {
        sparks = max(sparks, spark(p, port, dbk, 91.0 + lane * 3.7 + float(k) * 1.31, aa) * live);
      }
    }
  }
  // 滑块左边被流进来的光照亮一层
  float energy = heat * 0.3 + arrive * mix(0.3, 0.55, heat);
  float pool = exp(-max(entry - p.x, 0.0) / mix(5.0, 9.0, heat)) * exp(-abs(p.y - cy) / 10.0) * 0.6;
  f4 = over(pm(vec4(light, min(pool * energy * uGlow, 1.0))), f4);
  // 滑块压在填充上的那一圈暗一点（环境光遮蔽）：填充再亮，白滑块也分得开
  float dk0 = length(p - uKnob.xy) - kr0;
  f4.rgb *= 1.0 - 0.32 * exp(-max(dk0, 0.0) / 2.6);
  c = over(f4 * fill, c);
  // 槽的顶边内阴影、底边亮边也压在填充上：填充是嵌在槽里的，和槽同一个凹面
  c = over(vec4(0.0, 0.0, 0.0, uDepth.x * 0.8 * exp(-inside / 2.2) * smoothstep(-0.3, 0.9, up) * fill), c);
  c = over(vec4(vec3(uDepth.y), uDepth.y) * 2.0 * exp(-inside / 0.9) * smoothstep(0.3, -0.9, up) * fill, c);
  c = over(vec4(sparks) * groove, c);

  // 滑块：接触阴影（不出槽）、白圆钮（上亮下暗）、一圈细暗边；光进来的左半边被照亮
  float kr = kr0;
  float dk = length(p - uKnob.xy) - kr;
  float shade = (1.0 - smoothstep(-1.5, 4.0, length(p - uKnob.xy - vec2(0.0, 1.5)) - kr)) * uDepth.z * groove;
  c = over(vec4(0.0, 0.0, 0.0, shade), c);
  float ky = clamp((p.y - uKnob.y) / kr, -1.0, 1.0);
  vec4 kc = vec4(uKnobC.rgb * mix(1.0, 0.93, ky * 0.5 + 0.5), 1.0);
  float sideL = smoothstep(0.35, -0.95, (p.x - uKnob.x) / kr);
  kc.rgb = mix(kc.rgb, base, sideL * exp(min(dk, 0.0) / 6.0) * energy * 0.5);
  kc = over(vec4(0.0, 0.0, 0.0, cover(abs(dk + 0.5) - 0.5, aa) * 0.1), kc);
  float side = smoothstep(0.2, -0.9, (p.x - uKnob.x) / kr);
  kc = over(pm(vec4(base, cover(abs(dk + 1.0) - 0.75, aa) * side * max(arrive, heat * 0.4) * 0.9)), kc);
  c = over(kc * cover(dk, aa), c);

  // 每根纤插进滑块的地方，光到时闪一个亮点
  c = over(vec4(glints), c);
  o = c;
}`;

interface Look {
  track: Rgba;
  knob: Rgba;
  mute: Rgba;
  lit: Rgba;
  hi: Rgba;
  depth: readonly [number, number, number];
  glow: number;
}

function readLook(): Look {
  // 深浅按卡片底色的亮度判断（跟随系统时 <html> 上不一定写主题）
  const card = color('--p-card');
  const dark = 0.2126 * card[0] + 0.7152 * card[1] + 0.0722 * card[2] < 0.5;
  const mute = color('--p-ink-3');
  return {
    track: color('--p-seg-track'),
    knob: color('--p-knob'),
    mute: [mute[0], mute[1], mute[2], mute[3] * 0.45],
    lit: color(dark ? '--p-v3' : '--p-v2'),
    hi: color(dark ? '--p-v2' : '--p-v1'),
    depth: dark ? [0.42, 0.05, 0.5] : [0.1, 0.0, 0.22],
    glow: dark ? 1 : 0.8,
  };
}

/** count 档；index 是现在这档；drag 是拖着时吸附到的那一档的位置（0…1），没拖是 null */
export default function EffortCanvas({ count, index, drag }: { count: number; index: number; drag: number | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const props = useRef({ count, index, drag });
  const wake = useRef<() => void>(() => undefined);

  useEffect(() => {
    props.current = { count, index, drag };
    wake.current();
  }, [count, index, drag]);

  useEffect(() => {
    const el = canvas.current;
    const host = el?.parentElement;
    if (!el || !host) return;

    let look = readLook();
    let running = false;
    let placed = false;
    // 滑块中心（宿主坐标，CSS px）、按住程度
    const x = sp(0);
    const press = sp(0);
    // 光的时间、流动的快慢（0 停 → 1 流）、换档那束快光过了几秒；滑钮在不在屏幕上
    let time = 0;
    let pace = 0;
    let burst = BURST;
    let onScreen = false;
    const seen = () => onScreen && document.visibilityState === 'visible';
    let seenIndex = props.current.index;
    let seenStop = -1;

    const travel = () => {
      const w = surface?.hostSize.width ?? 0;
      return [EDGE, Math.max(EDGE, w - EDGE)] as const;
    };
    const goal = () => {
      const { count: n, index: i, drag: t } = props.current;
      const [a, b] = travel();
      const f = t ?? (n > 1 ? i / (n - 1) : 0);
      return a + (b - a) * Math.min(1, Math.max(0, f));
    };
    const intensity = () => {
      const [a, b] = travel();
      return b > a ? Math.min(1, Math.max(0, (x.x - a) / (b - a))) : 0;
    };

    const surface = GlSurface.create(el, host, fragment, () => {
      look = readLook();
      kick();
    });
    if (!surface) return; // 没有 WebGL2：宿主保持 CSS 画法
    el.dataset['fxOutset'] = [0, OUT, 0, OUT].join(' ');

    const paint = () =>
      surface.draw((f) => {
        const { gl, uniform: u } = f;
        const cy = f.height / 2;
        const [a, b] = travel();
        gl.uniform2f(u('uSize'), f.width, f.height);
        gl.uniform2f(u('uScale'), f.scaleX, f.scaleY);
        gl.uniform4f(u('uGroove'), OUT, OUT + f.hostWidth, cy, f.hostHeight / 2);
        gl.uniform2f(u('uTravel'), OUT + a, OUT + b);
        gl.uniform1f(u('uStops'), props.current.count);
        gl.uniform3f(u('uKnob'), OUT + x.x, cy + press.x, KNOB * (1 - 0.06 * press.x));
        gl.uniform1f(u('uE'), intensity());
        gl.uniform1f(u('uT'), time);
        gl.uniform1f(u('uBurst'), burst);
        gl.uniform4f(u('uTrackC'), ...look.track);
        gl.uniform4f(u('uKnobC'), ...look.knob);
        gl.uniform4f(u('uLit'), ...look.lit);
        gl.uniform4f(u('uHi'), ...look.hi);
        gl.uniform4f(u('uMute'), ...look.mute);
        gl.uniform3f(u('uDepth'), ...look.depth);
        gl.uniform1f(u('uGlow'), look.glow);
      });

    const tick: Tick = (dt) => {
      const still = reducedMotion();
      const { drag: t, index: i, count: n } = props.current;
      const dragging = t !== null;
      x.to = goal();
      press.to = dragging && !still ? 1 : 0;
      const moving = substeps(dt, (h) => {
        const a = step(x, h, K.snap, 0.01);
        const b = step(press, h, K.snap, 1e-3);
        return a || b;
      });
      // 换档：松手落到新的一档、键盘走一档、拖着划过一档，都打一束快光
      const near = Math.round(intensity() * (n - 1));
      if (i !== seenIndex || (dragging && near !== seenStop && seenStop >= 0)) {
        if (!still) burst = 0;
      }
      seenIndex = i;
      seenStop = near;
      burst = still ? BURST : Math.min(BURST, burst + dt);
      const active = !still && seen() && (dragging || intensity() > 0.001);
      pace = still ? 0 : active ? Math.min(1, pace + dt * 4) : Math.max(0, pace - dt / EASE_OUT);
      time += dt * pace;
      paint();
      running = moving || active || pace > 0 || burst < BURST;
      return running;
    };
    const kick = () => {
      if (!surface?.ready) return;
      if (!placed) {
        x.snap(goal());
        seenStop = Math.round(intensity() * (props.current.count - 1));
        placed = true;
      }
      if (running) return;
      running = true;
      start(tick);
    };
    wake.current = kick;

    // 看得见才流：滚进视野、窗口回到前面时接着流
    const view = new IntersectionObserver((entries) => {
      onScreen = entries.some((e) => e.isIntersecting);
      kick();
    });
    view.observe(host);
    document.addEventListener('visibilitychange', kick);
    const offReduced = onReducedMotionChange(kick);
    // 换强调色：光纤跟着换（surface 只盯主题）
    const accent = new MutationObserver(() => {
      look = readLook();
      kick();
    });
    accent.observe(document.documentElement, { attributes: true, attributeFilter: ['data-accent'] });

    return () => {
      stop(tick);
      running = false;
      wake.current = () => undefined;
      view.disconnect();
      document.removeEventListener('visibilitychange', kick);
      offReduced();
      accent.disconnect();
      surface.dispose();
    };
  }, []);

  return <canvas ref={canvas} className={styles['slider']} aria-hidden="true" />;
}
