// Package the built desktop with a driver sealed into each proof ASAR. The
// production main, preload, renderer and native module are the ones under test.
import { copyFileSync, cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { packager } from '@electron/packager';
import { root } from '../../../../scripts/build.mjs';
import { configureDesktop } from '../../../../scripts/package-macos.mjs';

const [out] = process.argv.slice(2);
if (!isAbsolute(out ?? '')) {
  throw new Error('Supply the absolute temporary output directory');
}
const desktop = join(root, 'apps/desktop');
const electronVersion = JSON.parse(readFileSync(join(desktop, 'package.json'))).devDependencies.electron;
const source = join(out, 'app-source');
cpSync(join(desktop, 'target/desktop'), source, { recursive: true });
copyFileSync(new URL('./desktop-proof.cjs', import.meta.url), join(source, 'desktop-proof.cjs'));
const addon = join(root, 'packages/system-integrations/native/macos/owner/build/Release/owner-proof.node');
for (const version of ['0.1.0', '0.1.1']) {
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'rawdesk-desktop', version, main: 'desktop-proof.cjs' }));
  const versionDir = join(out, version);
  const [packed] = await packager({
    dir: source, out: versionDir, name: 'RawDesk', appBundleId: 'com.rawdesk.desktop', appVersion: version,
    platform: 'darwin', arch: process.arch, electronVersion, asar: true, prune: false, osxSign: false,
    download: { cacheRoot: process.env.ELECTRON_CACHE ?? join(out, 'electron-cache') },
  });
  const app = join(versionDir, 'RawDesk.app');
  renameSync(join(packed, 'RawDesk.app'), app);
  const native = join(app, 'Contents/Resources/native');
  mkdirSync(native, { recursive: true });
  copyFileSync(addon, join(native, 'owner-proof.node'));
  await configureDesktop(app);
  console.log('Packed', version, app);
}
