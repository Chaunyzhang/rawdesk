// Run in RawDeskUpdater's verified checkout. No target executable runs on the Mac.
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { activeProjects, buildTypeScript, root, run } from './build.mjs';

// https://nodejs.org/dist/v24.22.1/SHASUMS256.txt — Linux .tar.xz and Windows node.exe
const nodeVersion = '24.22.1';
const releases = {
  linux: {
    x64: '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6',
    arm64: 'dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e',
  },
  win32: {
    x64: 'd702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5',
    arm64: '8bea91dc437fe01e7d92ef0efc6c9eaf654369aaba9b2d3e9841552ea7b95a00',
  },
};

export async function stageTargetNode({ platform, arch }, distribution, destination, scratch) {
  const pinned = releases[platform]?.[arch];
  if (typeof pinned !== 'string') throw new Error('Unsupported Node target');
  mkdirSync(dirname(destination), { recursive: true });
  const input = join(scratch, 'node-release.input');
  copyFileSync(distribution, input);
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(input)) hash.update(chunk);
    if (hash.digest('hex') !== pinned) throw new Error('Node ' + nodeVersion + ' distribution digest mismatch for ' + platform + '-' + arch);
    if (platform === 'win32') {
      renameSync(input, destination);
    } else {
      const fd = openSync(destination, 'wx');
      try {
        execFileSync('/usr/bin/tar', ['-xOf', input, 'node-v' + nodeVersion + '-linux-' + arch + '/bin/node'],
          { stdio: ['ignore', fd, 'inherit'] });
      } finally { closeSync(fd); }
    }
  } finally { rmSync(input, { force: true }); }
  chmodSync(destination, 0o755);
}

function checkoutFile(path) {
  const file = realpathSync(resolve(root, path));
  const inside = relative(realpathSync(root), file);
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside) || !lstatSync(file).isFile()) {
    throw new Error('Expected a native build component in the approved checkout');
  }
  return file;
}

export function stageOwnerAddon({ platform, arch }, source, directory) {
  const bytes = readFileSync(source);
  let machine, expected;
  if (platform === 'win32' && bytes.length >= 64 && bytes.toString('ascii', 0, 2) === 'MZ') {
    const pe = bytes.readUInt32LE(60);
    if (pe >= 64 && pe + 26 <= bytes.length && bytes.readUInt32LE(pe) === 0x4550 &&
        bytes.readUInt16LE(pe + 24) === 0x20b && (bytes.readUInt16LE(pe + 22) & 0x2000)) {
      machine = bytes.readUInt16LE(pe + 4);
      expected = { x64: 0x8664, arm64: 0xaa64 }[arch];
    }
  } else if (platform === 'linux' && bytes.length >= 64 && bytes.readUInt32BE(0) === 0x7f454c46 &&
             bytes[4] === 2 && bytes[5] === 1 && bytes.readUInt16LE(16) === 3) {
    machine = bytes.readUInt16LE(18);
    expected = { x64: 62, arm64: 183 }[arch];
  }
  if (expected === undefined || machine !== expected || !bytes.includes('napi_register_module_v1')) {
    throw new Error('Invalid rawdesk_owner.node for ' + platform + '-' + arch);
  }
  mkdirSync(join(directory, 'bin'), { recursive: true });
  writeFileSync(join(directory, 'bin/rawdesk_owner.node'), bytes, { flag: 'wx', mode: 0o755 });
}

// Publish only the blob from the approved commit. A failed retry leaves the last complete file intact.
export function copyOwnerPrebuild(checkout, prebuilt, output) {
  const temp = mkdtempSync(join(dirname(output), '.prebuild-'));
  const staged = join(temp, 'rawdesk_owner.node');
  try {
    const fd = openSync(staged, 'wx');
    try {
      const name = relative(checkout, prebuilt).split(sep).join('/');
      execFileSync('git', ['cat-file', 'blob', 'HEAD:' + name], { cwd: checkout, stdio: ['ignore', fd, 'pipe'] });
    } finally { closeSync(fd); }
    renameSync(staged, output);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function targetOwnerAddon(target, triple) {
  const native = join(root, 'packages/system-integrations/native/owner');
  const prebuilt = join(native, 'prebuilds', target.platform + '-' + target.arch, 'rawdesk_owner.node');
  const scratch = join(root, 'target/native-owner', triple);
  const output = join(scratch, 'rawdesk_owner.node');
  mkdirSync(scratch, { recursive: true });
  // RawDeskUpdater runs in the approved commit's fresh checkout. A prebuild is
  // part of that tree, just like binding.cc. Otherwise compile those sources here.
  if (existsSync(prebuilt)) {
    copyOwnerPrebuild(root, prebuilt, output);
    return output;
  }
  run(process.execPath, [join(native, 'embed-review.cjs'), join(scratch, 'review-source.h')]);
  const headers = resolve(dirname(process.execPath), '../include/node');
  const binding = join(native, 'binding.cc');
  if (target.platform === 'win32') {
    // The configured MSVC toolchain supplies its SDK and target Node 24 import library.
    run('clang-cl', ['--target=' + triple, '/nologo', '/LD', '/MD', '/EHsc', '/std:c++20', '/utf-8',
      '/DBUILDING_NODE_EXTENSION', '/DUSING_V8_SHARED=1', '/DNAPI_VERSION=9',
      '/DUNICODE', '/D_UNICODE', '/DNOMINMAX', '/DWIN32_LEAN_AND_MEAN',
      '/I' + headers, '/I' + scratch, binding, join(native, 'windows.cc'), '/link', '/OUT:' + output,
      'node.lib', 'Advapi32.lib', 'Crypt32.lib', 'User32.lib', 'WindowsApp.lib'], scratch);
  } else {
    const prefix = (target.arch === 'x64' ? 'x86_64' : 'aarch64') + '-linux-gnu-';
    const flags = name => {
      const response = join(scratch, name + '.rsp');
      writeFileSync(response, execFileSync(prefix + 'pkg-config', ['--' + name, 'libsecret-1', 'polkit-gobject-1']));
      return '@' + response;
    };
    run(prefix + 'g++', ['-std=c++20', '-O2', '-shared', '-fPIC', '-DNAPI_VERSION=9', '-I', headers, '-I', scratch,
      flags('cflags'), binding, join(native, 'linux.cc'), flags('libs'), '-o', output], scratch);
  }
  return output;
}

// The hoisted install links libraries both at the root and under their consumers.
// Keep app entry paths stable and move each library (including its private npm
// dependencies) into the one root location used by every Node resolver.
export function materializeLinks(directory) {
  const scope = join(directory, 'node_modules/@rawdesk');
  const workspaces = new Map();
  for (const link of readdirSync(scope, { withFileTypes: true })) {
    if (!link.isSymbolicLink()) throw new Error('Expected a workspace link: ' + link.name);
    const source = realpathSync(join(scope, link.name));
    const [group] = relative(directory, source).split(sep);
    if (!['apps', 'packages', 'plugins'].includes(group) || !lstatSync(source).isDirectory()) {
      throw new Error('Unexpected workspace location: ' + source);
    }
    workspaces.set(link.name, source);
  }
  // Walk ordinary directories only. Unexpected links are packaging errors.
  const links = [];
  function prune(parent) {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.bin' && basename(parent) === 'node_modules') rmSync(path, { recursive: true });
        else prune(path);
      } else if (entry.isSymbolicLink()) {
        if (basename(parent) !== '@rawdesk' || basename(dirname(parent)) !== 'node_modules' ||
            realpathSync(path) !== workspaces.get(entry.name)) throw new Error('Unexpected runtime link: ' + path);
        links.push(path);
      }
    }
  }
  prune(directory);
  for (const link of links) unlinkSync(link);
  for (const [name, source] of workspaces) {
    if (relative(directory, source).split(sep)[0] === 'packages') renameSync(source, join(scope, name));
  }
  if (readdirSync(directory, { recursive: true, withFileTypes: true }).some(entry => entry.isSymbolicLink())) {
    throw new Error('Windows runtime still contains a symbolic link');
  }
}

async function packageTarget(platform, arch, distribution) {
  if (!['win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch) ||
      !isAbsolute(distribution)) throw new Error('Invalid cross-build inputs');
  const target = { platform, arch };
  const version = join(root, 'target/version');
  const triple = (arch === 'x64' ? 'x86_64' : 'aarch64') +
    (platform === 'win32' ? '-pc-windows-msvc' : '-unknown-linux-gnu');
  buildTypeScript(activeProjects());
  const { packagedNativePaths, loadNativeInstallPort } = await import('../apps/supervisor/target/src/runtime/first-install.js');
  const { launcherPath, serviceTemplatePath } = packagedNativePaths(platform);
  const { platformLayout } = await import('@rawdesk/contracts/base');
  const node = platformLayout(platform).versionFiles.node.replaceAll('\\', '/');
  await stageTargetNode(target, distribution, join(version, node), join(root, 'target'));
  stageOwnerAddon(target, targetOwnerAddon(target, triple), version);
  run('cargo', ['build', '--release', '--locked', '--target', triple, '--manifest-path', 'apps/tree-proxy/Cargo.toml']);
  const { components } = await loadNativeInstallPort();
  const native = await components(target);
  if (native.target.platform !== platform || native.target.arch !== arch) throw new Error('Native components target mismatch');
  const proxy = 'rawdesk-tree-proxy' + (platform === 'win32' ? '.exe' : '');
  const cargoTarget = resolve(root, process.env.CARGO_TARGET_DIR || 'apps/tree-proxy/target');
  for (const [source, path, mode] of [
    [join(cargoTarget, triple, 'release', proxy), 'bin/' + proxy, 0o755],
    [checkoutFile(native.launcherPath), launcherPath, 0o755],
    [checkoutFile(native.serviceTemplatePath), serviceTemplatePath, 0o644],
  ]) {
    const dest = join(version, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    chmodSync(dest, mode);
  }
  const { stageRuntime } = await import('./package-macos.mjs');
  stageRuntime(target);
  if (platform === 'win32') materializeLinks(realpathSync(version));
  writeFileSync(join(version, 'runtime/node-release.json'), JSON.stringify({
    ...target, version: nodeVersion, distributionSHA256: releases[platform][arch],
  }));
}

if (import.meta.main) await packageTarget(...process.argv.slice(2));
