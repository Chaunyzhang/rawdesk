import { readFileSync } from 'node:fs';

const desktop = '^apps/desktop(?:/|$)';
const ui = '^apps/desktop/src/ui(?:/|$)';
const renderer = '^apps/desktop/src/renderer(?:/|$)';
const contracts = JSON.parse(readFileSync(new URL('./packages/contracts/package.json', import.meta.url), 'utf8'));
const contractExports = Object.values(contracts.exports)
  .flatMap(entry => typeof entry === 'string' ? [entry] : [entry.types, entry.default])
  .filter(Boolean)
  .map(entry => RegExp.escape('packages/contracts/' + entry.slice(2)));

// dependency-cruiser (MIT) validates workspace source imports during pnpm test.
export default {
  forbidden: [
    {
      name: 'desktop-uses-public-workspace-interfaces',
      severity: 'error',
      from: { path: desktop },
      to: {
        path: '^(?:apps/|packages/|plugins/|@rawdesk/)',
        pathNot: [
          desktop,
          '^(' + contractExports.join('|') + ')$',
          // Local protocol client and the native owner-confirmation port.
          '^packages/device-transport/target/src/local\\.(?:js|d\\.ts)$',
          '^packages/system-integrations/target/src/darwin/owner-port\\.(?:js|d\\.ts)$',
          // Local diagnostics: the same allowlisted log, crash summaries and metrics the engine writes.
          '^packages/diagnostics/target/src/(?:log|crash|metrics|fields)\\.(?:js|d\\.ts)$',
        ],
      },
    },
    {
      name: 'desktop-stays-within-its-directory-for-file-imports',
      severity: 'error',
      from: { path: desktop },
      to: { dependencyTypes: ['local'], pathNot: desktop },
    },
    {
      name: 'desktop-is-not-a-workspace-dependency',
      severity: 'error',
      from: { pathNot: desktop },
      to: { path: '^(?:apps/desktop|@rawdesk/desktop)(?:/|$)' },
    },
    {
      name: 'desktop-ui-does-not-import-renderer',
      severity: 'error',
      from: { path: ui },
      to: { path: renderer },
    },
    {
      name: 'desktop-renderer-does-not-import-ui',
      severity: 'error',
      from: { path: renderer },
      to: { path: ui },
    },
    {
      name: 'engine-does-not-import-plugins',
      severity: 'error',
      from: { path: '^(?:apps/engine/src|packages/(?:contracts|command-runtime|sqlite-store|domains/[^/]+)/src)(?:/|$)' },
      to: { path: '^(?:plugins/|@rawdesk/template-)' },
    },
  ],
  options: {
    // Keep edges to these paths so source imports into build output are still checked.
    doNotFollow: { path: '(^|/)(?:\\.git|node_modules|target)(?:/|$)' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'types', 'default'],
    },
  },
};
