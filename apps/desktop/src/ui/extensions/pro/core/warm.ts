import { GlSurface } from './surface.js';

/**
 * 空闲时先在一块看不见的小画布上把某个效果画一帧，让 GPU 进程把这段着色器编好、建好管线并缓存下来（老板 2026-12-07：“点 raw 怎么感觉还没刚才丝滑了”）。
 * 真窗口里一启动就点 R.A.W，输入框玻璃第一次画要现编、现建管线，主线程卡约 38ms，正卡在换页的过渡上；第二次起换了新画布也只要约 5ms（量过：缓存跨上下文）。
 * 这里不问 uniform 位置、不等 GPU 画完（都要同步等），画完 flush 一下交出去，过一会儿再拆。
 */
export function warmSurface(fragment: string): void {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:0;top:0;width:4px;height:4px;opacity:0;pointer-events:none;contain:strict';
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%';
  host.appendChild(canvas);
  document.body.appendChild(host);
  let surface: GlSurface | null = null;
  let drawn = false;
  let timer = 0;
  const finish = () => {
    clearTimeout(timer);
    surface?.dispose();
    surface = null;
    canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
    host.remove();
  };
  surface = GlSurface.create(canvas, host, fragment, () => {
    if (drawn || !surface) return;
    drawn = surface.draw(
      () => undefined,
      (f) => f.gl.flush(),
    );
    if (drawn) {
      clearTimeout(timer);
      timer = window.setTimeout(finish, 1000);
    }
  });
  if (!surface) {
    host.remove();
    return;
  }
  // 编不出来、或者一直没尺寸：别留着
  timer = window.setTimeout(finish, 8000);
}
