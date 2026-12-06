// 结构检查（和框架无关，靠页面上的 HTML 标记）：
//   data-ui-frame="名字"  固定外框。同一组画面（零 / 常规 / 超多数据）里，它必须都在，位置和大小一样（LAY-2、LAY-5）
//   data-ui-slot          有容量上限的槽位；里面的 data-ui-item 不许超出槽位（不许被截断，LAY-1）
// 外加运行态视觉文法审计（边框 / 圆角 / 选中态 / 同排控件不超预算）。
// 缺标记、没登记的不算通过：测试标成跳过，并出现在最后的“没测到”清单里。
import { expect, test, type Page } from '@playwright/test';
import { grammarEntry, ratchet } from './baseline';
import { grammarBudgets as budgets } from './budgets';
import { auditScreens, frameGroups, productScreens, themes, url } from './screens';

const frames = (page: Page) =>
  page.locator('[data-ui-frame]').evaluateAll((els) =>
    Object.fromEntries(
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return [e.getAttribute('data-ui-frame'), [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]];
      }),
    ),
  );

/** 占视口 5% 以上的 Canvas：里面画的东西 DOM 审计看不到 */
const bigCanvases = (page: Page) =>
  page.locator('canvas').evaluateAll(
    (els) => els.filter((c) => c.getBoundingClientRect().width * c.getBoundingClientRect().height > 0.05 * innerWidth * innerHeight).length,
  );

if (frameGroups.length === 0) {
  test('数据多少不改变外框', () => {
    test.skip(true, '没登记 frameGroups：同一页面准备零 / 常规 / 超多三组数据，各给网址，固定外框标 data-ui-frame（LAY-2）');
  });
}

for (const group of frameGroups) {
  const [first = ''] = group;
  test(`数据多少不改变外框：${group.join(' / ')}`, async ({ page }) => {
    await page.goto(url(first, themes[0]));
    const base = await frames(page);
    expect(Object.keys(base).length, `${first} 没有标 data-ui-frame 的外框`).toBeGreaterThan(0);
    for (const screen of group.slice(1)) {
      await page.goto(url(screen, themes[0]));
      expect(await frames(page), `${screen} 的外框和 ${first} 不一样`).toEqual(base);
    }
  });
}

for (const screen of productScreens) {
  test(`槽位里的条目不被截断：${screen}`, async ({ page }) => {
    await page.goto(url(screen, themes[0]));
    const slots = await page.locator('[data-ui-slot]').count();
    test.skip(slots === 0, '页面没有 data-ui-slot / data-ui-item 标记（LAY-1）');
    const clipped = await page.locator('[data-ui-slot]').evaluateAll((slots) =>
      slots.flatMap((slot) => {
        const s = slot.getBoundingClientRect();
        return [...slot.querySelectorAll('[data-ui-item]')]
          .filter((item) => {
            const r = item.getBoundingClientRect();
            return r.top < s.bottom - 0.5 && r.bottom > s.bottom + 0.5;
          })
          .map((item) => (item.textContent ?? '').trim().slice(0, 20));
      }),
    );
    expect(clipped, `${screen} 有条目被拦腰截断：应按容量折叠（“还有 N 项”）或给整条留位`).toEqual([]);
  });
}

for (const theme of themes) {
  for (const screen of auditScreens) {
    test(`视觉文法审计 ${screen} ${theme}`, async ({ page }) => {
      await page.goto(url(screen, theme));
      await page.addScriptTag({ path: 'scripts/ui/style-grammar-audit.js' });
      const report = await page.evaluate(
        (b) => (window as unknown as { auditStyleGrammar: (o: object) => { violations: string[] } }).auditStyleGrammar(b),
        budgets,
      );
      const canvases = await bigCanvases(page);
      if (canvases) {
        test.info().annotations.push({
          type: 'coverage',
          description: `${canvases} 块 Canvas 里画的内容不在审计范围；它的颜色字号要从 token 读（README“Canvas”一节）`,
        });
      }
      const { worse, note } = ratchet(`grammar/${screen}-${theme}`, Object.fromEntries(report.violations.map(grammarEntry)));
      if (note) test.info().annotations.push({ type: 'baseline', description: note });
      expect(worse, `新增的文法问题。全部明细：\n${report.violations.join('\n')}`).toEqual([]);
    });
  }
}

// 窗口尺寸：最小支持窗口（--layout-window-min-*，14 寸 MacBook 半屏）、基准窗口、大屏。
// 每个产品画面：页面不出横竖滚动条；每个固定外框都在窗口里（弹窗、详情栏不出界）；
// 对话流至少留出能读的宽度；页头的标题区和动作区不互相压住。
const windows = [
  { width: 720, height: 560 },
  { width: 1280, height: 800 },
  { width: 1920, height: 1080 },
];
for (const size of windows) {
  for (const screen of productScreens) {
    test(`窗口 ${size.width}×${size.height} 不出界：${screen}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto(url(screen, themes[0]));
      const problems = await page.evaluate(() => {
        const found: string[] = [];
        const doc = document.documentElement;
        if (doc.scrollWidth > innerWidth || doc.scrollHeight > innerHeight) found.push(`页面出现滚动条 ${doc.scrollWidth}×${doc.scrollHeight}`);
        for (const el of document.querySelectorAll('[data-ui-frame]')) {
          const r = el.getBoundingClientRect();
          if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) {
            found.push(`${el.getAttribute('data-ui-frame')} 出界 ${[r.left, r.top, r.right, r.bottom].map(Math.round).join(',')}`);
          }
        }
        const stream = document.querySelector('[data-ui-frame="stream"]');
        if (stream) {
          const visible = stream.getBoundingClientRect();
          // 详情栏盖住对话流时要整片盖住；没盖住时对话流至少留 360px
          const cover = document.querySelector('[data-ui-frame="dock"]')?.getBoundingClientRect();
          const covered = cover && cover.left < visible.right;
          const readable = covered ? cover.left - visible.left : visible.width;
          if (covered ? readable > 0.5 : readable < 360) found.push(`对话流${covered ? '被详情栏盖住一半，' : ''}只剩 ${Math.round(readable)}px 能读`);
        }
        const head = document.querySelector('[data-ui-frame="page-head"]');
        const [title, actions] = head ? Array.from(head.children).map((c) => c.getBoundingClientRect()) : [];
        if (title && actions && title.right > actions.left + 0.5) found.push('页头标题和动作重叠');
        return found;
      });
      expect(problems).toEqual([]);
    });
  }
}
