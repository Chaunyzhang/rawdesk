import { useEffect, useState } from 'react';
import type { CommandError, MessageAttachment, WorldAddress } from '@rawdesk/contracts/base';
import { desk } from './desk.js';

const files = () => desk.files() as Window['rawdeskFiles'] | undefined;

/** 选文件的系统框在这个窗口里有没有（浏览器预览里没有 preload，就没有） */
export const canPickFiles = (): boolean => !!files();

/** 打开系统的选目录框，回选中目录的完整路径（本机路径，不登记）；取消或没有 preload 时是 undefined */
export async function pickDirectory(): Promise<string | undefined> {
  const f = files();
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
  const f = files();
  if (!f) return [];
  try {
    const paths = await f.pick();
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/** 这几种在对话里直接显示成图（主进程按文件头再认一遍） */
export const pictureTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/**
 * 输入框下面等着发的一个文件（附件托盘里的一项）。磁盘上的文件记路径，发送时主进程按路径读；
 * 没有文件的图（截图、从网页拖来的图）记下 File，发送时把字节交给主进程。local 是图的本地预览（object URL）
 */
export interface PendingFile {
  id: string;
  name: string;
  mediaType: string;
  byteLength?: number;
  path?: string;
  file?: File;
  local?: string;
}

let counter = 0;
const nextId = () => `file-${Date.now().toString(36)}-${(counter++).toString(36)}`;
const extensionTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' };
const nameOf = (path: string) => path.split(/[\\/]/).pop() || path;
const guessType = (name: string) => extensionTypes[name.split('.').pop()?.toLowerCase() ?? ''] ?? '';

function pending(file: File | undefined, path: string): PendingFile {
  const name = file?.name || nameOf(path);
  const mediaType = file?.type || guessType(name);
  const picture = !!file && pictureTypes.includes(mediaType) && typeof URL.createObjectURL === 'function';
  return { id: nextId(), name, mediaType, ...(file ? { byteLength: file.size } : {}), ...(path ? { path } : file ? { file } : {}),
    ...(picture ? { local: URL.createObjectURL(file!) } : {}) };
}

/** 系统选文件框选中的文件，进托盘 */
export async function pickPending(): Promise<PendingFile[]> {
  return (await pickFiles()).map((path) => pending(undefined, path));
}

/** 托盘里的项不要了（删掉或发出去以后的预览）：放掉本地预览 */
export function releasePending(list: readonly PendingFile[]) {
  for (const f of list) if (f.local && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(f.local);
}

/** 拖着的东西里有文件：输入框这时要接住（dragover 不拦，松手时窗口就不交给输入框） */
export const carriesFiles = (data: DataTransfer | null): boolean => !!files() && !!data && [...data.types].includes('Files');

/**
 * 粘贴、拖进输入框的文件进托盘：磁盘上的文件记路径，没有文件的图记下它本身。
 * 要不要接手是当场定的（接手时调用方 preventDefault）。不接手回 undefined，照常贴文字：
 * 没有 preload、里面没有文件，或者粘贴时剪贴板里带着文字（从表格、文档复制的一段常常文字和图片都有）。
 */
export function takeFiles(data: DataTransfer | null, kind: 'paste' | 'drop'): PendingFile[] | undefined {
  const f = files();
  // 只换了界面、外壳还是旧的（开发时刷新页面）：外壳不会上传，照常贴
  if (typeof f?.pathOf !== 'function' || typeof f.upload !== 'function' || !data || !data.files.length) return undefined;
  const list = [...data.files].map((file) => ({ file, path: f.pathOf(file) }));
  const onDisk = list.some((x) => x.path);
  if (kind === 'paste' && !onDisk && data.getData('text/plain').trim()) return undefined;
  const taken = list.filter((x) => x.path || x.file.type.startsWith('image/'));
  return taken.length ? taken.map((x) => pending(x.file, x.path)) : undefined;
}

/** 同一草稿的单文件回执按原始托盘项保留。全部上传成功后才返回按原顺序排列的发信参数。 */
export async function uploadPending(world: WorldAddress, list: readonly PendingFile[],
  uploaded = new Map<PendingFile, MessageAttachment>()):
  Promise<{ ok: true; value: MessageAttachment[] } | { ok: false; error: CommandError | undefined; name: string }> {
  const f = files();
  const attachments: MessageAttachment[] = [];
  for (const p of list) {
    if (!f) return { ok: false, error: undefined, name: p.name };
    try {
      const source = p.path ? { path: p.path, name: p.name, ...(p.mediaType ? { mediaType: p.mediaType } : {}) }
        : p.file ? { bytes: await p.file.arrayBuffer(), name: p.name, ...(p.mediaType ? { mediaType: p.mediaType } : {}) } : undefined;
      if (!source) return { ok: false, error: undefined, name: p.name };
      const previous = uploaded.get(p);
      if (previous && (!f.matchesUpload || await f.matchesUpload(world, source, previous))) {
        attachments.push(previous);
        continue;
      }
      uploaded.delete(p);
      const outcome = await f.upload(world, source);
      if (!outcome.ok) return { ok: false, error: outcome.error, name: p.name };
      uploaded.set(p, outcome.value);
      attachments.push(outcome.value);
    } catch {
      return { ok: false, error: undefined, name: p.name };
    }
  }
  return { ok: true, value: attachments };
}

/** 附件在哪个世界：持有它的实例加上它所在作用域的世界 */
const worldOf = (a: MessageAttachment): WorldAddress =>
  ({ deviceId: a.asset.version.holder.deviceId, instanceId: a.asset.version.holder.instanceId, worldId: a.asset.scope.worldId });

const previews = new Map<string, Promise<string | undefined>>();
// 已经拿到的图（按摘要），气泡重挂时直接画，不闪一下文件卡片
const ready = new Map<string, string>();
/** 图片附件的 data URL（主进程读出来、按摘要核对过）；不是图、太大或读不到是 undefined。同一张只读一次 */
export function previewAttachment(a: MessageAttachment): Promise<string | undefined> {
  const f = files();
  if (!f || typeof f.preview !== 'function' || !pictureTypes.includes(a.mediaType)) return Promise.resolve(undefined);
  const key = a.asset.version.digest;
  let shown = previews.get(key);
  if (!shown) {
    shown = f.preview(worldOf(a), a).catch(() => undefined);
    previews.set(key, shown);
    void shown.then((url) => { if (url) ready.set(key, url); else previews.delete(key); });
  }
  return shown;
}

/**
 * 发出去的话交给引擎数据显示以后，托盘时的本地预览就当这张附件的图留着用（不用再向主进程要一遍）；
 * 用不上的（不是图、已经有了）放掉。files 和 attachments 一一对应（按上传顺序）
 */
export function adoptPreviews(list: readonly PendingFile[], attachments: readonly MessageAttachment[] | undefined) {
  list.forEach((p, i) => {
    const a = attachments?.[i];
    const key = a?.asset.version.digest;
    if (p.local && a && key && pictureTypes.includes(a.mediaType) && !previews.has(key)) {
      ready.set(key, p.local);
      previews.set(key, Promise.resolve(p.local));
    } else releasePending([p]);
  });
}

/** 气泡里一张图的地址：刚贴的用本地预览，发出去的向主进程要（读到之前是 undefined） */
export function usePicture(local: string | undefined, attachment: MessageAttachment | undefined): string | undefined {
  const digest = attachment?.asset.version.digest;
  const [loaded, setLoaded] = useState<{ digest: string; url: string | undefined }>();
  useEffect(() => {
    if (local || !attachment || !digest || ready.has(digest)) return;
    let live = true;
    // attachment 每次刷新都是新对象，这里会再跑；同一张按摘要只向主进程要一次（previewAttachment 记着），结果没变不重画
    void previewAttachment(attachment).then((url) => {
      if (live) setLoaded((was) => (was && was.digest === digest && was.url === url ? was : { digest, url }));
    });
    return () => { live = false; };
  }, [local, digest, attachment]);
  return local ?? (digest ? ready.get(digest) : undefined) ?? (loaded && loaded.digest === digest ? loaded.url : undefined);
}

/** 用系统默认程序打开附件的一份只读副本 */
export async function openAttachment(a: MessageAttachment): Promise<boolean> {
  const f = files();
  if (!f || typeof f.open !== 'function') return false;
  try {
    return await f.open(worldOf(a), a);
  } catch {
    return false;
  }
}

/** 文件大小写成人看的样子 */
export function sizeText(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
