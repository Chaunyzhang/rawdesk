import { lazy, Suspense, type ComponentProps, type ComponentType } from 'react';

/**
 * 首屏只带对话页、侧栏、收件箱这些一打开就要的；设置类弹窗、架构、统计、业务页点进去才用，单独成块按需加载（PERF-2）。
 * 窗口空下来就先把这些块取好，真点开时通常已经在了；没到时这一块先空一下，不挡整页（各包一层自己的 Suspense）。
 */
function deferred<C extends ComponentType<any>>(load: () => Promise<C>) {
  const Lazy = lazy(() => load().then((component) => ({ default: component })));
  later.push(load);
  return function Deferred(props: ComponentProps<C>) {
    return (
      <Suspense fallback={null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}

const later: (() => Promise<unknown>)[] = [];
if (typeof window !== 'undefined') {
  const idle = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback.bind(window) : (run: () => void) => setTimeout(run, 300);
  idle(() => { for (const load of later) void load().catch(() => {}); });
}

export const SettingsDialog = deferred(() => import('./SettingsDialog.js').then((m) => m.SettingsDialog));
export const CompanySettingsDialog = deferred(() => import('./CompanySettingsDialog.js').then((m) => m.CompanySettingsDialog));
export const BusinessSettingsDialog = deferred(() => import('./BusinessSettingsDialog.js').then((m) => m.BusinessSettingsDialog));
export const RoleSettingsDialog = deferred(() => import('./RoleSettingsDialog.js').then((m) => m.RoleSettingsDialog));
export const OrgPage = deferred(() => import('./OrgPage.js').then((m) => m.OrgPage));
export const StatsPage = deferred(() => import('./StatsPage.js').then((m) => m.StatsPage));
export const BusinessPage = deferred(() => import('./BusinessPage.js').then((m) => m.BusinessPage));
