/**
 * 需要自动检查的画面。每个画面一个网址：?case=<画面>&theme=<主题>（见 src/ui/app/App.tsx）。
 * 同一页面准备零 / 常规 / 超多三组数据：<页面>-zero / -typical / -many。
 */
const groups = ['chat', 'inbox', 'org', 'stats'].map((page) => ['zero', 'typical', 'many'].map((amount) => `${page}-${amount}`));

/** level：侧栏在业务二级页（2026-12-06 加，体检时补录基准截图） */
export const screens = [...groups.flat(), 'detail', 'level', 'settings', 'grants', 'gallery'];
export const themes = ['light', 'dark'] as const;
/** 画面名 + 主题 → 网址 */
export const url = (screen: string, theme: string) => `./?case=${screen}&theme=${theme}`;

/** 同一页面的不同数据量：里面的 [data-ui-frame] 外框位置和大小必须一样（LAY-2） */
export const frameGroups: string[][] = groups;
/** 跑运行态视觉文法审计的画面：原语画廊 + 数据最多的那几屏 */
export const auditScreens: string[] = ['gallery', ...groups.map((g) => g[2] ?? '')];
/** 产品画面（不含组件陈列页）：去文字测试和槽位测试只看这些 */
export const productScreens: string[] = screens.filter((s) => s !== 'gallery');
