// Pro 的入口（闭源，只在产品仓）。基础版的 app/extensions.ts 在挂载前自动装上 src/ui/extensions/*/install.ts(x)；
// 开源仓没有这个目录，界面就是纯 CSS 的基础版。这里只做一件事：把 Pro 这整套界面登记进去，设置 → 外观 → 界面里就能选它。
// Pro 的代码（包括样式和 WebGL）单独成块，只有选了 Pro 才下载。
// 网址带 ?case= 时（检查套件按画面名打开，和基础版同一套名字）画 ProCase 的静态画面，不带是可用版 ProApp。
import { lazy } from 'react';
import { registerSkin } from '../../shared/skin/index.js';

declare const __RAWDESK_BROWSER_PREVIEW__: boolean;
const fixed = typeof __RAWDESK_BROWSER_PREVIEW__ !== 'undefined' && __RAWDESK_BROWSER_PREVIEW__ && new URLSearchParams(location.search).has('case');
registerSkin({ id: 'pro', label: 'Pro', App: lazy(() => (fixed ? import('./root/ProCase.js') : import('./root/ProApp.js'))) });
