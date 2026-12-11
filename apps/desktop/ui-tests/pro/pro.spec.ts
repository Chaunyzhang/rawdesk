// Pro 模式的替换检查（Spec §7：替换不叠加）：
//   效果在元素上跑起来会打 data-material="webgl"，这个元素自己的 CSS 材质必须整套撤掉——
//   背景、边线、内阴影（主光、描边）、背景模糊都不能还在，否则就是两层材质叠在一起（双重模糊、双边线、白耗 GPU）。
//   外投影可以留：画布画不到宿主外面，浮起来的落影只能由 CSS 画，和画布不重叠。
//   每个 Pro 画面至少要有一处真的由 WebGL 接手，否则测的只是退路。
import { expect, test } from '@playwright/test';
import { themes, url } from '../screens';
import { choosePro, proScreens } from './screens';

// 高清屏（2 倍像素密度）下跑：画布的像素数和 CSS 尺寸不一样，尺寸写错只在这里露馅
test.use({ deviceScaleFactor: 2 });
test.beforeEach(({ page }) => choosePro(page));

for (const theme of themes) {
  for (const screen of proScreens) {
    test(`Pro 替换不叠加 ${screen} ${theme}`, async ({ page }) => {
      await page.goto(url(screen, theme));
      await page.locator('[data-material="webgl"]').first().waitFor();
      const leftovers = await page.locator('[data-material="webgl"]').evaluateAll((els) =>
        els.flatMap((el) => {
          const cs = getComputedStyle(el);
          const clear = (c: string) => c === 'transparent' || /rgba\(.*,\s*0\)$/.test(c);
          const name = el.getAttribute('data-ui-frame') ?? el.className;
          const found: string[] = [];
          if (!clear(cs.backgroundColor) || cs.backgroundImage !== 'none') found.push(`${name} 还有 CSS 背景`);
          for (const side of ['Top', 'Right', 'Bottom', 'Left'] as const) {
            if (cs.getPropertyValue(`border-${side.toLowerCase()}-style`) !== 'none' && !clear(cs.getPropertyValue(`border-${side.toLowerCase()}-color`))) {
              found.push(`${name} 还有 CSS 边线（${side}）`);
              break;
            }
          }
          if (cs.boxShadow.includes('inset')) found.push(`${name} 还有 CSS 内阴影`);
          if (cs.backdropFilter !== 'none') found.push(`${name} 还有 CSS 背景模糊`);
          return found;
        }),
      );
      expect(leftovers, 'WebGL 接手的元素上 CSS 材质没撤干净').toEqual([]);
    });
  }
}

// 效果画布必须按它声明的 data-fx-outset（上 右 下 左）正好比宿主大出那么多，且像素数 = CSS 尺寸 × 像素密度；
// 否则光环会错位、放大或发糊。
// 1 倍（普通外接屏）、1.5 倍（Windows 150% 缩放）、2 倍（Mac 高清屏）各跑一遍
for (const scale of [1, 1.5, 2]) test.describe(`像素密度 ${scale}`, () => {
  test.use({ deviceScaleFactor: scale });
for (const screen of proScreens) {
  test(`Pro 画布和宿主对齐 ${screen} @${scale}x`, async ({ page }) => {
    await page.goto(url(screen, 'dark'));
    await page.locator('[data-material="webgl"]').first().waitFor();
    const off = await page.locator('[data-material="webgl"]').evaluateAll((hosts) =>
      hosts.flatMap((host) => {
        const canvas = host.querySelector(':scope > canvas');
        const name = host.getAttribute('data-ui-frame') ?? host.className;
        if (!(canvas instanceof HTMLCanvasElement)) return [`${name} 没有效果画布`];
        const outset = (canvas.dataset['fxOutset'] ?? '').split(' ').map(Number);
        if (outset.length !== 4 || outset.some((v) => !Number.isFinite(v))) return [`${name} 的画布没声明 data-fx-outset`];
        const [top = 0, right = 0, bottom = 0, left = 0] = outset;
        const h = host.getBoundingClientRect();
        const c = canvas.getBoundingClientRect();
        const want = [h.x - left, h.y - top, h.width + left + right, h.height + top + bottom];
        const got = [c.x, c.y, c.width, c.height];
        const found: string[] = [];
        if (got.some((v, i) => Math.abs(v - (want[i] ?? 0)) > 0.5)) {
          found.push(`${name} 画布位置 ${got.map(Math.round).join(',')}，应为 ${want.map(Math.round).join(',')}`);
        }
        const dpr = devicePixelRatio;
        if (Math.abs(canvas.width - c.width * dpr) > 1 || Math.abs(canvas.height - c.height * dpr) > 1) {
          found.push(`${name} 画布像素 ${canvas.width}×${canvas.height}，应为 ${Math.round(c.width * dpr)}×${Math.round(c.height * dpr)}`);
        }
        return found;
      }),
    );
    expect(off, '效果画布没和宿主对齐').toEqual([]);
  });
}
});
