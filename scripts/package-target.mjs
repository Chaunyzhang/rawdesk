// Run in RawDeskUpdater's verified checkout. No target executable runs on the Mac.
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, cpSync, chmodSync, createReadStream, lstatSync, mkdirSync, openSync,
  readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

// A Windows logon user can unpack ordinary files without symlink privileges.
// pnpm's hoisted layout keeps dependency lookup valid after materializing workspace links.
function materializeLinks(directory) {
  const visited = new Set();
  function visit(file) {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      const target = realpathSync(file);
      if (!target.startsWith(directory + sep)) throw new Error('External package link: ' + file);
      visit(target);
      unlinkSync(file);
      cpSync(target, file, { recursive: true });
    } else if (stat.isDirectory() && !visited.has(file)) {
      visited.add(file);
      for (const name of readdirSync(file)) visit(join(file, name));
    }
  }
  visit(directory);
}

async function packageTarget(platform, arch, distribution) {
  if (!['win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch) ||
      !isAbsolute(distribution)) throw new Error('Invalid cross-build inputs');
  const target = { platform, arch };
  const version = join(root, 'target/version');
  const triple = (arch === 'x64' ? 'x86_64' : 'aarch64') +
    (platform === 'win32' ? '-pc-windows-msvc' : '-unknown-linux-gnu');
  buildTypeScript(activeProjects());
  const { packagedNativePaths } = await import('../apps/supervisor/target/src/runtime/first-install.js');
  const { launcherPath, serviceTemplatePath } = packagedNativePaths(platform);
  const { platformLayout } = await import('@rawdesk/contracts/base');
  const node = platformLayout(platform).versionFiles.node.replaceAll('\\', '/');
  await stageTargetNode(target, distribution, join(version, node), join(root, 'target'));
  run('cargo', ['build', '--release', '--locked', '--target', triple, '--manifest-path', 'apps/tree-proxy/Cargo.toml']);
  const { components } = await import('../apps/supervisor/target/src/runtime/native-install.js');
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
