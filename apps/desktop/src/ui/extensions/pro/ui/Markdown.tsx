import { memo, type MouseEvent, type ReactElement } from 'react';
import parseMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { desk } from '../../../shared/api/index.js';
import styles from './Markdown.module.css';

/** 链接交给系统浏览器 */
const open = (e: MouseEvent<HTMLAnchorElement>, href: string | undefined) => {
  e.preventDefault();
  if (href) void desk.links().open(href).catch(() => {});
};
const components: Components = {
  a: ({ href, children: c }) => (
    <a href={href} onClick={(e) => open(e, href)}>
      {c}
    </a>
  ),
  img: ({ alt }) => <span className={styles['img']}>{alt ? `［图片：${alt}］` : '［图片］'}</span>,
  table: ({ children: c }) => (
    <div className={styles['table']}>
      <table>{c}</table>
    </div>
  ),
};
const plugins = [remarkGfm];

/**
 * 解析过的按原文记住，再进同一段对话直接用（老板 2026-12-07：“点 raw 怎么感觉还没刚才丝滑了”——
 * 每进一次对话把整段历史重新解析一遍，真窗口点 R.A.W 那一下 React 渲染 27ms 里解析占 20ms，量过）。
 * 只记说完了的（keep）；正在出字的那段每帧都变，不记，免得把历史挤出去。最多记 KEEP 段，最久没用的先丢。
 */
const parsed = new Map<string, ReactElement>();
const KEEP = 400;
function tree(text: string, keep: boolean): ReactElement {
  const hit = keep ? parsed.get(text) : undefined;
  if (hit) {
    parsed.delete(text);
    parsed.set(text, hit);
    return hit;
  }
  // react-markdown 的同步版就是一个纯函数（不用 hook）：直接调，拿到解析好的元素树
  const t = parseMarkdown({ children: text, remarkPlugins: plugins, skipHtml: true, components });
  if (keep) {
    parsed.set(text, t);
    if (parsed.size > KEEP) parsed.delete(parsed.keys().next().value ?? '');
  }
  return t;
}

/** Agent 的回复和汇报：不认网页标签，不加载外部图片；链接交给系统浏览器。keep = 说完了（默认），解析结果记下来 */
export const Markdown = memo(function Markdown({ children, keep = true }: { children: string; keep?: boolean }) {
  return <div className={styles['md']}>{tree(children, keep)}</div>;
});

/** MD → 一行纯文字（标题、摘要用） */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
