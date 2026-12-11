import { cornerExponent } from './corner.js';
import { start, stop, type Tick } from './loop.js';
import { build, drop, status } from './program.js';

/**
 * 一张效果画布和它的宿主（Pro 的材质都用它）。负责每个效果都要、但各写一遍就容易出错的部分：
 *   - WebGL2 上下文、全屏三角形、着色器编译（不等编完，见 program.ts：还在编时这一帧不画，编好了回调 onChange 重画；编失败宿主保持 CSS 材质）；
 *   - 尺寸：画布和宿主各自的 ResizeObserver（每帧不读布局），像素数按实际 CSS 尺寸 × 像素密度；
 *   - 像素密度变化（拖到另一块屏、页面缩放）、换主题、上下文丢失与恢复，都回调 onChange 让效果重画；
 *   - 第一帧画出来才给宿主打 data-material="webgl"（CSS 材质随之撤掉），上下文丢失或销毁时撤标记。
 * 画布的 CSS 尺寸由 fx.module.css 定，这里只按它分配像素。
 */

export interface Frame {
  gl: WebGL2RenderingContext;
  uniform: (name: string) => WebGLUniformLocation | null;
  /** 画布的 CSS 尺寸 */
  width: number;
  height: number;
  /** 宿主边框盒的 CSS 尺寸 */
  hostWidth: number;
  hostHeight: number;
  /** 每个 CSS px 对应几个像素（按取整后的像素数算，125%、150% 缩放也对齐） */
  scaleX: number;
  scaleY: number;
  /** 连续圆角的指数（见 corner.ts） */
  exponent: number;
  /** 上下文恢复后加一：效果自己建的纹理之类要重建 */
  generation: number;
  /** 效果自己的程序（比如一层点）编好了没有：还在编时返回 false，编好了画布回调 onChange 重画 */
  linked: (program: WebGLProgram) => boolean;
}

const vertex = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

interface Program {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject | null;
  uniforms: Map<string, WebGLUniformLocation | null>;
}

function compile(gl: WebGL2RenderingContext, fragment: string): Program | null {
  const program = build(gl, vertex, fragment, [], 'fx');
  if (!program) return null;
  return { program, vao: gl.createVertexArray(), uniforms: new Map() };
}

export class GlSurface {
  private program: Program | null;
  private width = 0;
  private height = 0;
  private hostWidth = 0;
  private hostHeight = 0;
  private generation = 0;
  private lost = false;
  private readonly exponent = cornerExponent();
  private readonly cleanups: (() => void)[] = [];
  private polling: Tick | null = null;

  /** 取不到 WebGL2 或着色器失败时返回 null：调用方什么都不做，宿主保持 CSS 材质 */
  static create(canvas: HTMLCanvasElement, host: HTMLElement, fragment: string, onChange: () => void): GlSurface | null {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
    if (!gl) return null;
    const program = compile(gl, fragment);
    if (!program) return null;
    return new GlSurface(canvas, host, gl, fragment, program, onChange);
  }

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly host: HTMLElement,
    private readonly gl: WebGL2RenderingContext,
    private readonly fragment: string,
    program: Program,
    private readonly onChange: () => void,
  ) {
    this.program = program;

    const sizes = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const box = entry.borderBoxSize[0];
        const w = box ? box.inlineSize : entry.contentRect.width;
        const h = box ? box.blockSize : entry.contentRect.height;
        if (entry.target === host) [this.hostWidth, this.hostHeight] = [w, h];
        else [this.width, this.height] = [w, h];
      }
      onChange();
    });
    sizes.observe(host, { box: 'border-box' });
    sizes.observe(canvas, { box: 'border-box' });
    this.cleanups.push(() => sizes.disconnect());

    // 像素密度变了 ResizeObserver 不报：按当前密度监听一次，变了就重画、再监听新的
    let density: MediaQueryList | null = null;
    const watchDensity = () => {
      density?.removeEventListener('change', onDensity);
      density = matchMedia(`(resolution: ${devicePixelRatio || 1}dppx)`);
      density.addEventListener('change', onDensity);
    };
    const onDensity = () => {
      watchDensity();
      onChange();
    };
    watchDensity();
    this.cleanups.push(() => density?.removeEventListener('change', onDensity));

    const theme = new MutationObserver(onChange);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.cleanups.push(() => theme.disconnect());

    const onLost = (e: Event) => {
      e.preventDefault(); // 告诉浏览器我们要恢复
      this.lost = true;
      this.program = null;
      delete host.dataset['material'];
    };
    const onRestored = () => {
      this.lost = false;
      this.generation += 1;
      this.program = compile(gl, this.fragment);
      onChange();
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    this.cleanups.push(() => {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
    });
  }

  /** 两边的尺寸都拿到了、上下文也在：可以画 */
  get ready(): boolean {
    return !this.lost && this.program !== null && this.width > 0 && this.height > 0 && this.hostWidth > 0 && this.hostHeight > 0;
  }

  get hostSize(): { width: number; height: number } {
    return { width: this.hostWidth, height: this.hostHeight };
  }

  /** 程序编好了没有；还在编时每帧问一句，编好了回调 onChange 让效果重画（失败的就一直不画，宿主保持 CSS 材质） */
  private linked = (program: WebGLProgram): boolean => {
    const s = status(this.gl, program);
    if (s !== 'pending') return s === 'ok';
    if (!this.polling) {
      const poll: Tick = () => {
        if (status(this.gl, program) === 'pending') return true;
        this.polling = null;
        this.onChange();
        return false;
      };
      this.polling = poll;
      start(poll);
    }
    return false;
  };

  /** 画一帧：分配像素、设视口、交给 render 设 uniform，再画全屏三角形；after 在全屏那一层画完以后再叠自己的（比如一层点）。返回是否真的画了 */
  draw(render: (frame: Frame) => void, after?: (frame: Frame) => void): boolean {
    const p = this.program;
    if (!this.ready || !p || !this.linked(p.program)) return false;
    const { gl, canvas } = this;
    const dpr = devicePixelRatio || 1;
    const pw = Math.max(1, Math.round(this.width * dpr));
    const ph = Math.max(1, Math.round(this.height * dpr));
    if (canvas.width !== pw || canvas.height !== ph) [canvas.width, canvas.height] = [pw, ph];
    gl.viewport(0, 0, pw, ph);
    gl.useProgram(p.program);
    gl.bindVertexArray(p.vao);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const frame: Frame = {
      gl,
      uniform: (name) => {
        if (!p.uniforms.has(name)) p.uniforms.set(name, gl.getUniformLocation(p.program, name));
        return p.uniforms.get(name) ?? null;
      },
      width: this.width,
      height: this.height,
      hostWidth: this.hostWidth,
      hostHeight: this.hostHeight,
      scaleX: pw / this.width,
      scaleY: ph / this.height,
      exponent: this.exponent,
      generation: this.generation,
      linked: this.linked,
    };
    render(frame);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    after?.(frame);
    // 第一帧画出来以后才接手，避免出现 CSS 已撤、画布还空着的一瞬
    this.host.dataset['material'] = 'webgl';
    return true;
  }

  /** 不 loseContext：React 开发模式会在同一张画布上再挂一次，getContext 会拿回那个死掉的上下文 */
  dispose(): void {
    this.cleanups.forEach((f) => f());
    if (this.polling) stop(this.polling);
    const p = this.program;
    if (p) {
      drop(this.gl, p.program);
      this.gl.deleteVertexArray(p.vao);
    }
    this.program = null;
    delete this.host.dataset['material'];
  }
}
