// Run by RawDeskUpdater in its clean checkout after pnpm build.
// All outputs are unsigned inputs in target/version. The updater owns the install.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FuseState, FuseV1Options, FuseVersion, flipFuses, getCurrentFuseWire } from '@electron/fuses';
import { macOSLayout } from '@rawdesk/contracts/base';
import { root } from './build.mjs';

const defaultVersion = join(root, 'target/version');
const files = macOSLayout.versionFiles;
const desktopSource = 'apps/desktop';
const owner = join(root, 'packages/system-integrations/native/macos/owner');
const updater = join(root, 'packages/system-integrations/native/macos/updater');
const run = (program, args, cwd = root) => execFileSync(program, args, { cwd, stdio: 'inherit' });
const copy = (source, destination) => {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
};

export function macDesktopInputs(checkout, output) {
  const source = join(checkout, desktopSource);
  if (!existsSync(join(source, 'src/main.ts'))) return;
  return { manifest: join(source, 'package.json'), app: join(output, files.desktop) };
}

// The product build calls this after generating its declared stylesheet inputs.
export function validateDesktopStyleInputs(componentRoot, manifest) {
  if (!Array.isArray(manifest?.styleInputs) || !manifest.styleInputs.length)
    throw Error('Desktop component manifest must declare styleInputs');
  const root = realpathSync(componentRoot);
  for (const input of manifest.styleInputs) {
    if (typeof input !== 'string' || !input || isAbsolute(input) ||
        input.split(/[\\/]/).some(part => !part || part === '.' || part === '..'))
      throw Error('Invalid desktop style input: ' + input);
    try {
      const path = realpathSync(join(root, input));
      if (!path.startsWith(root + sep)) throw Error('Style input leaves the component root');
      const info = statSync(path);
      if (!info.isFile() || info.size === 0) throw Error('Expected a nonempty style file');
    } catch (error) {
      throw Error('Desktop style input is unavailable: ' + input, { cause: error });
    }
  }
}

function stageNativePrograms(instanceId, instanceRoot, version, desktop, swift) {
  const bin = join(version, files.binaries);
  mkdirSync(bin, { recursive: true });
  run('pnpm', ['--filter', '@rawdesk/system-integrations', 'run', 'build:owner-cli', join(bin, 'rawdesk-owner')]);
  buildMacDeviceAddon(join(bin, 'rawdesk_owner.node'));
  copy(process.execPath, join(version, files.node));
  const cargoTarget = resolve(root, process.env.CARGO_TARGET_DIR || 'apps/tree-proxy/target');
  copy(join(cargoTarget, 'release/rawdesk-tree-proxy'), join(bin, 'rawdesk-tree-proxy'));
  copy(join(root, 'apps/supervisor/resources/macos/LaunchAgent.plist'), join(version, 'service/LaunchAgent.plist'));
  run('/usr/bin/xcrun', ['clang', '-std=c17', '-O2', 'apps/supervisor/native/launcher.c', '-o', join(bin, 'rawdesk-launcher')]);
  run('/usr/bin/xcrun', ['clang', '-std=c17', '-O2', 'packages/process-platform/native/macos/process-identity.c',
    '-lproc', '-o', join(bin, 'process-identity')]);

  // Task-36 generates the same two constants when it builds the bootstrap.
  const literal = value => 'String(decoding: Data(base64Encoded: "' + Buffer.from(value).toString('base64') + '")!, as: UTF8.self)';
  const embedded = join(updater, 'Sources/RawDeskUpdater/RawDeskInstance.swift');
  writeFileSync(embedded, [
    'import Foundation', 'enum RawDeskInstance {',
    '    static let id = ' + literal(instanceId), '    static let root = ' + literal(instanceRoot), '}', '',
  ].join('\n'), { flag: 'wx' });
  try {
    const swiftArgs = ['build', '--package-path', updater, '--scratch-path', join(root, 'target/swift-updater'),
      '-c', 'release', '--product', 'RawDeskUpdater', '-Xswiftc', '-DRAWDESK_EMBEDDED_INSTANCE'];
    swift(swiftArgs);
    const swiftBin = swift([...swiftArgs, '--show-bin-path'], true).trim();
    copy(join(swiftBin, 'RawDeskUpdater'), join(version, files.updater));
  } finally {
    unlinkSync(embedded);
  }

  if (!desktop) return;
  const addon = buildOwnerProof(owner, join(root, 'target/electron-headers'), desktop.manifest);
  copy(addon, join(desktop.app, 'Contents/Resources/native/owner-proof.node'));
}

export function buildMacDeviceAddon(destination) {
  const native = join(root, 'packages/system-integrations/native/macos');
  const ipc = join(native, 'key-agent/Sources/KeyAgentIPC');
  const headers = resolve(dirname(process.execPath), '../include/node');
  run('/usr/bin/xcrun', ['clang', '-O2', '-fobjc-arc', '-fblocks', '-bundle', '-undefined', 'dynamic_lookup',
    '-I', headers, '-I', join(ipc, 'include'), join(native, 'device/identity.mm'),
    join(ipc, 'paths.c'), join(ipc, 'client.c'), '-lc++', '-framework', 'Foundation', '-framework', 'Security',
    '-framework', 'CoreFoundation', '-o', destination]);
}

export function buildOwnerProof(ownerDirectory, headers, manifest = join(root, desktopSource, 'package.json')) {
  const electron = JSON.parse(readFileSync(manifest)).devDependencies.electron;
  run('pnpm', ['exec', 'node-gyp', 'install', '--ensure', '--target=' + electron, '--devdir=' + headers,
    '--dist-url=https://www.electronjs.org/headers']);
  // node-gyp changes to the addon directory before resolving --nodedir. Its Makefile
  // emits these include flags unquoted, so keep the checkout prefix out of them.
  run('pnpm', ['exec', 'node-gyp', 'rebuild', '--directory=' + ownerDirectory, '--target=' + electron,
    '--nodedir=' + relative(ownerDirectory, join(headers, electron))]);
  return join(ownerDirectory, 'build/Release/owner-proof.node');
}

export async function configureDesktop(app) {
  const plist = join(app, 'Contents/Info.plist');
  run('/usr/bin/plutil', ['-extract', 'ElectronAsarIntegrity.Resources/app\\.asar.hash', 'raw', '-o', '/dev/null', plist]);
  const settings = {
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  };
  await flipFuses(app, { version: FuseVersion.V1, ...settings });
  const wire = await getCurrentFuseWire(app);
  for (const [key, enabled] of Object.entries(settings)) {
    if (wire[key] !== (enabled ? FuseState.ENABLE : FuseState.DISABLE)) throw new Error('Electron fuse ' + key);
  }
}

export function stageRuntime(target, version = defaultVersion) {
  const bin = join(version, files.binaries);
  // Keep package boundaries, Worker URLs, migrations and schema imports intact.
  // A production-only install makes the pnpm links point inside this version.
  for (const file of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) copy(join(root, file), join(version, file));
  const projects = JSON.parse(execFileSync('pnpm', ['list', '-r', '--depth=-1', '--json'], { cwd: root, encoding: 'utf8' }));
  for (const project of projects) {
    const path = relative(root, project.path);
    if (!path) continue;
    if (isAbsolute(path) || path.startsWith('..')) throw new Error('Workspace outside checkout');
    const dest = join(version, path);
    copy(join(project.path, 'package.json'), join(dest, 'package.json'));
    for (const part of ['target/src', 'target/generated', 'target/schema', 'schema', 'migrations']) {
      if (existsSync(join(project.path, part))) cpSync(join(project.path, part), join(dest, part), { recursive: true });
    }
  }
  run('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts',
    '--config.package-import-method=copy', '--config.virtual-store-dir=node_modules/.pnpm',
    '--config.enable-global-virtual-store=false',
    ...(target ? ['--os=' + target.platform, '--cpu=' + target.arch,
      target.platform === 'linux' ? '--libc=glibc' : '--config.node-linker=hoisted'] : [])], version);
  for (const app of ['engine', 'supervisor', 'cli', 'driver-host']) {
    const entry = 'apps/' + app + '/target/src/main.js';
    if (!existsSync(join(version, entry))) throw new Error('Missing built entry ' + entry);
    writeFileSync(join(bin, app + '.js'), 'import ' + JSON.stringify('../' + entry) + ';\n');
  }
  cpSync(join(root, 'presets'), join(version, 'presets'), { recursive: true });
  const engine = createRequire(join(root, 'apps/engine/package.json'));
  const { engineVersion, defaultRollbackWindow } = engine('@rawdesk/command-runtime/update-ports');
  writeFileSync(join(version, 'runtime/compatibility.json'), JSON.stringify({ engineVersion, defaultRollbackWindow }));
}

export async function packageMac(instanceId, instanceRoot, output = defaultVersion,
  swift = (args, capture) => execFileSync('/usr/bin/swift', args, { encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' })) {
  if (process.platform !== 'darwin' || process.versions.node.split('.')[0] !== '24' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId ?? '') ||
      !instanceRoot || !isAbsolute(instanceRoot) || realpathSync.native(instanceRoot) !== instanceRoot) {
    throw new Error('Expected macOS Node 24, the instance ID and canonical absolute root');
  }
  const desktop = macDesktopInputs(root, output);
  stageNativePrograms(instanceId, instanceRoot, output, desktop, swift);
  if (desktop) await configureDesktop(desktop.app);
  stageRuntime(undefined, output);
}

// Earlier installed updaters prefix the instance ID and root with their certificate fingerprint.
if (import.meta.main) await packageMac(...process.argv.slice(2).slice(-2));
