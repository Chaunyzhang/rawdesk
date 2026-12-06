import { useSyncExternalStore, type ComponentType } from 'react';

/**
 * 界面登记：一套界面 = 一个整窗口的 App。基础版是默认（id 'base'），不登记；别的界面由扩展在挂载前登记。
 * 所有界面共用 features/desk 的数据层，所以切换时停在同一页、同一个岗位，不刷新窗口。
 * 选择存在 localStorage（键 rawdesk.skin，值 { schemaVersion: 1, id }）；选的界面这次没登记时回到基础版。
 */
export interface Skin {
  id: string;
  label: string;
  App: ComponentType;
}

export const baseSkin = 'base';
const key = 'rawdesk.skin';

function stored(): string {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as { schemaVersion?: unknown; id?: unknown } | null;
    return v?.schemaVersion === 1 && typeof v.id === 'string' ? v.id : baseSkin;
  } catch {
    return baseSkin;
  }
}

interface State {
  /** 选的界面（登记过才算数，否则是 base） */
  id: string;
  /** 已登记的界面（不含基础版） */
  skins: readonly Skin[];
  /** 选的界面的 App；基础版时没有，由宿主画基础版 */
  App: ComponentType | undefined;
}

let chosen = stored();
let skins: readonly Skin[] = [];
let state: State = { id: baseSkin, skins, App: undefined };
const listeners = new Set<() => void>();

function update() {
  const skin = skins.find((s) => s.id === chosen);
  state = { id: skin ? skin.id : baseSkin, skins, App: skin?.App };
  listeners.forEach((f) => f());
}

/** 扩展在挂载前调用；同一个 id 只认第一次 */
export function registerSkin(skin: Skin): void {
  if (skin.id === baseSkin || skins.some((s) => s.id === skin.id)) return;
  skins = [...skins, skin];
  update();
}

export function setSkin(id: string): void {
  chosen = id;
  try {
    localStorage.setItem(key, JSON.stringify({ schemaVersion: 1, id }));
  } catch {
    // 存不了（隐私模式等）就只在这次窗口里生效
  }
  update();
}

const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};

/** 当前界面和已登记的界面；换了就重画 */
export const useSkin = (): State => useSyncExternalStore(subscribe, () => state);
