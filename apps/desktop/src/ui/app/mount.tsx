import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installAppearance } from '../shared/appearance/index.js';
import { ErrorBoundary } from '../shared/ui/index.js';
import { App } from './App.js';
import './extensions.js';
import { SkinHost } from './SkinHost.js';

/** 挂载新界面（扩展在 import 时已装好，见 extensions.ts）。Electron 和浏览器预览共用；画面由网址参数决定；深浅和主题色按设置 › 外观，网址带 ?theme= 时强制（检查套件按 ?case=&theme= 打开各画面）。 */
export function mount(root: HTMLElement): void {
  const params = new URLSearchParams(location.search);
  // 深浅和主题色在第一帧前装好（存的选择，跟随系统时看系统）；网址带 ?theme=light / dark 时强制那个深浅
  const theme = params.get('theme');
  installAppearance(theme === 'dark' || theme === 'light' ? theme : undefined);
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary>
        <SkinHost>
          <App screen={params.get('case') ?? 'live'} />
        </SkinHost>
      </ErrorBoundary>
    </StrictMode>,
  );
}
