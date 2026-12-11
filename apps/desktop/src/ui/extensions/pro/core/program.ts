/**
 * 编着色器不等结果（老板 2026-12-07：“切换标签页的时候……”；切到架构页那一下，主线程光等着色器编完就约 30ms，量过）。
 * 编译、链接只是交给 GPU 那边去做，不马上问成没成——一问就得等它编完。画之前用 linked() 问一句：
 * 浏览器有 KHR_parallel_shader_compile 时这一问不等待，还没编好这一帧先不画，下一帧再问；没有这个扩展时第一次问就等编完，和原来一样。
 * 属性位置在链接前用 bindAttribLocation 按顺序定死（第 i 个名字就是位置 i），省得链接后去查（一查也要等）。
 */

type Parallel = { COMPLETION_STATUS_KHR: number };

const parallel = new WeakMap<WebGL2RenderingContext, Parallel | null>();
const result = new WeakMap<WebGLProgram, boolean>();
const parts = new WeakMap<WebGLProgram, { vs: WebGLShader; fs: WebGLShader; label: string }>();

/** 交出去编译、链接，马上返回；attribs 的第 i 个名字绑在位置 i */
export function build(gl: WebGL2RenderingContext, vertex: string, fragment: string, attribs: readonly string[], label: string): WebGLProgram | null {
  if (!parallel.has(gl)) parallel.set(gl, gl.getExtension('KHR_parallel_shader_compile') as Parallel | null);
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.shaderSource(vs, vertex);
  gl.compileShader(vs);
  gl.shaderSource(fs, fragment);
  gl.compileShader(fs);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  attribs.forEach((name, i) => gl.bindAttribLocation(program, i, name));
  gl.linkProgram(program);
  parts.set(program, { vs, fs, label });
  return program;
}

/** 编好、链好了没有（有扩展时不等待）：还在编 / 好了 / 失败。失败的打一次日志；上下文丢了算好（画的调用都是空操作，等恢复时重建） */
export function status(gl: WebGL2RenderingContext, program: WebGLProgram): 'pending' | 'ok' | 'failed' {
  const known = result.get(program);
  if (known !== undefined) return known ? 'ok' : 'failed';
  if (gl.isContextLost()) return 'ok';
  const ext = parallel.get(gl);
  if (ext && !gl.getProgramParameter(program, ext.COMPLETION_STATUS_KHR)) return 'pending';
  const ok = !!gl.getProgramParameter(program, gl.LINK_STATUS);
  if (!ok) {
    const p = parts.get(program);
    const log = (p && (gl.getShaderInfoLog(p.vs) || gl.getShaderInfoLog(p.fs))) || gl.getProgramInfoLog(program);
    console.warn(`[${p?.label ?? 'gl'}] 着色器编译或链接失败：`, log);
  }
  result.set(program, ok);
  return ok ? 'ok' : 'failed';
}

export const linked = (gl: WebGL2RenderingContext, program: WebGLProgram): boolean => status(gl, program) === 'ok';

/** 删程序连带它的两个着色器 */
export function drop(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  const p = parts.get(program);
  if (p) {
    gl.deleteShader(p.vs);
    gl.deleteShader(p.fs);
  }
  gl.deleteProgram(program);
}
