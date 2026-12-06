/// <reference types="node" />
import { defineConfig } from '@playwright/test';

// 被测应用怎么启动：package.json 的 ui:serve（React + Vite 适配里是 vite preview）。端口默认 4173，可用 UI_PORT 改。
const port = Number(process.env.UI_PORT ?? 4173);

// 用本机已装的 Chrome，不额外下载浏览器。
export default defineConfig({
  testDir: 'ui-tests',
  fullyParallel: true,
  reporter: [['list'], ['./ui-tests/untested-reporter.ts']],
  // 标准照放在测试文件所在目录的 __screenshots__ 下（ui-tests/__screenshots__）
  snapshotPathTemplate: '{testDir}/{testFileDir}/__screenshots__/{arg}{ext}',
  // threshold 是单个像素算“变了”的色差门槛。默认 0.2 会把低对比的变化（细线、相近的面板色阶、灰盒占位）当成没变，这里收紧
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.001, threshold: 0.02, animations: 'disabled' } },
  // 按 2 倍屏拍：主力机是 Mac 高清屏，画布和细线的问题只在 2 倍下露馅
  use: { baseURL: `http://localhost:${port}`, channel: 'chrome', viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
  // 性能测试单独跑（npm run test:perf，一次一个页面），避免和截图测试抢 CPU 导致数字虚高
  projects: [
    { name: 'ui', testIgnore: /(perf|blank)\.spec\.ts/ },
    { name: 'perf', testMatch: /perf\.spec\.ts/, fullyParallel: false },
    // 去文字截图（npm run ui:blank），不在 ui:check 里
    { name: 'blank', testMatch: /blank\.spec\.ts/ },
  ],
  webServer: { command: 'npm run ui:serve', port, reuseExistingServer: true },
});
