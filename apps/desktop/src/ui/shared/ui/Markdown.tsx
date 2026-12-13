import { useEffect, useState, type ComponentType } from 'react';
import styles from './Markdown.module.css';

type Render = ComponentType<{ children: string }>;
let loaded: Render | undefined;
let loading: Promise<Render> | undefined;

/**
 * 首屏不带 MD 渲染那一整套库（react-markdown、remark-gfm 和它们的几十个依赖，约 60 KB，PERF-2）：
 * 窗口空下来就先加载；第一次要用时还没好，先按原文分行显示，加载完换成排好的版。
 */
function loadMarkdown(): Promise<Render> {
  return (loading ??= import('./MarkdownRender.js').then((m) => (loaded = m.MarkdownRender)));
}
if (typeof window !== 'undefined') {
  const idle = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback.bind(window) : (run: () => void) => setTimeout(run, 200);
  idle(() => void loadMarkdown().catch(() => { loading = undefined; }));
}

/**
 * Agent 说的话按 MD 渲染（老板 2026-12-04）：段落、标题、列表、代码、表格、引用、链接、勾选框。
 * 不画框，只靠字重、等宽字和浅底色区分；字号、颜色、间距全取 tokens（Spec §7）。
 * tight：段落、列表、表格之间不留空，给按行数收起的地方用（对话里收起的传话只露 3 行）。
 */
export function Markdown({ children, tight }: { children: string; tight?: boolean }) {
  const [Render, setRender] = useState<Render | undefined>(() => loaded);
  useEffect(() => {
    if (Render) return;
    let live = true;
    void loadMarkdown().then((r) => live && setRender(() => r), () => { loading = undefined; });
    return () => { live = false; };
  }, [Render]);
  return (
    <div className={tight ? `${styles['md']} ${styles['tight']}` : styles['md']}>
      {Render ? <Render>{children}</Render> : <p className={styles['plain']}>{children}</p>}
    </div>
  );
}

/** MD 去掉符号只留字：给收起的两行摘要用 */
export function markdownText(md: string): string {
  return md
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, '')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\*\*|__|~~|`|\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
