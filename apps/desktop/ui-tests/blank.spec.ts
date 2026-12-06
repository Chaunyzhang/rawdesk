// 去文字截图：给第 4 批的“猜内容测试”用（见 review/guess-test.md）。不判对错，只产出截图和提示。
// 运行：npm run ui:blank   截图在 ui-blank/<画面>.png
import { test } from '@playwright/test';
import { productScreens, themes, url } from './screens';

type Result = { bars: number; textOnlyClickables: string[]; canvases: number };

for (const screen of productScreens) {
  test(`去文字 ${screen}`, async ({ page }) => {
    await page.goto(url(screen, themes[0]));
    await page.waitForTimeout(1500); // 等入场动画结束
    await page.addScriptTag({ path: 'scripts/ui/blank-text.js' });
    const r = await page.evaluate(() => (window as unknown as { blankText: () => Result }).blankText());
    await page.waitForTimeout(r.canvases ? 500 : 0); // 等应用响应 ui:blank 事件、重画 Canvas
    const undone = await page.locator('canvas:not([data-ui-blank="done"])').evaluateAll(
      (els) => els.filter((c) => c.getBoundingClientRect().width * c.getBoundingClientRect().height > 0.05 * innerWidth * innerHeight).length,
    );
    if (undone) {
      test.info().annotations.push({
        type: 'coverage',
        description: `${undone} 块 Canvas 里的字没去掉：应用要监听 window 的 ui:blank 事件把画布文字换成灰条，再给 canvas 标 data-ui-blank="done"（README“Canvas”一节）`,
      });
    }
    await page.screenshot({ path: `ui-blank/${screen}.png`, fullPage: true });
    const hint = r.textOnlyClickables.length
      ? `去掉文字后看不出能点：${r.textOnlyClickables.join('；')}`
      : '可点元素都有自己的外形';
    test.info().annotations.push({ type: 'blank', description: `${r.bars} 段文字 → 灰条。${hint}` });
    console.log(`[blank] ${screen}: ${hint}`);
  });
}
