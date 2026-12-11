import type { Page } from '@playwright/test';

/** Pro 另外检查的画面：有 Pro 效果的那几屏（输入框光环、侧栏玻璃）。每屏都必须真的由 WebGL 接手；画面名和数据照基础版（Pro 的 root/ProCase.tsx） */
export const proScreens: string[] = ['chat-zero', 'chat-typical', 'chat-many', 'detail', 'settings'];

/**
 * 选 Pro：和设置 → 外观 → 界面里选 Pro 一样，写 localStorage 的 rawdesk.skin（见 src/ui/shared/skin）。
 * 界面登记在页面脚本一开头就读这个键，所以要在打开网址之前用初始化脚本写进去；网址照基础版的（ui-tests/screens.ts 的 url）
 */
export async function choosePro(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('rawdesk.skin', JSON.stringify({ schemaVersion: 1, id: 'pro' })));
}
