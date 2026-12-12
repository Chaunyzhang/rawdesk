import { Component, type ReactNode } from 'react';
import { reportFault } from '../api/index.js';

interface Props {
  children: ReactNode;
  /** 出错时显示的内容；不给就什么都不画，由上一层边界兜底 */
  fallback?: ReactNode;
}

/** 错误边界（ARCH-5）：根级一个，页面级、区块级各一个，出错只影响自己那一块。 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    // 只记错误码和调用栈；组件树里可能有业务内容，不送
    reportFault(error, 'error-boundary');
  }

  override render(): ReactNode {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}
