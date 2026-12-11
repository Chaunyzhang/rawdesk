import type { ComponentType } from 'react';

/**
 * 材质槽：界面上可以换材质的几个位置。基础版这里什么都不注册，槽位渲染为空，宿主用自己的 CSS 材质。
 * 启动时有扩展注册了组件，槽位就渲染它；扩展真的接手后在宿主上打 data-material，宿主的 CSS 材质随之撤掉
 * （Surface.module.css 的 [data-material] 规则，Spec §7：替换不叠加）。
 * 槽位只有名字和参数，基础版不知道、也不引用谁来填。
 */
export interface MaterialProps {
  /** 输入框：放进 Field 当第一个子元素。active：Agent 正在干活；pulse：每加一发一次发送余辉 */
  composer: { active: boolean; pulse?: number };
  /** 侧栏：放进侧栏的 Surface 当第一个子元素 */
  sidebar: { [key in never]: never };
}

export type MaterialName = keyof MaterialProps;

const registry: { [K in MaterialName]?: ComponentType<MaterialProps[K]> } = {};

/** 挂载前调用：之后渲染的槽位都会用它 */
export function registerMaterial<K extends MaterialName>(name: K, component: ComponentType<MaterialProps[K]>): void {
  (registry as Record<K, ComponentType<MaterialProps[K]>>)[name] = component;
}

export function Material<K extends MaterialName>({ name, ...props }: { name: K } & MaterialProps[K]) {
  const Filled = registry[name] as ComponentType<MaterialProps[K]> | undefined;
  return Filled ? <Filled {...(props as unknown as MaterialProps[K])} /> : null;
}
