#!/usr/bin/env node
// 主角取证（LAY-8）：打开同类产品的真实界面，各拍一张原图和一张“去掉文字”的图，生成并排对比页。
// 去掉文字后还认得出是哪类软件，靠的那一块就是这类页面的主角。
//
// 用法：
//   npm run ui:ref -- <网址> [<网址> ...] [--out ui-ref] [--wait 5000] [--width 1280 --height 800]
//   没装 kit：node <skill>/scripts/ref-shots.mjs <网址> ...（需要 @playwright/test 和本机 Chrome）
// 产出：<out>/<序号>-<域名>-a.png（原图）、-b.png（去文字）、index.html（并排对比）
// 只打开公开可访问的页面；需要登录的产品用它官网放出的产品截图代替，并在 Spec §7 注明。
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const out = opt('out', 'ui-ref');
const wait = Number(opt('wait', '5000'));
const width = Number(opt('width', '1280'));
const height = Number(opt('height', '800'));
const urls = args.filter((a) => /^https?:\/\//.test(a));
if (urls.length === 0) {
  console.error('用法：npm run ui:ref -- <网址> [<网址> ...] [--out ui-ref] [--wait 5000]');
  process.exit(2);
}

// blank-text.js 在 kit 里和本脚本同目录（scripts/ui/），在 skill 里也同目录（scripts/）
const here = dirname(fileURLToPath(import.meta.url));
const blank = readFileSync(join(here, 'blank-text.js'), 'utf8');

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome' });
const context = await browser.newContext({ viewport: { width, height } });
const rows = [];

for (const [i, url] of urls.entries()) {
  const name = `${String(i + 1).padStart(2, '0')}-${new URL(url).hostname.replace(/^www\./, '')}`;
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'commit', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(wait);
    await page.keyboard.press('Escape'); // 关掉欢迎弹窗
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(out, `${name}-a.png`) });
    let bars = 0;
    let canvases = 0;
    for (const frame of page.frames()) {
      const r = await frame
        .evaluate((src) => {
          (0, eval)(src);
          return window.blankText();
        }, blank)
        .catch(() => ({ bars: 0, canvases: 0 }));
      bars += r.bars;
      canvases += r.canvases;
    }
    await page.screenshot({ path: join(out, `${name}-b.png`) });
    rows.push({ name, url, ok: true });
    console.log(`[ref] ${name}: ${bars} 段文字 → 灰条${canvases ? `；${canvases} 块 Canvas 里的字去不掉，看图时忽略画布里的文字` : ''}`);
  } catch (e) {
    rows.push({ name, url, ok: false });
    console.log(`[ref] ${name}: 打不开（${String(e).split('\n')[0].slice(0, 80)}）`);
  }
  await page.close();
}
await browser.close();

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const html = `<!doctype html><meta charset="utf-8"><title>主角取证</title>
<style>body{margin:0;padding:24px;background:#111;color:#ddd;font:14px system-ui,sans-serif}h2{font-size:14px;margin:28px 0 8px}
.r{display:grid;grid-template-columns:1fr 1fr;gap:12px}img{width:100%;border:1px solid #333;border-radius:6px}a{color:#8ab4f8}p{color:#999}</style>
<p>左：原图　右：去掉文字。先只看右边：认得出是哪类软件吗？靠的是哪一块？那一块就是主角（LAY-8）。</p>
${rows
  .map((r) =>
    r.ok
      ? `<h2>${r.name}　<a href="${esc(r.url)}">${esc(r.url)}</a></h2><div class="r"><img src="${r.name}-a.png"><img src="${r.name}-b.png"></div>`
      : `<h2>${r.name}　打不开：${esc(r.url)}</h2>`,
  )
  .join('\n')}`;
writeFileSync(join(out, 'index.html'), html);
console.log(`[ref] 对比页：${join(out, 'index.html')}`);
