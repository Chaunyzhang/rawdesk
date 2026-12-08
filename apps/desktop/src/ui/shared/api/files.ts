import { desk } from './desk.js';

/** 选文件的系统框在这个窗口里有没有（浏览器预览里没有 preload，就没有） */
export const canPickFiles = (): boolean => !!(desk.files() as Window['rawdeskFiles'] | undefined);

/** 打开系统的选目录框，回选中目录的完整路径（本机路径，不登记）；取消或没有 preload 时是 undefined */
export async function pickDirectory(): Promise<string | undefined> {
  const f = desk.files() as Window['rawdeskFiles'] | undefined;
  if (!f) return undefined;
  try {
    const path = await f.pickDirectory();
    return typeof path === 'string' && path ? path : undefined;
  } catch {
    return undefined;
  }
}

/** 打开系统的选文件框，回选中文件的完整路径；取消或没有 preload 时是空的 */
export async function pickFiles(): Promise<string[]> {
  const f = desk.files() as Window['rawdeskFiles'] | undefined;
  if (!f) return [];
  try {
    const paths = await f.pick();
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}
