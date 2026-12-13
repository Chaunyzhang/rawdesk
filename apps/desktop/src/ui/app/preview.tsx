import { installPreviewBridge } from '../shared/api/index.js';
import { installPreviewDesk, LiveDesk } from '../features/desk/index.js';
import { App } from './App.js';
import { mount } from './mount.js';

installPreviewBridge();
installPreviewDesk(() => new LiveDesk());
const root = document.getElementById('root');
if (root) mount(root, <App screen={new URLSearchParams(location.search).get('case') ?? 'live'} />);
