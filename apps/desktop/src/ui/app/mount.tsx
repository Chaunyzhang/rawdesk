import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { installAppearance } from '../shared/appearance/index.js';
import { ErrorBoundary } from '../shared/ui/index.js';
import { Live } from './Live.js';
import './extensions.js';
import { SkinHost } from './SkinHost.js';

/** Electron always opens the real workspace. Only the browser entry supplies a preview. */
export function mount(root: HTMLElement, content: ReactNode = <Live />): void {
  const params = new URLSearchParams(location.search);
  // 深浅和主题色在第一帧前装好（存的选择，跟随系统时看系统）；网址带 ?theme=light / dark 时强制那个深浅
  const theme = params.get('theme');
  installAppearance(theme === 'dark' || theme === 'light' ? theme : undefined);
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary>
        <SkinHost>
          {content}
        </SkinHost>
      </ErrorBoundary>
    </StrictMode>,
  );
}
