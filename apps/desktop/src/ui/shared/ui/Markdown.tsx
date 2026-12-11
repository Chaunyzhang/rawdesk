import type { MouseEvent } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { desk } from '../api/index.js';
import styles from './Markdown.module.css';

/** MD 语法树里的一个节点：只用到类型、子节点和原文 */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

/** 网页标签不认：原样当文字显示（不丢字、不执行） */
function htmlAsText() {
  const walk = (node: MdNode) => {
    if (node.type === 'html') node.type = 'text';
    node.children?.forEach(walk);
  };
  return walk;
}

/** 链接交给系统默认浏览器打开（主进程只认 http / https）；工作台窗口自己不跳 */
const openLink = (href: string | undefined) => (e: MouseEvent) => {
  e.preventDefault();
  if (href) void desk.links().open(href).catch(() => {});
};

const components: Components = {
  a: ({ href, children }) => (
    <a className={styles['link']} href={href} title={href} onClick={openLink(href)}>
      {children}
    </a>
  ),
  // 外部图片不加载，只显示图片说明
  img: ({ alt }) => <span className={styles['image']}>{alt ? `［图片：${alt}］` : '［图片］'}</span>,
  table: ({ children }) => (
    <div className={styles['scroll']}>
      <table>{children}</table>
    </div>
  ),
  input: ({ checked }) => <input type="checkbox" checked={checked === true} disabled readOnly />,
};

const plugins = [remarkGfm, htmlAsText];

/**
 * Agent 说的话按 MD 渲染（老板 2026-12-04）：段落、标题、列表、代码、表格、引用、链接、勾选框。
 * 不画框，只靠字重、等宽字和浅底色区分；字号、颜色、间距全取 tokens（Spec §7）。
 * tight：段落、列表、表格之间不留空，给按行数收起的地方用（对话里收起的传话只露 3 行）。
 */
export function Markdown({ children, tight }: { children: string; tight?: boolean }) {
  return (
    <div className={tight ? `${styles['md']} ${styles['tight']}` : styles['md']}>
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {children}
      </ReactMarkdown>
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
