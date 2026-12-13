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

/** 真正的 MD 渲染：和 react-markdown、remark-gfm 一起按需加载（见 Markdown.tsx） */
export function MarkdownRender({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={plugins} components={components}>
      {children}
    </ReactMarkdown>
  );
}
