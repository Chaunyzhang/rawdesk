import { serveSharedHost } from './shared-host.js';

if (process.argv[2] === '--shared-host') serveSharedHost(process.argv[3]!);
else await import('./claude-host.js');
