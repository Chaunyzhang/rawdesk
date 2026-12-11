/// <reference types="node" />
// 运行时性能测量（perf.spec.ts 用）：首屏 LCP、布局偏移 CLS、主线程阻塞 TBT、空闲时还在跑的帧数，
// 以及首屏实际加载的 JS / CSS 体积（gzip 后，和打包工具无关）。where 是画面在预算例外里的名字，limit 给出它每项的上限。
// before 在打开网址之前对页面做准备（例如用初始化脚本写 localStorage 选另一套界面）。
import { gzipSync } from 'node:zlib';
import { expect, test, type Page, type Response } from '@playwright/test';
import { cpuSlowdown } from './budgets';

type Probe = { lcp: number; cls: number; tbt: number; longest: number; frames: number };

function installProbe() {
  const p: Probe = { lcp: 0, cls: 0, tbt: 0, longest: 0, frames: 0 };
  (window as unknown as { __probe: Probe }).__probe = p;
  const watch = (type: string, fn: (e: PerformanceEntry & Record<string, number & boolean>) => void) =>
    new PerformanceObserver((list) => list.getEntries().forEach((e) => fn(e as never))).observe({ type, buffered: true });
  watch('largest-contentful-paint', (e) => (p.lcp = e.startTime));
  watch('layout-shift', (e) => (p.cls += e.hadRecentInput ? 0 : (e.value ?? 0)));
  watch('longtask', (e) => {
    p.tbt += Math.max(0, e.duration - 50);
    p.longest = Math.max(p.longest, e.duration);
  });
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => {
    p.frames += 1;
    return raf(cb);
  };
}

const read = (page: Page) =>
  page.evaluate(() => ({ ...(window as unknown as { __probe: Probe }).__probe }));

export function perfTest(where: string, path: string, limit: (metric: string, where: string) => number, options: { before?: (page: Page) => Promise<void> } = {}): void {
  test(`性能 ${where}`, async ({ page }) => {
    await options.before?.(page);
    if (cpuSlowdown > 1) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuSlowdown });
    }
    await page.addInitScript(installProbe);
    // 首屏体积：页面 load 之前请求到的 JS / CSS，按 gzip 后大小累计（懒加载的块不算）
    const initial: Response[] = [];
    let loading = true;
    page.on('response', (r) => {
      if (loading && ['script', 'stylesheet'].includes(r.request().resourceType())) initial.push(r);
    });
    await page.goto(path, { waitUntil: 'load' });
    loading = false;
    const kb = { script: 0, stylesheet: 0 };
    for (const r of initial) {
      const body = await r.body().catch(() => Buffer.alloc(0));
      kb[r.request().resourceType() as 'script' | 'stylesheet'] += gzipSync(body).length / 1024;
    }
    await page.waitForTimeout(3000); // 等入场动画结束
    const loaded = await read(page);
    await page.waitForTimeout(2000);
    const idle = await read(page);

    const measured: Record<string, number> = {
      ...(loaded.lcp > 0 ? { lcp_ms: Math.round(loaded.lcp) } : {}),
      cls: Number(loaded.cls.toFixed(3)),
      tbt_ms: Math.round(loaded.tbt),
      idle_fps: (idle.frames - loaded.frames) / 2,
      initial_js_kb_gz: Number(kb.script.toFixed(1)),
      initial_css_kb_gz: Number(kb.stylesheet.toFixed(1)),
    };
    const note = loaded.lcp > 0 ? '' : '（LCP 没测到：首屏没有文字或图片被记为最大内容，例如全是 Canvas / WebGL 或从透明淡入）';
    test.info().annotations.push({ type: 'perf', description: `${JSON.stringify(measured)} 最长任务 ${Math.round(loaded.longest)}ms${note}` });
    for (const [metric, value] of Object.entries(measured)) {
      expect.soft(value, `${where} 的 ${metric} 超预算（PERF-1）`).toBeLessThanOrEqual(limit(metric, where));
    }
  });
}
