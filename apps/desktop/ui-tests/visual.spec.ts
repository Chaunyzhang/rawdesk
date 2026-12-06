// 截图对比：每个画面在浅色 / 深色下各存一张标准照，之后每次改动都和它逐像素比较。
// 有意修改外观时，运行 npm run ui:accept 更新标准照，并在 PR 里让人审 diff。
import { expect, test } from '@playwright/test';
import { screens, themes, url } from './screens';

for (const theme of themes) {
  for (const screen of screens) {
    test(`截图 ${screen} ${theme}`, async ({ page }) => {
      await page.goto(url(screen, theme));
      await expect(page).toHaveScreenshot(`${screen}-${theme}.png`, { fullPage: true });
    });
  }
}
