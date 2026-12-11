// Pro 截图：按“减少动态”拍，光环停在固定角度，截图稳定；先等 WebGL 接手，没接手就是退回了 CSS，直接失败。
// 标准照在 ui-tests/pro/__screenshots__，和基础版的分开。
import { expect, test } from '@playwright/test';
import { themes, url } from '../screens';
import { choosePro, proScreens } from './screens';

// 壁纸的纸面颗粒每次打开都用 Math.random 现生成（Pro 的 shell/Ambient.tsx），整张图每次差一点点，超过截图的色差门槛；
// 拍照时把随机数换成固定种子的序列，同一份代码两次拍出来才一样
test.beforeEach(async ({ page }) => {
  await choosePro(page);
  await page.addInitScript(() => {
    let seed = 1;
    Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  });
});

for (const theme of themes) {
  for (const screen of proScreens) {
    test(`截图 Pro ${screen} ${theme}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(url(screen, theme));
      await page.locator('[data-material="webgl"]').first().waitFor();
      await expect(page).toHaveScreenshot(`${screen}-${theme}.png`, { fullPage: true });
    });
  }
}
