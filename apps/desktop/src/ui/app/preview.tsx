// 浏览器预览入口：没有 Electron 的 preload，先装上模拟接口再挂载。
import { installPreviewBridge } from '../shared/api/index.js';
import { mount } from './mount.js';

installPreviewBridge();
const root = document.getElementById('root');
if (root) mount(root);
