import { useEffect, useRef } from 'react';
import { cornerExponentOf, cornerGlsl } from '../core/corner.js';
import { start, stop, type Tick } from '../core/loop.js';
import { Spring } from '../core/spring.js';
import { GlSurface } from '../core/surface.js';
import { warmSurface } from '../core/warm.js';
import { onReducedMotionChange, reducedMotion } from '../theme/motion.js';
import { color, num, px, type Rgba } from '../theme/tokens.js';
import styles from './fx.module.css';

/**
 * 输入框的玻璃 + Apple Intelligence 式光环（LIGHT 规则 2 例外二：全应用唯一允许外溢的彩色光）。两层：
 *   光：照 Siri——六团粉彩（--p-halo-1…6）沿边各自慢慢游、在 OKLab 里混，不整圈转；几团叠在一起的地方往白里走；
 *       亮度：细亮线（往白里提 --p-halo-core）+ 中等的晕 + 远而淡、会呼吸的柔光（最远 --p-halo-pad）+ 往里透的一层淡光。
 *   玻璃：同一形状盖在上面（--p-composer，盖住 --p-halo-glass 这么多），光从四周漏出来，中间透出多少只由它决定；
 *       边上一圈细线 --p-composer-rim（老板 2026-12-04 要加回来）。
 * 能量：空闲 0（画一帧就停）/ 聚焦 0.32（光很淡，慢慢转）/ Agent 干活 1（约 4 秒一圈）；发送一次 0.6 秒余辉。
 * 形状：高度跟着 DOM 走，但经过一根弹簧——长高时玻璃略带弹性地追上去，追得快时横向收窄一点（--fx-slack 给冲过头留地方）。
 * 减少动态：不转、不脉冲，能量和高度直接到位。
 */

const fragment = `#version 300 es
precision highp float;
uniform vec2 uSize;     // 画布，CSS px
uniform vec2 uScale;    // 像素 / CSS px
uniform vec4 uBox;      // 玻璃中心 xy、半宽高，CSS px
uniform float uR, uN, uT, uE, uPulse, uPad, uGlass;
uniform vec3 uHalo[6];
uniform vec3 uTint;
uniform float uCore;
uniform vec4 uRim;
out vec4 o;
${cornerGlsl}

// 混色在 OKLab 里做（感知均匀）：粉和蓝混成淡紫、不是发灰的泥色；sRGB 近似成 2.2 次方够用
vec3 lab(vec3 c) {
  c = pow(c, vec3(2.2));
  vec3 l = vec3(dot(c, vec3(0.4122, 0.5363, 0.0514)), dot(c, vec3(0.2119, 0.6807, 0.1074)), dot(c, vec3(0.0883, 0.2817, 0.6300)));
  l = pow(l, vec3(1.0 / 3.0));
  return vec3(dot(l, vec3(0.2105, 0.7936, -0.0041)), dot(l, vec3(1.9780, -2.4286, 0.4506)), dot(l, vec3(0.0259, 0.7828, -0.8087)));
}
vec3 rgb(vec3 o) {
  vec3 l = vec3(o.x + 0.3963 * o.y + 0.2158 * o.z, o.x - 0.1056 * o.y - 0.0639 * o.z, o.x - 0.0895 * o.y - 1.2915 * o.z);
  l = l * l * l;
  vec3 c = vec3(dot(l, vec3(4.0767, -3.3077, 0.2310)), dot(l, vec3(-1.2685, 2.6098, -0.3413)), dot(l, vec3(-0.0042, -0.7034, 1.7076)));
  return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
}

// 值噪声：给颜色位置一点慢慢流的扭动
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

// 边框上一点 h 在一圈周长上的位置（0…1，从左上角顺时针；长边分到的颜色多），再加一点慢慢流的扭动
float along(vec2 h, float W, float H, float t) {
  float s = abs(h.y) * W >= abs(h.x) * H
    ? (h.y < 0.0 ? h.x + W : 2.0 * W + 2.0 * H + (W - h.x))
    : (h.x > 0.0 ? 2.0 * W + (h.y + H) : 4.0 * W + 2.0 * H + (H - h.y));
  s /= 4.0 * (W + H);
  return s + 0.05 * (noise(vec2(s * 7.0, t * 0.25)) - 0.5);
}

// 一圈边上 s 处的颜色（OKLab）：六团粉彩各自游、宽窄浓淡各自变，按远近加权；sum 是总浓度，crossing 是几团叠在一起的程度
vec3 field(float s, float t, out float sum, out float crossing) {
  vec3 acc = vec3(0.0);
  float top = 0.0;
  sum = 0.0;
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float at = fi / 6.0 + 0.025 * t + 0.08 * sin(t * (0.37 + 0.13 * fi) + fi * 2.1);
    float width = 0.062 + 0.03 * sin(t * 0.29 + fi * 1.7);
    float amp = 0.8 + 0.3 * sin(t * 0.53 + fi * 2.9);
    float dist = abs(fract(s - at + 0.5) - 0.5);
    float w = amp * exp(-dist * dist / (2.0 * width * width));
    acc += w * lab(uHalo[i]);
    sum += w;
    top = max(top, w);
  }
  crossing = smoothstep(0.15, 0.85, sum - top); // 除了最浓那团，其余加起来有多少：越多越是“交叉处”
  return acc / max(sum, 1e-4);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x / uScale.x, uSize.y - gl_FragCoord.y / uScale.y);
  vec2 q = p - uBox.xy;
  float d = sdBox(q, uBox.zw, uR, uN);
  if (d > uPad) { o = vec4(0.0); return; }

  // 光（老板 2026-12-06：彩虹转圈像摇摇车；要照 Siri，自然混色、不是发色；颜色交叉最多的地方是白的；要有玻璃感）：
  //   颜色：六团粉彩沿着一圈边各自慢慢游，宽窄、浓淡也各自变；每处按离各团多远加权，在 OKLab 里混。
  //   白：几团叠在一起的地方（叠得越多）往白里走，像几束彩光交叉处发白；白点跟着色团游动、时有时无。
  //   亮度：贴边细亮线 + 中等的晕 + 远而淡、会呼吸的柔光；往里也透一层淡光，盖在玻璃下面，玻璃才有透出来的颜色。
  vec4 light = vec4(0.0);
  float e = uE + uPulse * 0.6;
  float inner = max(-d, 0.0);
  if (e > 0.002) {
    float t = uT;
    float W = uBox.z, H = uBox.w;

    // 边上的光：从中心朝这点打一条射线，取它碰到边框那点的颜色（里外连续）
    vec2 h = q * min(W / max(abs(q.x), 1e-3), H / max(abs(q.y), 1e-3));
    float s = along(h, W, H, t);
    float sum, crossing;
    vec3 ink = rgb(field(s, t, sum, crossing));
    float level = 0.45 + 0.55 * clamp(sum, 0.0, 1.4); // 色团之间暗一点，但整圈不断
    float breath = 0.75 + 0.5 * noise(vec2(s * 5.0 + 3.0, t * 0.4));
    float outer = max(d, 0.0);
    float line = exp(-outer / 1.1) * exp(-inner / 1.4);
    float halo = exp(-outer / 4.5) * exp(-inner / 5.0);
    float bloom = exp(-outer / (13.0 * breath)) * exp(-inner / 9.0);
    float fade = smoothstep(uPad, uPad * 0.6, d);
    float edge = clamp(e * level * (0.75 * line + 0.45 * halo + 0.38 * bloom) * fade, 0.0, 1.0);
    float white = uCore * line * (0.7 + 0.3 * uPulse) + crossing * mix(0.5, 1.0, uCore) * (0.9 * line + 0.6 * halo + 0.25 * bloom);
    vec3 lit = mix(ink, vec3(1.0), clamp(white, 0.0, 0.92));

    // 玻璃里透的光：取正上（下）方那条边和正左（右）方那条边的颜色，按离两条边多远混——
    // 不按从中心出发的方向取色，免得里面出现放射状的线；也不用到边框的最近距离，免得对角线上有折痕
    vec4 wash = vec4(0.0);
    if (d < 0.0) {
      // 上、下、左、右四条边各取一色，按离那条边多远加权（中线上下两边也是渐变过去的，不会有一道线）
      float m0, m1, m2, m3, c;
      vec3 l0 = field(along(vec2(clamp(q.x, -W, W), -H), W, H, t), t, m0, c);
      vec3 l1 = field(along(vec2(clamp(q.x, -W, W), H), W, H, t), t, m1, c);
      vec3 l2 = field(along(vec2(-W, clamp(q.y, -H, H)), W, H, t), t, m2, c);
      vec3 l3 = field(along(vec2(W, clamp(q.y, -H, H)), W, H, t), t, m3, c);
      float k0 = exp(-(H + q.y) / 26.0) * m0, k1 = exp(-(H - q.y) / 26.0) * m1;
      float k2 = exp(-(W + q.x) / 40.0) * m2, k3 = exp(-(W - q.x) / 40.0) * m3;
      float kk = k0 + k1 + k2 + k3;
      vec3 tint = rgb((l0 * k0 + l1 * k1 + l2 * k2 + l3 * k3) / max(kk, 1e-4));
      float k = clamp(e * 0.6 * min(1.0, kk), 0.0, 1.0);
      wash = vec4(tint * k, k);
    }
    light = vec4(lit * edge, edge) + wash * (1.0 - edge);
  }

  // 玻璃：同一形状盖在光上
  float g = clamp(0.5 - d * uScale.x, 0.0, 1.0) * uGlass;
  vec4 col = vec4(uTint * g, g) + light * (1.0 - g);

  // 玻璃顶上一道很淡的高光：贴着上沿最亮，往下几像素就没了
  float spec = d < 0.0 ? 0.07 * exp(-inner / 4.0) * smoothstep(0.0, 1.0, -q.y / uBox.w) : 0.0;
  col = vec4(spec) + col * (1.0 - spec);

  // 细线：贴着外缘 1px
  float rim = clamp(1.0 - abs(d + 0.5) * uScale.x, 0.0, 1.0) * uRim.a;
  o = vec4(uRim.rgb * rim, rim) + col * (1.0 - rim);
}`;

interface Look {
  halo: number[];
  tint: Rgba;
  rim: Rgba;
  glass: number;
  core: number;
  pad: number;
  slack: number;
  radius: number;
  /** 输入框的角是普通圆角（不是连续圆角），按宿主实际的 corner-shape 画 */
  exponent: number;
}

const readLook = (host: Element): Look => ({
  halo: [1, 2, 3, 4, 5, 6].flatMap((i) => color(`--p-halo-${i}`).slice(0, 3)),
  tint: color('--p-composer'),
  rim: color('--p-composer-rim'),
  glass: num('--p-halo-glass', 0.85),
  core: num('--p-halo-core', 0.3),
  pad: px('--p-halo-pad'),
  slack: px('--p-halo-slack'),
  radius: parseFloat(getComputedStyle(host).borderTopLeftRadius) || px('--p-r-composer'),
  exponent: cornerExponentOf(host),
});

/** 聚焦时的能量：光很淡、慢慢转 */
const FOCUS_ENERGY = 0.32;
/** 发送余辉多长（秒） */
const PULSE_SECONDS = 0.6;

/** 空闲时先在看不见的小画布上画一帧，第一次进对话不用现编着色器（见 core/warm.ts） */
export const warmComposerGlass = (): void => warmSurface(fragment);

export default function ComposerGlassCanvas({ active, pulse }: { active: boolean; pulse: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const props = useRef({ active, pulse });
  const wake = useRef<() => void>(() => undefined);

  useEffect(() => {
    props.current = { active, pulse };
    wake.current();
  }, [active, pulse]);

  useEffect(() => {
    const el = canvas.current;
    const host = el?.parentElement;
    if (!el || !host) return;

    let look = readLook(host);
    let running = false;
    let shaped = false;
    let focused = host.matches(':focus-within');
    let energy = 0;
    let glow = 0;
    let turn = 0;
    let seenPulse = props.current.pulse;
    const height = new Spring(0, 440, 28);

    const surface = GlSurface.create(el, host, fragment, () => {
      look = readLook(host);
      const h = surface?.hostSize.height ?? 0;
      if (h > 0) {
        if (shaped) height.to = h;
        else height.snap(h);
        shaped = true;
      }
      kick();
    });
    if (!surface) return; // 没有 WebGL2：宿主保持 CSS 材质
    // 声明画布比宿主四周多出多少（上 右 下 左），检查套件按它核对对齐
    el.dataset['fxOutset'] = [look.pad + look.slack, look.pad, look.pad, look.pad].join(' ');

    const paint = () =>
      surface.draw((f) => {
        const { gl, uniform: u } = f;
        const h = Math.max(24, height.x);
        const pinch = Math.max(-6, Math.min(6, height.v * 0.011)); // 长高得快时横向收一点
        const bottom = f.height - look.pad;
        gl.uniform2f(u('uSize'), f.width, f.height);
        gl.uniform2f(u('uScale'), f.scaleX, f.scaleY);
        gl.uniform4f(u('uBox'), f.width / 2, bottom - h / 2, (f.hostWidth - pinch) / 2, h / 2);
        gl.uniform1f(u('uR'), Math.min(look.radius - Math.min(2, Math.abs(height.v) * 0.002), h / 2));
        gl.uniform1f(u('uN'), look.exponent);
        gl.uniform1f(u('uT'), turn);
        gl.uniform1f(u('uE'), energy);
        gl.uniform1f(u('uPulse'), glow);
        gl.uniform1f(u('uPad'), look.pad);
        gl.uniform1f(u('uGlass'), look.glass);
        gl.uniform1f(u('uCore'), look.core);
        gl.uniform3fv(u('uHalo'), look.halo);
        gl.uniform3f(u('uTint'), look.tint[0], look.tint[1], look.tint[2]);
        gl.uniform4f(u('uRim'), ...look.rim);
      });

    const tick: Tick = (dt) => {
      const { active: busy, pulse: p } = props.current;
      const still = reducedMotion();
      const goal = busy ? 1 : focused ? FOCUS_ENERGY : 0;
      energy = still ? goal : energy + (goal - energy) * (1 - Math.exp(-dt * 6));
      if (Math.abs(goal - energy) < 0.002) energy = goal;
      if (p !== seenPulse) {
        seenPulse = p;
        if (!still) glow = 1;
      }
      glow = Math.max(0, glow - dt / PULSE_SECONDS);
      if (still) height.snap(height.to);
      else height.step(dt);
      if (!still) turn += dt * (0.45 + 0.75 * energy);
      paint();
      running = (energy > 0 && !still) || glow > 0 || !height.settled || energy !== goal;
      return running;
    };
    const kick = () => {
      if (running || !surface?.ready) return;
      running = true;
      start(tick);
    };
    wake.current = kick;

    const onFocus = () => {
      focused = host.matches(':focus-within');
      kick();
    };
    host.addEventListener('focusin', onFocus);
    host.addEventListener('focusout', onFocus);
    const offReduced = onReducedMotionChange(kick);

    return () => {
      stop(tick);
      running = false;
      wake.current = () => undefined;
      host.removeEventListener('focusin', onFocus);
      host.removeEventListener('focusout', onFocus);
      offReduced();
      surface.dispose();
    };
  }, []);

  return <canvas ref={canvas} className={styles['composer']} aria-hidden="true" />;
}
