import type { ReactNode } from 'react';
import { useSkin } from '../shared/skin/index.js';

/** 选的界面登记过就画那一套，否则画基础版（children） */
export function SkinHost({ children }: { children: ReactNode }) {
  const { App } = useSkin();
  return App ? <App /> : children;
}
