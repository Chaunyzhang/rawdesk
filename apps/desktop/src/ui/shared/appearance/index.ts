import { useSyncExternalStore } from 'react';

/**
 * 外观：深浅、主题色、文字大小、动效（设置 › 外观）。所有界面共用，换了立刻生效。
 * 存在 localStorage（键 rawdesk.appearance，值 { schemaVersion: 1, mode, accent, text, motion }）；默认跟随系统、蓝色、标准、跟随系统。
 * 生效方式（都挂在 <html> 上，默认值时去掉这个属性）：深色 data-theme="dark"；主题色 data-accent="purple"；文字 data-text="s" / "l"；少动效 data-motion="reduce"。
 * 深浅和动效“跟随系统”时监听 prefers-color-scheme / prefers-reduced-motion，系统一变立刻切。挂载前调 installAppearance，免得第一帧闪一下。
 */
export type ThemeMode = 'system' | 'light' | 'dark';
export type Accent = 'blue' | 'purple' | 'pink' | 'red' | 'orange' | 'yellow' | 'green' | 'graphite';
/** 文字大小：只缩放阅读字号（对话、汇报），控件尺寸不变 */
export type TextSize = 's' | 'm' | 'l';
export type MotionMode = 'system' | 'reduce' | 'normal';

export const themeModes: readonly { value: ThemeMode; label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

export const accents: readonly { id: Accent; label: string }[] = [
  { id: 'blue', label: '蓝' },
  { id: 'purple', label: '紫' },
  { id: 'pink', label: '粉' },
  { id: 'red', label: '红' },
  { id: 'orange', label: '橙' },
  { id: 'yellow', label: '黄' },
  { id: 'green', label: '绿' },
  { id: 'graphite', label: '石墨' },
];

export const textSizes: readonly { value: TextSize; label: string }[] = [
  { value: 's', label: '小' },
  { value: 'm', label: '标准' },
  { value: 'l', label: '大' },
];

export const motionModes: readonly { value: MotionMode; label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'reduce', label: '减少' },
  { value: 'normal', label: '标准' },
];

interface Choice {
  mode: ThemeMode;
  accent: Accent;
  text: TextSize;
  motion: MotionMode;
}

export interface Appearance extends Choice {
  /** 实际生效的是不是深色 */
  dark: boolean;
  /** 实际生效的是不是少动效（滚动等 JS 动画也看它） */
  reduced: boolean;
}

const key = 'rawdesk.appearance';
const fallback: Choice = { mode: 'system', accent: 'blue', text: 'm', motion: 'system' };

function stored(): Choice {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as { schemaVersion?: unknown; mode?: unknown; accent?: unknown; text?: unknown; motion?: unknown } | null;
    if (v?.schemaVersion !== 1) return fallback;
    // 少了的、不认识的项各自回默认（text、motion 是后加的，旧的存值里没有）
    return {
      mode: themeModes.some((m) => m.value === v.mode) ? (v.mode as ThemeMode) : fallback.mode,
      accent: accents.some((a) => a.id === v.accent) ? (v.accent as Accent) : fallback.accent,
      text: textSizes.some((t) => t.value === v.text) ? (v.text as TextSize) : fallback.text,
      motion: motionModes.some((m) => m.value === v.motion) ? (v.motion as MotionMode) : fallback.motion,
    };
  } catch {
    return fallback;
  }
}

let choice: Choice = fallback;
/** 网址带 ?theme= 时（截图和测试）强制这个深浅，不看存的 */
let forced: 'light' | 'dark' | undefined;
let media: MediaQueryList | undefined;
let motionMedia: MediaQueryList | undefined;
let state: Appearance = { ...fallback, dark: false, reduced: false };
const listeners = new Set<() => void>();

function apply() {
  const dark = forced ? forced === 'dark' : choice.mode === 'dark' || (choice.mode === 'system' && !!media?.matches);
  const root = document.documentElement;
  if (dark) root.dataset['theme'] = 'dark';
  else delete root.dataset['theme'];
  if (choice.accent === 'blue') delete root.dataset['accent'];
  else root.dataset['accent'] = choice.accent;
  if (choice.text === 'm') delete root.dataset['text'];
  else root.dataset['text'] = choice.text;
  const reduced = choice.motion === 'reduce' || (choice.motion === 'system' && !!motionMedia?.matches);
  if (reduced) root.dataset['motion'] = 'reduce';
  else delete root.dataset['motion'];
  state = { ...choice, dark, reduced };
  listeners.forEach((f) => f());
}

function save() {
  try {
    localStorage.setItem(key, JSON.stringify({ schemaVersion: 1, ...choice }));
  } catch {
    // 存不了（隐私模式等）就只在这次窗口里生效
  }
}

/** 挂载前调一次：读存的选择、装上系统深浅的监听、马上生效。force 来自网址的 ?theme=（截图和测试用） */
export function installAppearance(force?: 'light' | 'dark'): void {
  choice = stored();
  forced = force;
  if (!media && typeof matchMedia === 'function') {
    media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', apply);
  }
  if (!motionMedia && typeof matchMedia === 'function') {
    motionMedia = matchMedia('(prefers-reduced-motion: reduce)');
    motionMedia.addEventListener('change', apply);
  }
  apply();
}

export function setThemeMode(mode: ThemeMode): void {
  choice = { ...choice, mode };
  forced = undefined;
  save();
  apply();
}

export function setAccent(accent: Accent): void {
  choice = { ...choice, accent };
  save();
  apply();
}

export function setTextSize(text: TextSize): void {
  choice = { ...choice, text };
  save();
  apply();
}

export function setMotion(motion: MotionMode): void {
  choice = { ...choice, motion };
  save();
  apply();
}

const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};

/** 当前的外观选择和实际生效的深浅、动效；换了就重画 */
export const useAppearance = (): Appearance => useSyncExternalStore(subscribe, () => state, () => state);
